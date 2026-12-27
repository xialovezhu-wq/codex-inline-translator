import { afterEach, expect, it, vi } from 'vitest';
import { localRequest } from '../../apps/extension/src/codex/bridge';
import type { ExtensionBrowserApi } from '../../apps/extension/src/shared/extensionRuntime';

const { download, entered } = vi.hoisted(() => ({
  download: vi.fn(), entered: vi.fn<(kind: string, signal: AbortSignal) => void>(),
}));
vi.mock('../../apps/extension/src/codex/bridge', () => ({
  localRequest: vi.fn(), localTranslationStream: vi.fn(),
}));
vi.mock('../../apps/extension/src/background/images/imageDownloader', () => ({
  createImageDownloader: () => ({ download }),
}));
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
  const suspend = vi.fn<(listener: () => void) => void>();
  vi.stubGlobal('chrome', { runtime: {
    onMessage: { addListener: vi.fn() }, onSuspend: { addListener: suspend },
  } } satisfies ExtensionBrowserApi);
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  download.mockImplementation(async (image, sender) => {
    await waiting;
    return { base64: btoa(sender.documentUrl + image.referrerPolicy), contentType: 'image/png' };
  });
  let loseLease = false;
  const link = vi.fn();
  const get = vi.fn();
  vi.mocked(localRequest).mockImplementation(async (path, body, signal) => {
    const ready = { enabled: true, available: true };
    if (path === 'image-jobs/claim') return { ...ready, job: claims.shift() ?? null };
    if (path === 'image-jobs/status') return { ...ready, counts: { running: 0, queued: 0 }, jobs: [{ ...page, state: 'queued' }] };
    if (path === 'image-jobs/heartbeat') return { ...ready, accepted: !loseLease };
    if (path === 'image-jobs/fail') return { accepted: true };
    if (path === 'image-jobs/cache-link') { link(body); return { linked: false }; }
    if (path === 'image-cache/get') {
      get(body);
      return new Promise(resolve => signal!.addEventListener('abort', () => resolve({ hit: false }), { once: true }));
    }
    throw new Error(path);
  });

  const { initializeBackground } = await import('../../apps/extension/src/background');
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    initializeBackground({ ensureHost: vi.fn(), closeHost: vi.fn(), matchesHostPort: () => false });
    await vi.waitFor(() => {
      expect(entered.mock.calls.map(([kind]) => kind).sort()).toEqual(['heavy', 'probe']);
      expect(download).toHaveBeenCalled();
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
    expect(download).toHaveBeenCalledTimes(transfers);
    if (!expire) expect(link.mock.calls[0]![0].cacheKey === get.mock.calls[0]![0].key).toBe(transfers === 1);
  } finally {
    for (const [stop] of suspend.mock.calls) stop();
    release();
  }
});
