import { afterEach, describe, expect, it, vi } from 'vitest';
import { DurableImageJobs, type DurableImageJob } from './durableImageJobs';
import type { ImageTarget, SiteAdapter } from '../types';
import type { ImageJobSubscriptionOptions } from '../../../codex/imageJobSubscription';
import type { ImageJobUpdate, ImagePreviewUpdate } from '../../../shared/imageJobEvents';
import { describeAutomaticJobs } from '../ui/automaticStatus';

const settle = async () => { for (let i = 0; i < 10; i += 1) await Promise.resolve(); };
function target(url: string, key = url): ImageTarget {
  let src = url;
  return { originalUrl: url, key, element: {
    isConnected: true, referrerPolicy: 'no-referrer', complete: false, naturalWidth: 0, naturalHeight: 0,
    getAttribute: (name: string) => name === 'src' ? src : null,
    setAttribute: (name: string, value: string) => { if (name === 'src') src = value; },
  } as unknown as HTMLImageElement };
}
function harness(initial = [target('https://reader.test/1.jpg')], decodePreview?: (image: string, type: 'image/png') => Promise<Blob>) {
  let targets = initial;
  let onChange = () => {};
  const unobserve = vi.fn();
  const adapter = {
    findImages: vi.fn(() => targets),
    observe: vi.fn(callback => { onChange = callback; return unobserve; }),
    applyImage: vi.fn((item: ImageTarget, url: string) => item.element.setAttribute('src', url)),
    restoreImages: vi.fn(() => { for (const item of targets) item.element.setAttribute('src', item.originalUrl); }),
  } as unknown as SiteAdapter;
  const transport = vi.fn<(path: string, body?: any) => Promise<any>>().mockResolvedValue({ enabled: true, available: true, jobs: [] });
  const status = { clear: vi.fn(), showJobs: vi.fn() };
  const urlApi = { createObjectURL: vi.fn((_blob: Blob | MediaSource) => 'blob:translated'), revokeObjectURL: vi.fn() };
  let subscriptionOptions: ImageJobSubscriptionOptions;
  const subscription = { setImageUrls: vi.fn(), disconnect: vi.fn() };
  const client = new DurableImageJobs(adapter, { transport, status, pageUrl: () => 'https://reader.test/chapter/1', visible: () => true, urlApi, decodePreview, subscriptionFactory: options => { subscriptionOptions = options; return subscription; } });
  return { client, adapter, transport, status, urlApi, unobserve, subscription, update: (event: ImageJobUpdate) => subscriptionOptions.onUpdate(event), health: (healthy: boolean) => subscriptionOptions.onHealthChange(healthy), change: () => onChange(), targets: (value: ImageTarget[]) => { targets = value; } };
}
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('durable image discovery and page lifecycle', () => {
  it('captures metadata during startup but waits for effective page permission before displaying cached pushes', async () => {
    const h = harness();
    h.transport.mockImplementation(async path => path === 'image-cache/get' ? png : ({ enabled: true, jobs: [completed] }));
    h.client.setEnabled(false); h.client.start(); h.client.prepareAdmission();
    h.update({ type: 'job-completed', job: completed }); await settle();
    expect(h.transport.mock.calls.some(([path]) => path === 'image-jobs/enqueue')).toBe(true);
    expect(h.transport.mock.calls.some(([path]) => path === 'image-cache/get')).toBe(false);
    expect(h.adapter.applyImage).not.toHaveBeenCalled();
    h.client.setEnabled(true); await settle();
    expect(h.adapter.applyImage).toHaveBeenCalledWith(expect.objectContaining({ originalUrl: completed.imageUrl }), 'blob:translated');
    h.client.stop();
  });

  it('does not rescan or restart polling when the visible state is unchanged', async () => {
    const h = harness(); h.client.start(); await settle();
    vi.mocked(h.adapter.findImages).mockClear();
    h.transport.mockClear(); h.subscription.setImageUrls.mockClear();
    for (let tick = 0; tick < 10; tick += 1) h.client.setVisible(true);
    await settle();
    expect(h.adapter.findImages).not.toHaveBeenCalled();
    expect(h.transport).not.toHaveBeenCalled();
    expect(h.subscription.setImageUrls).not.toHaveBeenCalled();
    h.client.stop();
  });

  it('retries failed registration promptly even when the event port is healthy and the DOM stays still', async () => {
    vi.useFakeTimers();
    const h = harness();
    h.transport.mockImplementation(async path => {
      if (path === 'image-jobs/enqueue') throw new Error('worker waking up');
      return { enabled: true, jobs: [] };
    });
    h.client.start(); h.health(true); await settle();
    h.transport.mockResolvedValue({ enabled: true, jobs: [] });
    await vi.advanceTimersByTimeAsync(1000); await settle();
    expect(h.transport.mock.calls.filter(([path]) => path === 'image-jobs/enqueue')).toHaveLength(2);
    h.client.stop();
  });

  it('an excluded page stays idle despite cached completion pushes until effective state permits it', async () => {
    const h = harness();
    h.client.setEnabled(false);
    h.client.start();
    h.change();
    h.update({ type: 'job-completed', job: completed });
    await settle();
    expect(h.transport).not.toHaveBeenCalled();
    expect(h.adapter.applyImage).not.toHaveBeenCalled();
    h.client.setEnabled(true);
    await settle();
    expect(h.transport.mock.calls.some(([path]) => path === 'image-jobs/enqueue')).toBe(true);
    h.client.stop();
  });

  it('registers more than eight incomplete images immediately, before shared state or image bytes', async () => {
    const images = Array.from({ length: 20 }, (_, index) => target(`https://reader.test/${index}.jpg`));
    const h = harness(images);
    h.transport.mockImplementation(() => new Promise(() => {}));
    h.client.start();
    expect(h.transport).toHaveBeenNthCalledWith(1, 'image-jobs/enqueue', { items: images.map(image => ({ imageUrl: image.originalUrl, pageUrl: 'https://reader.test/chapter/1', referrerPolicy: 'no-referrer' })) });
    expect(h.transport.mock.calls[0]?.length).toBe(2);
    expect(h.transport.mock.calls.some(([path]) => path === 'image-cache/get')).toBe(false);
    h.client.stop();
    expect(h.transport.mock.calls.some(([path]) => /cancel|translate|ocr/.test(path))).toBe(false);
  });

  it('pagehide flush captures a just-added image before the mutation microtask and never cancels accepted work', async () => {
    const h = harness([]);
    h.client.start();
    h.targets([target('https://reader.test/rapid.jpg')]);
    h.change();
    h.client.flush();
    h.client.setVisible(false);
    h.client.stop();
    expect(h.transport.mock.calls.filter(([path]) => path === 'image-jobs/enqueue')).toHaveLength(1);
    expect(h.transport.mock.calls.every(call => !call[0].includes('cancel') && call.length === 2)).toBe(true);
    await settle();
    expect(h.adapter.applyImage).not.toHaveBeenCalled();
  });

  it('hiding detaches the view but retains the durable registration and deduplicates on return', async () => {
    vi.useFakeTimers();
    const h = harness();
    h.client.start(); await settle();
    h.client.setVisible(false);
    const calls = h.transport.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5000);
    expect(h.transport).toHaveBeenCalledTimes(calls);
    expect(h.unobserve).toHaveBeenCalled();
    h.client.setVisible(true); await settle();
    expect(h.transport.mock.calls.filter(([path]) => path === 'image-jobs/enqueue')).toHaveLength(1);
    h.client.stop();
  });

  it('keeps admitted metadata when T9 is unavailable and does not enqueue it on every poll', async () => {
    vi.useFakeTimers();
    const h = harness();
    h.transport.mockResolvedValue({ enabled: true, available: false, jobs: [{ id: 'queued', imageUrl: 'https://reader.test/1.jpg', state: 'queued' }] });
    h.client.start(); await settle();
    await vi.advanceTimersByTimeAsync(3000); await settle();
    expect(h.transport.mock.calls.filter(([path]) => path === 'image-jobs/enqueue')).toHaveLength(1);
    h.client.stop();
  });

  it('server OFF declines unknown admission, blocks further registration, and allows ON to resume', async () => {
    const h = harness();
    h.transport.mockResolvedValue({ enabled: false, available: true, jobs: [] });
    h.client.start(); await settle();
    const calls = h.transport.mock.calls.length;
    h.change(); h.client.flush(); await settle();
    expect(h.transport).toHaveBeenCalledTimes(calls);
    expect(h.adapter.restoreImages).toHaveBeenCalled();
    h.transport.mockResolvedValue({ enabled: true, available: true, jobs: [] });
    h.client.setEnabled(true); await settle();
    expect(h.transport.mock.calls.filter(([path]) => path === 'image-jobs/enqueue')).toHaveLength(2);
    h.client.stop();
  });
});

