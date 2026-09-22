import type { ImageTarget, SiteAdapter } from '../core/types';

const originalAttribute = 'data-mt-original-src';
const uiSelector = '.codex-automatic-image-status, [data-codex-image-anchor], .mt-x-overlay-inline, .mt-x-reading-bar, .mt-x-screenshot-select, .mt-x-screenshot-result';
const sourceAttributes = ['src', 'srcset', 'sizes'] as const;
type Attributes = Record<typeof sourceAttributes[number], string | null>;
type ImageRecord = {
  key: string;
  originalUrl: string;
  attributes: Attributes;
  pictureSources: { element: HTMLSourceElement; attributes: Attributes }[];
  appliedUrl?: string;
  anchor?: HTMLElement;
};

function readAttributes(element: Element): Attributes {
  return Object.fromEntries(sourceAttributes.map(name => [name, element.getAttribute(name)])) as Attributes;
}

function restoreAttributes(element: Element, values: Attributes): void {
  for (const name of sourceAttributes) {
    const value = values[name];
    if (element.getAttribute(name) === value) continue;
    if (value === null) element.removeAttribute(name);
    else element.setAttribute(name, value);
  }
}

function plausibleSource(value: string): boolean {
  return /^https?:/i.test(value) && !/(?:^|[\/_.-])(?:spacer|transparent|placeholder|loading|blank|pixel)(?:[\/_.?-]|$)/i.test(value);
}

export function readImageSource(image: HTMLImageElement): string {
  const absolute = (value: string | null): string => {
    if (!value) return '';
    try { return new URL(value, document.baseURI || (typeof location === 'undefined' ? undefined : location.href)).href; }
    catch { return value; }
  };
  const source = image.complete ? (image.currentSrc || image.src) : (absolute(image.getAttribute('src')) || image.currentSrc || image.src);
  const lazy = ['data-src', 'data-original', 'data-lazy-src', 'data-url'].map(name => absolute(image.getAttribute(name))).find(plausibleSource);
  if (lazy && (!image.complete || !plausibleSource(source))) return lazy;
  return source;
}

export function isNearbyImage(image: HTMLImageElement): boolean {
  if (!image.isConnected || image.closest(uiSelector)) return false;
  if (image.closest('[hidden], [aria-hidden="true"], button, [role="button"], nav, [role="navigation"]')) return false;
  if (/(?:^|[\s_-])(?:avatar|icon|logo|emoji|badge)(?:$|[\s_-])/i.test(`${image.id} ${image.className}`)) return false;
  const reader = image.closest('main, article, #reader, #img, .reader, .manga-reader, .reading-content, [class*="chapter"], [class*="comic"], [class*="manga"]');
  const rect = image.getBoundingClientRect();
  const container = reader && image.parentElement?.getBoundingClientRect();
  const width = rect.width || Number(image.getAttribute('width')) || image.naturalWidth || container?.width || 0;
  const height = rect.height || Number(image.getAttribute('height')) || image.naturalHeight || (reader && width >= 160 ? width : 0);
  if (width < 96 || height < 96 || width * height < 20000) return false;
  const top = rect.height || !container ? rect.top : container.top;
  const left = rect.width || !container ? rect.left : container.left;
  if (top + height < -300 || top > window.innerHeight + 300 || left + width < 0 || left > window.innerWidth) return false;
  const style = window.getComputedStyle(image);
  if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
  const source = image.getAttribute(originalAttribute) || readImageSource(image);
  return plausibleSource(source);
}

