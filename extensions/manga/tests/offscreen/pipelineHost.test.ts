import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExtensionPort } from '../../apps/extension/src/shared/extensionRuntime';
import type { PipelineArtifacts } from '../../packages/image-pipeline/src/types';
import type { PipelinePlatform } from '@shinobu/image-pipeline';
import type { ModelRuntime } from '@shinobu/model-runtime';
import {recordPerfRuntimeEvent,recordPerfWorkerCall} from '@shinobu/diagnostics';
import {estimateImageResidentBytes} from '../../apps/extension/src/offscreen/imageMemoryAdmission';

const mocks = vi.hoisted(() => ({
  runPipeline: vi.fn(),
  disposeAllModelSessions: vi.fn(async () => undefined),
  blobToBase64: vi.fn(async () => 'cmVzdWx0'),
}));

vi.mock('../../packages/image-pipeline/src/pipeline/orchestrator', () => ({
  runPipeline: mocks.runPipeline,
  PipelineStageError: class PipelineStageError extends Error {},
}));

vi.mock('../../packages/model-runtime/src/runtime/modelRegistry', () => ({
  disposeAllModelSessions: mocks.disposeAllModelSessions,
}));

vi.mock('../../packages/diagnostics/src/diagnosticLogClient', () => ({
  emitDiagnosticLog: vi.fn(),
  emitDiagnosticLogAsync: vi.fn(async () => true),
}));

vi.mock('../../packages/image-pipeline/src/protocol/blobCodec', () => ({
  base64ToBlob: (base64: string, contentType: string) => {
    const binary = atob(base64);
    return new Blob([Uint8Array.from(binary, (char) => char.charCodeAt(0))], { type: contentType });
  },
  blobToBase64: mocks.blobToBase64,
  canvasToPngBlob: vi.fn(async () => new Blob(['result'], { type: 'image/png' })),
}));

import {
  PipelineHost,
  type PipelineHostDependencies,
} from '../../apps/extension/src/offscreen/pipelineHost';
import { LOCAL_PIPELINE_HOST_PORT } from '../../packages/image-pipeline/src/protocol/index';

class FakePort implements ExtensionPort {
  readonly name = LOCAL_PIPELINE_HOST_PORT;
  readonly sent: unknown[] = [];
  readonly messageListeners: Array<(message: unknown, port: ExtensionPort) => void> = [];
  readonly disconnectListeners: Array<(port: ExtensionPort) => void> = [];
  disconnected = false;

  postMessage(message: unknown): void {
    this.sent.push(message);
  }

  disconnect(): void {
    if (this.disconnected) return;
    this.disconnected = true;
    for (const listener of this.disconnectListeners) listener(this);
  }

  onMessage = {
    addListener: (listener: (message: unknown, port: ExtensionPort) => void): void => {
      this.messageListeners.push(listener);
    },
    removeListener: (): void => undefined,
  };

  onDisconnect = {
    addListener: (listener: (port: ExtensionPort) => void): void => {
      this.disconnectListeners.push(listener);
    },
    removeListener: (): void => undefined,
  };