const completed: DurableImageJob & { state: 'completed' } = { id: 'job-1', imageUrl: 'https://reader.test/1.jpg', state: 'completed', cacheKey: 'saved-key' };
const png = { hit: true, image: btoa(String.fromCharCode(137, 80, 78, 71, 13, 10, 26, 10)) };

describe('saved result display', () => {
  it('immediately retries a cache read invalidated by a quick tab switch instead of waiting for polling', async () => {
    vi.useFakeTimers();
    const h = harness();
    let finish: (reply: unknown) => void = () => {};
    let reads = 0;
    h.transport.mockImplementation(async path => {
      if (path !== 'image-cache/get') return { enabled: true, jobs: [completed] };
      reads += 1;
      return reads === 1 ? new Promise(resolve => { finish = resolve; }) : png;
    });
    h.client.start(); h.health(true); await settle();
    h.client.setVisible(false); h.client.setVisible(true); await settle();
    finish(png); await settle(); await settle();
    expect(reads).toBe(2);
    expect(h.adapter.applyImage).toHaveBeenCalledWith(expect.objectContaining({ originalUrl: completed.imageUrl }), 'blob:translated');
    h.client.stop();
  });

  it('polls completion and applies a saved PNG in the matching original IMG without translation', async () => {
    vi.useFakeTimers();
    const h = harness();
    h.transport.mockImplementation(async path => path === 'image-cache/get' ? png : ({ enabled: true, available: true, jobs: [path === 'image-jobs/enqueue' ? { ...completed, state: 'queued' } : completed] }));
    h.client.start(); await settle();
    await vi.advanceTimersByTimeAsync(1000); await settle();
    expect(h.transport).toHaveBeenCalledWith('image-cache/get', { key: 'saved-key' });
    expect(h.adapter.applyImage).toHaveBeenCalledWith(expect.objectContaining({ originalUrl: completed.imageUrl }), 'blob:translated');
    expect(h.transport.mock.calls.some(([path]) => path === 'translate' || path === 'ocr')).toBe(false);
    h.client.setEnabled(false);
    expect(h.adapter.restoreImages).toHaveBeenCalled();
    expect(h.urlApi.revokeObjectURL).toHaveBeenCalledWith('blob:translated');
    h.client.stop();
  });

  it('releases an offscreen PNG and reads T9 again on return without cancel or re-enqueue', async () => {
    vi.useFakeTimers();
    const original = target(completed.imageUrl);
    const h = harness([original]);
    h.transport.mockImplementation(async path => path === 'image-cache/get' ? png : ({ enabled: true, available: true, jobs: [completed] }));
    h.client.start(); await settle();
    expect(original.element.getAttribute('src')).toBe('blob:translated');
    h.targets([]); h.change(); await settle();
    expect(original.element.getAttribute('src')).toBe(original.originalUrl);
    expect(h.urlApi.revokeObjectURL).toHaveBeenCalledWith('blob:translated');
    h.targets([original]); h.change(); await settle();
    expect(original.element.getAttribute('src')).toBe('blob:translated');
    expect(h.transport.mock.calls.filter(([path]) => path === 'image-cache/get')).toHaveLength(2);
    expect(h.transport.mock.calls.filter(([path]) => path === 'image-jobs/enqueue')).toHaveLength(1);
    expect(h.transport.mock.calls.some(([path]) => /cancel|translate|ocr/.test(path))).toBe(false);
    h.client.stop();
  });

  it('discards a saved result if the IMG was recycled for another original while cache retrieval was pending', async () => {
    const original = target(completed.imageUrl);
    const h = harness([original]);
    let finish: (reply: unknown) => void = () => {};
    h.transport.mockImplementation(async path => path === 'image-cache/get' ? await new Promise(resolve => { finish = resolve; }) : ({ enabled: true, jobs: [completed] }));
    h.client.start(); await settle();
    original.element.setAttribute('src', 'https://reader.test/2.jpg');
    h.targets([{ ...original, key: 'page-2', originalUrl: 'https://reader.test/2.jpg' }]);
    finish(png); await settle();
    expect(h.adapter.applyImage).not.toHaveBeenCalled();
    expect(h.urlApi.createObjectURL).not.toHaveBeenCalled();
    h.client.stop();
  });

  it('OFF does not cancel a cache request but prevents its late result from replacing the restored image', async () => {
    const h = harness();
    let finish: (reply: unknown) => void = () => {};
    h.transport.mockImplementation(async path => path === 'image-cache/get' ? await new Promise(resolve => { finish = resolve; }) : ({ enabled: true, jobs: [completed] }));
    h.client.start(); await settle();
    h.client.setEnabled(false);
    finish(png); await settle();
    expect(h.adapter.applyImage).not.toHaveBeenCalled();
    expect(h.transport.mock.calls.some(([path]) => path.includes('cancel'))).toBe(false);
    h.client.stop();
  });

  it('a missing T9 file re-enqueues its URL rather than starting a page-owned pipeline', async () => {
    const h = harness();
    h.transport.mockImplementation(async path => path === 'image-cache/get' ? { hit: false } : ({ enabled: true, jobs: [completed] }));
    h.client.start(); await settle();
    expect(h.transport.mock.calls.filter(([path]) => path === 'image-jobs/enqueue')).toHaveLength(2);
    expect(h.adapter.applyImage).not.toHaveBeenCalled();
    h.client.stop();
  });
});

