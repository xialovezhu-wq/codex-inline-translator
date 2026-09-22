import { getExtensionApi, type ExtensionPort } from '../shared/extensionRuntime';
import { IMAGE_JOB_UPDATES_PORT, isImageJobUpdate, type ImageJobUpdate } from '../shared/imageJobEvents';

export interface ImageJobUpdatesClient {
  setImageUrls(imageUrls: string[]): void;
  disconnect(): void;
}
export type ImageJobSubscriptionOptions = {
  onUpdate: (event: ImageJobUpdate) => void;
  onHealthChange: (healthy: boolean) => void;
  connect?: () => ExtensionPort | null;
};

/** Disconnecting a view never sends cancellation; the background owns every job. */
export class ImageJobSubscription implements ImageJobUpdatesClient {
  private port: ExtensionPort | null = null;
  private imageUrls: string[] = [];
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private retryDelay = 1000;
  private healthy = false;
  private removeListeners: (() => void) | undefined;
  private readonly connectPort: () => ExtensionPort | null;

  constructor(private readonly options: ImageJobSubscriptionOptions) {
    this.connectPort = options.connect ?? (() => getExtensionApi()?.runtime?.connect?.({ name: IMAGE_JOB_UPDATES_PORT }) ?? null);
  }

  setImageUrls(imageUrls: string[]): void {
    const next = [...new Set(imageUrls)].sort();
    const changed = next.join('\n') !== this.imageUrls.join('\n');
    this.imageUrls = next;
    if (!next.length) { this.close(); return; }
    if (!this.port) this.open();
    else if (changed) this.subscribe();
  }

  disconnect(): void { this.imageUrls = []; this.close(); }

  private health(healthy: boolean): void {
    if (this.healthy === healthy) return;
    this.healthy = healthy;
    this.options.onHealthChange(healthy);
  }

  private open(): void {
    if (this.port || !this.imageUrls.length) return;
    clearTimeout(this.retryTimer);
    try {
      const port = this.connectPort();
      if (!port) { this.retry(); return; }
      this.port = port;
      const onMessage = (message: unknown) => {
        if (this.port !== port || !isImageJobUpdate(message)) return;
        this.retryDelay = 1000;
        this.health(true);
        this.options.onUpdate(message);
      };
      const onDisconnect = () => {
        // Chrome exposes this transient error only inside onDisconnect.
        try { void getExtensionApi()?.runtime?.lastError; } catch { /* reloaded context */ }
        if (this.port !== port) return;
        this.port = null;
        this.removeListeners?.(); this.removeListeners = undefined;
        this.health(false);
        this.retry();
      };
      port.onMessage.addListener(onMessage);
      port.onDisconnect.addListener(onDisconnect);
      this.removeListeners = () => {
        try { port.onMessage.removeListener?.(onMessage); port.onDisconnect.removeListener?.(onDisconnect); } catch { /* reloaded context */ }
      };
      this.subscribe();
      if (this.port === port) this.health(true);
    } catch { this.close(false); this.retry(); }
  }

  private subscribe(): void {
    try { this.port?.postMessage({ type: 'subscribe', imageUrls: this.imageUrls }); }
    catch { this.close(false); this.retry(); }
  }

  private retry(): void {
    clearTimeout(this.retryTimer);
    if (!this.imageUrls.length) return;
    this.retryTimer = setTimeout(() => this.open(), this.retryDelay);
    this.retryDelay = Math.min(this.retryDelay * 2, 15000);
  }

  private close(clearRetry = true): void {
    if (clearRetry) clearTimeout(this.retryTimer);
    const port = this.port;
    this.port = null;
    this.removeListeners?.(); this.removeListeners = undefined;
    try { port?.disconnect(); } catch { /* reloaded context */ }
    this.health(false);
  }
}
