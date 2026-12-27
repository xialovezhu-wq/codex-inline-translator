import { afterEach, describe, expect, it, vi } from 'vitest';
import { ImagePipelineExecutionError } from '@shinobu/image-pipeline';
import { PipelineStageError } from '../../packages/image-pipeline/src/pipeline/orchestrator';
import type { PipelineArtifacts } from '../../packages/image-pipeline/src/types';
import { PipelineHost } from '../../apps/extension/src/offscreen/pipelineHost';
import { PipelineHostBroker } from '../../apps/extension/src/background/localPipeline/offscreenBroker';
import { base64ToBlob, blobToBase64, LOCAL_PIPELINE_CLIENT_PORT, LocalPipelineRemoteError, type LocalPipelineResult } from '@shinobu/image-pipeline/protocol';
import { holdNativeWorkerConnection } from '../../apps/extension/src/background/imageJobs/nativeWorkerKeepAlive';
import { BackgroundImageWorker, type ClaimedImageJob, type BackgroundImageWorkerDependencies, type ImageJobGeneration } from '../../apps/extension/src/background/imageJobs/backgroundImageWorker';
import { createLocalPipelineClient, type RunLocalPipeline } from '../../apps/extension/src/shared/localPipelineClient';
import { createLocalExtensionPortPair } from '../../apps/extension/src/shared/localExtensionPort';
import { defaultExtensionSettings, toPipelineConfig } from '../../apps/extension/src/shared/config';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
function result(): LocalPipelineResult {
  return {
    status: 'completed', result: base64ToBlob(png, 'image/png'),
    summary: { image: { width: 1, height: 1 }, detectedRegionCount: 1, stageTimings: [], runtimeStages: [], translationDebug: null, ocrDebug: null, ocrPostFilterDebug: null, typesetDebug: null },
    record: { schemaVersion: 2, workingCopy: { width: 1, height: 1, spec: { strategy: 'source-native' }, sourceToWorkingCopy: { kind: 'identity' } }, ocr: [], translations: [] },
  };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
function harness(count = 1, overrides: Partial<BackgroundImageWorkerDependencies> = {}) {
  const queue: ClaimedImageJob[] = Array.from({ length: count }, (_, index) => ({ id: `job-${index}`, leaseId: `lease-${index}`, imageUrl: `https://images.test/${index}.png`, pageUrl: `https://reader.test/page/${index}`, referrerPolicy: 'strict-origin-when-cross-origin' }));
  const state = { enabled: true, available: true, saved: true, leaseAccepted: true, cacheHit: false, leasedElsewhere: false };
  const completed: unknown[] = [];
  const failed: unknown[] = [];
  const calls: { path: string; body: any }[] = [];
  const request = vi.fn(async (path: string, body?: unknown) => {
    calls.push({ path, body });
    if (path === 'image-jobs/claim') return { enabled: state.enabled, available: state.available, job: state.enabled && state.available && !state.leasedElsewhere ? queue.shift() ?? null : null };
    if (path === 'image-jobs/status') return { enabled: state.enabled, available: state.available, counts: { queued: state.leasedElsewhere ? 0 : queue.length, running: state.leasedElsewhere ? 1 : 0 } };
    if (path === 'image-jobs/heartbeat') return { enabled: state.enabled, accepted: state.leaseAccepted && state.enabled };
    if (path === 'image-cache/get') return state.cacheHit ? { hit: true, image: png, metadata: { record: result().record, summary: result().summary } } : { hit: false };
    if (path === 'image-cache/put') return { saved: state.saved };
    if (path === 'image-jobs/complete') { completed.push(body); return { accepted: true }; }
    if (path === 'image-jobs/fail') { failed.push(body); return { accepted: true }; }
    throw new Error(`Unexpected path ${path}`);
  });
  const release = vi.fn();
  const keepAlive = vi.fn(() => release);
  const download = vi.fn(async () => ({ base64: 'b3JpZ2luYWw=', contentType: 'image/png' }));
  const runPipeline = vi.fn<RunLocalPipeline>(async () => result());
  const worker = new BackgroundImageWorker({ request, keepAlive, download, runPipeline,
    prepareExecution: async () => ({ revision: 1, kind: 'local-pipeline', pipelineConfig: { ...toPipelineConfig(defaultExtensionSettings), ocrEngine: 'native_auto', targetLang: 'zh-CHS', processMode: 'translate' }, display: { showElapsedTime: false, showStageTimingDetails: false, showRuntimeStages: false, stageTimingCardExpanded: false, showTypesetDebug: false, showEraseDebug: false }, diagnosticLogEnabled: false, diagnosticSettings: {} }),
    ...overrides,
  });
  return { worker, queue, state, request, calls, completed, failed, download, runPipeline, keepAlive, release };
}

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });
describe('background-owned durable image jobs', () => {
  it('survives a registering page disconnect and completes only after T9 persistence', async () => {
    vi.stubGlobal('FileReader', undefined);
    const test = harness();
    const entered = deferred<void>();
    const pending = deferred<LocalPipelineResult>();
    let pipelineSignal!: AbortSignal;
    test.runPipeline.mockImplementation((_file: unknown, _config: unknown, _progress: unknown, options: { signal?: AbortSignal } = {}) => {
      pipelineSignal = options.signal!; entered.resolve(); return pending.promise;
    });
    const [page] = createLocalExtensionPortPair('page-registration');
    const draining = test.worker.kick();
    await entered.promise;
    page.disconnect();
    expect(pipelineSignal.aborted).toBe(false);
    pending.resolve(result());
    await draining;
    const paths = test.calls.map(call => call.path);
    expect(paths.indexOf('image-cache/put')).toBeLessThan(paths.indexOf('image-jobs/complete'));
    expect(test.completed).toEqual([expect.objectContaining({ id: 'job-0', leaseId: 'lease-0', outcome: 'translated', cacheKey: expect.stringMatching(/^[a-f0-9]{64}$/) })]);
    expect(test.download).toHaveBeenCalledWith(expect.objectContaining({ pageUrl: 'https://reader.test/page/0' }), expect.any(AbortSignal));
    expect(test.release).toHaveBeenCalledOnce();
    test.worker.stop();
  });

  it('continues directly to the next queued image while holding a single native lifetime port', async () => {
    vi.stubGlobal('FileReader', undefined);
    const test = harness(2);
    await test.worker.kick();
    expect(test.completed).toHaveLength(2);
    expect(test.runPipeline).toHaveBeenCalledTimes(2);
    expect(test.keepAlive).toHaveBeenCalledOnce(); expect(test.release).toHaveBeenCalledOnce();
    test.worker.stop();
  });

  it('completes a cache hit without invoking the local pipeline', async () => {
    const test = harness(); test.state.cacheHit = true;
    await test.worker.kick();
    expect(test.runPipeline).not.toHaveBeenCalled();
    expect(test.calls.some(call => call.path === 'image-cache/put')).toBe(false);
    expect(test.completed).toHaveLength(1);
    test.worker.stop();
  });

  it('does not complete a translated job when T9 did not save its result', async () => {
    vi.stubGlobal('FileReader', undefined);
    const test = harness(); test.state.saved = false;
    await test.worker.kick();
    expect(test.completed).toHaveLength(0);
    expect(test.failed).toEqual([expect.objectContaining({ retryable: true })]);
    test.worker.stop();
  });

  it('marks no-text complete without storing a translated file', async () => {
    const test = harness();
    test.runPipeline.mockResolvedValue({ ...result(), status: 'no-translatable-text' });
    await test.worker.kick();
    expect(test.completed).toEqual([{ id: 'job-0', leaseId: 'lease-0', outcome: 'no-text' }]);
    expect(test.calls.some(call => call.path === 'image-cache/put')).toBe(false);
    test.worker.stop();
  });

  it.each(['pause', 'lease'] as const)('cancels active compute on %s but never delivers its result', async mode => {
    vi.useFakeTimers();
    const test = harness(); const entered = deferred<void>();
    let activeSignal!: AbortSignal;
    test.runPipeline.mockImplementation((_file: unknown, _config: unknown, _progress: unknown, options: { signal?: AbortSignal } = {}) => new Promise((_resolve, reject) => {
      activeSignal = options.signal!; options.signal!.addEventListener('abort', () => reject(options.signal!.reason), { once: true }); entered.resolve();
    }));
    const draining = test.worker.kick(); await entered.promise;
    if (mode === 'pause') { test.state.enabled = false; test.worker.pause(); }
    else { test.state.leaseAccepted = false; await vi.advanceTimersByTimeAsync(2000); }
    await draining;
    expect(activeSignal.aborted).toBe(true); expect(test.completed).toHaveLength(0);
    test.worker.stop();
  });

  it('resumes queued metadata after local HTTP ON without a new page enqueue', async () => {
    vi.useFakeTimers(); vi.stubGlobal('FileReader', undefined);
    const test = harness(); test.state.enabled = false;
    const draining = test.worker.kick();
    await vi.advanceTimersByTimeAsync(0);
    expect(test.download).not.toHaveBeenCalled(); expect(test.release).not.toHaveBeenCalled();
    test.state.enabled = true;
    await vi.advanceTimersByTimeAsync(3000);
    await draining;
    expect(test.completed).toHaveLength(1); expect(test.release).toHaveBeenCalledOnce();
    test.worker.stop();
  });

  it('retains only queued metadata while T9 is missing', async () => {
    vi.useFakeTimers();
    const test = harness(); test.state.available = false;
    const draining = test.worker.kick();
    await vi.advanceTimersByTimeAsync(9000);
    expect(test.download).not.toHaveBeenCalled(); expect(test.runPipeline).not.toHaveBeenCalled();
    expect(test.queue).toHaveLength(1);
    test.worker.stop(); await draining;
    expect(test.release).toHaveBeenCalledOnce();
  });

  it('encodes a large Blob without FileReader in a service worker', async () => {
    vi.stubGlobal('FileReader', undefined);
    const bytes = Uint8Array.from({ length: 70_001 }, (_, index) => index % 251);
    const encoded = await blobToBase64(new Blob([bytes]));
    expect(encoded).toBe(Buffer.from(bytes).toString('base64'));
  });

  it('continues to another queued image after a nonretryable image failure', async () => {
    vi.stubGlobal('FileReader', undefined);
    const test = harness(2);
    test.runPipeline.mockRejectedValueOnce(Object.assign(new Error('invalid image'), { retryable: false }));
    await test.worker.kick();
    expect(test.failed).toEqual([expect.objectContaining({ id: 'job-0', retryable: false })]);
    expect(test.completed).toEqual([expect.objectContaining({ id: 'job-1' })]);
    test.worker.stop();
  });

  it('opens one native lifetime connection and releases it when the queue empties', async () => {
    const [native, host] = createLocalExtensionPortPair('native');
    const messages: unknown[] = [];
    host.onMessage.addListener(message => messages.push(message));
    const closed = vi.fn(); host.onDisconnect.addListener(closed);
    const connectNative = vi.fn(() => native);
    const release = holdNativeWorkerConnection({ runtime: { connectNative } });
    await Promise.resolve();
    expect(connectNative).toHaveBeenCalledWith('local.codex.inline_translator');
    expect(messages).toEqual([{ protocolVersion: 1, type: 'connect' }]);
    release(); await Promise.resolve();
    expect(closed).toHaveBeenCalledOnce();
  });


  it('keeps light recovery polling while a previous worker lease is still running', async () => {
    vi.useFakeTimers(); vi.stubGlobal('FileReader', undefined);
    const test = harness(); test.state.leasedElsewhere = true;
    const draining = test.worker.kick();
    await vi.advanceTimersByTimeAsync(3000);
    expect(test.download).not.toHaveBeenCalled(); expect(test.release).not.toHaveBeenCalled();
    test.state.leasedElsewhere = false;
    await vi.advanceTimersByTimeAsync(3000);
    await draining;
    expect(test.completed).toHaveLength(1); expect(test.release).toHaveBeenCalledOnce();
    test.worker.stop();
  });


  it('preserves the closest remote cause, including a model refusal, without changing retryability', async () => {
    const test = harness();
    test.runPipeline.mockRejectedValueOnce(new LocalPipelineRemoteError({
      name: 'ImagePipelineExecutionError', code: 'PIPELINE_STAGE_FAILED', stage: 'translate',
      message: 'pipeline.failure.stage', retryable: false,
      cause: { name: 'ProviderError', code: 'MODEL_REFUSED', message: '模型明确拒绝处理当前图片' },
    }));
    await test.worker.kick();
    expect(test.failed).toEqual([expect.objectContaining({
      error: '翻译失败：模型明确拒绝处理当前图片（MODEL_REFUSED）', retryable: false,
    })]);
    expect(test.completed).toHaveLength(0);
    test.worker.stop();
  });

  it('passes a useful stage failure through host serialization, the broker and the worker, including legacy fallback', async () => {
    const broker = new PipelineHostBroker({});
    const connect = (name: string) => {
      const [port, peer] = createLocalExtensionPortPair(name);
      broker.handlePort(peer);
      return port;
    };
    const stage = new PipelineStageError('translate', '翻译',
      '流式连接断开；Authorization: Bearer test-only-marker', {} as PipelineArtifacts, 'runtime');
    const readFailure = new PipelineStageError('load', '读取原图', '图片不完整', {} as PipelineArtifacts, 'image');
    const readImageDimensions = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('读取尺寸失败', { cause: readFailure }), { retryable: false }))
      .mockResolvedValue({ width: 1, height: 1 });
    const prepareSource = vi.fn()
      .mockRejectedValueOnce(new ImagePipelineExecutionError(stage.failure, stage))
      .mockRejectedValueOnce(new ImagePipelineExecutionError({ ...stage.failure, diagnostics: undefined }));
    const host = new PipelineHost({ reconnectOnDisconnect: false, connect }, {
      platform: {
        prepareSource, createCanvas: vi.fn(), createImage: vi.fn(), loadImage: vi.fn(),
        createImageData: vi.fn(), registerFont: vi.fn(), waitForFonts: vi.fn(),
      },
      modelRuntime: {
        readModel: vi.fn(), getSession: vi.fn(), run: vi.fn(), runImage: vi.fn(),
        readTextResource: vi.fn(), releaseSession: vi.fn(), dispose: vi.fn(async () => {}),
      },
      readImageDimensions,
      diagnostics: { emit: vi.fn(), emitAsync: vi.fn(async () => true) },
    });
    const test = harness(3, { runPipeline: createLocalPipelineClient(() => connect(LOCAL_PIPELINE_CLIENT_PORT)) });
    try {
      host.connect();
      await test.worker.kick();
      expect(prepareSource).toHaveBeenCalledTimes(2);
      expect(test.failed).toMatchObject([
        { id: 'job-0', error: expect.stringMatching(/读取原图失败.*图片不完整.*PIPELINE_STAGE_FAILED/), retryable: false },
        { id: 'job-1', error: expect.stringMatching(/翻译失败.*流式连接断开.*PIPELINE_STAGE_FAILED/), retryable: false },
        { id: 'job-2', error: expect.stringMatching(/翻译失败.*PIPELINE_STAGE_FAILED.*未返回具体原因/), retryable: false },
      ]);
      expect(JSON.stringify(test.failed)).not.toMatch(/test-only-marker|pipeline\.failure\.stage/);
      expect(test.completed).toHaveLength(0);
    } finally {
      test.worker.stop();
      await host.dispose();
    }
  });

  it('uses a Chinese stage and error code when the remote envelope has only an i18n key', async () => {
    const test = harness();
    test.runPipeline.mockRejectedValueOnce(new LocalPipelineRemoteError({
      name: 'ImagePipelineExecutionError', code: 'PIPELINE_STAGE_FAILED', stage: 'inpaint',
      message: 'pipeline.failure.stage', retryable: false,
    }));
    await test.worker.kick();
    expect(test.failed).toEqual([expect.objectContaining({
      error: '清除原文失败（PIPELINE_STAGE_FAILED），未返回具体原因', retryable: false,
    })]);
    test.worker.stop();
  });


  it('publishes previews within a generation and completes only after Node confirmation, isolating callback failures', async () => {
    const events: string[] = []; const started: ImageJobGeneration[] = [];
    const release = vi.fn();
    const acquire = vi.fn<NonNullable<BackgroundImageWorkerDependencies['acquire']>>(async () => ({ file: new File(['original'], 'shared.png'), cacheKey: 'c'.repeat(64), release }));
    const test = harness(1, {
      acquire,
      onStarted: value => { events.push('started'); started.push(value); throw new Error('observer failed'); },
      onPreview: value => { events.push(`preview-${value.preview.sequence}`); throw new Error('observer failed'); },
      onInvalidated: () => { events.push('invalidated'); throw new Error('observer failed'); },
      onCompleted: () => { events.push('completed'); return Promise.reject(new Error('observer failed')); },
    });
    const confirmation = deferred<void>(); const completing = deferred<void>();
    const normalRequest = test.request.getMockImplementation()!;
    test.request.mockImplementation(async (path, body) => {
      if (path === 'image-jobs/complete') { completing.resolve(); await confirmation.promise; }
      return normalRequest(path, body);
    });
    let progress!: Parameters<RunLocalPipeline>[2];
    const frame = { stage: 'typeset', operation: 'render-preview', preview: { sequence: 1, image: png, contentType: 'image/png' as const, translated: 1, total: 2 } };
    test.runPipeline.mockImplementation(async (_file, _config, onProgress) => { progress = onProgress; onProgress(frame); onProgress(frame); return result(); });
    const draining = test.worker.kick(); await completing.promise;
    expect(events).toEqual(['started', 'preview-1']); expect(release).not.toHaveBeenCalled();
    confirmation.resolve(); await draining;
    expect(events).toEqual(['started', 'preview-1', 'invalidated', 'completed']);
    progress({ ...frame, preview: { ...frame.preview, sequence: 2 } });
    expect(events).toHaveLength(4);
    expect(started[0]).toEqual({ jobId: 'job-0', imageUrl: 'https://images.test/0.png', generation: expect.any(String) });
    expect(started[0]!.generation).not.toContain('lease');
    expect(acquire).toHaveBeenCalledWith(expect.objectContaining({ id: 'job-0' }), expect.any(AbortSignal), 'heavy');
    expect(test.download).not.toHaveBeenCalled(); expect(release).toHaveBeenCalledOnce();
    test.worker.stop();
  });

  it('invalidates even before a first preview on OFF and rejects later preview callbacks', async () => {
    const onPreview = vi.fn(); const onInvalidated = vi.fn(); const onCompleted = vi.fn();
    const test = harness(1, { onPreview, onInvalidated, onCompleted });
    const entered = deferred<void>(); let progress!: Parameters<RunLocalPipeline>[2];
    test.runPipeline.mockImplementation((_file, _config, onProgress, options) => new Promise((_resolve, reject) => {
      progress = onProgress; entered.resolve(); options!.signal!.addEventListener('abort', () => reject(options!.signal!.reason), { once: true });
    }));
    const draining = test.worker.kick(); await entered.promise;
    test.state.enabled = false; test.worker.pause();
    expect(onInvalidated).toHaveBeenCalledOnce();
    progress({ stage: 'typeset', operation: 'render-preview', preview: { sequence: 1, image: png, contentType: 'image/png', translated: 1, total: 2 } } as Parameters<Parameters<RunLocalPipeline>[2]>[0]);
    await draining;
    expect(onPreview).not.toHaveBeenCalled(); expect(onCompleted).not.toHaveBeenCalled(); expect(onInvalidated).toHaveBeenCalledOnce();
    test.worker.stop();
  });

  it('uses a fresh generation on the same job retry, including cache-hit completions', async () => {
    const onStarted = vi.fn(); const onCompleted = vi.fn(); const onInvalidated = vi.fn();
    const test = harness(1, { onStarted, onCompleted, onInvalidated }); test.state.cacheHit = true;
    const originalJob = { ...test.queue[0]! };
    await test.worker.kick(); test.queue.push(originalJob); await test.worker.kick();
    expect(onStarted).toHaveBeenCalledTimes(2); expect(onCompleted).toHaveBeenCalledTimes(2); expect(onInvalidated).toHaveBeenCalledTimes(2);
    expect(onStarted.mock.calls[0]![0].generation).not.toBe(onStarted.mock.calls[1]![0].generation);
    expect(onCompleted.mock.calls.every(call => !('leaseId' in call[0]))).toBe(true);
    expect(test.runPipeline).not.toHaveBeenCalled();
    test.worker.stop();
  });

});
