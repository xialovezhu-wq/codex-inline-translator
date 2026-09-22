import type { PipelineProgress } from '@shinobu/image-pipeline';
import { base64ToBlob, blobToBase64, type LocalPipelineResult } from '@shinobu/image-pipeline/protocol';
import type { ExtensionExecutionSnapshot } from '../../shared/extensionControl';
import type { RunLocalPipeline } from '../../shared/localPipelineClient';
import { boundedExecutionStage } from '../../content/core/translation/boundedExecutionStage';
import type { AcquireImageSource, SharedImageSourceLease } from './sharedImageSource';
import { createTranslatedImageCache, translatedImageCacheKey } from '../../content/core/translation/translatedImageCache';

export type ClaimedImageJob = {
  id: string;
  leaseId: string;
  imageUrl: string;
  pageUrl: string;
  referrerPolicy?: ReferrerPolicy;
};
export type ImageJobPreview = { sequence: number; image: string; contentType: 'image/png'; translated: number; total: number };
export type ImageJobGeneration = { jobId: string; imageUrl: string; generation: string };
export type CompletedImageJob = { id: string; imageUrl: string; [key: string]: unknown };
type Request = (path: string, body?: unknown, signal?: AbortSignal) => Promise<unknown>;
export type BackgroundImageWorkerDependencies = {
  request: Request;
  prepareExecution(): Promise<ExtensionExecutionSnapshot>;
  download?(job: ClaimedImageJob, signal: AbortSignal): Promise<{ base64: string; contentType: string }>;
  acquire?: AcquireImageSource;
  onStarted?: (event: ImageJobGeneration) => void | Promise<void>;
  onPreview?: (event: ImageJobGeneration & { preview: ImageJobPreview }) => void | Promise<void>;
  onCompleted?: (job: CompletedImageJob) => void | Promise<void>;
  onInvalidated?: (event: ImageJobGeneration) => void | Promise<void>;
  runPipeline: RunLocalPipeline;
  keepAlive(): () => void;
  workerId?: string;
  retryDelayMs?: number;
  pausedPollMs?: number;
};

function notify<T>(callback: ((event: T) => void | Promise<void>) | undefined, event: T): void {
  try { void Promise.resolve(callback?.(event)).catch(() => undefined); } catch { /* Observers must not affect image execution. */ }
}

