import { base64ToBlob } from '@shinobu/image-pipeline/protocol';
import { boundedExecutionStage } from '../../content/core/translation/boundedExecutionStage';
import { translatedImageCacheKey } from '../../content/core/translation/translatedImageCache';

export type ImageSourceJob = { imageUrl: string; pageUrl: string; referrerPolicy?: ReferrerPolicy };
export type ImageSourcePriority = 'heavy' | 'probe';
export type SharedImageSourceLease = { file: File; cacheKey: string; release(): void };
export type AcquireImageSource = (job: ImageSourceJob, signal: AbortSignal, priority: ImageSourcePriority) => Promise<SharedImageSourceLease>;
type ImageSourceData = Blob | { base64: string; contentType: string };
export type SharedImageSourceDependencies = {
  download(job: ImageSourceJob, signal: AbortSignal): Promise<ImageSourceData>;
  hash?: (file: Blob, signal: AbortSignal) => Promise<string>;
  idleByteLimit?: number;
  idleTtlMs?: number;
  now?: () => number;
};
type Consumer = {
  priority: ImageSourcePriority;
  signal: AbortSignal;
  abort(): void;
  resolve(value: SharedImageSourceLease): void;
  reject(reason: unknown): void;
};
type Entry = {
  key: string;
  job: ImageSourceJob;
  order: number;
  state: 'queued' | 'loading' | 'ready';
  controller: AbortController;
  consumers: Set<Consumer>;
  file?: File;
  cacheKey?: string;
  pins: number;
  expiresAt: number;
  lastUsed: number;
};

/** One source acquisition lane precedes the existing DNR lock; heavy consumers take the next turn. */
export class SharedImageSource {
  private readonly entries = new Map<string, Entry>();
  private viewport = new Set<string>();
  private loading = false;
  private pumpScheduled = false;
  private stopped = false;
  private order = 0;
  private expiryTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly now: () => number;
  private readonly idleByteLimit: number;
  private readonly idleTtlMs: number;

  constructor(private readonly dependencies: SharedImageSourceDependencies) {
    this.now = dependencies.now ?? Date.now;
    this.idleByteLimit = dependencies.idleByteLimit ?? 32 * 1024 * 1024;
    this.idleTtlMs = dependencies.idleTtlMs ?? 30_000;
  }

  acquire: AcquireImageSource = (job, signal, priority) => {
    if (signal.aborted) return Promise.reject(signal.reason);
    if (this.stopped) return Promise.reject(new Error('共享原图入口已停止'));
    this.trim();
    const key = JSON.stringify([job.imageUrl, job.pageUrl, job.referrerPolicy ?? '']);
    let entry = this.entries.get(key);
    if (entry?.state === 'ready') return Promise.resolve(this.lease(entry));
    if (!entry) {
      entry = { key, job: { imageUrl: job.imageUrl, pageUrl: job.pageUrl, referrerPolicy: job.referrerPolicy }, order: this.order++, state: 'queued', controller: new AbortController(), consumers: new Set(), pins: 0, expiresAt: 0, lastUsed: this.now() };
      this.entries.set(key, entry);
    }
    const target = entry;
    const result = new Promise<SharedImageSourceLease>((resolve, reject) => {
      const consumer: Consumer = {
        priority, signal, resolve, reject,
        abort: () => {
          if (!target.consumers.delete(consumer)) return;
          signal.removeEventListener('abort', consumer.abort);
          reject(signal.reason);
          if (target.consumers.size === 0 && target.pins === 0 && target.state !== 'ready') {
            target.controller.abort(signal.reason);
            if (this.entries.get(key) === target) this.entries.delete(key);
          }
        },
      };
      target.consumers.add(consumer);
      signal.addEventListener('abort', consumer.abort, { once: true });
      if (signal.aborted) consumer.abort();
    });
    this.schedulePump();
    return result;
  };

  prioritize(imageUrls: readonly string[]): void {
    this.viewport = new Set(imageUrls);
    this.schedulePump();
  }

  dispose(): void {
    this.stopped = true;
    clearTimeout(this.expiryTimer);
    for (const entry of this.entries.values()) {
      const error = new Error('共享原图入口已停止');
      entry.controller.abort(error);
      this.rejectConsumers(entry, error);
    }
    // Returned File objects remain valid until their consumers release them.
    this.entries.clear();
    this.viewport.clear();
  }

