import {callCodex} from "../codex/bridge";
import {registerOcrProvider,createNativeAutoOcrProvider} from "@shinobu/image-pipeline";
import { createCodexTextTranslator } from "../codex/textTranslator";
import {
  ImagePipelineCancelledError,
  createImagePipeline,
  type ImagePipeline,
  type PipelineConfig,
  type PipelineCancellationReason,
  type PipelinePlatform,
} from '@shinobu/image-pipeline';
import type { ExtensionPort } from '../shared/extensionRuntime';
import { base64ToBlob, blobToBase64 } from '@shinobu/image-pipeline/protocol';
import {
  RuntimePipelineHostTransport,
  type PipelineHostTransport,
} from '../shared/pipelineHostTransport';
import {
  emitDiagnosticLog,
  emitDiagnosticLogAsync,
  type DiagnosticLogEmitter,
} from '../shared/diagnosticLogClient';
import {
  Base64ChunkAssembler,
  LOCAL_PIPELINE_IDLE_TIMEOUT_MS,
  LOCAL_PIPELINE_HOST_PORT,
  createCancelledError,
  createProtocolError,
  isLocalPipelineClientMessage,
  serializePipelineError,
  splitBase64Chunks,
  summarizePipelineArtifacts,
  type LocalPipelineArtifactMeta,
  type LocalPipelineClientMessage,
  type LocalPipelineFileMeta,
  type LocalPipelineHostMessage,
} from '@shinobu/image-pipeline/protocol';
import { setPerfTraceSink, type PerfTraceRuntimeEvent, type PerfTraceWorkerCall } from '@shinobu/diagnostics';
import type { ModelRuntime } from '@shinobu/model-runtime';
import {
  DEFAULT_IMAGE_RESIDENT_BYTE_BUDGET,
  ImageMemoryAdmission,
  estimateImageResidentBytes,
  readBrowserImageDimensions,
  type ImageDimensionReader,
  type ImageDimensions,
} from './imageMemoryAdmission';
import {
  type TextTranslationTransport,
  type TextTranslator,
} from '@shinobu/text-translation';

type RuntimeAggregate = {
  model: string;
  provider?: string;
  calls: number;
  totalDurationMs: number;
  maxDurationMs: number;
  inputBytes: number;
  outputBytes: number;
  failures: number;
};

export type PipelineHostDependencies = {
  translationTransport?: TextTranslationTransport;
  diagnostics?: DiagnosticLogEmitter;
  modelRuntime: ModelRuntime;
  platform: PipelinePlatform;
  fontSource?: (path: string) => string;
  hostInstanceId?: string;
  idleTimeoutMs?: number;
  concurrency?: number;
  residentByteBudget?: number;
  readImageDimensions?: ImageDimensionReader;
  textTranslatorFactory?: () => TextTranslator;
  nativeOcrRequest?: Parameters<typeof createNativeAutoOcrProvider>[0];
};

const extensionPipelineHostDiagnostics: DiagnosticLogEmitter = {
  emit: emitDiagnosticLog,
  emitAsync: emitDiagnosticLogAsync,
};

type PipelineJob = {
  id: string;
  diagnosticRunId?: string;
  fileMeta?: LocalPipelineFileMeta;
  config?: PipelineConfig;
  input?: Base64ChunkAssembler;
  file?: File;
  abortController: AbortController;
  cancellationReason?: PipelineCancellationReason;
  deliveryPort: ExtensionPort | null;
  dimensions?: ImageDimensions;
  residentBytes?: number;
  imageRuntime?: ImagePipeline;
  terminalError?: unknown;
  state: 'prepared' | 'receiving' | 'queued' | 'active' | 'finished';
};

type PipelineTerminalMessage = Extract<
  LocalPipelineHostMessage,
  { type: 'complete' | 'error' }
>;

function safelyPost(port: ExtensionPort | null, message: LocalPipelineHostMessage): boolean {
  if (!port) return false;
  try {
    port.postMessage(message);
    return true;
  } catch {
    return false;
  }
}

function toArtifactMeta(contentType: string, chunks: string[], totalChars: number): LocalPipelineArtifactMeta {
  return {
    contentType,
    chunkCount: chunks.length,
    totalChars,
  };
}

function isAbortError(error: unknown): boolean {
  return (error instanceof DOMException && error.name === 'AbortError')
    || Boolean(error && typeof error === 'object' && 'code' in error && (error as { code?: unknown }).code === 'TASK_CANCELLED');
}