class LeaseLost extends Error {}
class RetryableJobError extends Error { readonly retryable = true; }
function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
function assertActive(signal: AbortSignal): void {
  if (signal.aborted) throw signal.reason ?? new DOMException('已取消', 'AbortError');
}
function errorText(error: unknown): string {
  const stages: Record<string, string> = {
    load: '读取原图', preload: '准备识别模型', detect: '检测文字', ocr: '识别文字',
    translate: '翻译', inpaint: '清除原文', typeset: '生成译图', parallel: '翻译与清字',
    mask_refine: '细化清字范围', bubble: '检测气泡', preload_bubble: '准备气泡检测',
    merge: '整理文字', order: '整理阅读顺序', finalize: '汇总译图', 'runtime-prepare': '准备本地处理',
  };
  let stage = '';
  let code = '';
  const seen = new Set<object>();
  const readable = (value: unknown): string | undefined => {
    if (typeof value !== 'string') return undefined;
    const text = value.trim().replace(/^(?:pipeline|translation)\.[\w.-]+\s*[:：]\s*/, '');
    if (!text || /^[a-z][\w-]*(?:\.[\w-]+)+$/.test(text)
      || /^(?:\[object Object\]|\[TRUNCATED_DEPTH\]|\[CIRCULAR_CAUSE\]|undefined|null|unknown(?: error)?|未知错误)$/i.test(text)) return undefined;
    return text;
  };
  const rootMessage = (value: unknown, depth = 0): string | undefined => {
    if (depth > 8) return undefined;
    if (typeof value === 'string') return readable(value);
    if (!record(value) || seen.has(value)) return undefined;
    seen.add(value);
    if (typeof value.stage === 'string' && (!stage || stages[value.stage])) stage = value.stage;
    if (typeof value.code === 'string' && value.code) code = value.code;
    // Remote errors duplicate the serialized envelope; prefer the deepest available cause.
    const nested = rootMessage(value.cause, depth + 1) ?? rootMessage(value.serialized, depth + 1);
    if (nested) return nested;
    if (record(value.diagnostics)) {
      const diagnostic = rootMessage(value.diagnostics.cause, depth + 1)
        ?? readable(value.diagnostics.message) ?? readable(value.diagnostics.error);
      if (diagnostic) return diagnostic;
    }
    return readable(value.message);
  };
  const message = rootMessage(error);
  const label = stages[stage] ?? '图片处理';
  const suffix = code ? `（${code}）` : '';
  return (message
    ? `${stage ? `${label}失败：` : ''}${message}${suffix}`
    : `${label}失败${suffix}，未返回具体原因`).slice(0, 1000);
}
function jobFromReply(value: unknown): ClaimedImageJob | null {
  if (!record(value) || typeof value.id !== 'string' || typeof value.leaseId !== 'string'
    || typeof value.imageUrl !== 'string' || typeof value.pageUrl !== 'string') return null;
  return value as ClaimedImageJob;
}
function stageLabel(progress: PipelineProgress): string {
  if (progress.stage === 'queued') return progress.detail || '正在排队';
  const labels: Record<string, string> = { load: '正在读取原图', preload: '正在准备图片识别', detect: '正在检测文字', ocr: '正在识别文字', translate: '正在翻译', inpaint: '正在清除原文', typeset: '正在生成译图', done: '正在保存译图', 'runtime-prepare': '正在准备本地处理', finalize: '正在汇总译图', mask_refine: '正在细化清字范围', preload_bubble: '正在准备气泡检测', bubble: '正在识别气泡', merge: '正在整理文字', order: '正在整理阅读顺序', parallel: '正在翻译并清字' };
  return labels[progress.stage] || progress.detail || progress.operation;
}

/** A Node lease and an extension-owned Port own this work; no page or tab is retained. */
export class BackgroundImageWorker {
  private running: Promise<void> | null = null;
  private wakeRequested = false;
  private stopped = false;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private active: AbortController | null = null;
  private wakeWait: (() => void) | null = null;
  private readonly workerId: string;

  constructor(private readonly dependencies: BackgroundImageWorkerDependencies) {
    this.workerId = dependencies.workerId ?? `manga-background-${crypto.randomUUID()}`;
  }

  kick(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    this.wakeRequested = true;
    this.wakeWait?.();
    clearTimeout(this.retryTimer);
    if (!this.running) {
      this.running = this.drain().catch(() => this.scheduleRetry()).finally(() => {
        this.running = null;
        if (this.wakeRequested && !this.stopped) void this.kick();
      });
    }
    return this.running;
  }

  pause(): void {
    this.wakeRequested = false;
    this.wakeWait?.();
    clearTimeout(this.retryTimer);
    this.active?.abort(new LeaseLost('翻译总开关已关闭'));
  }

  stop(): void {
    this.stopped = true;
    this.wakeRequested = false;
    this.wakeWait?.();
    clearTimeout(this.retryTimer);
    this.active?.abort(new RetryableJobError('后台图片执行已停止'));
  }