  getSnapshot(): { queued: number; loading: number; idleBytes: number; pinnedBytes: number } {
    const entries = [...this.entries.values()];
    return {
      queued: entries.filter(entry => entry.state === 'queued').length,
      loading: this.loading ? 1 : 0,
      idleBytes: entries.reduce((sum, entry) => sum + (entry.state === 'ready' && entry.pins === 0 ? entry.file!.size : 0), 0),
      pinnedBytes: entries.reduce((sum, entry) => sum + (entry.state === 'ready' && entry.pins > 0 ? entry.file!.size : 0), 0),
    };
  }

  private lease(entry: Entry): SharedImageSourceLease {
    entry.pins += 1;
    entry.lastUsed = this.now();
    let released = false;
    this.trim();
    return {
      file: entry.file!, cacheKey: entry.cacheKey!,
      release: () => {
        if (released) return;
        released = true;
        entry.pins -= 1;
        entry.lastUsed = this.now();
        entry.expiresAt = this.now() + this.idleTtlMs;
        this.trim();
      },
    };
  }

  private schedulePump(): void {
    if (this.stopped || this.pumpScheduled) return;
    this.pumpScheduled = true;
    queueMicrotask(() => { this.pumpScheduled = false; void this.pump(); });
  }

  private async pump(): Promise<void> {
    if (this.stopped || this.loading) return;
    const rank = (entry: Entry) => ([...entry.consumers].some(consumer => consumer.priority === 'heavy') ? 2 : 0) + (this.viewport.has(entry.job.imageUrl) ? 1 : 0);
    const entry = [...this.entries.values()].filter(candidate => candidate.state === 'queued' && candidate.consumers.size > 0)
      .sort((left, right) => rank(right) - rank(left) || left.order - right.order)[0];
    if (!entry) return;
    this.loading = true;
    entry.state = 'loading';
    try {
      const value = await boundedExecutionStage(async signal => {
        let downloaded: ImageSourceData | null = await this.dependencies.download(entry.job, signal);
        if (signal.aborted) throw signal.reason;
        const blob = 'base64' in downloaded ? base64ToBlob(downloaded.base64, downloaded.contentType) : downloaded;
        downloaded = null;
        const file = new File([blob], 'shared-original', { type: blob.type });
        const cacheKey = await (this.dependencies.hash ?? translatedImageCacheKey)(file, signal);
        if (signal.aborted) throw signal.reason;
        return { file, cacheKey };
      }, entry.controller.signal, 60_000, '共享原图获取超时');
      if (entry.controller.signal.aborted || this.stopped) throw entry.controller.signal.reason;
      entry.file = value.file;
      entry.cacheKey = value.cacheKey;
      entry.state = 'ready';
      entry.expiresAt = this.now() + this.idleTtlMs;
      for (const consumer of [...entry.consumers]) {
        entry.consumers.delete(consumer);
        consumer.signal.removeEventListener('abort', consumer.abort);
        if (consumer.signal.aborted) consumer.reject(consumer.signal.reason);
        else consumer.resolve(this.lease(entry));
      }
      this.trim();
    } catch (error) {
      this.rejectConsumers(entry, error);
      if (this.entries.get(entry.key) === entry) this.entries.delete(entry.key);
    } finally {
      this.loading = false;
      this.schedulePump();
    }
  }

  private rejectConsumers(entry: Entry, error: unknown): void {
    for (const consumer of entry.consumers) {
      consumer.signal.removeEventListener('abort', consumer.abort);
      consumer.reject(error);
    }
    entry.consumers.clear();
  }

  private trim(): void {
    clearTimeout(this.expiryTimer);
    if (this.stopped) return;
    const idle = [...this.entries.values()].filter(entry => entry.state === 'ready' && entry.pins === 0)
      .sort((left, right) => left.lastUsed - right.lastUsed);
    let bytes = idle.reduce((sum, entry) => sum + entry.file!.size, 0);
    for (const entry of idle) {
      if (entry.expiresAt <= this.now() || bytes > this.idleByteLimit) {
        bytes -= entry.file!.size;
        this.entries.delete(entry.key);
      }
    }
    const expiry = Math.min(...[...this.entries.values()].filter(entry => entry.state === 'ready' && entry.pins === 0).map(entry => entry.expiresAt));
    if (Number.isFinite(expiry)) this.expiryTimer = setTimeout(() => this.trim(), Math.max(0, expiry - this.now()));
  }
}