function getMessageJobId(value: unknown): string | null {
  if (!value || typeof value !== 'object') return null;
  const jobId = (value as { jobId?: unknown }).jobId;
  return typeof jobId === 'string' && jobId.length > 0 ? jobId : null;
}

function createHostInstanceId(): string {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? `pipeline-host-${crypto.randomUUID()}`
    : `pipeline-host-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export class PipelineHost {
  private port: ExtensionPort | null = null;
  private readonly jobs = new Map<string, PipelineJob>();
  private readonly queue: PipelineJob[] = [];
  private readonly activeJobs = new Map<string, PipelineJob>();
  private readonly executions = new Set<Promise<void>>();
  private readonly modelOperations = new Set<Promise<unknown>>();
  private readonly sharedRuntimeAggregates = new Map<string, RuntimeAggregate>();
  private pumpPromise: Promise<void> | null = null;
  private pumpRequested = false;
  private dimensionReadJobId: string | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private idleReleasePromise: Promise<void> | null = null;
  private idleGeneration = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private shutdownPromise: Promise<void> | null = null;
  private sharedModelsReleased = false;
  private readonly modelRuntime: ModelRuntime;
  private readonly platform: PipelinePlatform;
  private readonly fontSource?: (path: string) => string;
  private readonly admission: ImageMemoryAdmission;
  private readonly readImageDimensions: ImageDimensionReader;
  private readonly textTranslatorFactory: () => TextTranslator;
  private readonly removePerfSink: () => void;
  private readonly diagnostics: DiagnosticLogEmitter;
  private readonly hostInstanceId: string;
  private readonly idleTimeoutMs: number;

  constructor(
    private readonly transport: PipelineHostTransport = new RuntimePipelineHostTransport(),
    dependencies: PipelineHostDependencies,
  ) {
    this.diagnostics = dependencies.diagnostics
      ?? extensionPipelineHostDiagnostics;
    this.modelRuntime = dependencies.modelRuntime;
    this.platform = dependencies.platform;
    this.fontSource = dependencies.fontSource;
    this.admission = new ImageMemoryAdmission(dependencies.concurrency ?? 1, dependencies.residentByteBudget ?? DEFAULT_IMAGE_RESIDENT_BYTE_BUDGET);
    this.readImageDimensions = dependencies.readImageDimensions ?? readBrowserImageDimensions;
    this.textTranslatorFactory = dependencies.textTranslatorFactory ?? createCodexTextTranslator;
    this.hostInstanceId = dependencies.hostInstanceId ?? createHostInstanceId();
    this.idleTimeoutMs = dependencies.idleTimeoutMs ?? LOCAL_PIPELINE_IDLE_TIMEOUT_MS;
    if (!Number.isFinite(this.idleTimeoutMs) || this.idleTimeoutMs < 0) {
      throw new RangeError('PipelineHost idleTimeoutMs 必须是非负有限数值');
    }
    registerOcrProvider(createNativeAutoOcrProvider(dependencies.nativeOcrRequest ?? ((image,signal)=>callCodex("ocr",{image},signal))));
    // The global trace is broadcast, so never install one listener per page.
    this.removePerfSink = setPerfTraceSink({
      recordWorkerCall: call => this.aggregateWorkerCall(this.sharedRuntimeAggregates, call),
      recordRuntimeEvent: event => this.recordRuntimeEvent(event),
    });
    this.emitLifecycleEvent('host-created', '流水线宿主已创建');
  }

  getAdmissionSnapshot() {
    return {
      concurrency: this.admission.concurrency,
      residentByteBudget: this.admission.byteBudget,
      residentBytes: this.admission.residentBytes,
      activeJobIds: [...this.activeJobs.keys()],
      queuedJobIds: this.queue.map(job => job.id),
      dimensionReadJobId: this.dimensionReadJobId,
      bufferedSourceBytes: this.queue.reduce((sum, job) => sum + (job.file?.size ?? 0), 0),
      oversizedExclusive: this.activeJobs.size === 1 && this.admission.residentBytes > this.admission.byteBudget,
    };
  }

  private emitLifecycleEvent(
    lifecycleEvent: 'host-created' | 'host-ready' | 'idle-close-requested' | 'host-disposed',
    message: string,
  ): void {
    this.diagnostics.emit({
      level: 'info',
      category: 'runtime.message',
      source: { context: 'pipeline-host', module: 'pipelineHost.ts' },
      message,
      data: {
        lifecycleEvent,
        hostInstanceId: this.hostInstanceId,
      },
    });
  }

  connect(): void {
    if (this.disposed) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const port = this.transport.connect(LOCAL_PIPELINE_HOST_PORT);
    this.port = port;
    port.onMessage.addListener((message) => {
      void this.handleMessage(message);
    });
    port.onDisconnect.addListener(() => {
      this.handleDisconnect(port);
    });
    safelyPost(port, { type: 'host-ready', hostInstanceId: this.hostInstanceId });
    this.emitLifecycleEvent('host-ready', '流水线宿主已连接');
    this.scheduleIdleClose();
  }

  dispose(): Promise<void> {
    if (this.shutdownPromise) return this.shutdownPromise;
    this.disposed = true;
    this.emitLifecycleEvent('host-disposed', '流水线宿主已关闭');
    this.clearIdleClose();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const cancellation = createCancelledError('流水线宿主已关闭');
    for (const job of this.jobs.values()) {
      job.cancellationReason = {
        code: 'runtime-disposed',
        messageKey: 'pipeline.cancelled.runtimeDisposed',
        diagnosticSummary: cancellation.message,
      };
      job.abortController.abort(cancellation);
      if (!this.activeJobs.has(job.id)) { job.state = 'finished'; this.jobs.delete(job.id); }
    }
    this.queue.length = 0;
    const port = this.port;
    this.port = null;
    port?.disconnect();
    this.shutdownPromise = (async () => {
      await this.pumpPromise;
      await Promise.allSettled([...this.executions]);
      await Promise.allSettled([...this.modelOperations]);
      await this.idleReleasePromise;
      if (!this.sharedModelsReleased) { await this.modelRuntime.dispose(); this.sharedModelsReleased = true; }
    })().catch(error => {
      this.diagnostics.emit({ level: 'warn', category: 'model.runtime', source: { context: 'pipeline-host', module: 'pipelineHost.ts' }, message: '宿主共享模型释放失败', error: serializePipelineError(error) });
    }).finally(() => { this.removePerfSink(); this.jobs.clear(); });
    return this.shutdownPromise;
  }

  private async handleMessage(value: unknown): Promise<void> {
    if (!isLocalPipelineClientMessage(value)) {
      const jobId = getMessageJobId(value);
      if (jobId) this.failJobId(jobId, createProtocolError('流水线宿主收到无效消息'));
      return;
    }
    this.clearIdleClose();
    try {
      switch (value.type) {
        case 'prepare':
          this.prepare(value);
          break;
        case 'start':
          this.startTransfer(value);
          break;
        case 'input-chunk':
          this.receiveChunk(value);
          break;
        case 'input-complete':
          this.completeTransfer(value);
          break;
        case 'cancel':
          this.cancel(value.jobId, value.reason);
          break;
      }
    } catch (error) {
      this.failJobId(value.jobId, error);
    }
  }

  private prepare(message: Extract<LocalPipelineClientMessage, { type: 'prepare' }>): void {
    if (this.jobs.has(message.jobId)) {
      throw createProtocolError(`任务 ID 已存在: ${message.jobId}`);
    }
    if (this.admission.concurrency === 1 && (this.jobs.size > 0 || this.activeJobs.size > 0)) {
      const error = new Error('流水线宿主正在处理另一张图片') as Error & {
        code: 'RUNTIME_BUSY';
      };
      error.name = 'ImagePipelineAdmissionError';
      error.code = 'RUNTIME_BUSY';
      throw error;
    }
    this.jobs.set(message.jobId, {
      id: message.jobId,
      diagnosticRunId: message.diagnosticRunId,
      deliveryPort: this.port,
      abortController: new AbortController(),
      state: 'prepared',
    });
    safelyPost(this.port, { type: 'ready', jobId: message.jobId });
  }

  private startTransfer(message: Extract<LocalPipelineClientMessage, { type: 'start' }>): void {
    const job = this.requireJob(message.jobId, 'prepared');
    job.fileMeta = message.file;
    job.config = message.config;
    job.input = new Base64ChunkAssembler(message.input);
    job.state = 'receiving';
  }

  private receiveChunk(message: Extract<LocalPipelineClientMessage, { type: 'input-chunk' }>): void {
    const job = this.requireJob(message.jobId, 'receiving');
    job.input?.add(message.index, message.data);
  }

  private completeTransfer(message: Extract<LocalPipelineClientMessage, { type: 'input-complete' }>): void {
    const job = this.requireJob(message.jobId, 'receiving');
    if (!job.input || !job.fileMeta || !job.config) {
      throw createProtocolError('输入传输尚未初始化');
    }
    const base64 = job.input.complete();
    const blob = base64ToBlob(base64, job.fileMeta.type);
    if (blob.size !== job.fileMeta.size) {
      throw createProtocolError(`输入图片大小不符: 期望 ${job.fileMeta.size}, 实际 ${blob.size}`);
    }
    job.file = new File([blob], job.fileMeta.name, {
      type: job.fileMeta.type,
      lastModified: job.fileMeta.lastModified,
    });
    job.input = undefined;
    job.state = 'queued';
    this.queue.push(job);
    this.postQueuePositions();
    void this.pump();
  }

  private cancel(
    jobId: string,
    reason?: PipelineCancellationReason | string,
  ): void {
    const job = this.jobs.get(jobId);
    if (!job || job.state === 'finished') return;
    const cancellationReason: PipelineCancellationReason = (
      reason
      && typeof reason === 'object'
    ) ? reason : {
      code: typeof reason === 'string' ? 'user-requested' : 'unknown',
      messageKey: typeof reason === 'string'
        ? 'pipeline.cancelled.userRequested'
        : 'pipeline.cancelled.unknown',
      diagnosticSummary: reason || '本地流水线任务已取消',
    };
    const cancellation = new ImagePipelineCancelledError(cancellationReason);
    job.cancellationReason = cancellationReason;
    job.abortController.abort(cancellation);
    if (this.activeJobs.has(job.id)) {
      return;
    }
    const queueIndex = this.queue.indexOf(job);
    if (queueIndex >= 0) this.queue.splice(queueIndex, 1);
    this.failJob(job, cancellation);
    this.postQueuePositions();
    this.scheduleIdleClose();
    void this.pump();
  }

  private requireJob(jobId: string, state: PipelineJob['state']): PipelineJob {
    const job = this.jobs.get(jobId);
    if (!job) throw createProtocolError(`未知任务: ${jobId}`);
    if (job.state !== state) {
      throw createProtocolError(`任务 ${jobId} 状态错误: 期望 ${state}, 实际 ${job.state}`);
    }
    return job;
  }

  private pump(): Promise<void> {
    if (this.disposed || !this.port) return Promise.resolve();
    this.pumpRequested = true;
    if (this.pumpPromise) return this.pumpPromise;
    this.pumpPromise = this.admitAvailable().finally(() => {
      this.pumpPromise = null;
      if (this.pumpRequested && !this.disposed && this.port) void this.pump();
      else this.scheduleIdleClose();
    });
    return this.pumpPromise;
  }

  private async admitAvailable(): Promise<void> {
    this.pumpRequested = false;
    if (this.idleReleasePromise) await this.idleReleasePromise.catch(() => undefined);
    while (!this.disposed && this.port && this.activeJobs.size < this.admission.concurrency && this.queue.length) {
      const job = this.queue[0]!;
      if (job.state !== 'queued' || this.jobs.get(job.id) !== job || job.abortController.signal.aborted) {
        this.queue.shift(); continue;
      }
      if (job.residentBytes === undefined) {
        this.dimensionReadJobId = job.id;
        this.postJobMessage(job, { type: 'progress', jobId: job.id, progress: { stage: 'queued', operation: 'inspect-dimensions', detail: '正在读取图片尺寸以安排内存' } });
        try {
          if (!job.file) throw createProtocolError('图片尺寸探测缺少原图');
          const dimensions = await this.readImageDimensions(job.file, job.abortController.signal);
          if (job.abortController.signal.aborted || this.jobs.get(job.id) !== job || this.disposed) continue;
          job.dimensions = dimensions;
          job.residentBytes = estimateImageResidentBytes(dimensions, job.file.size);
        } catch (error) {
          if (this.jobs.get(job.id) === job) this.failJob(job, job.abortController.signal.aborted ? job.abortController.signal.reason : error);
          continue;
        } finally { this.dimensionReadJobId = null; }
      }
      if (!this.admission.canAdmit(job.residentBytes)) {
        this.postJobMessage(job, { type: 'progress', jobId: job.id, progress: { stage: 'queued', operation: 'wait-memory', detail: '等待其他图片释放内存后继续' } });
        break;
      }
      this.queue.shift();
      this.admission.reserve(job.id, job.residentBytes);
      this.activeJobs.set(job.id, job);
      this.sharedModelsReleased = false;
      job.state = 'active';
      this.postQueuePositions();
      const execution = this.runAdmittedJob(job);
      this.executions.add(execution);
      void execution.finally(() => this.executions.delete(execution)).catch(() => undefined);
    }
  }

  private async runAdmittedJob(job: PipelineJob): Promise<void> {
    let terminalMessage: PipelineTerminalMessage;
    try {
      terminalMessage = await this.execute(job);
    } catch (error) {
      terminalMessage = this.finishJob(job, error);
    } finally {
      try { await job.imageRuntime?.dispose(); } catch { /* The job view never owns shared models. */ }
      job.imageRuntime = undefined;
      this.activeJobs.delete(job.id);
      this.admission.release(job.id);
      job.input = undefined; job.file = undefined;
    }
    this.postQueuePositions();
    if (job.deliveryPort === this.port && !this.disposed) {
      if (!this.postJobMessage(job, terminalMessage) && this.port) this.handleDisconnect(this.port);
    }
    void this.pump();
    this.scheduleIdleClose();
  }

  private postJobMessage(job: PipelineJob, message: LocalPipelineHostMessage): boolean {
    return !this.disposed && job.deliveryPort === this.port && safelyPost(job.deliveryPort, message);
  }

  private async execute(job: PipelineJob): Promise<PipelineTerminalMessage> {
    if (!job.file || !job.config) {
      return this.finishJob(job, createProtocolError('任务缺少图片或流水线配置'));
    }

    const aggregates = new Map<string, RuntimeAggregate>();
    const imageRuntime = createImagePipeline({
      platform: this.platform,
      modelRuntime: this.createJobModelRuntime(job, aggregates),
      detectionFallbackStrategy: { kind: 'heuristic-only' },
      fontSource: this.fontSource,
      observer: this.diagnostics,
    });
    job.imageRuntime = imageRuntime;
    const startedAt = performance.now();
    this.diagnostics.emit({
      runId: job.diagnosticRunId,
      level: 'info',
      category: 'pipeline.stage',
      source: { context: 'pipeline-host', module: 'pipelineHost.ts' },
      message: '本地流水线宿主开始执行',
      data: {
        jobId: job.id,
        queueDepth: this.queue.length,
        admission: this.getAdmissionSnapshot(),
        dimensions: job.dimensions,
        estimatedResidentBytes: job.residentBytes,
        file: {
          name: job.file.name,
          type: job.file.type,
          size: job.file.size,
        },
      },
    });

    let stopProgress = (): void => undefined;
    let stopCancellation = (): void => undefined;
    try {
      const task = imageRuntime.run({
        source: job.file,
        config: job.config,
        workingCopy: { strategy: 'source-native' },
      }, {
        textTranslator: this.textTranslatorFactory(),
      });
      stopProgress = task.progress((progress) => {
        if (job.abortController.signal.aborted || job.state !== 'active') return;
        this.postJobMessage(job, {
          type: 'progress',
          jobId: job.id,
          progress: {
            ...progress,
            detail: progress.detail ?? progress.operation,
          },
        });
      });
      const cancel = (): void => task.cancel(
        job.cancellationReason ?? {
          code: 'unknown',
          messageKey: 'pipeline.cancelled.unknown',
          diagnosticSummary: job.abortController.signal.reason instanceof Error
            ? job.abortController.signal.reason.message
            : String(job.abortController.signal.reason ?? ''),
        },
      );
      job.abortController.signal.addEventListener('abort', cancel, { once: true });
      stopCancellation = () => {
        job.abortController.signal.removeEventListener('abort', cancel);
      };
      if (job.abortController.signal.aborted) cancel();

      const throwIfJobCancelled = (): void => {
        if (!job.abortController.signal.aborted) return;
        throw new ImagePipelineCancelledError(
          job.cancellationReason ?? {
            code: 'unknown',
            messageKey: 'pipeline.cancelled.unknown',
            diagnosticSummary: job.abortController.signal.reason instanceof Error
              ? job.abortController.signal.reason.message
              : String(job.abortController.signal.reason ?? ''),
          },
        );
      };
      const pipelineResult = await task.result;
      throwIfJobCancelled();
      const summary = pipelineResult.diagnostics?.summary as ReturnType<
        typeof summarizePipelineArtifacts
      >;
      const resultBlob = pipelineResult.image;
      const debugBlob = pipelineResult.debug;
      const resultBase64 = await blobToBase64(resultBlob);
      throwIfJobCancelled();
      const resultChunks = splitBase64Chunks(resultBase64);
      const debugBase64 = debugBlob ? await blobToBase64(debugBlob) : undefined;
      throwIfJobCancelled();
      const debugChunks = debugBase64 === undefined ? undefined : splitBase64Chunks(debugBase64);

      const deliveryPort = job.deliveryPort;
      let delivered = this.postJobMessage(job, {
        type: 'result-meta',
        jobId: job.id,
        status: pipelineResult.status,
        result: toArtifactMeta(resultBlob.type || 'image/png', resultChunks, resultBase64.length),
        debug: debugBlob && debugBase64 !== undefined && debugChunks
          ? toArtifactMeta(debugBlob.type || 'image/png', debugChunks, debugBase64.length)
          : undefined,
        summary,
        record: pipelineResult.record,
      });
      throwIfJobCancelled();
      delivered = delivered && this.postArtifactChunks(job, 'result', resultChunks);
      throwIfJobCancelled();
      delivered = delivered
        && (!debugChunks || this.postArtifactChunks(job, 'debug', debugChunks));
      throwIfJobCancelled();
      if (!delivered) {
        if (deliveryPort) this.handleDisconnect(deliveryPort);
        throw createProtocolError('流水线宿主结果传输失败');
      }
      job.state = 'finished';
      this.jobs.delete(job.id);

      this.diagnostics.emit({
        runId: job.diagnosticRunId,
        level: 'info',
        category: 'pipeline.stage',
        source: { context: 'pipeline-host', module: 'pipelineHost.ts' },
        message: '本地流水线宿主执行完成',
        data: {
          jobId: job.id,
          durationMs: performance.now() - startedAt,
          resultBytes: resultBlob.size,
          debugBytes: debugBlob?.size,
          runtimeInference: [...aggregates.values()],
          runtimeInferenceScope: 'job-issued-rpc-including-shared-queue-wait',
        },
      });
      return { type: 'complete', jobId: job.id };
    } catch (error) {
      const finalError = job.terminalError ?? (job.abortController.signal.aborted && !isAbortError(error)
        ? job.abortController.signal.reason ?? createCancelledError()
        : error);
      const terminalMessage = this.finishJob(job, finalError);
      this.diagnostics.emit({
        runId: job.diagnosticRunId,
        level: 'error',
        category: 'error',
        source: { context: 'pipeline-host', module: 'pipelineHost.ts' },
        message: `本地流水线宿主失败：${finalError instanceof Error ? finalError.message : String(finalError)}`,
        data: {
          jobId: job.id,
          durationMs: performance.now() - startedAt,
          runtimeInference: [...aggregates.values()],
          runtimeInferenceScope: 'job-issued-rpc-including-shared-queue-wait',
        },
        error: serializePipelineError(finalError, isAbortError(finalError) ? 'TASK_CANCELLED' : 'PIPELINE_STAGE_FAILED'),
      });
      return terminalMessage;
    } finally {
      stopCancellation();
      stopProgress();
      await imageRuntime.whenIdle();
    }
  }

  private aggregateWorkerCall(aggregates: Map<string, RuntimeAggregate>, call: PerfTraceWorkerCall): void {
    if (call.kind !== 'runInference' && call.kind !== 'runDetectWithGpuPreprocess') return;
    const model = call.model ?? 'unknown';
    const current = aggregates.get(model) ?? {
      model,
      provider: call.provider,
      calls: 0,
      totalDurationMs: 0,
      maxDurationMs: 0,
      inputBytes: 0,
      outputBytes: 0,
      failures: 0,
    };
    current.provider = call.provider ?? current.provider;
    current.calls += 1;
    current.totalDurationMs += call.durationMs;
    current.maxDurationMs = Math.max(current.maxDurationMs, call.durationMs);
    current.inputBytes += call.inputBytes ?? 0;
    current.outputBytes += call.outputBytes ?? 0;
    if (call.error) current.failures += 1;
    aggregates.set(model, current);
  }

  private createJobModelRuntime(job: PipelineJob, aggregates: Map<string, RuntimeAggregate>): ModelRuntime {
    const sessions = new Map<string, { model: string; provider: string }>();
    const check = (): void => {
      if (this.disposed || job.abortController.signal.aborted || job.state !== 'active') {
        throw job.abortController.signal.reason ?? createCancelledError('图片任务已结束');
      }
    };
    const ownedCall = <T>(operation: () => Promise<T>): Promise<T> => {
      check();
      const promise = Promise.resolve().then(() => { check(); return operation(); });
      this.modelOperations.add(promise);
      void promise.finally(() => {
        this.modelOperations.delete(promise);
        if (!this.activeJobs.size && !this.jobs.size) this.scheduleIdleClose();
      }).catch(() => undefined);
      return promise;
    };
    const trackInference = async <T extends { outputs: Record<string, { data: { byteLength: number } }>; error?: string }>(
      kind: string, sessionId: string, inputBytes: number, operation: () => Promise<T>,
    ): Promise<T> => {
      const startedAt = performance.now();
      const session = sessions.get(sessionId);
      let outputBytes = 0, error: string | undefined;
      try {
        const result = await ownedCall(operation);
        outputBytes = Object.values(result.outputs).reduce((sum, tensor) => sum + tensor.data.byteLength, 0);
        error = result.error;
        return result;
      } catch (cause) {
        error = cause instanceof Error ? cause.message : String(cause);
        throw cause;
      } finally {
        this.aggregateWorkerCall(aggregates, { kind, model: session?.model, provider: session?.provider,
          inputBytes, outputBytes, startedAt, durationMs: performance.now() - startedAt, error });
      }
    };
    return Object.freeze({
      readModel: name => ownedCall(() => this.modelRuntime.readModel(name)),
      getSession: async (name, preferred, options) => {
        const handle = await ownedCall(() => this.modelRuntime.getSession(name, preferred, options));
        sessions.set(handle.sessionId, { model: name, provider: handle.provider });
        check();
        return handle;
      },
      run: (sessionId, feeds) => trackInference('runInference', sessionId,
        Object.values(feeds).reduce((sum, tensor) => sum + tensor.data.byteLength, 0), () => this.modelRuntime.run(sessionId, feeds)),
      runImage: (sessionId, image) => trackInference('runDetectWithGpuPreprocess', sessionId, image.width * image.height * 4,
        () => this.modelRuntime.runImage(sessionId, image)),
      readTextResource: url => ownedCall(() => this.modelRuntime.readTextResource(url)),
      // Host ownership is explicit: finishing/cancelling one page cannot reclaim a
      // Session another page is using or creating in the shared registry.
      releaseSession: async () => undefined,
      dispose: async () => undefined,
    } satisfies ModelRuntime);
  }

  private recordRuntimeEvent(event: PerfTraceRuntimeEvent): void {
    this.diagnostics.emit({
      level: event.error === undefined ? 'info' : 'error',
      category: 'model.runtime',
      source: { context: 'pipeline-host', module: 'onnxWorkerBridge.ts' },
      message: event.message,
      data: {
        kind: event.kind,
        scope: 'shared-model-runtime-broadcast',
        hostInstanceId: this.hostInstanceId,
        activeJobCount: this.activeJobs.size,
        model: event.model,
        provider: event.provider,
        ...event.data,
      },
      error: event.error === undefined ? undefined : serializePipelineError(event.error, 'WORKER_BOOTSTRAP_FAILED'),
    });
  }

  private postArtifactChunks(job: PipelineJob, artifact: 'result' | 'debug', chunks: string[]): boolean {
    return chunks.every((data, index) =>
      this.postJobMessage(job, {
        type: 'result-chunk',
        jobId: job.id,
        artifact,
        index,
        data,
      }));
  }

  private postQueuePositions(): void {
    for (const job of this.activeJobs.values()) if (!job.abortController.signal.aborted) this.postJobMessage(job, { type: 'queued', jobId: job.id, position: 0 });
    this.queue.forEach((job, index) => {
      this.postJobMessage(job, {
        type: 'queued',
        jobId: job.id,
        position: index + this.activeJobs.size,
      });
    });
  }

  private failJobId(jobId: string, error: unknown): void {
    const job = this.jobs.get(jobId);
    if (job) {
      if (this.activeJobs.has(job.id)) {
        job.terminalError = error;
        job.abortController.abort(error);
        return;
      }
      job.abortController.abort(error);
      this.failJob(job, error);
      return;
    }
    safelyPost(this.port, {
      type: 'error',
      jobId,
      error: serializePipelineError(error, 'TRANSFER_PROTOCOL_ERROR'),
    });
  }

  private failJob(job: PipelineJob, error: unknown): void {
    const terminalMessage = this.finishJob(job, error);
    if (job.deliveryPort === this.port && !this.disposed && !this.postJobMessage(job, terminalMessage) && this.port) {
      this.handleDisconnect(this.port);
    }
  }

  private finishJob(job: PipelineJob, error: unknown): PipelineTerminalMessage {
    job.state = 'finished';
    this.jobs.delete(job.id);
    const queueIndex = this.queue.indexOf(job);
    if (queueIndex >= 0) this.queue.splice(queueIndex, 1);
    return {
      type: 'error',
      jobId: job.id,
      error: serializePipelineError(error, isAbortError(error) ? 'TASK_CANCELLED' : 'PIPELINE_STAGE_FAILED'),
    };
  }

  private handleDisconnect(port: ExtensionPort): void {
    if (this.port !== port) return;
    this.port = null;
    const cancellation = createCancelledError('流水线宿主连接已断开');
    for (const job of this.jobs.values()) {
      job.cancellationReason = {
        code: 'transport-disconnected',
        messageKey: 'pipeline.cancelled.transportDisconnected',
        diagnosticSummary: cancellation.message,
      };
      job.abortController.abort(cancellation);
      if (!this.activeJobs.has(job.id)) { job.state = 'finished'; this.jobs.delete(job.id); }
    }
    this.queue.length = 0;
    if (!this.disposed && this.transport.reconnectOnDisconnect) {
      this.reconnectTimer = setTimeout(() => this.connect(), 250);
    }
  }

  private clearIdleClose(): void {
    this.idleGeneration += 1;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  private scheduleIdleClose(): void {
    this.clearIdleClose();
    if (this.disposed || this.activeJobs.size || this.queue.length || this.jobs.size || this.dimensionReadJobId || this.pumpPromise || this.modelOperations.size) return;
    const generation = this.idleGeneration;
    this.idleTimer = setTimeout(() => {
      void this.releaseIdleResources(generation);
    }, this.idleTimeoutMs);
  }

  private async releaseIdleResources(generation: number): Promise<void> {
    if (generation !== this.idleGeneration || this.activeJobs.size || this.queue.length || this.jobs.size || this.dimensionReadJobId || this.pumpPromise || this.modelOperations.size) return;
    const releasePromise = (async () => {
      await Promise.allSettled([...this.modelOperations]);
      if (!this.sharedModelsReleased) { await this.modelRuntime.dispose(); this.sharedModelsReleased = true; }
    })();
    this.idleReleasePromise = releasePromise;
    try {
      await releasePromise;
      void this.diagnostics.emitAsync({
        level: 'info',
        category: 'model.runtime',
        source: { context: 'pipeline-host', module: 'pipelineHost.ts' },
        message: '流水线宿主空闲 TTL 到期，已释放模型 Session 与 Worker',
        data: {
          lifecycleEvent: 'idle-dispose-complete',
          hostInstanceId: this.hostInstanceId,
          idleTimeoutMs: this.idleTimeoutMs,
          runtimeInferenceScope: 'shared-model-runtime-broadcast',
          sharedRuntimeInference: [...this.sharedRuntimeAggregates.values()],
        },
      }).catch(() => false);
    } catch (error) {
      this.diagnostics.emit({
        level: 'warn',
        category: 'model.runtime',
        source: { context: 'pipeline-host', module: 'pipelineHost.ts' },
        message: '流水线宿主空闲资源释放失败',
        error: serializePipelineError(error),
      });
    } finally {
      if (this.idleReleasePromise === releasePromise) {
        this.idleReleasePromise = null;
      }
    }
    if (generation === this.idleGeneration && !this.activeJobs.size && !this.queue.length && this.jobs.size === 0 && !this.dimensionReadJobId) {
      this.emitLifecycleEvent('idle-close-requested', '流水线宿主请求关闭空闲宿主');
      safelyPost(this.port, {
        type: 'idle-close',
        hostInstanceId: this.hostInstanceId,
      });
    }
  }
}
