import { afterEach, expect, it, vi } from 'vitest';
import { imageJobHttp } from './imageJobHttp';

const entered = vi.hoisted(() => vi.fn<(kind: string, signal: AbortSignal) => void>());
vi.mock(import('../../apps/extension/src/background/imageJobs/sharedImageSource'), async load => {
  const source = await load();
  return {
    SharedImageSource: class extends source.SharedImageSource {
      constructor(...args: ConstructorParameters<typeof source.SharedImageSource>) {
        super(...args);
        // Observe both callers before releasing the download. Use the real acquisition and abort paths.
        const acquire = this.acquire;
        this.acquire = (job, signal, kind) => {
          entered(kind, signal);
          return acquire(job, signal, kind);
        };
      }
    },
  };
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  vi.resetModules();
});

it.each([
  { name: 'same source', changes: {}, transfers: 1, expire: false },
  { name: 'distinct pages', changes: { pageUrl: 'https://other.test/' }, transfers: 2, expire: false },
  { name: 'distinct referrer policies', changes: { referrerPolicy: 'origin' }, transfers: 2, expire: false },
  { name: 'expired worker lease with a live probe', changes: {}, transfers: 1, expire: true },
])('shares original image bytes across background consumers only when safe: $name', async ({ changes, transfers, expire }) => {
  const page = { id: 'img', pageUrl: 'https://reader.test/', imageUrl: 'https://cdn.test/p.png', referrerPolicy: 'no-referrer' };
  const claims = [{ ...page, ...changes, leaseId: 'lease' }];
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  let loseLease = false;
  const link = vi.fn();
  const get = vi.fn();
  const http = imageJobHttp(page.imageUrl, async (path, body, signal) => {
    const ready = { enabled: true, available: true };
    if (path === 'image-jobs/claim') return { ...ready, job: claims.shift() ?? null };
    if (path === 'image-jobs/status') return { ...ready, counts: { running: 0, queued: 1 }, jobs: [{ ...page, state: 'queued' }] };
    if (path === 'image-jobs/heartbeat') return { ...ready, accepted: !loseLease };
    if (path === 'image-jobs/fail') return { accepted: true };
    if (path === 'image-jobs/cache-link') { link(body); return { linked: false }; }
    if (path === 'image-cache/get') {
      get(body);
      return new Promise(resolve => signal!.addEventListener('abort', () => resolve({ hit: false }), { once: true }));
    }
    throw new Error(path);
  }, waiting);

  const { initializeBackground } = await import('../../apps/extension/src/background');
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    initializeBackground({ ensureHost: vi.fn(), closeHost: vi.fn(), matchesHostPort: () => false });
    await vi.waitFor(() => {
      expect(entered.mock.calls.map(([kind]) => kind).sort()).toEqual(['heavy', 'probe']);
      expect(http.download).toHaveBeenCalled();
    });
    if (expire) {
      loseLease = true;
      await vi.advanceTimersByTimeAsync(2000);
      expect(entered.mock.calls.filter(([, signal]) => signal.aborted).map(([kind]) => kind)).toEqual(['heavy']);
    }
    release();
    await vi.waitFor(() => {
      expect(link).toHaveBeenCalledWith(expect.objectContaining({ id: page.id, cacheKey: expect.any(String) }));
      expect(get).toHaveBeenCalledTimes(expire ? 0 : 1);
    });
    expect(http.download).toHaveBeenCalledTimes(transfers);
    if (!expire) expect(link.mock.calls[0]![0].cacheKey === get.mock.calls[0]![0].key).toBe(transfers === 1);
  } finally {
    http.stop();
    release();
  }
});
