import { afterEach, describe, expect, it, vi } from 'vitest';
import { createGenericAdapter } from '../adapters/generic';
import { ImageTranslationController } from './translation/imageTranslationController';
import type { ImageTranslationExecutionArbiter } from './translation/imageTranslationExecutionArbiter';
import { PhotoStateStore } from './state/photoStateStore';
import type { ImageTarget } from './types';

function harness() {
  const store = new PhotoStateStore();
  const begin = vi.fn();
  const applyImage = vi.fn();
  const target: ImageTarget = { key: 'page-1', originalUrl: 'https://example.test/page.png', element: {} as HTMLImageElement };
  const controller = new ImageTranslationController(store, { begin } as unknown as ImageTranslationExecutionArbiter, {
    resolveTarget: () => target, applyImage, render: vi.fn(),
  });
  return { store, begin, applyImage, target, controller };
}

describe('automatic translation safety', () => {
  it('does not toggle a completed image back to its original during rescans', async () => {
    const { store, begin, applyImage, target, controller } = harness();
    const state = store.ensure(target.key, target.originalUrl);
    state.translatedUrl = 'blob:translated';
    state.mode = 'translated';
    state.status = 'translated';
    await controller.handleTranslateClick(target, 'automatic');
    expect(state.mode).toBe('translated');
    expect(applyImage).not.toHaveBeenCalled();
    expect(begin).not.toHaveBeenCalled();
    await controller.handleTranslateClick(target);
    expect(state.mode).toBe('original');
    expect(applyImage).toHaveBeenCalledOnce();
  });

  it('does not automatically resubmit a failed image', async () => {
    const { store, begin, target, controller } = harness();
    store.ensure(target.key, target.originalUrl).status = 'error';
    await controller.handleTranslateClick(target, 'automatic');
    await controller.handleTranslateClick(target, 'automatic');
    expect(begin).not.toHaveBeenCalled();
  });

  it('does not revoke a translated URL still shown by a connected image when cache capacity is reached', () => {
    const retained = new Set(['visible']);
    const revokeObjectURL = vi.fn();
    const store = new PhotoStateStore(1, { revokeObjectURL }, key => retained.has(key));
    store.ensure('visible', 'original').translatedUrl = 'blob:visible';
    store.ensure('next', 'next-original');
    expect(store.get('visible')?.translatedUrl).toBe('blob:visible');
    expect(revokeObjectURL).not.toHaveBeenCalled();
    retained.clear();
    store.ensure('third', 'third-original');
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:visible');
  });
});


class TestElement {
  isConnected = true;
  hidden = false;
  id = '';
  className = '';
  attributes = new Map<string, string>();
  sourceWrites = 0;
  constructor(private readonly uiMarker = '') {}
  getAttribute(name: string) { return this.attributes.get(name) ?? null; }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
    if (['src', 'srcset', 'sizes'].includes(name)) this.sourceWrites += 1;
  }
  removeAttribute(name: string) {
    if (this.attributes.delete(name) && ['src', 'srcset', 'sizes'].includes(name)) this.sourceWrites += 1;
  }
  matches(selector: string) { return Boolean(this.uiMarker && selector.includes(this.uiMarker)); }
  closest(selector: string): TestElement | null { return this.matches(selector) ? this : null; }
  after(node: TestElement) { node.isConnected = true; }
  remove() { this.isConnected = false; }
}
class TestImage extends TestElement {
  complete = true;
  naturalWidth = 600;
  naturalHeight = 900;
  get src() { return this.getAttribute('src') ?? ''; }
  set src(value: string) { this.setAttribute('src', value); }
  get currentSrc() { return this.src; }
  getBoundingClientRect() { return { top: 0, bottom: 900, left: 0, right: 600, width: 600, height: 900 }; }
}

function installAdapterDom(image?: TestImage) {
  const documentStub = {
    documentElement: new TestElement(), images: image ? [image] : [],
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
    createElement: () => new TestElement('[data-codex-image-anchor]'),
  };
  vi.stubGlobal('Element', TestElement);
  vi.stubGlobal('HTMLImageElement', TestImage);
  vi.stubGlobal('HTMLSourceElement', class extends TestElement {});
  vi.stubGlobal('document', documentStub);
  vi.stubGlobal('window', {
    innerHeight: 1000, innerWidth: 1000,
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
  });
  return documentStub;
}

