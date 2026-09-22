import {reportAutomaticDiagnostic} from "./automaticDiagnostic";
import type {
  ImageTarget,
  PhotoState,
  SiteAdapter,
} from './types';
import {
  createUiElements,
  injectStyles,
  renderUi,
} from './ui';
import type { UiElements } from './ui';
import type { ScreenshotRect, ScreenshotSelection } from './screenshot';
import { createImageTranslationExecutionModule } from './translation/imageTranslationExecution';
import { createImageTranslationExecutionArbiter } from './translation/imageTranslationExecutionArbiter';
import { ImageTranslationController } from './translation/imageTranslationController';
import { PhotoStateStore } from './state/photoStateStore';
import { ReadingModeController } from './reading/readingModeController';
import { CardStateController } from './ui/cardState';
import { ScreenshotController } from './screenshot/screenshotController';
import { DurableImageJobs } from './translation/durableImageJobs';

type MountedImage = {
  key: string;
  target: ImageTarget;
  ui: UiElements;
};

export class TranslatorCore {
  private adapter: SiteAdapter;
  // This bounded store is used only by explicit manual/screenshot translation.
  // Automatic jobs keep URL metadata in DurableImageJobs and results on T9.
  private readonly stateStore = new PhotoStateStore(8, URL, key => this.adapter.retainPhotoState?.(key) ?? false);
  private readonly imageTranslationExecution = createImageTranslationExecutionModule();
  private readonly imageTranslationExecutionArbiter = createImageTranslationExecutionArbiter(
    this.imageTranslationExecution,
  );
  private readonly cardStateController = new CardStateController();
  private readonly screenshotController = new ScreenshotController(
    this.stateStore,
    this.imageTranslationExecutionArbiter,
    this.cardStateController,
  );
  private readonly imageTranslationController: ImageTranslationController;
  private readonly readingModeController: ReadingModeController;
  private mounted = new Map<string, MountedImage>();
  private retainedTargets = new Map<string, ImageTarget>();
  private disposeObserver: (() => void) | null = null;
  private syncTimer: number | null = null;
  private enabled = false;
  private processing = false;
  private readonly automaticJobs: DurableImageJobs;

  constructor(adapter: SiteAdapter) {
    this.adapter = adapter;
    this.automaticJobs = new DurableImageJobs(adapter);
    this.imageTranslationController = new ImageTranslationController(
      this.stateStore,
      this.imageTranslationExecutionArbiter,
      {
        resolveTarget: (key) => this.mounted.get(key)?.target,
        resolveTranslationContext: (target) => this.adapter.getTranslationContext?.(target) ?? {
          status: 'empty',
        },
        applyImage: (target, state) => this.applyMountedStateImage(target.key, state),
        render: (key) => this.renderForKey(key),
      },
    );
    this.readingModeController = new ReadingModeController(
      adapter,
      this.stateStore,
      this.imageTranslationExecutionArbiter,
      () => this.scheduleSync(),
      () => this.cancelScheduledSync(),
    );
  }

  stop(): void {
    this.automaticJobs.stop();
    this.setEnabled(false);
    if (this.disposeObserver) {
      this.disposeObserver();
      this.disposeObserver = null;
    }
    if (this.syncTimer !== null) {
      window.clearTimeout(this.syncTimer);
      this.syncTimer = null;
    }
    this.readingModeController.teardown();
    this.screenshotController.dispose();
    this.imageTranslationController.dispose();
    this.retainedTargets.clear();
    this.imageTranslationExecutionArbiter.dispose('翻译核心已停止');
    this.stateStore.dispose();
  }

  start(): void {
    injectStyles();
    this.automaticJobs.start();
  }

  flushAutomaticRegistrations(): void { this.automaticJobs.flush(); }
  prepareAutomaticAdmission(): void { this.automaticJobs.prepareAdmission(); }

  setEnabled(enabled: boolean, preserveAutomaticImages = false): void {
    this.automaticJobs.setEnabled(enabled, preserveAutomaticImages);
    if (this.enabled === enabled) return;
    this.enabled = enabled;
    reportAutomaticDiagnostic("state",{enabled,visible:document.visibilityState === "visible"});
    if (!enabled) {
      this.setProcessing(false);
      this.screenshotController.dispose();
      this.readingModeController.teardown();
      this.adapter.restoreImages?.();
      for (const mounted of this.mounted.values()) mounted.ui.host.remove();
      this.mounted.clear();
      this.retainedTargets.clear();
    }
  }

  /** Visible reading tabs may discover and process images without an extra page click. */
  setProcessing(active: boolean): void {
    this.automaticJobs.setVisible(active && document.visibilityState === 'visible');
    active = active && this.enabled;
    if (this.processing === active) return;
    this.processing = active;
    if (!active) {
      this.disposeObserver?.();
      this.disposeObserver = null;
      this.cancelScheduledSync();
      this.imageTranslationController.dispose();
      this.screenshotController.dispose();
      this.readingModeController.teardown();
      return;
    }
    // Automatic image execution belongs to the durable background queue.
    // This core keeps the explicit manual/screenshot controllers only.
  }

