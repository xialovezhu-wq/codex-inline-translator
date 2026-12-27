import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { callCodex } from '../../apps/extension/src/codex/bridge';
import { createGenericAdapter } from '../../apps/extension/src/content/adapters/generic';
import type { ImageTarget } from '../../apps/extension/src/content/core/types';

vi.mock('../../apps/extension/src/codex/bridge', () => ({ callCodex: vi.fn() }));
vi.mock('../../apps/extension/src/content/adapters/generic', () => ({ createGenericAdapter: vi.fn() }));
vi.mock(import('../../apps/extension/src/content/core/ui'), async (load) => ({ ...await load(), injectStyles() {} }));
vi.mock('../../apps/extension/src/content/core/ui/automaticStatus', () => ({
  AutomaticImageStatus: class { showJobs() {} clear() {} },
}));

afterEach(() => {
  window.dispatchEvent(new Event('pagehide'));
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetAllMocks();
  vi.resetModules();
});

async function start() {
  vi.useFakeTimers();
  const page = new URL('https://reader.test/chapter/1');
  const doc = Object.assign(new EventTarget(), { visibilityState: 'visible', hasFocus: () => false });
  vi.stubGlobal('window', Object.assign(new EventTarget(), { setTimeout, clearTimeout }));
  vi.stubGlobal('document', doc);
  vi.stubGlobal('location', page);
  const imageUrl = 'https://reader.test/1.jpg';
  let src = imageUrl;
  const target: ImageTarget = {
    originalUrl: imageUrl, key: imageUrl,
    element: { isConnected: true, getAttribute: (key: string) => key === 'src' ? src : null } as unknown as HTMLImageElement,
  };
  vi.mocked(createGenericAdapter).mockReturnValue({
    match: () => true,
    findImages: () => [target],
    observe: () => () => {},
    createUiAnchor: () => { throw new Error('Unexpected manual controls'); },
    applyImage: (_, url) => { src = url; },
    restoreImages: () => { src = imageUrl; },
  });
  // The queue can reply immediately even when the current page permission is still unknown.
  const pending: ((state: { enabled: boolean }) => void)[] = [];
  const read = vi.fn(() => ({ hit: true, image: 'AQI=' }));
  const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:translated');
  vi.mocked(callCodex).mockImplementation(async path => {
    if (path.startsWith('state?')) return new Promise<{ enabled: boolean }>(resolve => pending.push(resolve));
    if (path === 'image-cache/get') return read();
    if (path === 'diagnostic') return {};
    if (path !== 'image-jobs/enqueue' && path !== 'image-jobs/status') throw new Error('Unexpected route ' + path);
    return { enabled: true, jobs: [{ id: 'saved', imageUrl, state: 'completed', cacheKey: 'key' }] };
  });
  await import('../../apps/extension/src/content/index');
  await vi.advanceTimersByTimeAsync(0);
  return {
    page, imageUrl, read, revoke, source: () => src,
    async answer(enabled: boolean) {
      expect(pending).toHaveLength(1);
      pending.shift()!({ enabled });
      await vi.advanceTimersByTimeAsync(0);
    },
    visible(show: boolean) {
      doc.visibilityState = show ? 'visible' : 'hidden';
      doc.dispatchEvent(new Event('visibilitychange'));
    },
  };
}

let h: Awaited<ReturnType<typeof start>>;
beforeEach(async () => { h = await start(); });

it('registers the first image before page state resolves and displays it only with permission, even without focus', async () => {
  expect(callCodex).toHaveBeenCalledWith('image-jobs/enqueue', {
    items: [expect.objectContaining({ imageUrl: h.imageUrl, pageUrl: h.page.href })],
  });
  expect(h.read).not.toHaveBeenCalled();
  expect(h.source()).toBe(h.imageUrl);
  await h.answer(true);
  expect(h.source()).toBe('blob:translated');
});

it('reuses the decoded result only after rechecking the page and ignores stale permission replies', async () => {
  await h.answer(true);
  expect(h.source()).toBe('blob:translated');
  h.visible(false);
  h.visible(true);
  expect(h.source()).toBe(h.imageUrl);
  await h.answer(true);
  expect(h.source()).toBe('blob:translated');
  expect(h.read).toHaveBeenCalledOnce();
  expect(h.revoke).not.toHaveBeenCalled();

  h.visible(false);
  h.visible(true);
  h.visible(false);
  await h.answer(true);
  expect(h.source()).toBe(h.imageUrl);
  h.visible(true);
  await h.answer(false);
  expect(h.source()).toBe(h.imageUrl);
  expect(h.revoke).toHaveBeenCalledWith('blob:translated');
});