/** Keep the original responsive source while displaying a generated image in the same IMG. */
export function createGenericAdapter(siteAdapter?: SiteAdapter): SiteAdapter {
  const records = new Map<HTMLImageElement, ImageRecord>();
  let nextId = 0;

  function restore(image: HTMLImageElement, record: ImageRecord): void {
    // A framework may have recycled the element for a different image in the meantime.
    if (record.appliedUrl && image.getAttribute('src') === record.appliedUrl) {
      restoreAttributes(image, record.attributes);
      for (const source of record.pictureSources) {
        if (source.element.isConnected) restoreAttributes(source.element, source.attributes);
      }
    }
    record.appliedUrl = undefined;
    image.removeAttribute(originalAttribute);
  }

  function getTarget(image: HTMLImageElement, preferred?: ImageTarget): ImageTarget | null {
    let record = records.get(image);
    const src = image.getAttribute('src');
    const owned = Boolean(record?.appliedUrl && src === record.appliedUrl);
    const changedSource = record && !owned && (record.attributes.src !== src || record.attributes.srcset !== image.getAttribute('srcset'));
    const originalUrl = owned ? record!.originalUrl : (changedSource ? image.src || readImageSource(image) : preferred?.originalUrl || readImageSource(image));
    if (!originalUrl || !/^https?:/i.test(originalUrl)) return null;
    if (record && !owned && (record.originalUrl !== originalUrl || record.attributes.src !== src || record.attributes.srcset !== image.getAttribute('srcset'))) {
      record.anchor?.remove();
      image.removeAttribute(originalAttribute);
      records.delete(image);
      record = undefined;
    }
    if (!record) {
      record = {
        key: `codex-image-${++nextId}:${originalUrl}`,
        originalUrl,
        attributes: readAttributes(image),
        pictureSources: Array.from(image.closest('picture')?.querySelectorAll('source') ?? []).map(element => ({ element, attributes: readAttributes(element) })),
      };
      records.set(image, record);
    }
    return { element: image, key: record.key, originalUrl: record.originalUrl };
  }

  return {
    match: () => true,
    findImages() {
      for (const [image, record] of records) {
        if (record.appliedUrl && image.getAttribute('src') !== record.appliedUrl) image.removeAttribute(originalAttribute);
        if (!image.isConnected) {
          restore(image, record);
          record.anchor?.remove();
          records.delete(image);
        }
      }
      const preferred = new Map((siteAdapter?.findImages() ?? []).map(target => [target.element, target]));
      return Array.from(document.images).filter(isNearbyImage).flatMap(image => {
        const target = getTarget(image, preferred.get(image));
        return target ? [target] : [];
      });
    },
    getTranslationContext(target) {
      return siteAdapter?.getTranslationContext?.(target) ?? { status: 'empty' };
    },
    keepTranslationActivityOnUnmount: target => target.element.isConnected && isNearbyImage(target.element),
    createUiAnchor(target) {
      const record = records.get(target.element)!;
      if (record.anchor?.isConnected) return record.anchor;
      const anchor = document.createElement('span');
      anchor.setAttribute('data-codex-image-anchor', '');
      // Automatic mode has a single toolbar switch; do not add a button to every image.
      anchor.hidden = true;
      (target.element.closest('picture') ?? target.element).after(anchor);
      record.anchor = anchor;
      return anchor;
    },
    applyImage(target, url) {
      const record = records.get(target.element);
      if (!record || record.key !== target.key) return;
      if (url === record.originalUrl) {
        restore(target.element, record);
        return;
      }
      if (record.appliedUrl === url && target.element.getAttribute('src') === url) return;
      if (!record.appliedUrl) {
        // Refresh responsive attributes immediately before replacing a lazy-loaded image.
        if (target.element.getAttribute('src') !== record.attributes.src || target.element.getAttribute('srcset') !== record.attributes.srcset) return;
        record.attributes = readAttributes(target.element);
        record.pictureSources = Array.from(target.element.closest('picture')?.querySelectorAll('source') ?? []).map(element => ({ element, attributes: readAttributes(element) }));
      } else if (target.element.getAttribute('src') !== record.appliedUrl) {
        return;
      }
      record.appliedUrl = url;
      target.element.setAttribute(originalAttribute, record.originalUrl);
      target.element.removeAttribute('srcset');
      for (const source of record.pictureSources) source.element.removeAttribute('srcset');
      target.element.src = url;
    },
    retainPhotoState(key) {
      return [...records].some(([image, record]) => record.key === key && image.isConnected && Boolean(record.appliedUrl));
    },
    restoreImages() {
      for (const [image, record] of records) {
        restore(image, record);
        record.anchor?.remove();
      }
    },
    observe(onChange) {
      const observer = new MutationObserver(mutations => {
        if (mutations.some(mutation => {
          if (mutation.target instanceof Element && mutation.target.closest(uiSelector)) return false;
          if (mutation.type === 'childList') return [...mutation.addedNodes, ...mutation.removedNodes].some(node => node instanceof Element && !node.matches(uiSelector));
          return mutation.target instanceof HTMLImageElement || mutation.target instanceof HTMLSourceElement || mutation.attributeName === 'class' || mutation.attributeName === 'style' || mutation.attributeName === 'hidden';
        })) onChange();
      });
      observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ['src', 'srcset', 'sizes', 'width', 'height', 'data-src', 'data-original', 'data-lazy-src', 'data-url', 'class', 'style', 'hidden'] });
      const onLoad = (event: Event) => { if (event.target instanceof HTMLImageElement) onChange(); };
      document.addEventListener('load', onLoad, true);
      window.addEventListener('scroll', onChange, { passive: true, capture: true });
      window.addEventListener('resize', onChange, { passive: true });
      return () => {
        observer.disconnect();
        document.removeEventListener('load', onLoad, true);
        window.removeEventListener('scroll', onChange, true);
        window.removeEventListener('resize', onChange);
      };
    },
  };
}