  emit(message: unknown): void {
    for (const listener of this.messageListeners) listener(message, this);
  }
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function artifacts(): PipelineArtifacts {
  return {
    original: { naturalWidth: 1, naturalHeight: 1 } as PipelineArtifacts['original'],
    detectedRegions: [],
    stageRegions: {
      detected: [],
      ocr: [],
      merged: [],
      ordered: [],
    },
    detectionCanvas: {} as PipelineArtifacts['detectionCanvas'],
    ocrCanvas: {} as PipelineArtifacts['ocrCanvas'],
    segmentationCanvas: null,
    cleanedCanvas: {} as PipelineArtifacts['cleanedCanvas'],
    resultCanvas: {} as PipelineArtifacts['resultCanvas'],
    debugOriginalCanvas: null,
    typesetDebugLog: null,
    translationDebug: null,
    ocrDebug: null,
    ocrPostFilterDebug: null,
    runtimeStages: [],
    stageTimings: [],
  };
}

function sendImageJob(port: FakePort, jobId: string): void {
  port.emit({ type: 'prepare', jobId });
  port.emit({
    type: 'start',
    jobId,
    file: { name: `${jobId}.png`, type: 'image/png', size: 1, lastModified: 1 },
    config: {
      sourceLang: 'ja',
      targetLang: 'zh-CN',
      translator: 'google_web',
      llmProvider: 'deepseek',
      llmAuthMode: 'api_key',
      llmBaseUrl: '',
      llmModel: '',
      typesetDebug: false,
      eraseDebug: false,
      collectDebugLog: false,
      ocrEngine: 'paddleocr_v6_medium',
      processMode: 'original',
    },
    input: { chunkCount: 1, totalChars: 4 },
  });
  port.emit({ type: 'input-chunk', jobId, index: 0, data: 'AQ==' });
  port.emit({ type: 'input-complete', jobId });
}

describe('PipelineHost admission and lifecycle', () => {
  let port: FakePort;
  let originalChrome: unknown;
  let hosts: PipelineHost[];

  beforeEach(() => {
    mocks.runPipeline.mockReset();
    mocks.disposeAllModelSessions.mockClear();
    mocks.blobToBase64.mockReset();
    mocks.blobToBase64.mockResolvedValue('cmVzdWx0');
    hosts = [];
    port = new FakePort();
    originalChrome = (globalThis as { chrome?: unknown }).chrome;
    (globalThis as { chrome?: unknown }).chrome = {
      runtime: {
        connect: () => port,
      },
    };
  });

  afterEach(async () => {
    await Promise.all(hosts.map((host) => host.dispose()));
    (globalThis as { chrome?: unknown }).chrome = originalChrome;
    port.disconnect();
  });

  function createHost(overrides: Partial<PipelineHostDependencies> = {}): PipelineHost {
    const modelRuntime: ModelRuntime = {
      readModel: vi.fn(),
      getSession: vi.fn(),
      run: vi.fn(),
      runImage: vi.fn(),
      readTextResource: vi.fn(),
      releaseSession: vi.fn(async () => undefined),
      dispose: mocks.disposeAllModelSessions,
    };
    const platform = {} as PipelinePlatform;
    const host = new PipelineHost(undefined, {
      modelRuntime,
      platform,
      hostInstanceId: 'pipeline-host-test',
      readImageDimensions: async () => ({ width: 1, height: 1 }),
      ...overrides,
    });
    hosts.push(host);
    return host;
  }

  function holdRuns() {
    const pending = new Map<string, { signal: AbortSignal; finish(): void; progress(event: unknown): void }>();
    mocks.runPipeline.mockImplementation((file: File, _config, progress, options: { signal: AbortSignal }) => new Promise<PipelineArtifacts>((resolve, reject) => {
      const id = file.name.replace(/\.png$/, '');
      const abort = () => reject(options.signal.reason);
      options.signal.addEventListener('abort', abort, { once: true });
      pending.set(id, {
        signal: options.signal,
        progress,
        finish() {
          options.signal.removeEventListener('abort', abort);
          const value = artifacts();
          const region = { id, sourceText: `neutral-${id}`, translatedText: `result-${id}`, box: { x: 0, y: 0, width: 1, height: 1 } };
          value.detectedRegions = [region]; value.stageRegions.ocr = [region]; value.stageRegions.ordered = [region];
          resolve(value);
        },
      });
    }));
    return pending;
  }

  it('keeps 30 independent pipelines resident, queues the 31st, and isolates cancellation, previews and results', async () => {
    const pending = holdRuns();
    const translatorFactory = vi.fn(() => ({ translateRegions: vi.fn() }));
    const host = createHost({ concurrency: 30, readImageDimensions: async () => ({ width: 900, height: 1200 }), textTranslatorFactory: translatorFactory });
    host.connect();
    for (let i = 0; i < 31; i++) sendImageJob(port, `parallel-${i}`);
    await vi.waitFor(() => expect(mocks.runPipeline).toHaveBeenCalledTimes(30));
    expect(host.getAdmissionSnapshot().activeJobIds).toHaveLength(30);
    expect(host.getAdmissionSnapshot().queuedJobIds).toEqual(['parallel-30']);
    expect(host.getAdmissionSnapshot().residentBytes).toBe(30 * estimateImageResidentBytes({ width: 900, height: 1200 }, 1));
    expect(translatorFactory).toHaveBeenCalledTimes(30);
    for (let i = 0; i < 30; i++) pending.get(`parallel-${i}`)!.progress({ stage: 'preview', operation: 'preview', preview: { sequence: 1, image: btoa(`page-${i}`), contentType: 'image/png', translated: 1, total: 2 } });
    for (let i = 0; i < 30; i++) expect(port.sent).toContainEqual(expect.objectContaining({ type: 'progress', jobId: `parallel-${i}`, progress: expect.objectContaining({ preview: expect.objectContaining({ image: btoa(`page-${i}`) }) }) }));
    port.emit({ type: 'cancel', jobId: 'parallel-0', reason: 'one page only' });
    await vi.waitFor(() => expect(mocks.runPipeline).toHaveBeenCalledTimes(31));
    expect(pending.get('parallel-0')!.signal.aborted).toBe(true);
    for (let i = 1; i < 31; i++) expect(pending.get(`parallel-${i}`)!.signal.aborted).toBe(false);
    const beforeLate = port.sent.length;
    pending.get('parallel-0')!.progress({ stage: 'preview', operation: 'preview', preview: { sequence: 2, image: 'late', contentType: 'image/png', translated: 2, total: 2 } });
    expect(port.sent).toHaveLength(beforeLate);
    for (let i = 1; i < 31; i++) pending.get(`parallel-${i}`)!.finish();
    await vi.waitFor(() => expect(host.getAdmissionSnapshot().activeJobIds).toHaveLength(0));
    for (let i = 1; i < 31; i++) expect(port.sent).toContainEqual(expect.objectContaining({ type: 'result-meta', jobId: `parallel-${i}`, record: expect.objectContaining({ translations: [expect.objectContaining({ id: `parallel-${i}` })] }) }));
    expect(port.sent).not.toContainEqual({ type: 'complete', jobId: 'parallel-0' });
    expect(host.getAdmissionSnapshot().residentBytes).toBe(0);
    expect(mocks.disposeAllModelSessions).not.toHaveBeenCalled();
  });

  it('obeys the resident budget and starts a waiting page only after prior cleanup releases its reservation', async () => {
    const pending = holdRuns(), perImage = estimateImageResidentBytes({ width: 1000, height: 1000 }, 1);
    const host = createHost({ concurrency: 30, residentByteBudget: perImage * 2, readImageDimensions: async () => ({ width: 1000, height: 1000 }) });
    host.connect();for (let i = 0; i < 3; i++) sendImageJob(port, `budget-${i}`);
    await vi.waitFor(() => expect(mocks.runPipeline).toHaveBeenCalledTimes(2));
    expect(host.getAdmissionSnapshot().queuedJobIds).toEqual(['budget-2']);expect(host.getAdmissionSnapshot().residentBytes).toBe(perImage * 2);
    expect(port.sent).toContainEqual(expect.objectContaining({ type: 'progress', jobId: 'budget-2', progress: expect.objectContaining({ operation: 'wait-memory' }) }));
    pending.get('budget-0')!.finish();await vi.waitFor(() => expect(mocks.runPipeline).toHaveBeenCalledTimes(3));
    expect(host.getAdmissionSnapshot().residentBytes).toBe(perImage * 2);
    pending.get('budget-1')!.finish();pending.get('budget-2')!.finish();
    await vi.waitFor(() => expect(host.getAdmissionSnapshot().activeJobIds).toHaveLength(0));
  });

  it('runs an oversized page alone and then releases the queue without deadlock', async () => {
    const pending = holdRuns();
    const host = createHost({ concurrency: 30, residentByteBudget: 10 * 1024 * 1024, readImageDimensions: async file => (file as File).name.startsWith('large') ? { width: 3000, height: 3000 } : { width: 10, height: 10 } });
    host.connect();sendImageJob(port, 'large');sendImageJob(port, 'small');
    await vi.waitFor(() => expect(mocks.runPipeline).toHaveBeenCalledOnce());expect(host.getAdmissionSnapshot().oversizedExclusive).toBe(true);
    pending.get('large')!.finish();await vi.waitFor(() => expect(mocks.runPipeline).toHaveBeenCalledTimes(2));
    expect(host.getAdmissionSnapshot().oversizedExclusive).toBe(false);pending.get('small')!.finish();
    await vi.waitFor(() => expect(host.getAdmissionSnapshot().activeJobIds).toHaveLength(0));
  });

  it('retains a cancelled page reservation until its underlying operation actually drains', async () => {
    const first = deferred<PipelineArtifacts>(), second = deferred<PipelineArtifacts>();
    mocks.runPipeline.mockImplementationOnce(() => first.promise).mockImplementationOnce(() => second.promise);
    const bytes = estimateImageResidentBytes({ width: 10, height: 10 }, 1);
    const host = createHost({ concurrency: 30, residentByteBudget: bytes, readImageDimensions: async () => ({ width: 10, height: 10 }) });
    host.connect();sendImageJob(port, 'drain-0');sendImageJob(port, 'drain-1');
    await vi.waitFor(() => expect(mocks.runPipeline).toHaveBeenCalledOnce());
    port.emit({ type: 'cancel', jobId: 'drain-0', reason: 'cancel while GPU drains' });
    await Promise.resolve();await Promise.resolve();
    expect(host.getAdmissionSnapshot().activeJobIds).toEqual(['drain-0']);
    expect(host.getAdmissionSnapshot().residentBytes).toBe(bytes);expect(mocks.runPipeline).toHaveBeenCalledOnce();
    first.resolve(artifacts());await vi.waitFor(() => expect(mocks.runPipeline).toHaveBeenCalledTimes(2));
    expect(host.getAdmissionSnapshot().activeJobIds).toEqual(['drain-1']);second.resolve(artifacts());
    await vi.waitFor(() => expect(host.getAdmissionSnapshot().residentBytes).toBe(0));
  });

  it('serializes dimension probes, discards a cancelled probe, and does not retain its decoded reservation', async () => {
    const pending = holdRuns(), first = deferred<{ width: number; height: number }>();let readers = 0, peakReaders = 0;
    const readImageDimensions = vi.fn(async (file: Blob) => {
      readers++;peakReaders = Math.max(peakReaders, readers);
      try { return (file as File).name === 'probe-0.png' ? await first.promise : { width: 10, height: 10 }; } finally { readers--; }
    });
    const host = createHost({ concurrency: 30, readImageDimensions });host.connect();sendImageJob(port, 'probe-0');sendImageJob(port, 'probe-1');
    await vi.waitFor(() => expect(readImageDimensions).toHaveBeenCalledOnce());expect(mocks.runPipeline).not.toHaveBeenCalled();
    port.emit({ type: 'cancel', jobId: 'probe-0', reason: 'cancel probe' });first.resolve({ width: 3000, height: 3000 });
    await vi.waitFor(() => expect(mocks.runPipeline).toHaveBeenCalledOnce());expect(peakReaders).toBe(1);
    expect(host.getAdmissionSnapshot().activeJobIds).toEqual(['probe-1']);pending.get('probe-1')!.finish();
    await vi.waitFor(() => expect(host.getAdmissionSnapshot().residentBytes).toBe(0));
  });

  it('does not dispose shared models while another page remains, and releases once when the host is wholly idle', async () => {
    const pending = holdRuns(),host = createHost({ concurrency: 30, idleTimeoutMs: 20 });host.connect();sendImageJob(port, 'idle-0');sendImageJob(port, 'idle-1');
    await vi.waitFor(() => expect(mocks.runPipeline).toHaveBeenCalledTimes(2));pending.get('idle-0')!.finish();
    await vi.waitFor(() => expect(port.sent).toContainEqual({ type: 'complete', jobId: 'idle-0' }));
    expect(mocks.disposeAllModelSessions).not.toHaveBeenCalled();pending.get('idle-1')!.finish();
    await vi.waitFor(() => expect(mocks.disposeAllModelSessions).toHaveBeenCalledOnce());
    expect(host.getAdmissionSnapshot().activeJobIds).toHaveLength(0);expect(host.getAdmissionSnapshot().residentBytes).toBe(0);
  });

  it('cancels every page on disconnect without letting old completions leak to a reconnected port', async () => {
    const pending = holdRuns(),host = createHost({ concurrency: 30 });host.connect();sendImageJob(port, 'disconnect-0');sendImageJob(port, 'disconnect-1');
    await vi.waitFor(() => expect(mocks.runPipeline).toHaveBeenCalledTimes(2));const old = port;old.disconnect();port = new FakePort();
    expect([...pending.values()].every(job => job.signal.aborted)).toBe(true);
    await vi.waitFor(() => expect(host.getAdmissionSnapshot().activeJobIds).toHaveLength(0));
    await vi.waitFor(() => expect(port.sent).toContainEqual({ type: 'host-ready', hostInstanceId: 'pipeline-host-test' }));
    expect(port.sent.some((message: any) => message.jobId?.startsWith('disconnect-'))).toBe(false);
  });

  it('attributes runtime calls through the job view and labels global broadcasts as shared', async () => {
    const calls: Array<{ message?: string; runId?: string; data?: Record<string, any> }> = [];
    const diagnostics = { emit: vi.fn(event => { calls.push(event); }), emitAsync: vi.fn(async () => true) };
    const base = { readModel: vi.fn(), getSession: vi.fn(async () => ({ sessionId: 'shared', provider: 'webgpu', inputNames: [], outputNames: [] })),
      run: vi.fn(async () => ({ outputs: { output: { data: new Float32Array([1]), dims: [1], type: 'float32' } } })), runImage: vi.fn(), readTextResource: vi.fn(), releaseSession: vi.fn(async () => undefined), dispose: mocks.disposeAllModelSessions } as unknown as ModelRuntime;
    const gates = new Map<string, ReturnType<typeof deferred<PipelineArtifacts>>>();
    mocks.runPipeline.mockImplementation(async (file: File, _config, _progress, { modelRuntime }: { modelRuntime: ModelRuntime }) => {
      const session = await modelRuntime.getSession('detector');
      await modelRuntime.run(session.sessionId, { image: { data: new Float32Array([1]), dims: [1], type: 'float32' } });
      await modelRuntime.releaseSession('detector');await modelRuntime.dispose();
      const gate = deferred<PipelineArtifacts>();gates.set(file.name, gate);return gate.promise;
    });
    const host = createHost({ concurrency: 30, modelRuntime: base, diagnostics });host.connect();sendImageJob(port, 'stats-0');sendImageJob(port, 'stats-1');
    await vi.waitFor(() => expect(gates.size).toBe(2));
    recordPerfWorkerCall({ kind: 'runInference', model: 'unrelated-broadcast', startedAt: 0, durationMs: 10 });
    recordPerfRuntimeEvent({ kind: 'session-cache-hit', model: 'detector', message: 'shared trace event' });
    for (const gate of gates.values()) gate.resolve(artifacts());
    await vi.waitFor(() => expect(host.getAdmissionSnapshot().activeJobIds).toHaveLength(0));
    const completed = calls.filter(event => event.message === '本地流水线宿主执行完成');expect(completed).toHaveLength(2);
    for (const event of completed) expect(event.data?.runtimeInference).toEqual([expect.objectContaining({ model: 'detector', calls: 1 })]);
    const shared = calls.find(event => event.message === 'shared trace event');expect(shared?.runId).toBeUndefined();expect(shared?.data?.scope).toBe('shared-model-runtime-broadcast');
    expect(base.releaseSession).not.toHaveBeenCalled();expect(base.dispose).not.toHaveBeenCalled();
  });

  it('rejects unexpected overlap instead of maintaining a second queue', async () => {
    const first = deferred<PipelineArtifacts>();
    mocks.runPipeline.mockImplementationOnce(() => first.promise);
    const host = createHost();
    host.connect();

    sendImageJob(port, 'job-1');
    sendImageJob(port, 'job-2');

    await vi.waitFor(() => expect(mocks.runPipeline).toHaveBeenCalledTimes(1));
    expect(port.sent).toContainEqual(expect.objectContaining({
      type: 'error',
      jobId: 'job-2',
      error: expect.objectContaining({ code: 'RUNTIME_BUSY' }),
    }));

    first.resolve(artifacts());

    await vi.waitFor(() => {
      expect(port.sent).toContainEqual({ type: 'complete', jobId: 'job-1' });
    });
    expect(mocks.runPipeline).toHaveBeenCalledTimes(1);
    expect(port.sent).toContainEqual(expect.objectContaining({
      type: 'result-meta',
      jobId: 'job-1',
      status: 'no-translatable-text',
      record: expect.objectContaining({
        schemaVersion: 2,
        workingCopy: expect.objectContaining({
          spec: { strategy: 'source-native' },
          sourceToWorkingCopy: { kind: 'identity' },
        }),
      }),
    }));
  });

  it('does not retain an unexpectedly overlapping task after rejecting it', async () => {
    const first = deferred<PipelineArtifacts>();
    mocks.runPipeline.mockImplementationOnce(() => first.promise);
    const host = createHost();
    host.connect();
    sendImageJob(port, 'job-1');
    sendImageJob(port, 'job-2');
    await vi.waitFor(() => expect(mocks.runPipeline).toHaveBeenCalledTimes(1));

    expect(port.sent).toContainEqual(expect.objectContaining({
      type: 'error',
      jobId: 'job-2',
      error: expect.objectContaining({ code: 'RUNTIME_BUSY' }),
    }));
    first.resolve(artifacts());
    await vi.waitFor(() => {
      expect(port.sent).toContainEqual({ type: 'complete', jobId: 'job-1' });
    });
    expect(mocks.runPipeline).toHaveBeenCalledTimes(1);
  });

  it('does not let a stalled diagnostic sink block execution or completion', async () => {
    mocks.runPipeline.mockResolvedValueOnce(artifacts());
    const host = createHost({ diagnostics: { emit: vi.fn(), emitAsync: vi.fn(() => new Promise<boolean>(() => undefined)) } });
    host.connect();
    sendImageJob(port, 'slow-log');
    await vi.waitFor(() => expect(port.sent).toContainEqual({ type: 'complete', jobId: 'slow-log' }));
    expect(mocks.runPipeline).toHaveBeenCalledOnce();
  });

  it('cooperatively aborts the active task', async () => {
    mocks.runPipeline.mockImplementation((_file, _config, _progress, options: { signal: AbortSignal }) => (
      new Promise<PipelineArtifacts>((_resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
      })
    ));
    const host = createHost();
    host.connect();
    sendImageJob(port, 'active-cancel');
    await vi.waitFor(() => expect(mocks.runPipeline).toHaveBeenCalledTimes(1));

    port.emit({ type: 'cancel', jobId: 'active-cancel', reason: 'cancel active' });

    await vi.waitFor(() => {
      expect(port.sent).toContainEqual(expect.objectContaining({
        type: 'error',
        jobId: 'active-cancel',
        error: expect.objectContaining({ code: 'TASK_CANCELLED' }),
      }));
    });
  });

  it('does not deliver a late result when cancellation arrives during result encoding', async () => {
    const encoded = deferred<string>();
    mocks.runPipeline.mockResolvedValueOnce(artifacts());
    mocks.blobToBase64.mockImplementationOnce(() => encoded.promise);
    const host = createHost();
    host.connect();
    sendImageJob(port, 'late-cancel');
    await vi.waitFor(() => expect(mocks.blobToBase64).toHaveBeenCalledOnce());

    port.emit({
      type: 'cancel',
      jobId: 'late-cancel',
      reason: {
        code: 'user-requested',
        messageKey: 'pipeline.cancelled.userRequested',
      },
    });
    encoded.resolve('cmVzdWx0');

    await vi.waitFor(() => {
      expect(port.sent).toContainEqual(expect.objectContaining({
        type: 'error',
        jobId: 'late-cancel',
        error: expect.objectContaining({ code: 'TASK_CANCELLED' }),
      }));
    });
    expect(port.sent).not.toContainEqual({
      type: 'complete',
      jobId: 'late-cancel',
    });
  });

  it('releases sessions and asks the background to close after five idle minutes', async () => {
    vi.useFakeTimers();
    try {
      const host = createHost();
      host.connect();

      await vi.advanceTimersByTimeAsync(5 * 60 * 1000);

      expect(mocks.disposeAllModelSessions).toHaveBeenCalledTimes(1);
      expect(port.sent).toContainEqual({
        type: 'idle-close',
        hostInstanceId: 'pipeline-host-test',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses an injected idle timeout and emits structured host lifecycle events', async () => {
    vi.useFakeTimers();
    try {
      const lifecycleEvents: Array<Record<string, unknown> | undefined> = [];
      const diagnostics = {
        emit: vi.fn((event: { data?: Record<string, unknown> }) => {
          lifecycleEvents.push(event.data);
        }),
        emitAsync: vi.fn(async (event: { data?: Record<string, unknown> }) => {
          lifecycleEvents.push(event.data);
          return true;
        }),
      };
      const host = createHost({ idleTimeoutMs: 1_000, diagnostics });
      host.connect();

      await vi.advanceTimersByTimeAsync(999);
      expect(mocks.disposeAllModelSessions).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);

      expect(mocks.disposeAllModelSessions).toHaveBeenCalledOnce();
      expect(lifecycleEvents).toEqual(expect.arrayContaining([
        expect.objectContaining({
          lifecycleEvent: 'host-created',
          hostInstanceId: 'pipeline-host-test',
        }),
        expect.objectContaining({
          lifecycleEvent: 'idle-dispose-complete',
          hostInstanceId: 'pipeline-host-test',
          idleTimeoutMs: 1_000,
        }),
        expect.objectContaining({
          lifecycleEvent: 'idle-close-requested',
          hostInstanceId: 'pipeline-host-test',
        }),
      ]));
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not let diagnostic persistence block an idle close request', async () => {
    vi.useFakeTimers();
    try {
      const persisted = deferred<boolean>();
      const diagnostics = {
        emit: vi.fn(),
        emitAsync: vi.fn(() => persisted.promise),
      };
      const host = createHost({ idleTimeoutMs: 1_000, diagnostics });
      host.connect();

      await vi.advanceTimersByTimeAsync(1_000);

      expect(port.sent).toContainEqual({
        type: 'idle-close',
        hostInstanceId: 'pipeline-host-test',
      });
      persisted.resolve(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reconnects its host Port after the background service worker restarts', async () => {
    vi.useFakeTimers();
    try {
      const host = createHost();
      host.connect();
      const firstPort = port;
      port = new FakePort();

      firstPort.disconnect();
      await vi.advanceTimersByTimeAsync(250);

      expect(port.sent).toContainEqual({
        type: 'host-ready',
        hostInstanceId: 'pipeline-host-test',
      });
    } finally {
      vi.useRealTimers();
    }
  });
});