  private scheduleRetry(): void {
    if (this.stopped) return;
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => void this.kick(), this.dependencies.retryDelayMs ?? 5000);
  }

  private request(path: string, body?: unknown, signal = new AbortController().signal, timeout = 10_000): Promise<unknown> {
    return boundedExecutionStage(child => this.dependencies.request(path, body, child), signal, timeout, '本机图片队列通信超时');
  }

  private waitForClaim(delay: number): Promise<void> {
    return new Promise(resolve => {
      const done = () => {
        clearTimeout(timer);
        if (this.wakeWait === done) this.wakeWait = null;
        resolve();
      };
      const timer = setTimeout(done, delay);
      this.wakeWait = done;
      if (this.stopped) done();
    });
  }

  private async hasUnfinishedJobs(): Promise<boolean> {
    const status = await this.request('image-jobs/status', { ids: [] });
    return record(status) && record(status.counts) && (Number(status.counts.queued) > 0 || Number(status.counts.running) > 0);
  }

  private async drain(): Promise<void> {
    this.wakeRequested = false;
    const releaseKeepAlive = this.dependencies.keepAlive();
    try {
      do {
        this.wakeRequested = false;
        while (!this.stopped) {
          const response = await this.request('image-jobs/claim', { workerId: this.workerId });
          if (!record(response)) throw new RetryableJobError('图片队列返回无效状态');
          const job = jobFromReply(response.job);
          if (response.enabled !== true || response.available !== true || !job) {
            if (!await this.hasUnfinishedJobs()) return;
            // Retain only metadata and the native lifetime port while paused/missing T9.
            await this.waitForClaim(this.dependencies.pausedPollMs ?? 3000);
            continue;
          }
          if (this.stopped) {
            await this.request('image-jobs/fail', { id: job.id, leaseId: job.leaseId, error: '后台图片执行已停止', retryable: true });
            return;
          }
          if (!await this.process(job)) return;
        }
      } while (this.wakeRequested && !this.stopped);
    } finally {
      releaseKeepAlive();
    }
  }

  private async acquireSource(job: ClaimedImageJob, signal: AbortSignal): Promise<SharedImageSourceLease> {
    if (this.dependencies.acquire) return this.dependencies.acquire(job, signal, 'heavy');
    if (!this.dependencies.download) throw new Error('后台未配置原图获取入口');
    const download = this.dependencies.download;
    const downloaded = await boundedExecutionStage(child => download(job, child), signal, 60_000, '获取原图超时');
    assertActive(signal);
    const original = base64ToBlob(downloaded.base64, downloaded.contentType);
    const file = new File([original], 'background-source', { type: original.type });
    const cacheKey = await translatedImageCacheKey(file, signal);
    return { file, cacheKey, release: () => undefined };
  }

  private async process(job: ClaimedImageJob): Promise<boolean> {
    const controller = new AbortController();
    this.active = controller;
    const signal = controller.signal;
    const generation: ImageJobGeneration = { jobId: job.id, imageUrl: job.imageUrl, generation: crypto.randomUUID() };
    let invalidated = false;
    let lastPreviewSequence = -1;
    let acquired: SharedImageSourceLease | null = null;
    const invalidate = () => {
      if (invalidated) return;
      invalidated = true;
      notify(this.dependencies.onInvalidated, generation);
    };
    signal.addEventListener('abort', invalidate, { once: true });
    let stage = '正在获取原图';
    let finished = false;
    let heartbeatInFlight: Promise<void> | null = null;
    const heartbeat = (): Promise<void> => {
      if (finished || signal.aborted) return Promise.resolve();
      if (heartbeatInFlight) return heartbeatInFlight;
      heartbeatInFlight = this.request('image-jobs/heartbeat', { id: job.id, leaseId: job.leaseId, stage }, signal)
        .then(reply => {
          if (!finished && (!record(reply) || reply.accepted !== true || reply.enabled !== true)) {
            controller.abort(new LeaseLost('图片任务租约已失效或翻译已关闭'));
          }
        }).catch(error => {
          if (!finished && !signal.aborted) controller.abort(new RetryableJobError(errorText(error)));
        }).finally(() => { heartbeatInFlight = null; });
      return heartbeatInFlight;
    };
    const heartbeatTimer = setInterval(() => void heartbeat(), 2000);
    const finish = async (outcome: 'translated' | 'no-text', cacheKey?: string): Promise<void> => {
      await heartbeat();
      assertActive(signal);
      finished = true;
      clearInterval(heartbeatTimer);
      const reply = await this.request('image-jobs/complete', { id: job.id, leaseId: job.leaseId, ...(cacheKey ? { cacheKey } : {}), outcome }, signal);
      if (!record(reply) || reply.accepted !== true) throw new LeaseLost('图片完成结果未获队列确认');
      assertActive(signal);
      const completed: CompletedImageJob = {
        ...(record(reply.job) ? reply.job : {}),
        id: job.id, imageUrl: job.imageUrl, pageUrl: job.pageUrl, state: 'completed', outcome,
        ...(cacheKey ? { cacheKey } : {}),
      };
      delete completed.leaseId;
      invalidate();
      notify(this.dependencies.onCompleted, completed);
    };
    try {
      await heartbeat();
      assertActive(signal);
      notify(this.dependencies.onStarted, generation);
      acquired = await this.acquireSource(job, signal);
      assertActive(signal);
      const { file, cacheKey } = acquired;
      stage = '正在读取已保存译图';
      const cache = createTranslatedImageCache((path, body, child) => this.request(path, body, child));
      const cached = await cache.get(cacheKey, signal);
      assertActive(signal);
      if (cached) {
        await finish('translated', cacheKey);
        return true;
      }
      stage = '正在准备图片处理';
      const preparation = await boundedExecutionStage(() => this.dependencies.prepareExecution(), signal, 15_000, '读取翻译设置超时');
      assertActive(signal);
      if (preparation.kind !== 'local-pipeline' || !preparation.pipelineConfig) throw new Error('后台图片配置不可用');
      let result: LocalPipelineResult | null = await this.dependencies.runPipeline(file, preparation.pipelineConfig, progress => {
        stage = stageLabel(progress);
        const preview = (progress as PipelineProgress & { preview?: ImageJobPreview }).preview;
        if (preview && !finished && !signal.aborted && preview.contentType === 'image/png'
          && typeof preview.image === 'string' && Number.isFinite(preview.sequence) && preview.sequence > lastPreviewSequence) {
          lastPreviewSequence = preview.sequence;
          notify(this.dependencies.onPreview, { ...generation, preview });
        }
      }, { signal });
      assertActive(signal);
      if (result.status === 'no-translatable-text') {
        result = null;
        await finish('no-text');
        return true;
      }
      stage = '正在保存译图到 T9';
      if (result.status !== 'completed' || !result.result.size) throw new Error('图片处理未产生完整译图');
      const image = await blobToBase64(result.result);
      assertActive(signal);
      const saved = await this.request('image-cache/put', { key: cacheKey, image, metadata: { record: result.record, summary: result.summary } }, signal, 20_000);
      result = null;
      assertActive(signal);
      if (!record(saved) || saved.saved !== true) throw new RetryableJobError('T9 未连接或译图未保存，任务等待重试');
      await finish('translated', cacheKey);
      return true;
    } catch (error) {
      finished = true;
      invalidate();
      clearInterval(heartbeatTimer);
      const reason = signal.aborted ? signal.reason : error;
      const leaseLost = reason instanceof LeaseLost;
      const retryable = !leaseLost && (!record(reason) || reason.retryable !== false);
      try {
        await this.request('image-jobs/fail', { id: job.id, leaseId: job.leaseId, error: errorText(reason), retryable });
      } catch { /* An unacknowledged lease expires in Node and is recoverable after restart. */ }
      if (retryable) this.scheduleRetry();
      return (leaseLost || !retryable) && !this.stopped;
    } finally {
      finished = true;
      invalidate();
      signal.removeEventListener('abort', invalidate);
      acquired?.release();
      clearInterval(heartbeatTimer);
      if (this.active === controller) this.active = null;
    }
  }
}
