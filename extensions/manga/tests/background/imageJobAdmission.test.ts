import { expect, it, vi } from 'vitest';
import { imageJobHttp } from './imageJobHttp';

it('links an admitted image outside the recent queue even after the tab closes and while claims are blocked', async () => {
  const job = { id: 'old', imageUrl: 'https://images.test/old.png', pageUrl: 'https://reader.test/book', state: 'queued' };
  const linked = vi.fn();
  const claim = vi.fn();
  let release!: () => void;
  const busy = new Promise<void>(resolve => { release = resolve; });
  const http = imageJobHttp(job.imageUrl, async (path, body) => {
    if (path === 'image-jobs/claim') { claim(); await busy; }
    if (path === 'image-jobs/cache-link') { linked(body); return { linked: true }; }
    if (path === 'image-jobs/enqueue') return { jobs: [job] };
    // An older queued image can be absent from the bounded recent status list.
    return { available: true, enabled: true, jobs: [], counts: { running: 1, queued: 0 } };
  });
  const closedTab = vi.fn(() => { throw new Error('tab closed'); });
  try {
    const { initializeBackground } = await import('../../apps/extension/src/background');
    initializeBackground({ ensureHost: vi.fn(), closeHost: vi.fn(), matchesHostPort: () => false });
    http.send({ action: 'CODEX_LOCAL', args: { path: 'image-jobs/enqueue', body: { items: [job] } } }, closedTab);
    await vi.waitFor(() => expect(linked).toHaveBeenCalledWith({
      id: job.id, imageUrl: job.imageUrl, cacheKey: expect.stringMatching(/^[a-f0-9]{64}$/),
    }));
    expect(closedTab).toHaveBeenCalledOnce();
    expect(claim).toHaveBeenCalled();
    expect(http.download).toHaveBeenCalledOnce();
  } finally {
    http.stop();
    release();
    vi.unstubAllGlobals();
  }
});
