import { afterEach, describe, expect, it, vi } from 'vitest';
import { BackgroundImageCacheLookup, type ImageCacheLookupDependencies, type ImageCacheLookupJob } from '../../apps/extension/src/background/imageJobs/backgroundImageCacheLookup';
import { BackgroundImageWorker } from '../../apps/extension/src/background/imageJobs/backgroundImageWorker';
import { createLocalExtensionPortPair } from '../../apps/extension/src/shared/localExtensionPort';
import { defaultExtensionSettings, toPipelineConfig } from '../../apps/extension/src/shared/config';
import type { RunLocalPipeline } from '../../apps/extension/src/shared/localPipelineClient';

const bytes = { base64: 'b3JpZ2luYWw=', contentType: 'image/png' };
function job(index = 0): ImageCacheLookupJob {
  return { id: `job-${index}`, imageUrl: `https://images.test/${index}.png`, pageUrl: `https://reader.test/page/${index}`, state: 'queued' };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
const lookups: BackgroundImageCacheLookup[] = [];
const workers: BackgroundImageWorker[] = [];
function harness(overrides: Partial<ImageCacheLookupDependencies> = {}) {
  const state = { enabled: true, available: true, linked: true, now: 100_000, jobs: [] as ImageCacheLookupJob[] };
  const request = vi.fn<ImageCacheLookupDependencies['request']>(async path => {
    if (path === 'image-jobs/status') return { enabled: state.enabled, available: state.available, jobs: state.jobs, counts: { running: 1 } };
    if (path === 'image-jobs/cache-link') return { linked: state.linked };
    throw new Error(`Light cache lookup must not call ${path}`);
  });
  const download = vi.fn<NonNullable<ImageCacheLookupDependencies['download']>>(async () => bytes);
  const release = vi.fn();
  const lookup = new BackgroundImageCacheLookup({ request, download, keepAlive: () => release, now: () => state.now, ...overrides });
  lookups.push(lookup);
  const links = () => request.mock.calls.filter(call => call[0] === 'image-jobs/cache-link');
  return { lookup, state, request, download, release, links };
}
afterEach(() => {
  lookups.splice(0).forEach(lookup => lookup.stop());
  workers.splice(0).forEach(worker => worker.stop());
});

describe('independent background cache lookup', () => {
  it('links an old cached image while heavy compute is busy and its registering page is gone', async () => {
    const heavyEntered = deferred<void>();
    const runPipeline = vi.fn<RunLocalPipeline>((_file, _config, _progress, options) => new Promise((_resolve, reject) => {
      heavyEntered.resolve();
      options!.signal!.addEventListener('abort', () => reject(options!.signal!.reason), { once: true });
    }));
    let claimed = false;
    const worker = new BackgroundImageWorker({
      request: async path => {
        if (path === 'image-jobs/claim') {
          const next = claimed ? null : { ...job(999), leaseId: 'heavy-lease' }; claimed = true;
          return { enabled: true, available: true, job: next };
        }
        if (path === 'image-jobs/heartbeat') return { accepted: true, enabled: true };
        if (path === 'image-cache/get') return { hit: false };
        if (path === 'image-jobs/fail') return { accepted: true };
        return { enabled: true, available: true, counts: { queued: 0, running: 0 } };
      },
      prepareExecution: async () => ({ revision: 1, kind: 'local-pipeline', pipelineConfig: { ...toPipelineConfig(defaultExtensionSettings), ocrEngine: 'native_auto' }, display: { showElapsedTime: false, showStageTimingDetails: false, showRuntimeStages: false, stageTimingCardExpanded: false, showTypesetDebug: false, showEraseDebug: false }, diagnosticLogEnabled: false, diagnosticSettings: {} }),
      download: async () => bytes, runPipeline, keepAlive: () => () => undefined,
    });
    workers.push(worker);
    const heavyRun = worker.kick(); await heavyEntered.promise;
    const test = harness();
    const downloadEntered = deferred<void>(); const downloaded = deferred<typeof bytes>();
    let probeSignal!: AbortSignal;
    test.download.mockImplementation((_job, signal) => { probeSignal = signal; downloadEntered.resolve(); return downloaded.promise; });
    const [page] = createLocalExtensionPortPair('page-enqueue');
    expect(test.lookup.enqueue([job()])).toBeUndefined();
    await downloadEntered.promise;
    page.disconnect();
    expect(probeSignal.aborted).toBe(false);
    downloaded.resolve(bytes);
    await vi.waitFor(() => expect(test.links()).toHaveLength(1));
    expect(test.links()[0]?.[1]).toEqual({ id: 'job-0', imageUrl: job().imageUrl, cacheKey: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(runPipeline).toHaveBeenCalledOnce();
    expect(test.request.mock.calls.every(call => ['image-jobs/status', 'image-jobs/cache-link'].includes(call[0]))).toBe(true);
    worker.stop(); await heavyRun;
  });

  it('holds at most two original-image downloads/hashes in flight', async () => {
    const test = harness();
    const waiting: Array<ReturnType<typeof deferred<typeof bytes>>> = [];
    let active = 0; let peak = 0;
    test.download.mockImplementation(async () => {
      active += 1; peak = Math.max(peak, active);
      const done = deferred<typeof bytes>(); waiting.push(done);
      try { return await done.promise; } finally { active -= 1; }
    });
    test.lookup.enqueue(Array.from({ length: 6 }, (_, index) => job(index)));
    for (let batch = 1; batch <= 3; batch += 1) {
      await vi.waitFor(() => expect(test.download).toHaveBeenCalledTimes(batch * 2));
      expect(active).toBe(2);
      waiting.splice(0).forEach(done => done.resolve(bytes));
      await vi.waitFor(() => expect(test.links()).toHaveLength(batch * 2));
    }
    expect(peak).toBe(2);
    await vi.waitFor(() => expect(test.release).toHaveBeenCalledOnce());
  });

  it('keeps every registered descriptor in a 300-page scan', async () => {
    const test = harness();
    test.lookup.enqueue(Array.from({ length: 300 }, (_, index) => job(index)));
    await vi.waitFor(() => expect(test.links()).toHaveLength(300), { timeout: 5000 });
    const ids = new Set(test.links().map(call => (call[1] as { id: string }).id));
    expect(ids.size).toBe(300);
    expect(test.download).toHaveBeenCalledTimes(300);
  });

  it('cools down misses without invoking a model, claiming work, or downloading a cached PNG', async () => {
    const test = harness(); test.state.linked = false;
    test.lookup.enqueue([job()]);
    await vi.waitFor(() => expect(test.links()).toHaveLength(1));
    test.lookup.enqueue([job()]); await test.lookup.refresh();
    expect(test.download).toHaveBeenCalledOnce();
    test.state.now += 30_001;
    test.lookup.enqueue([job()]);
    await vi.waitFor(() => expect(test.links()).toHaveLength(2));
    expect(test.request.mock.calls.every(call => ['image-jobs/status', 'image-jobs/cache-link'].includes(call[0]))).toBe(true);
  });

  it('aborts a probe on OFF and keeps its descriptor for ON', async () => {
    const test = harness(); const entered = deferred<void>();
    let oldSignal!: AbortSignal;
    test.download.mockImplementationOnce((_job, signal) => new Promise((_resolve, reject) => {
      oldSignal = signal; entered.resolve(); signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    }));
    test.lookup.enqueue([job()]); await entered.promise;
    test.state.enabled = false; test.lookup.setEnabled(false);
    expect(oldSignal.aborted).toBe(true);
    await test.lookup.refresh();
    expect(test.links()).toHaveLength(0);
    test.state.enabled = true; test.lookup.setEnabled(true);
    await vi.waitFor(() => expect(test.links()).toHaveLength(1));
    expect(test.download).toHaveBeenCalledTimes(2);
  });

  it('waits without downloading while T9 is missing', async () => {
    const test = harness(); test.state.available = false;
    test.lookup.enqueue([job()]); await test.lookup.refresh();
    expect(test.download).not.toHaveBeenCalled();
    test.state.available = true; await test.lookup.refresh();
    await vi.waitFor(() => expect(test.links()).toHaveLength(1));
  });

  it('recovers queued/failed status entries without touching a running job', async () => {
    const test = harness();
    test.state.jobs = [job(1), { ...job(2), state: 'failed' }, { ...job(3), state: 'running' } as unknown as ImageCacheLookupJob];
    await test.lookup.refresh();
    await vi.waitFor(() => expect(test.links()).toHaveLength(2));
    expect(test.download.mock.calls.map(call => call[0].id).sort()).toEqual(['job-1', 'job-2']);
  });

  it('reuses a shared source lease and notifies a linked completion without letting observer failures affect it', async () => {
    const release = vi.fn(); const onCompleted = vi.fn(() => { throw new Error('observer failed'); });
    const acquire = vi.fn<NonNullable<ImageCacheLookupDependencies['acquire']>>(async () => ({ file: new File(['original'], 'shared.png'), cacheKey: 'k'.repeat(64), release }));
    const test = harness({ acquire, onCompleted });
    test.lookup.enqueue([job()]);
    await vi.waitFor(() => expect(onCompleted).toHaveBeenCalledOnce());
    expect(acquire).toHaveBeenCalledWith(expect.objectContaining({ id: 'job-0' }), expect.any(AbortSignal), 'probe');
    expect(test.download).not.toHaveBeenCalled(); expect(release).toHaveBeenCalledOnce();
    expect(onCompleted).toHaveBeenCalledWith(expect.objectContaining({ id: 'job-0', imageUrl: job().imageUrl, state: 'completed', cacheKey: 'k'.repeat(64) }));
    test.lookup.enqueue([job()]); await test.lookup.refresh();
    expect(test.links()).toHaveLength(1);
  });

});