const started = (generation = 'g1'): ImageJobUpdate => ({ type: 'job-started', jobId: completed.id, imageUrl: completed.imageUrl, generation });
const preview = (sequence = 1, generation = 'g1'): ImagePreviewUpdate => ({
  type: 'image-preview', jobId: completed.id, imageUrl: completed.imageUrl, generation,
  preview: { sequence, image: png.image, contentType: 'image/png', translated: sequence, total: 10 },
});
function numberedUrls(h: ReturnType<typeof harness>) {
  let count = 0;
  h.urlApi.createObjectURL.mockImplementation(() => `blob:frame-${++count}`);
}

describe('push completion and progressive preview display', () => {
  it('decodes both preview and saved bytes without mapping a string once per byte', async () => {
    const bytes = Buffer.from([...Array(256).keys()]);
    const image = bytes.toString('base64');
    const h = harness();
    numberedUrls(h);
    h.transport.mockImplementation(async path => path === 'image-cache/get' ? { hit: true, image } : { enabled: true, jobs: [] });
    h.client.start(); await settle();
    const conversion = vi.spyOn(Uint8Array, 'from');
    h.update(started());
    const frame = preview();
    h.update({ ...frame, preview: { ...frame.preview, image } }); await settle();
    h.update({ type: 'job-completed', job: completed }); await settle();
    expect(h.urlApi.createObjectURL).toHaveBeenCalledTimes(2);
    expect(conversion.mock.calls.some(([source, map]) => typeof source === 'string' && typeof map === 'function')).toBe(false);
    for (const [blob] of h.urlApi.createObjectURL.mock.calls) {
      if (!(blob instanceof Blob)) throw new Error('Expected image data');
      expect(blob.type).toBe('image/png');
      expect(Buffer.from(await blob.arrayBuffer())).toEqual(bytes);
    }
    h.client.stop();
  });

  it('applies completion immediately through T9 without waiting for the poll timer', async () => {
    vi.useFakeTimers();
    const h = harness();
    h.transport.mockImplementation(async path => path === 'image-cache/get' ? png : ({ enabled: true, jobs: [] }));
    h.client.start(); await settle();
    h.transport.mockClear();
    h.update({ type: 'job-completed', job: completed }); await settle();
    expect(h.transport).toHaveBeenCalledWith('image-cache/get', { key: completed.cacheKey });
    expect(h.transport.mock.calls.some(([path]) => path === 'image-jobs/status')).toBe(false);
    expect(h.adapter.applyImage).toHaveBeenCalledWith(expect.objectContaining({ originalUrl: completed.imageUrl }), 'blob:translated');
    h.client.stop();
  });

  it('requires authoritative started, rejects stale sequence/generation, and retracts invalidated previews', async () => {
    const original = target(completed.imageUrl);
    const h = harness([original]); numberedUrls(h);
    h.client.start(); await settle();
    h.update(preview()); await settle();
    expect(h.urlApi.createObjectURL).not.toHaveBeenCalled();
    h.update(started()); h.update(preview(2)); await settle();
    expect(original.element.getAttribute('src')).toBe('blob:frame-1');
    expect(h.status.showJobs).toHaveBeenLastCalledWith(expect.any(Array), true, 1, { translated: 2, total: 10 });
    h.update(preview(1)); await settle();
    expect(h.urlApi.createObjectURL).toHaveBeenCalledTimes(1);
    h.update(started('g2')); h.update(preview(9, 'g1')); h.update(preview(1, 'g2')); await settle();
    expect(original.element.getAttribute('src')).toBe('blob:frame-2');
    h.update({ type: 'preview-invalidated', jobId: completed.id, imageUrl: completed.imageUrl, generation: 'g1' });
    expect(original.element.getAttribute('src')).toBe('blob:frame-2');
    h.update({ type: 'preview-invalidated', jobId: completed.id, imageUrl: completed.imageUrl, generation: 'g2' });
    expect(original.element.getAttribute('src')).toBe(original.originalUrl);
    h.update(preview(2, 'g2')); await settle();
    expect(h.urlApi.createObjectURL).toHaveBeenCalledTimes(2);
    expect(h.status.showJobs).toHaveBeenLastCalledWith(expect.arrayContaining([expect.objectContaining({ state: 'running', stage: '预览已撤回，等待后台结果' })]), true, 1, undefined);
    h.client.stop();
  });

  it('blocks late async decode and always places saved final above partial frames', async () => {
    const finishes: ((blob: Blob) => void)[] = [];
    const original = target(completed.imageUrl);
    const h = harness([original], () => new Promise(resolve => finishes.push(resolve))); numberedUrls(h);
    h.transport.mockImplementation(async path => path === 'image-cache/get' ? png : ({ enabled: true, jobs: [] }));
    h.client.start(); await settle(); h.update(started());
    h.update(preview(1)); h.update(preview(2));
    finishes[1]!(new Blob(['two'])); await settle();
    expect(original.element.getAttribute('src')).toBe('blob:frame-1');
    finishes[0]!(new Blob(['one'])); await settle();
    expect(h.urlApi.createObjectURL).toHaveBeenCalledTimes(1);
    h.update(preview(3));
    h.update({ type: 'job-completed', job: completed }); await settle();
    expect(original.element.getAttribute('src')).toBe('blob:frame-2');
    expect(h.urlApi.revokeObjectURL).toHaveBeenCalledWith('blob:frame-1');
    finishes[2]!(new Blob(['late'])); await settle();
    h.update(preview(4)); await settle();
    expect(original.element.getAttribute('src')).toBe('blob:frame-2');
    expect(h.urlApi.createObjectURL).toHaveBeenCalledTimes(2);
    expect(h.status.showJobs).toHaveBeenLastCalledWith(expect.arrayContaining([expect.objectContaining({ state: 'completed' })]), true, 1, undefined);
    h.client.stop();
  });

  it('hidden views release partial bytes, restore the original, and accept a replay on return without cancelling work', async () => {
    const original = target(completed.imageUrl);
    const h = harness([original]); numberedUrls(h);
    h.client.start(); await settle(); h.update(started()); h.update(preview()); await settle();
    h.client.setVisible(false);
    expect(original.element.getAttribute('src')).toBe(original.originalUrl);
    expect(h.urlApi.revokeObjectURL).toHaveBeenCalledWith('blob:frame-1');
    expect(h.subscription.disconnect).toHaveBeenCalled();
    h.update(preview(2)); await settle();
    expect(h.urlApi.createObjectURL).toHaveBeenCalledTimes(1);
    h.client.setVisible(true); await settle(); h.update(started()); h.update(preview()); await settle();
    expect(original.element.getAttribute('src')).toBe('blob:frame-2');
    expect(h.transport.mock.calls.filter(([path]) => path === 'image-jobs/enqueue')).toHaveLength(1);
    expect(h.transport.mock.calls.some(([path]) => /cancel|translate|ocr/.test(path))).toBe(false);
    h.client.stop();
  });

  it('OFF and recycled image identities reject pending decoded previews', async () => {
    const finishes: ((blob: Blob) => void)[] = [];
    const original = target(completed.imageUrl);
    const h = harness([original], () => new Promise(resolve => finishes.push(resolve)));
    h.client.start(); await settle(); h.update(started()); h.update(preview());
    original.element.setAttribute('src', 'https://reader.test/new.jpg');
    h.targets([{ ...original, key: 'new', originalUrl: 'https://reader.test/new.jpg' }]);
    finishes[0]!(new Blob(['wrong image'])); await settle();
    expect(h.adapter.applyImage).not.toHaveBeenCalled();
    original.element.setAttribute('src', original.originalUrl); h.targets([original]);
    h.update(preview(2)); h.client.setEnabled(false);
    finishes[1]!(new Blob(['after off'])); await settle();
    expect(h.urlApi.createObjectURL).not.toHaveBeenCalled();
    h.client.stop();
  });

  it('new authoritative generation clears a previous final seal; invalidation before any frame retires that generation', async () => {
    const h = harness(); numberedUrls(h);
    h.transport.mockImplementation(async path => path === 'image-cache/get' ? png : ({ enabled: true, jobs: [] }));
    h.client.start(); await settle(); h.update(started()); h.update({ type: 'job-completed', job: completed }); await settle();
    h.update(started('g2'));
    expect(h.urlApi.revokeObjectURL).toHaveBeenCalledWith('blob:frame-1');
    h.update(preview(1, 'g2')); await settle();
    expect(h.urlApi.createObjectURL).toHaveBeenCalledTimes(2);
    h.update(started('g3'));
    h.update({ type: 'preview-invalidated', jobId: completed.id, imageUrl: completed.imageUrl, generation: 'g3' });
    h.update(preview(1, 'g3')); await settle();
    expect(h.urlApi.createObjectURL).toHaveBeenCalledTimes(2);
    h.client.stop();
  });

  it('a failed background job withdraws its partial image and never reports it as saved', async () => {
    vi.useFakeTimers();
    const original = target(completed.imageUrl);
    const h = harness([original]); numberedUrls(h);
    h.client.start(); await settle(); h.update(started()); h.update(preview()); await settle();
    h.transport.mockResolvedValue({ enabled: true, jobs: [{ id: completed.id, imageUrl: completed.imageUrl, state: 'failed', error: '翻译失败' }] });
    await vi.advanceTimersByTimeAsync(1000); await settle();
    expect(original.element.getAttribute('src')).toBe(original.originalUrl);
    expect(h.urlApi.revokeObjectURL).toHaveBeenCalledWith('blob:frame-1');
    expect(h.status.showJobs).toHaveBeenLastCalledWith(expect.arrayContaining([expect.objectContaining({ state: 'failed' })]), true, 1, undefined);
    h.update(preview(2)); await settle();
    expect(h.urlApi.createObjectURL).toHaveBeenCalledTimes(1);
    h.client.stop();
  });

  it('uses twelve-second checks with a healthy port and one-second fallback after disconnect', async () => {
    vi.useFakeTimers();
    const h = harness(); h.client.start(); await settle();
    h.health(true); h.transport.mockClear();
    await vi.advanceTimersByTimeAsync(11000);
    expect(h.transport).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.transport).toHaveBeenCalledWith('image-jobs/status', { imageUrls: [completed.imageUrl] });
    h.transport.mockClear(); h.health(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(h.transport).toHaveBeenCalledWith('image-jobs/status', { imageUrls: [completed.imageUrl] });
    h.client.stop();
  });
});


