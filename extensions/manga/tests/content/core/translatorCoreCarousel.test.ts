import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { twitterAdapter } from '../../../apps/extension/src/content/adapters/twitter';
import { TranslatorCore } from '../../../apps/extension/src/content/core/TranslatorCore';
import type { PhotoStateStore } from '../../../apps/extension/src/content/core/state/photoStateStore';
import type {
  ImageTarget,
  SiteAdapter,
} from '../../../apps/extension/src/content/core/types';
import type {
  ImageTranslationCallbacks,
  ImageTranslationController,
} from '../../../apps/extension/src/content/core/translation/imageTranslationController';

const uiMocks = vi.hoisted(() => ({
  createUiElements: vi.fn(() => {
    const host = {
      isConnected: false,
      remove: vi.fn(),
    };
    host.remove.mockImplementation(() => {
      host.isConnected = false;
    });
    return {
      host,
      button: { addEventListener: vi.fn() },
      stageTimingCardToggleButton: { addEventListener: vi.fn() },
      errorDetailCardToggleButton: { addEventListener: vi.fn() },
    };
  }),
  injectStyles: vi.fn(),
  renderUi: vi.fn(),
}));

vi.mock('../../../apps/extension/src/content/core/ui', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../apps/extension/src/content/core/ui')>(),
  ...uiMocks,
}));

// These tests exercise manual image mounts, without starting automatic page jobs.
vi.mock('../../../apps/extension/src/content/core/translation/durableImageJobs', () => ({
  DurableImageJobs: class {
    start() {}
    setEnabled() {}
    setVisible() {}
    stop() {}
  },
}));

vi.mock('../../../apps/extension/src/content/core/automaticDiagnostic', () => ({
  reportAutomaticDiagnostic: vi.fn(),
}));

function imageTarget(key: string): ImageTarget {
  return {
    element: {} as HTMLImageElement,
    key,
    originalUrl: key.split('::')[1] ?? key,
  };
}

function createHarness() {
  const first = imageTarget(
    'status:123::https://pbs.twimg.com/media/first?format=jpg',
  );
  const second = imageTarget(
    'status:123::https://pbs.twimg.com/media/second?format=jpg',
  );
  const otherTweet = imageTarget(
    'status:456::https://pbs.twimg.com/media/other?format=jpg',
  );
  vi.stubGlobal('document', { visibilityState: 'visible' });
  let targets: ImageTarget[] = [];
  const mounted = vi.fn();
  const applyImage = vi.fn();
  const adapter: SiteAdapter = {
    ...twitterAdapter,
    findImages: () => targets,
    createUiAnchor: (target) => ({
      appendChild(host: { isConnected: boolean }) {
        host.isConnected = true;
        mounted(target);
      },
    }) as unknown as HTMLElement,
    applyImage,
    observe: () => () => undefined,
  };
  const core = new TranslatorCore(adapter);
  onTestFinished(() => {
    try {
      core.stop();
    } finally {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
      vi.clearAllMocks();
    }
  });
  const controller = Reflect.get(core, 'imageTranslationController') as ImageTranslationController;
  const callbacks = Reflect.get(controller, 'callbacks') as ImageTranslationCallbacks;
  const stateStore = Reflect.get(core, 'stateStore') as PhotoStateStore;
  const cancel = vi.spyOn(controller, 'cancel');

  function show(target?: ImageTarget) {
    const previous = targets[0];
    targets = target ? [target] : [];
    Reflect.get(core, 'sync').call(core);
    if (previous) expect(callbacks.resolveTarget(previous.key)).toBeUndefined();
    if (target) {
      expect(mounted).toHaveBeenLastCalledWith(target);
      expect(callbacks.resolveTarget(target.key)).toBe(target);
    }
  }

  core.start();
  core.setEnabled(true);
  core.setProcessing(true);
  show(first);
  const firstState = stateStore.get(first.key);
  if (!firstState) throw new Error('The first image was mounted without a photo state');
  expect(cancel).not.toHaveBeenCalled();

  return { first, second, otherTweet, firstState, callbacks, applyImage, cancel, show };
}

describe('TranslatorCore manual carousel with the Twitter adapter', () => {
  it('keeps A active while the same tweet displays B, then cancels both on close', () => {
    const { first, second, cancel, show } = createHarness();
    show(second);
    expect(cancel).not.toHaveBeenCalledWith(first.key);

    show();
    expect(cancel).toHaveBeenCalledWith(first.key);
    expect(cancel).toHaveBeenCalledWith(second.key);
  });

  it.each([
    { name: 'the photo viewer closes', opensAnotherTweet: false },
    { name: 'a different tweet opens', opensAnotherTweet: true },
  ])('cancels A when $name', ({ opensAnotherTweet }) => {
    const { first, otherTweet, cancel, show } = createHarness();
    show(opensAnotherTweet ? otherTweet : undefined);
    expect(cancel).toHaveBeenCalledWith(first.key);
  });

  it('keeps a late result off B and applies it to the new element when A remounts', () => {
    const { first, second, firstState, callbacks, applyImage, show } = createHarness();
    show(second);
    firstState.translatedUrl = 'blob:first-translated';
    firstState.status = 'translated';
    firstState.mode = 'translated';
    callbacks.applyImage(first, firstState);
    expect(applyImage).not.toHaveBeenCalled();

    const remounted = imageTarget(first.key);
    show(remounted);
    expect(applyImage).toHaveBeenCalledExactlyOnceWith(remounted, 'blob:first-translated');
    expect(applyImage.mock.calls[0]![0]).toBe(remounted);
  });
});