  async translateImageInline(image: HTMLImageElement): Promise<void> {
    if (!this.enabled || !this.processing) return;
    this.sync();
    const target = [...this.mounted.values()].find(item => item.target.element === image)?.target;
    if (target) await this.imageTranslationController.handleTranslateClick(target);
  }

  async startScreenshotTranslate(): Promise<void> {
    if (this.enabled && this.processing) await this.screenshotController.startScreenshotTranslate();
  }

  async translateImageInFloatingOverlay(
    originalUrl: string,
    imageElement: HTMLImageElement,
    fallbackDocumentRect: ScreenshotRect,
  ): Promise<void> {
    await this.screenshotController.translateImageInFloatingOverlay(
      originalUrl,
      imageElement,
      fallbackDocumentRect,
    );
  }

  async translateScreenshotSelection(selection: ScreenshotSelection): Promise<void> {
    if (this.enabled && this.processing) await this.screenshotController.translateScreenshotSelection(selection);
  }

  private scheduleSync(): void {
    if (!this.processing || this.syncTimer !== null) return;
    this.syncTimer = window.setTimeout(() => {
      this.syncTimer = null;
      this.sync();
    }, 0);
  }

  private cancelScheduledSync(): void {
    if (this.syncTimer === null) return;
    window.clearTimeout(this.syncTimer);
    this.syncTimer = null;
  }

  private sync(): void {
    if (!this.processing) return;
    if (this.adapter.isReadingMode?.()) {
      this.readingModeController.sync();
      return;
    }

    // Not in reading mode — clean up reading bar if it was previously shown.
    this.readingModeController.teardown();

    const targets = this.adapter.findImages();
    reportAutomaticDiagnostic("scan",{images:targets.length});
    const currentKeys = new Set(targets.map((t) => t.key));

    for (const [key, target] of this.retainedTargets) {
      if (currentKeys.has(key)) {
        this.retainedTargets.delete(key);
        continue;
      }
      if (!this.shouldKeepTranslationActivity(target, targets)) {
        this.imageTranslationController.cancel(key);
        this.retainedTargets.delete(key);
      }
    }

    for (const [key, mounted] of this.mounted) {
      if (!currentKeys.has(key)) {
        if (this.shouldKeepTranslationActivity(mounted.target, targets)) {
          this.retainedTargets.set(key, mounted.target);
        } else {
          this.imageTranslationController.cancel(key);
        }
        mounted.ui.host.remove();
        this.mounted.delete(key);
      }
    }

    for (const target of targets) {
      const mounted = this.mounted.get(target.key);
      if (mounted?.ui.host.isConnected) {
        mounted.target = target;
        const state = this.stateStore.ensure(target.key, target.originalUrl);
        this.applyStateImage(target, state);
        continue;
      }
      if (mounted) {
        this.mounted.delete(target.key);
      }

      const key = target.key;
      const anchor = this.adapter.createUiAnchor(target);
      const ui = createUiElements();
      anchor.appendChild(ui.host);

      ui.button.addEventListener('click', () => {
        const currentTarget = this.mounted.get(key)?.target ?? target;
        void this.imageTranslationController.handleTranslateClick(currentTarget);
      });
      ui.stageTimingCardToggleButton.addEventListener('click', () => {
        const state = this.stateStore.get(key);
        if (state) this.cardStateController.toggleStageTimingCard(state, () => this.renderForKey(key));
      });
      ui.errorDetailCardToggleButton.addEventListener('click', () => {
        const state = this.stateStore.get(key);
        if (state) this.cardStateController.toggleErrorDetailCard(state, () => this.renderForKey(key));
      });

      this.mounted.set(key, { key, target, ui });
      const state = this.stateStore.ensure(key, target.originalUrl);
      this.applyStateImage(target, state);
      renderUi(ui, state);
    }
  }

  private renderForKey(key: string): void {
    const mounted = this.mounted.get(key);
    if (!mounted?.ui.host.isConnected) return;
    const state = this.stateStore.get(key) ?? null;
    renderUi(mounted.ui, state);
  }

  private shouldKeepTranslationActivity(
    target: ImageTarget,
    currentTargets: readonly ImageTarget[],
  ): boolean {
    return this.adapter.keepTranslationActivityOnUnmount?.(
      target,
      currentTargets,
    ) ?? false;
  }

  private applyMountedStateImage(key: string, state: PhotoState): void {
    const mounted = this.mounted.get(key);
    if (!mounted?.ui.host.isConnected) return;
    this.applyStateImage(mounted.target, state);
  }

  private applyStateImage(target: ImageTarget, state: PhotoState): void {
    if (!this.enabled || !this.processing || !state.translatedUrl) return;
    const imageUrl = state.mode === 'translated' ? state.translatedUrl : state.originalUrl;
    this.adapter.applyImage(target, imageUrl);
  }

}