describe('current-view status projection', () => {
  const previousFailure: DurableImageJob = { id: 'past-job', imageUrl: 'https://reader.test/past.jpg', state: 'failed', error: '中性测试中的上次失败', updatedAt: '2026-09-02T10:05:00Z' };
  const currentSaved: DurableImageJob & { state: 'completed' } = { ...completed, id: 'current-job', imageUrl: 'https://reader.test/current.jpg' };

  it('SPA image replacement hides the old failure while preserving its history without retrying it', async () => {
    const past = target(previousFailure.imageUrl);
    const current = target(currentSaved.imageUrl);
    const h = harness([past]);
    h.transport.mockImplementation(async path => path === 'image-cache/get' ? png : ({ enabled: true, jobs: [previousFailure, currentSaved] }));
    h.client.start(); await settle();
    expect(h.status.showJobs).toHaveBeenLastCalledWith([previousFailure], true, 1, undefined);
    h.targets([current]); h.change(); await settle();
    expect(h.status.showJobs).toHaveBeenLastCalledWith([currentSaved], true, 1, undefined);
    const shown = describeAutomaticJobs(h.status.showJobs.mock.calls.at(-1)![0]);
    expect(shown?.text).toContain('已保存到 T9');
    expect(shown?.text).not.toContain('失败');
    h.targets([past]); h.change(); await settle();
    expect(h.status.showJobs).toHaveBeenLastCalledWith([previousFailure], true, 1, undefined);
    expect(h.transport.mock.calls.filter(([path]) => path === 'image-jobs/enqueue')).toHaveLength(2);
    expect(h.transport.mock.calls.some(([path]) => /retry|cancel|translate|ocr/.test(path))).toBe(false);
    h.client.stop();
  });

  it('clears the corner status when images scroll out, including later historical completion pushes', async () => {
    const h = harness();
    h.client.start(); await settle();
    h.status.clear.mockClear(); h.status.showJobs.mockClear();
    h.targets([]); h.change(); await settle();
    expect(h.status.clear).toHaveBeenCalled();
    h.update({ type: 'job-completed', job: completed }); await settle();
    expect(h.status.showJobs).not.toHaveBeenCalled();
    expect(h.transport.mock.calls.some(([path]) => path === 'image-cache/get')).toBe(false);
    h.client.stop();
  });

  it('reports same-view saved and failed images separately instead of calling the whole view failed', async () => {
    const h = harness([target(previousFailure.imageUrl), target(currentSaved.imageUrl)]);
    h.transport.mockImplementation(async path => path === 'image-cache/get' ? png : ({ enabled: true, jobs: [previousFailure, currentSaved] }));
    h.client.start(); await settle();
    const jobs = h.status.showJobs.mock.calls.at(-1)![0] as DurableImageJob[];
    expect(jobs).toEqual([previousFailure, currentSaved]);
    const shown = describeAutomaticJobs(jobs);
    expect(shown?.text).toContain('已保存到 T9 · 1 张译图');
    expect(shown?.text).toContain('另有 1 张上次处理失败');
    expect(shown?.failed).toBe(false);
    h.client.stop();
  });

  it('labels persisted failure time separately from a current connection error', () => {
    const previous = describeAutomaticJobs([previousFailure]);
    expect(previous?.text).toMatch(/上次处理失败（.+）/);
    expect(previous?.text).toContain(previousFailure.error);
    const connection = describeAutomaticJobs([{ id: 'connection', imageUrl: '', state: 'failed', error: '本机连接暂时中断' }]);
    expect(connection?.text).toBe('后台连接异常 · 本机连接暂时中断');
    expect(connection?.text).not.toContain('上次处理失败');
    expect(connection?.failed).toBe(true);
  });
});

