import { afterEach, describe, expect, it, vi } from 'vitest';
import { SharedImageSource, type ImageSourceJob, type SharedImageSourceDependencies } from '../../apps/extension/src/background/imageJobs/sharedImageSource';

const data = { base64: 'MTIzNDU2', contentType: 'image/png' }; // six source bytes
const job = (id: string): ImageSourceJob => ({ imageUrl: `https://images.test/${id}.png`, pageUrl: 'https://reader.test/chapter', referrerPolicy: 'strict-origin-when-cross-origin' });
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }
const sources: SharedImageSource[] = [];
function harness(options: Partial<SharedImageSourceDependencies> = {}) {
  const download = vi.fn<SharedImageSourceDependencies['download']>(async () => data);
  const hash = vi.fn(async () => 'content-cache-key');
  const source = new SharedImageSource({ download, hash, ...options }); sources.push(source);
  return { source, download, hash };
}
afterEach(() => { sources.splice(0).forEach(source => source.dispose()); vi.useRealTimers(); });

describe('shared background image source', () => {
  it('downloads, decodes and hashes once for simultaneous probe/heavy consumers and a short handoff', async () => {
    const test = harness(); const signal = new AbortController().signal;
    const [probe, heavy] = await Promise.all([test.source.acquire(job('same'), signal, 'probe'), test.source.acquire(job('same'), signal, 'heavy')]);
    expect(test.download).toHaveBeenCalledOnce(); expect(test.hash).toHaveBeenCalledOnce();
    expect(probe.file).toBe(heavy.file); expect(heavy.cacheKey).toBe('content-cache-key');
    probe.release(); heavy.release();
    const later = await test.source.acquire(job('same'), signal, 'heavy');
    expect(later.file).toBe(heavy.file); expect(test.download).toHaveBeenCalledOnce();
    later.release();
  });

  it('separates URLs with different trusted page/referrer contexts', async () => {
    const test = harness(); const signal = new AbortController().signal;
    const a = await test.source.acquire(job('same'), signal, 'probe'); a.release();
    const b = await test.source.acquire({ ...job('same'), pageUrl: 'https://other-reader.test/' }, signal, 'probe'); b.release();
    const c = await test.source.acquire({ ...job('same'), referrerPolicy: 'no-referrer' }, signal, 'probe'); c.release();
    expect(test.download).toHaveBeenCalledTimes(3); expect(test.hash).toHaveBeenCalledTimes(3);
  });

  it('isolates cancellation until the last waiting consumer cancels', async () => {
    const waiting = deferred<typeof data>();
    let actualSignal!: AbortSignal;
    const download = vi.fn<SharedImageSourceDependencies['download']>(async (_job, signal) => { actualSignal = signal; return waiting.promise; });
    const test = harness({ download });
    const first = new AbortController(); const second = new AbortController();
    const firstResult = test.source.acquire(job('same'), first.signal, 'probe');
    const rejected = expect(firstResult).rejects.toBe('probe-off');
    const secondResult = test.source.acquire(job('same'), second.signal, 'heavy');
    await vi.waitFor(() => expect(download).toHaveBeenCalledOnce());
    first.abort('probe-off'); await rejected;
    expect(actualSignal.aborted).toBe(false);
    waiting.resolve(data); const retained = await secondResult;
    expect(await retained.file.text()).toBe('123456'); retained.release();
    const stopped = new AbortController();
    const pending = test.source.acquire(job('another'), stopped.signal, 'probe');
    const nextRejected = expect(pending).rejects.toBe('last-consumer-off');
    // The second mock download resolves quickly; cancel while acquisition is still queued.
    stopped.abort('last-consumer-off'); await nextRejected;
  });

  it('aborts an in-flight download when its last consumer disappears', async () => {
    let actualSignal!: AbortSignal;
    const entered = deferred<void>();
    const test = harness({ download: async (_job, signal) => { actualSignal = signal; entered.resolve(); return new Promise(() => undefined); } });
    const consumer = new AbortController();
    const pending = test.source.acquire(job('pending'), consumer.signal, 'probe');
    const rejected = expect(pending).rejects.toBe('off');
    await entered.promise; consumer.abort('off'); await rejected;
    expect(actualSignal.aborted).toBe(true); expect(test.hash).not.toHaveBeenCalled();
  });

  it('limits idle bytes and expires handoff buffers while keeping active File leases valid', async () => {
    vi.useFakeTimers(); vi.setSystemTime(0);
    const test = harness({ idleByteLimit: 8, idleTtlMs: 100 }); const signal = new AbortController().signal;
    const held = await test.source.acquire(job('held'), signal, 'heavy');
    const old = await test.source.acquire(job('old'), signal, 'probe'); old.release();
    const recent = await test.source.acquire(job('recent'), signal, 'probe'); recent.release();
    expect(test.source.getSnapshot()).toMatchObject({ idleBytes: 6, pinnedBytes: 6 });
    await vi.advanceTimersByTimeAsync(101);
    expect(test.source.getSnapshot()).toMatchObject({ idleBytes: 0, pinnedBytes: 6 });
    expect(await held.file.text()).toBe('123456');
    const same = await test.source.acquire(job('held'), signal, 'heavy');
    expect(same.file).toBe(held.file); expect(test.download).toHaveBeenCalledTimes(3);
    same.release(); held.release();
    await vi.advanceTimersByTimeAsync(101);
    expect(test.source.getSnapshot()).toMatchObject({ idleBytes: 0, pinnedBytes: 0 });
  });

  it('takes heavy work next and prioritizes the viewport among queued probes', async () => {
    const downloads: string[] = []; const gates: Array<ReturnType<typeof deferred<typeof data>>> = [];
    const test = harness({ download: async current => { downloads.push(current.imageUrl); const gate = deferred<typeof data>(); gates.push(gate); return gate.promise; } });
    const signal = new AbortController().signal;
    const first = test.source.acquire(job('already-loading'), signal, 'probe');
    await vi.waitFor(() => expect(downloads).toHaveLength(1));
    const cold = test.source.acquire(job('cold'), signal, 'probe');
    const visible = test.source.acquire(job('visible'), signal, 'probe');
    const heavy = test.source.acquire(job('heavy'), signal, 'heavy');
    test.source.prioritize([job('visible').imageUrl]);
    gates[0]!.resolve(data); (await first).release();
    await vi.waitFor(() => expect(downloads).toHaveLength(2));
    expect(downloads[1]).toBe(job('heavy').imageUrl); gates[1]!.resolve(data); (await heavy).release();
    await vi.waitFor(() => expect(downloads).toHaveLength(3));
    expect(downloads[2]).toBe(job('visible').imageUrl); gates[2]!.resolve(data); (await visible).release();
    await vi.waitFor(() => expect(downloads).toHaveLength(4));
    expect(downloads[3]).toBe(job('cold').imageUrl); gates[3]!.resolve(data); (await cold).release();
  });
});