describe('automatic observer feedback boundaries', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('discovers a rapid-page reader image before decode, using layout rather than natural dimensions', () => {
    const image = new TestImage();
    image.src = 'https://example.test/page-quick.jpg';
    image.complete = false;
    image.naturalWidth = 0;
    image.naturalHeight = 0;
    installAdapterDom(image);
    const targets = createGenericAdapter().findImages();
    expect(targets).toHaveLength(1);
    expect(targets[0]?.originalUrl).toBe('https://example.test/page-quick.jpg');
    expect(image.complete).toBe(false);
  });

  it('uses a real lazy source before loading while excluding placeholder-only and icon images', () => {
    const image = new TestImage();
    image.src = 'https://example.test/placeholder.gif';
    image.complete = false;
    image.naturalWidth = 0;
    image.naturalHeight = 0;
    installAdapterDom(image);
    const adapter = createGenericAdapter();
    expect(adapter.findImages()).toHaveLength(0);
    image.setAttribute('data-src', 'https://example.test/chapter-page.jpg');
    expect(adapter.findImages()[0]?.originalUrl).toBe('https://example.test/chapter-page.jpg');
    image.className = 'reader icon';
    expect(adapter.findImages()).toHaveLength(0);
  });

  it('ignores status-chip and hidden-anchor changes but still discovers source changes', () => {
    const documentStub = installAdapterDom();
    let receive: MutationCallback = () => undefined;
    const observe = vi.fn();
    vi.stubGlobal('MutationObserver', class {
      constructor(callback: MutationCallback) { receive = callback; }
      observe = observe;
      disconnect = vi.fn();
    });
    const onChange = vi.fn();
    createGenericAdapter().observe(onChange);
    const status = new TestElement('.codex-automatic-image-status');
    const anchor = new TestElement('[data-codex-image-anchor]');
    const mutations = Array.from({ length: 1000 }, () => [
      { type: 'attributes', target: status, attributeName: 'style' },
      { type: 'childList', target: status, addedNodes: [], removedNodes: [] },
      { type: 'childList', target: anchor, addedNodes: [new TestElement()], removedNodes: [] },
      { type: 'childList', target: documentStub.documentElement, addedNodes: [status, anchor], removedNodes: [status, anchor] },
    ]).flat();
    receive(mutations as unknown as MutationRecord[], {} as MutationObserver);
    expect(onChange).not.toHaveBeenCalled();
    expect(observe.mock.calls[0]?.[1].attributeFilter).not.toContain('data-mt-original-src');
    receive([{ type: 'attributes', target: new TestImage(), attributeName: 'src' }] as unknown as MutationRecord[], {} as MutationObserver);
    expect(onChange).toHaveBeenCalledOnce();
  });

  it('keeps the original identity and performs no repeated source writes on rescans or repeated restoration', () => {
    const image = new TestImage();
    image.src = 'https://example.test/page.jpg';
    image.setAttribute('srcset', 'https://example.test/page-large.jpg 2x');
    installAdapterDom(image);
    const adapter = createGenericAdapter();
    const originalTarget = adapter.findImages()[0]!;
    adapter.applyImage(originalTarget, 'blob:translated');
    const translatedWrites = image.sourceWrites;
    for (let index = 0; index < 1000; index += 1) {
      const target = adapter.findImages()[0]!;
      expect(target.key).toBe(originalTarget.key);
      expect(target.originalUrl).toBe(originalTarget.originalUrl);
      adapter.applyImage(target, 'blob:translated');
    }
    expect(image.sourceWrites).toBe(translatedWrites);
    adapter.applyImage(originalTarget, originalTarget.originalUrl);
    const restoredWrites = image.sourceWrites;
    for (let index = 0; index < 1000; index += 1) adapter.applyImage(originalTarget, originalTarget.originalUrl);
    expect(image.sourceWrites).toBe(restoredWrites);
    expect(image.src).toBe('https://example.test/page.jpg');
    expect(image.getAttribute('srcset')).toBe('https://example.test/page-large.jpg 2x');
  });
});