describe('retry cleanup synchronization', () => {
  it('clears a stale failure from URL-scoped status and suppresses repeated automatic admission until a new manual job appears', async () => {
    vi.useFakeTimers();
    const h = harness();
    const oldFailure: DurableImageJob = { id: 'failed-before-cleanup', imageUrl: completed.imageUrl, state: 'failed', error: '中性失败记录' };
    h.transport.mockResolvedValue({ enabled: true, jobs: [oldFailure] });
    h.client.start(); await settle();
    h.transport.mockResolvedValue({ enabled: true, jobs: [], clearedImageUrls: [completed.imageUrl] });
    await vi.advanceTimersByTimeAsync(1000); await settle();
    h.status.showJobs.mockClear(); h.status.clear.mockClear();
    h.change(); h.client.flush(); await settle();
    await vi.advanceTimersByTimeAsync(3000);
    expect(h.status.clear).toHaveBeenCalled();
    expect(h.status.showJobs).not.toHaveBeenCalled();
    expect(h.transport.mock.calls.filter(([path]) => path === 'image-jobs/enqueue')).toHaveLength(1);
    expect(h.transport).toHaveBeenCalledWith('image-jobs/status', { imageUrls: [completed.imageUrl] });
    h.update({ type: 'job-completed', job: { ...completed, id: oldFailure.id } }); await settle();
    expect(h.transport.mock.calls.some(([path]) => path === 'image-cache/get')).toBe(false);
    const manuallyRetried: DurableImageJob = { ...oldFailure, state: 'queued', error: undefined };
    h.transport.mockResolvedValue({ enabled: true, jobs: [manuallyRetried], clearedImageUrls: [] });
    await vi.advanceTimersByTimeAsync(1000); await settle();
    expect(h.status.showJobs).toHaveBeenLastCalledWith([manuallyRetried], true, 1, undefined);
    expect(h.transport.mock.calls.filter(([path]) => path === 'image-jobs/enqueue')).toHaveLength(1);
    expect(h.transport.mock.calls.some(([path]) => /cancel|retry|translate|ocr/.test(path))).toBe(false);
    h.client.stop();
  });

  it('enqueue suppression remains quiet and a late pre-cleanup enqueue response cannot restore its old failure', async () => {
    vi.useFakeTimers();
    const h = harness();
    let finishEnqueue: (reply: unknown) => void = () => {};
    h.transport.mockImplementation(async path => path === 'image-jobs/enqueue'
      ? await new Promise(resolve => { finishEnqueue = resolve; })
      : ({ enabled: true, jobs: [], clearedImageUrls: [completed.imageUrl] }));
    h.client.start(); await settle();
    finishEnqueue({ enabled: true, jobs: [{ ...completed, state: 'failed', cacheKey: undefined, error: 'late old failure' }] });
    await settle();
    h.status.showJobs.mockClear();
    h.change(); await settle(); await vi.advanceTimersByTimeAsync(2000);
    expect(h.status.showJobs).not.toHaveBeenCalled();
    expect(h.transport.mock.calls.filter(([path]) => path === 'image-jobs/enqueue')).toHaveLength(1);
    h.client.stop();

    const declined = harness();
    declined.transport.mockResolvedValue({ enabled: true, jobs: [], clearedImageUrls: [completed.imageUrl] });
    declined.client.start(); await settle();
    declined.status.showJobs.mockClear(); declined.change(); await settle();
    expect(declined.status.showJobs).not.toHaveBeenCalled();
    expect(declined.transport.mock.calls.filter(([path]) => path === 'image-jobs/enqueue')).toHaveLength(1);
    declined.client.stop();
  });

  it('withdraws only the cleared preview, preserves an existing completed image, and permits a new started generation', async () => {
    vi.useFakeTimers();
    const first = target(completed.imageUrl);
    const saved = target('https://reader.test/already-saved.jpg');
    const otherCompleted: DurableImageJob & { state: 'completed' } = { ...completed, id: 'saved-other', imageUrl: saved.originalUrl, cacheKey: 'saved-other-key' };
    const h = harness([first, saved]); numberedUrls(h);
    h.transport.mockImplementation(async path => path === 'image-cache/get' ? png : ({ enabled: true, jobs: [otherCompleted] }));
    h.client.start(); await settle(); h.update(started()); h.update(preview()); await settle();
    const savedBlob = saved.element.getAttribute('src');
    const partialBlob = first.element.getAttribute('src');
    h.transport.mockImplementation(async path => path === 'image-cache/get' ? png : ({ enabled: true, jobs: [otherCompleted], clearedImageUrls: [completed.imageUrl, saved.originalUrl] }));
    await vi.advanceTimersByTimeAsync(1000); await settle();
    expect(first.element.getAttribute('src')).toBe(first.originalUrl);
    expect(saved.element.getAttribute('src')).toBe(savedBlob);
    expect(h.urlApi.revokeObjectURL).toHaveBeenCalledWith(partialBlob);
    expect(h.urlApi.revokeObjectURL).not.toHaveBeenCalledWith(savedBlob);
    expect(h.status.showJobs).toHaveBeenLastCalledWith([otherCompleted], true, 1, undefined);
    h.update(started()); h.update(preview(2)); await settle();
    expect(first.element.getAttribute('src')).toBe(first.originalUrl);
    h.update(started('manual-retry-generation')); h.update(preview(1, 'manual-retry-generation')); await settle();
    expect(first.element.getAttribute('src')).toMatch(/^blob:/);
    expect(saved.element.getAttribute('src')).toBe(savedBlob);
    expect(h.transport.mock.calls.filter(([path]) => path === 'image-jobs/enqueue')).toHaveLength(1);
    expect(h.transport.mock.calls.some(([path]) => /cancel|retry|translate|ocr/.test(path))).toBe(false);
    h.client.stop();
  });
});

