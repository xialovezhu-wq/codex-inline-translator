import { expect, it, vi } from 'vitest';
import { initializeBackground } from '../../apps/extension/src/background';
import { handleCodexMessage, localRequest } from '../../apps/extension/src/codex/bridge';
import type { ExtensionBrowserApi } from '../../apps/extension/src/shared/extensionRuntime';

vi.mock('../../apps/extension/src/codex/bridge', () => ({
  handleCodexMessage: vi.fn(), localRequest: vi.fn(), localTranslationStream: vi.fn(),
}));
vi.mock('../../apps/extension/src/background/images/imageDownloader', () => ({
  createImageDownloader: () => ({
    download: async () => ({ base64: 'b3JpZ2luYWw=', contentType: 'image/png' }),
  }),
}));

it('links an admitted image outside the recent queue even after the tab closes and while claims are blocked', async () => {
  const job = { id: 'old', imageUrl: 'https://images.test/old.png', pageUrl: 'https://reader.test/book', state: 'queued' };
  const messages = vi.fn();
  const suspend = vi.fn();
  vi.stubGlobal('chrome', { runtime: {
    onMessage: { addListener: messages }, onSuspend: { addListener: suspend },
  } } satisfies ExtensionBrowserApi);
  const linked = vi.fn();
  let release!: () => void;
  const busy = new Promise<void>(resolve => { release = resolve; });
  vi.mocked(localRequest).mockImplementation(async (path, body) => {
    if (path === 'image-jobs/claim') await busy;
    if (path === 'image-jobs/cache-link') { linked(body); return { linked: true }; }
    // The recent status list is bounded and may omit a newly revisited old image.
    return { available: true, enabled: true, jobs: [], counts: { running: 0, queued: 0 } };
  });
  vi.mocked(handleCodexMessage).mockResolvedValue({ ok: true, data: { jobs: [job] } });
  const closedTab = vi.fn(() => { throw new Error('tab closed'); });
  try {
    initializeBackground({ ensureHost: vi.fn(), closeHost: vi.fn(), matchesHostPort: () => false });
    const message = { action: 'CODEX_LOCAL', args: { path: 'image-jobs/enqueue', body: { items: [job] } } };
    for (const [receive] of messages.mock.calls) receive(message, {}, closedTab);
    await vi.waitFor(() => expect(linked).toHaveBeenCalledWith({
      id: job.id, imageUrl: job.imageUrl, cacheKey: expect.stringMatching(/^[a-f0-9]{64}$/),
    }));
    expect(closedTab).toHaveBeenCalledOnce();
    expect(vi.mocked(localRequest).mock.calls.some(([path]) => path === 'image-jobs/claim')).toBe(true);
  } finally {
    for (const [stop] of suspend.mock.calls) stop();
    release();
    vi.unstubAllGlobals();
  }
});
