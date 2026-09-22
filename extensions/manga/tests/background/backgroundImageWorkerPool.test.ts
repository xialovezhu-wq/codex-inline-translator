import { afterEach, describe, expect, it, vi } from 'vitest';
import { BackgroundImageWorkerPool } from '../../apps/extension/src/background/imageJobs/backgroundImageWorkerPool';
import { holdNativeWorkerConnection } from '../../apps/extension/src/background/imageJobs/nativeWorkerKeepAlive';
import { createLocalExtensionPortPair } from '../../apps/extension/src/shared/localExtensionPort';
import type { BackgroundImageWorkerDependencies } from '../../apps/extension/src/background/imageJobs/backgroundImageWorker';
import type { RunLocalPipeline } from '../../apps/extension/src/shared/localPipelineClient';
import { defaultExtensionSettings, toPipelineConfig } from '../../apps/extension/src/shared/config';
import type { LocalPipelineResult } from '@shinobu/image-pipeline/protocol';

function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }
function noText(): LocalPipelineResult {
  return { status: 'no-translatable-text', result: new Blob(['original']), summary: { image: { width: 1, height: 1 }, detectedRegionCount: 0, stageTimings: [], runtimeStages: [], translationDebug: null, ocrDebug: null, ocrPostFilterDebug: null, typesetDebug: null }, record: { schemaVersion: 2, workingCopy: { width: 1, height: 1, spec: { strategy: 'source-native' }, sourceToWorkingCopy: { kind: 'identity' } }, ocr: [], translations: [] } };
}
const pools: BackgroundImageWorkerPool[] = [];
afterEach(() => { pools.splice(0).forEach(pool => pool.stop()); vi.useRealTimers(); });

function harness(count = 31) {
  const queued = Array.from({ length: count }, (_, index) => ({ id: `job-${index}`, leaseId: `lease-${index}`, imageUrl: `https://images.test/${index}`, pageUrl: 'https://reader.test/' }));
  const leases = new Set<string>(); const workerIds = new Set<string>(); const completed: string[] = [];
  const state = { enabled: true };
  const request = vi.fn<BackgroundImageWorkerDependencies['request']>(async (path, body) => {
    const input = body as { id: string; workerId: string };
    if (path === 'image-jobs/claim') { workerIds.add(input.workerId); const job = state.enabled ? queued.shift() ?? null : null; if (job) leases.add(job.id); return { enabled: state.enabled, available: true, job }; }
    if (path === 'image-jobs/heartbeat') return { accepted: state.enabled, enabled: state.enabled };
    if (path === 'image-cache/get') return { hit: false };
    if (path === 'image-jobs/status') return { counts: { queued: queued.length, running: leases.size } };
    if (path === 'image-jobs/complete') { leases.delete(input.id); completed.push(input.id); return { accepted: true }; }
    if (path === 'image-jobs/fail') { leases.delete(input.id); return { accepted: true }; }
    throw new Error(path);
  });
  const [native, host] = createLocalExtensionPortPair('native-lifetime');
  const closed = vi.fn(); host.onDisconnect.addListener(closed);
  const connectNative = vi.fn(() => native); const api = { runtime: { connectNative } };
  const runPipeline = vi.fn<RunLocalPipeline>();
  const pool = new BackgroundImageWorkerPool({ request, workerId: 'pool',
    acquire: async job => ({ file: new File(['x'], job.imageUrl), cacheKey: 'k', release() {} }),
    prepareExecution: async () => ({ revision: 1, kind: 'local-pipeline', pipelineConfig: toPipelineConfig(defaultExtensionSettings), display: { showElapsedTime: false, showStageTimingDetails: false, showRuntimeStages: false, stageTimingCardExpanded: false, showTypesetDebug: false, showEraseDebug: false }, diagnosticLogEnabled: false, diagnosticSettings: {} }),
    runPipeline, keepAlive: () => holdNativeWorkerConnection(api),
  }, 30);
  pools.push(pool); return { pool, queued, leases, workerIds, completed, state, request, runPipeline, connectNative, closed };
}

describe('background image worker pool', () => {
  it('runs thirty independent image tasks and shares one native lifetime process', async () => {
    vi.useFakeTimers();
    const test = harness(); const thirty = deferred<void>(); const next = deferred<void>();
    const pending: Array<ReturnType<typeof deferred<LocalPipelineResult>>> = [];
    let active = 0, peak = 0;
    test.runPipeline.mockImplementation(async () => {
      active += 1; peak = Math.max(peak, active);
      const wait = deferred<LocalPipelineResult>(); pending.push(wait);
      if (pending.length === 30) thirty.resolve(); if (pending.length === 31) next.resolve();
      try { return await wait.promise; } finally { active -= 1; }
    });
    const draining = test.pool.kick(); await thirty.promise;
    expect(active).toBe(30); expect(test.workerIds.size).toBe(30); expect(test.queued).toHaveLength(1); expect(test.connectNative).toHaveBeenCalledOnce();
    pending[0]!.resolve(noText()); await next.promise;
    expect(active).toBe(30); expect(peak).toBe(30); expect(test.closed).not.toHaveBeenCalled();
    pending.slice(1).forEach(wait => wait.resolve(noText()));
    await vi.advanceTimersByTimeAsync(3000); await draining;
    expect(test.completed).toHaveLength(31); expect(test.closed).toHaveBeenCalledOnce();
    expect(test.request.mock.calls.filter(call => call[0] === 'image-jobs/status').every(call => JSON.stringify(call[1]) === JSON.stringify({ ids: [] }))).toBe(true);
  });

  it('pauses all active leases without changing the individual worker cancellation contract', async () => {
    vi.useFakeTimers();
    const test = harness(30); const entered = deferred<void>(); const signals: AbortSignal[] = [];
    test.runPipeline.mockImplementation((_file, _config, _progress, options) => new Promise((_resolve, reject) => {
      const signal = options!.signal!; signals.push(signal); signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      if (signals.length === 30) entered.resolve();
    }));
    const draining = test.pool.kick(); await entered.promise;
    test.state.enabled = false; test.pool.pause();
    expect(signals.every(signal => signal.aborted)).toBe(true);
    await vi.advanceTimersByTimeAsync(3000); await draining;
    expect(test.completed).toHaveLength(0); expect(test.leases.size).toBe(0); expect(test.closed).toHaveBeenCalledOnce();
  });

  it('keeps the native Port until the last pool/cache consumer releases it', async () => {
    const [native, host] = createLocalExtensionPortPair('native-shared'); const closed = vi.fn(); host.onDisconnect.addListener(closed);
    const connectNative = vi.fn(() => native); const api = { runtime: { connectNative } };
    const releases = Array.from({ length: 31 }, () => holdNativeWorkerConnection(api));
    expect(connectNative).toHaveBeenCalledOnce();
    releases.slice(0, 30).forEach(release => { release(); release(); }); await Promise.resolve();
    expect(closed).not.toHaveBeenCalled();
    releases[30]!(); await Promise.resolve(); expect(closed).toHaveBeenCalledOnce();
  });
});