describe('fast cached-image return with fresh permission', () => {
  it('keeps the decoded image across a visibility permission check and avoids a second disk/message transfer', async () => {
    const h = harness();
    h.transport.mockImplementation(async path => path === 'image-cache/get' ? png : ({ enabled: true, jobs: [completed] }));
    h.client.start(); await settle();
    expect(h.transport.mock.calls.filter(([path]) => path === 'image-cache/get')).toHaveLength(1);
    h.client.setVisible(false);
    h.client.setEnabled(false, true);
    expect(h.urlApi.revokeObjectURL).not.toHaveBeenCalled();
    vi.mocked(h.adapter.applyImage).mockClear();
    h.client.setVisible(true); await settle();
    expect(h.adapter.applyImage).not.toHaveBeenCalled();
    h.client.setEnabled(true); await settle();
    expect(h.adapter.applyImage).toHaveBeenCalledWith(expect.anything(), 'blob:translated');
    expect(h.transport.mock.calls.filter(([path]) => path === 'image-cache/get')).toHaveLength(1);
    expect(h.urlApi.createObjectURL).toHaveBeenCalledTimes(1);
    h.client.stop();
  });

  it('a confirmed OFF clears retained images even when a pending permission check already disabled display', async () => {
    const h = harness();
    h.transport.mockImplementation(async path => path === 'image-cache/get' ? png : ({ enabled: true, jobs: [completed] }));
    h.client.start(); await settle();
    h.client.setVisible(false); h.client.setEnabled(false, true);
    expect(h.urlApi.revokeObjectURL).not.toHaveBeenCalled();
    h.client.setEnabled(false);
    expect(h.urlApi.revokeObjectURL).toHaveBeenCalledWith('blob:translated');
    h.client.stop();
  });

  it.each(['hit', 'miss', 'error'])('discards a late cache %s when polling finds a newer result at the same key', async outcome => {
    vi.useFakeTimers();
    const h = harness();
    let finished!: () => void;
    let job = { ...completed, updatedAt: 1 };
    let reads = 0;
    h.transport.mockImplementation(async path => {
      if (path !== 'image-cache/get') return { enabled: true, jobs: [{ ...job }] };
      if (++reads > 1) return { hit: true, image: 'Ag==' };
      return new Promise((resolve, reject) => {
        finished = () => outcome === 'error' ? reject(new Error('old read failed'))
          : resolve({ hit: outcome === 'hit', image: 'AQ==' });
      });
    });
    h.client.start(); await settle();
    expect(reads).toBe(1);
    job = { ...job, updatedAt: 2 };
    await vi.advanceTimersByTimeAsync(1000);
    expect(reads).toBe(1);
    finished(); await settle();

    expect(reads).toBe(2);
    expect(h.urlApi.createObjectURL).toHaveBeenCalledOnce();
    const created: readonly unknown[] = h.urlApi.createObjectURL.mock.calls[0]!;
    const image = created[0];
    if (!(image instanceof Blob)) throw new Error('Expected image data');
    expect(Buffer.from(await image.arrayBuffer())).toEqual(Buffer.from([2]));
    expect(h.adapter.applyImage).toHaveBeenCalledWith(expect.anything(), 'blob:translated');
    expect(h.transport.mock.calls.filter(([path]) => path === 'image-jobs/enqueue')).toHaveLength(1);
    expect(h.status.showJobs).not.toHaveBeenCalledWith([expect.objectContaining({ id: 'connection' })], expect.anything());
    await vi.advanceTimersByTimeAsync(1000);
    expect(reads).toBe(2);
    h.client.stop();
  });

  it('replaces retained bytes when a retranslation updates the same content cache key', async () => {
    const h = harness();
    h.transport.mockImplementation(async path => path === 'image-cache/get' ? png : ({ enabled: true, jobs: [{ ...completed, updatedAt: 1 }] }));
    h.client.start(); await settle();
    h.update({ type: 'job-completed', job: { ...completed, state: 'completed', updatedAt: 2 } }); await settle();
    expect(h.urlApi.revokeObjectURL).toHaveBeenCalledWith('blob:translated');
    expect(h.transport.mock.calls.filter(([path]) => path === 'image-cache/get')).toHaveLength(2);
    h.client.stop();
  });
});
