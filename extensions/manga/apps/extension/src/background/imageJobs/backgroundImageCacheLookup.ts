import { base64ToBlob } from '@shinobu/image-pipeline/protocol';
import { boundedExecutionStage } from '../../content/core/translation/boundedExecutionStage';
import type { AcquireImageSource, SharedImageSourceLease } from './sharedImageSource';
import type { CompletedImageJob } from './backgroundImageWorker';
import { translatedImageCacheKey } from '../../content/core/translation/translatedImageCache';

export type ImageCacheLookupJob = {
  id: string;
  imageUrl: string;
  pageUrl: string;
  referrerPolicy?: ReferrerPolicy;
  state: 'queued' | 'failed';
};
export type ImageCacheLookupDependencies = {
  request(path: string, body?: unknown, signal?: AbortSignal): Promise<unknown>;
  download?(job: ImageCacheLookupJob, signal: AbortSignal): Promise<{ base64: string; contentType: string }>;
  acquire?: AcquireImageSource;
  onCompleted?: (job: CompletedImageJob) => void | Promise<void>;
  keepAlive(): () => void;
  now?: () => number;
};
const MAX_ACTIVE = 2;
const MAX_RECENT = 256;
const MISS_TTL_MS = 30_000;
const POLL_MS = 3000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
function asJob(value: unknown): ImageCacheLookupJob | null {
  if (!isRecord(value) || (value.state !== 'queued' && value.state !== 'failed')
    || typeof value.id !== 'string' || typeof value.imageUrl !== 'string' || typeof value.pageUrl !== 'string'
    || !/^https?:\/\//i.test(value.imageUrl) || !/^https?:\/\//i.test(value.pageUrl)) return null;
  return { id: value.id, imageUrl: value.imageUrl, pageUrl: value.pageUrl, state: value.state,
    ...(typeof value.referrerPolicy === 'string' ? { referrerPolicy: value.referrerPolicy as ReferrerPolicy } : {}) };
}
function identity(job: ImageCacheLookupJob): string { return `${job.id}\n${job.imageUrl}`; }
function assertActive(signal: AbortSignal): void { if (signal.aborted) throw signal.reason; }

/** A bounded, background-owned hash lookup. It never claims jobs or starts OCR/model work. */
export class BackgroundImageCacheLookup {
  private readonly pending = new Map<string, ImageCacheLookupJob>();
  private readonly active = new Map<string, AbortController>();
  private readonly recent = new Map<string, number>();
  private enabled = false;
  private available = false;
  private stopped = false;
  private epoch = 0;
  private refreshing: Promise<boolean | void> | null = null;
  private refreshAbort: AbortController | null = null;
  private pollTimer: ReturnType<typeof setInterval> | undefined;
  private releaseKeepAlive: (() => void) | null = null;
  private readonly now: () => number;

  constructor(private readonly dependencies: ImageCacheLookupDependencies) {
    this.now = dependencies.now ?? Date.now;
  }

  /** Synchronous registration: callers may close or navigate as soon as enqueue is acknowledged. */
  enqueue(values: unknown): void {
    if (this.stopped) return;
    this.addJobs(values, true);
    this.updateLifetime();
    void this.refresh();
  }

  setEnabled(enabled: boolean): void {
    this.epoch += 1;
    this.enabled = enabled;
    if (!enabled) this.abortActive('翻译总开关已关闭');
    else void this.refresh();
  }

  stop(): void {
    this.stopped = true;
    this.epoch += 1;
    this.pending.clear();
    this.refreshAbort?.abort('缓存探测已停止');
    this.abortActive('缓存探测已停止');
    clearInterval(this.pollTimer);
    this.pollTimer = undefined;
    this.releaseKeepAlive?.();
    this.releaseKeepAlive = null;
  }

  /** Only speculative startup/alarm wakes can wait for a fresh queue snapshot. */
  recoverWorkers(kick: () => void): void {
    if (this.stopped) return;
    if (this.refreshing) return kick(); // An older snapshot cannot rule out new work.
    const epoch = this.epoch;
    let settled = false;
    const finish = (empty: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!empty && !this.stopped && epoch === this.epoch) kick();
    };
    const timer = setTimeout(() => finish(false), 50);
    void this.refresh().then(empty => finish(empty === true), () => finish(false));
  }

  /** True only when both global counts are known to be zero, even if jobs is truncated. */
  refresh(): Promise<boolean | void> {
    if (this.stopped) return Promise.resolve();
    if (this.refreshing) return this.refreshing;
    const epoch = this.epoch;
    const controller = new AbortController();
    this.refreshAbort = controller;
    this.refreshing = boundedExecutionStage(
      signal => this.dependencies.request('image-jobs/status', undefined, signal),
      controller.signal, 10_000, '读取图片缓存探测状态超时',
    ).then(response => {
      if (this.stopped || epoch !== this.epoch || !isRecord(response)) return;
      this.enabled = response.enabled === true;
      this.available = response.available === true;
      this.addJobs(response.jobs);
      if (!this.enabled || !this.available) this.abortActive('翻译暂停或 T9 不可用');
      this.pump();
      return isRecord(response.counts) && response.counts.queued === 0 && response.counts.running === 0;
    }).catch(() => {
      if (this.stopped || epoch !== this.epoch) return;
      this.available = false;
      this.abortActive('缓存探测连接不可用');
    }).finally(() => {
      this.refreshing = null;
      this.refreshAbort = null;
      this.updateLifetime();
      if (!this.stopped && epoch !== this.epoch) void this.refresh();
    });
    return this.refreshing;
  }

  private addJobs(values: unknown, prioritize = false): void {
    if (!Array.isArray(values)) return;
    for (const value of values) {
      const job = asJob(value);
      if (!job) continue;
      const key = identity(job);
      if (this.active.has(key) || (this.recent.get(key) ?? 0) > this.now()) continue;
      if (this.pending.has(key) && !prioritize) continue;
      this.pending.delete(key);
      this.pending.set(key, job);
    }
  }

  private remember(key: string, ttl: number): void {
    this.recent.delete(key);
    this.recent.set(key, this.now() + ttl);
    while (this.recent.size > MAX_RECENT) this.recent.delete(this.recent.keys().next().value!);
  }

  private abortActive(reason: string): void {
    for (const controller of this.active.values()) controller.abort(reason);
  }

  private updateLifetime(): void {
    if (this.stopped || (this.pending.size === 0 && this.active.size === 0)) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
      this.releaseKeepAlive?.();
      this.releaseKeepAlive = null;
      return;
    }
    if (!this.releaseKeepAlive) this.releaseKeepAlive = this.dependencies.keepAlive();
    if (!this.pollTimer) this.pollTimer = setInterval(() => void this.refresh(), POLL_MS);
  }

  private pump(): void {
    this.updateLifetime();
    if (this.stopped || !this.enabled || !this.available) return;
    while (this.active.size < MAX_ACTIVE && this.pending.size > 0) {
      // Most recently registered pages get first access to the lightweight lanes.
      const key = [...this.pending.keys()].at(-1)!;
      const job = this.pending.get(key)!;
      this.pending.delete(key);
      if ((this.recent.get(key) ?? 0) > this.now()) continue;
      const controller = new AbortController();
      this.active.set(key, controller);
      void this.probe(job, controller.signal).then(linked => {
        this.remember(key, linked ? 5 * 60_000 : MISS_TTL_MS);
      }).catch(() => {
        if (controller.signal.aborted && !this.stopped) this.pending.set(key, job);
        else this.remember(key, MISS_TTL_MS);
      }).finally(() => {
        this.active.delete(key);
        this.pump();
        this.updateLifetime();
      });
    }
    this.updateLifetime();
  }

  private async acquireSource(job: ImageCacheLookupJob, signal: AbortSignal): Promise<SharedImageSourceLease> {
    if (this.dependencies.acquire) return this.dependencies.acquire(job, signal, 'probe');
    if (!this.dependencies.download) throw new Error('缓存探测未配置原图获取入口');
    const download = this.dependencies.download;
    const downloaded = await boundedExecutionStage(child => download(job, child), signal, 60_000, '缓存探测获取原图超时');
    assertActive(signal);
    const original = base64ToBlob(downloaded.base64, downloaded.contentType);
    const file = new File([original], 'cache-probe-source', { type: original.type });
    const cacheKey = await translatedImageCacheKey(file, signal);
    return { file, cacheKey, release: () => undefined };
  }

  private async probe(job: ImageCacheLookupJob, signal: AbortSignal): Promise<boolean> {
    let acquired: SharedImageSourceLease | null = null;
    try {
      acquired = await this.acquireSource(job, signal);
      assertActive(signal);
      const { cacheKey } = acquired;
      const reply = await boundedExecutionStage(
        child => this.dependencies.request('image-jobs/cache-link', { id: job.id, imageUrl: job.imageUrl, cacheKey }, child),
        signal, 10_000, '关联已保存译图超时',
      );
      assertActive(signal);
      if (!isRecord(reply) || reply.linked !== true) return false;
      const completed: CompletedImageJob = {
        ...(isRecord(reply.job) ? reply.job : {}),
        id: job.id, imageUrl: job.imageUrl, pageUrl: job.pageUrl, state: 'completed', outcome: 'translated', cacheKey,
      };
      delete completed.leaseId;
      try { void Promise.resolve(this.dependencies.onCompleted?.(completed)).catch(() => undefined); } catch { /* Completion observers are best-effort. */ }
      return true;
    } finally {
      acquired?.release();
    }
  }
}
