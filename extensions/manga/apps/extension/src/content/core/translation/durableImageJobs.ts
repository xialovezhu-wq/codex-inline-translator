import { callCodex } from '../../../codex/bridge';
import { automaticActivationElapsedMs, reportAutomaticDiagnostic } from '../automaticDiagnostic';
import { decodeBase64Image } from '../../../shared/base64Image';
import { ImageJobSubscription, type ImageJobUpdatesClient, type ImageJobSubscriptionOptions } from '../../../codex/imageJobSubscription';
import type { ImageJobRecord as DurableImageJob, ImageJobUpdate, ImagePreviewUpdate, PreviewInvalidatedUpdate, ImageJobStartedUpdate } from '../../../shared/imageJobEvents';
import type { ImageTarget, SiteAdapter } from '../types';
import { AutomaticImageStatus } from '../ui/automaticStatus';

export type { ImageJobRecord as DurableImageJob } from '../../../shared/imageJobEvents';
export type ImageJobCounts = { queued?: number; running?: number; completed?: number; failed?: number };
export type ImageJobsReply = { enabled?: boolean; available?: boolean; jobs?: DurableImageJob[]; counts?: ImageJobCounts; clearedImageUrls?: string[] };
type Transport = (path: string, body?: unknown) => Promise<any>;
type JobStatus = Pick<AutomaticImageStatus, 'clear' | 'showJobs'>;
type Options = {
  transport?: Transport;
  status?: JobStatus;
  pageUrl?: () => string;
  visible?: () => boolean;
  urlApi?: Pick<typeof URL, 'createObjectURL' | 'revokeObjectURL'>;
  subscriptionFactory?: (options: ImageJobSubscriptionOptions) => ImageJobUpdatesClient;
  decodePreview?: (image: string, contentType: 'image/png') => Promise<Blob>;
};

type PreviewState = {
  jobId: string; generation: string; sequence: number; token: number;
  translated: number; total: number; pending: boolean; blobUrl?: string;
};
type AppliedImage = { key: string; imageUrl: string; blobUrl: string };

/** Page lifetime owns discovery and display only. The Node queue owns accepted work. */
export class DurableImageJobs {
  private enabled: boolean | null = null;
  private awaitingPageState = false;
  private visible = false;
  private wasVisible = false;
  private readonly cacheVersions = new Map<string, string>();
  private stopped = false;
  private scheduled = false;
  private epoch = 0;
  private unobserve: (() => void) | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private registrationRetry: ReturnType<typeof setTimeout> | undefined;
  private polling = false;
  private readonly admitted = new Set<string>();
  private readonly suppressed = new Map<string, string | undefined>();
  private readonly jobs = new Map<string, DurableImageJob>();
  private readonly loading = new Set<string>();
  private readonly cacheUrls = new Map<string, string>();
  private readonly applied = new Map<HTMLImageElement, AppliedImage>();
  private readonly previewApplied = new Map<HTMLImageElement, AppliedImage>();
  private readonly previews = new Map<string, PreviewState>();
  private readonly retiredGenerations = new Map<string, Set<string>>();
  private readonly pushCompletions = new Set<string>();
  private readonly subscription: ImageJobUpdatesClient;
  private readonly decodePreview: (image: string, contentType: 'image/png') => Promise<Blob>;
  private pushHealthy = false;
  private pushRevision = 0;
  private readonly started = new Map<string, { jobId: string; generation: string }>();
  private readonly cacheMisses = new Map<string, number>();
  private readonly transport: Transport;
  private readonly status: JobStatus;
  private readonly pageUrl: () => string;
  private readonly isVisible: () => boolean;
  private readonly urlApi: Pick<typeof URL, 'createObjectURL' | 'revokeObjectURL'>;
  private available = true;

  constructor(private readonly adapter: SiteAdapter, options: Options = {}) {
    this.transport = options.transport ?? callCodex;
    this.status = options.status ?? new AutomaticImageStatus();
    this.pageUrl = options.pageUrl ?? (() => location.href);
    this.isVisible = options.visible ?? (() => document.visibilityState === 'visible');
    this.urlApi = options.urlApi ?? URL;
    this.decodePreview = options.decodePreview ?? (async (image, contentType) => decodeBase64Image(image, contentType));
    this.subscription = (options.subscriptionFactory ?? (subscriptionOptions => new ImageJobSubscription(subscriptionOptions)))({
      onUpdate: event => this.receiveUpdate(event),
      onHealthChange: healthy => { this.pushHealthy = healthy; this.schedulePoll(); },
    });
  }

  start(): void { this.setVisible(this.isVisible()); }

  /** Metadata may be registered before the first state response; the server enforces ON. */
  prepareAdmission(): void {
    if (this.stopped) return;
    this.awaitingPageState = true;
    this.enabled = null;
    this.setVisible(this.isVisible());
    if (this.visible) this.sync();
  }

  setEnabled(enabled: boolean, preserveImages = false): void {
    this.awaitingPageState = false;
    if (this.enabled === enabled) {
      if (!enabled && !preserveImages) this.releaseImages();
      return;
    }
    this.enabled = enabled;
    if (!enabled) {
      this.epoch += 1;
      this.detach();
      this.adapter.restoreImages?.();
      if (!preserveImages) this.releaseImages();
      this.status.clear();
    } else if (this.visible && !this.stopped) {
      this.attach();
      this.sync();
      void this.poll();
    }
  }

  setVisible(visible: boolean): void {
    if (this.stopped || this.visible === visible) return;
    if (!visible && this.visible) this.flush();
    this.visible = visible;
    this.wasVisible ||= visible;
    if (!visible) {
      this.epoch += 1;
      this.detach();
      this.status.clear();
      return;
    }
    if (this.enabled !== false) { this.attach(); this.sync(); void this.poll(); }
  }

  /** Synchronous URL capture + runtime.sendMessage dispatch, including the final pagehide frame. */
  flush(): void {
    if (!this.stopped && this.wasVisible && this.enabled !== false) this.sync(true);
  }

  stop(): void {
    if (this.stopped) return;
    this.flush();
    this.stopped = true;
    this.epoch += 1;
    this.detach();
    this.adapter.restoreImages?.();
    this.releaseImages();
    this.status.clear();
    // Deliberately no AbortController, cancel request, or pipeline dispose for durable jobs.
  }

  private attach(): void {
    if (!this.unobserve) this.unobserve = this.adapter.observe(() => this.scheduleSync());
  }

  private detach(): void {
    this.subscription.disconnect();
    this.clearPreviews();
    this.unobserve?.();
    this.unobserve = undefined;
    clearTimeout(this.timer);
    this.timer = undefined;
    clearTimeout(this.registrationRetry);
    this.registrationRetry = undefined;
    this.scheduled = false;
  }

  private scheduleSync(): void {
    if (this.scheduled || this.stopped || !this.visible || this.enabled === false) return;
    this.scheduled = true;
    queueMicrotask(() => { this.scheduled = false; this.sync(); });
  }

  private sync(force = false): void {
    if (this.stopped || this.enabled === false || (!this.visible && !force)) return;
    const targets = this.adapter.findImages();
    if (this.visible) this.subscription.setImageUrls(targets.map(target => target.originalUrl));
    const fresh = new Map<string, ImageTarget>();
    for (const target of targets) {
      if (!this.admitted.has(target.originalUrl) && !this.suppressed.has(target.originalUrl)) fresh.set(target.originalUrl, target);
      const blobUrl = this.cacheUrls.get(target.originalUrl);
      if (blobUrl && this.enabled === true && this.visible) {
        const alreadyApplied = target.element.getAttribute('src') === blobUrl;
        this.apply(target, blobUrl);
        if (!alreadyApplied) this.reportCachedDisplay('memory', 0);
      }
      else if (this.previews.get(target.originalUrl)?.blobUrl && this.jobs.get(target.originalUrl)?.state !== 'completed') this.applyPreview(target, this.previews.get(target.originalUrl)!.blobUrl!);
      const job = this.jobs.get(target.originalUrl);
      if (job?.state === 'completed' && job.cacheKey && !blobUrl && this.visible && this.enabled === true) void this.showCompleted(job);
    }
    if (fresh.size) this.enqueue([...fresh.values()]);
    this.pruneImages(targets);
    if (this.visible) this.showStatus();
  }

  private request(path: string, body?: unknown): Promise<any> {
    try { return Promise.resolve(this.transport(path, body)); }
    catch (error) { return Promise.reject(error); }
  }

  private enqueue(targets: ImageTarget[]): void {
    if (targets.length > 80) {
      for (let index = 0; index < targets.length; index += 80) this.enqueue(targets.slice(index, index + 80));
      return;
    }
    const items = targets.map(target => ({ imageUrl: target.originalUrl, pageUrl: this.pageUrl(), referrerPolicy: target.element.referrerPolicy || undefined }));
    items.forEach(item => this.admitted.add(item.imageUrl));
    // No page-owned signal: once Chrome accepts this metadata it survives navigation.
    const revision = this.pushRevision;
    void this.request('image-jobs/enqueue', { items }).then((reply: ImageJobsReply) => {
      if (reply.enabled === false) items.forEach(item => this.admitted.delete(item.imageUrl));
      this.accept(revision === this.pushRevision ? reply : { ...reply, jobs: [], clearedImageUrls: [] });
    }).catch(error => {
      items.forEach(item => this.admitted.delete(item.imageUrl));
      this.reportError(error);
      // A live event port does not mean this registration reached the local server.
      // Recover without waiting for another DOM mutation, toolbar click or 12s poll.
      if (!this.registrationRetry && !this.stopped && this.visible && this.enabled !== false) {
        this.registrationRetry = setTimeout(() => {
          this.registrationRetry = undefined;
          this.sync();
        }, 1000);
      }
    });
  }

  private accept(reply: ImageJobsReply): void {
    if (this.stopped) return;
    if (typeof reply.available === 'boolean') this.available = reply.available;
    this.suppressCleared(reply.clearedImageUrls ?? []);
    for (const job of reply.jobs ?? []) {
      if (this.suppressed.has(job.imageUrl)) {
        const restoredBySnapshot = Array.isArray(reply.clearedImageUrls) && !reply.clearedImageUrls.includes(job.imageUrl);
        if ((job.id === this.suppressed.get(job.imageUrl) && !restoredBySnapshot) || reply.clearedImageUrls?.includes(job.imageUrl)) continue;
        this.suppressed.delete(job.imageUrl);
        this.admitted.add(job.imageUrl);
      }
      if (this.pushCompletions.has(job.id) && job.state !== 'completed') continue;
      const cachedVersion = this.cacheVersions.get(job.imageUrl);
      if (cachedVersion && cachedVersion !== this.cacheVersion(job)) this.invalidateCachedImage(job.imageUrl);
      this.jobs.set(job.imageUrl, job);
      if (job.state === 'completed') {
        this.pushCompletions.add(job.id);
        const preview = this.previews.get(job.imageUrl);
        if (preview) { preview.token += 1; preview.pending = false; }
        if (!job.cacheKey) this.dropPreview(job.imageUrl, true);
      } else if (job.state === 'failed') this.invalidatePreview({ type: 'preview-invalidated', jobId: job.id, imageUrl: job.imageUrl });
    }
    if (reply.enabled === false || (!this.awaitingPageState && this.enabled === null && reply.enabled === true)) this.setEnabled(reply.enabled);
    if (!this.visible || this.enabled === false) return;
    // Only the synchronous preflight for this reply can share a viewport scan.
    let visibleUrls: Set<string> | undefined;
    const isVisibleInReply = (url: string) => {
      visibleUrls ??= new Set(this.adapter.findImages().map(target => target.originalUrl));
      return visibleUrls.has(url);
    };
    for (const job of reply.jobs ?? []) {
      if (!this.suppressed.has(job.imageUrl) && this.jobs.get(job.imageUrl) === job && job.state === 'completed' && job.cacheKey) {
        void this.showCompleted(job, isVisibleInReply);
      }
    }
    this.showStatus();
    this.schedulePoll();
  }

  private suppressCleared(imageUrls: string[]): void {
    for (const imageUrl of imageUrls) {
      const job = this.jobs.get(imageUrl);
      // A completed T9 result is never part of retry cleanup.
      if (job?.state === 'completed' || this.cacheUrls.has(imageUrl)) continue;
      if (!this.suppressed.has(imageUrl)) {
        this.suppressed.set(imageUrl, job?.id ?? this.started.get(imageUrl)?.jobId);
        this.pushRevision += 1;
      }
      const active = this.started.get(imageUrl);
      if (active) this.retire(imageUrl, active);
      const preview = this.previews.get(imageUrl);
      if (preview) this.retire(imageUrl, preview);
      this.dropPreview(imageUrl, true);
      this.jobs.delete(imageUrl);
    }
  }

  private schedulePoll(): void {
    clearTimeout(this.timer);
    if (!this.stopped && this.visible && this.enabled !== false) this.timer = setTimeout(() => void this.poll(), this.pushHealthy ? 12000 : 1000);
  }

  private async poll(): Promise<void> {
    if (this.polling || this.stopped || !this.visible || this.enabled === false) return;
    this.polling = true;
    try {
      const knownUrls = [...new Set([...this.admitted, ...this.suppressed.keys()])];
      if (knownUrls.length) {
        const revision = this.pushRevision;
        const reply = await this.request('image-jobs/status', { imageUrls: knownUrls });
        this.accept(revision === this.pushRevision ? reply : { ...reply, jobs: [], clearedImageUrls: [] });
      }
      this.sync();
    } catch (error) { this.reportError(error); }
    finally { this.polling = false; this.schedulePoll(); }
  }

  private async showCompleted(job: DurableImageJob, isVisibleInReply?: (url: string) => boolean): Promise<void> {
    if (!this.available || this.loading.has(job.imageUrl) || this.cacheUrls.has(job.imageUrl) || !this.visible || this.enabled !== true) return;
    const visible = isVisibleInReply?.(job.imageUrl) ?? this.adapter.findImages().some(target => target.originalUrl === job.imageUrl);
    if (!visible) return;
    const lastMiss = this.cacheMisses.get(job.imageUrl);
    if (lastMiss !== undefined && Date.now() - lastMiss < 10000) return;
    const epoch = this.epoch;
    const generation = this.started.get(job.imageUrl)?.generation;
    // Retranslation can replace bytes without changing either the job ID or cache key.
    const version = this.cacheVersion(job);
    const isCurrent = (latest: DurableImageJob | undefined) => latest?.state === 'completed'
      && this.epoch === epoch && this.started.get(job.imageUrl)?.generation === generation
      && this.cacheVersion(latest) === version;
    this.loading.add(job.imageUrl);
    const requestedAt = performance.now();
    try {
      const reply = await this.request('image-cache/get', { key: job.cacheKey });
      if (this.stopped || epoch !== this.epoch || !this.visible || this.enabled !== true) return;
      // Re-read the adapter after the await: the same IMG may now represent another page.
      const targets = this.adapter.findImages().filter(target => target.originalUrl === job.imageUrl);
      if (!targets.length || !isCurrent(this.jobs.get(job.imageUrl))) return;
      const image = reply.image ?? reply.imageBase64;
      if (!reply.hit || typeof image !== 'string') {
        this.dropPreview(job.imageUrl, true);
        this.pushCompletions.delete(job.id);
        this.jobs.set(job.imageUrl, { ...job, state: 'queued', stage: '保存文件缺失，等待重新处理' });
        this.cacheMisses.set(job.imageUrl, Date.now());
        this.admitted.delete(job.imageUrl);
        this.enqueue([targets[0]!]);
        return;
      }
      const blobUrl = this.urlApi.createObjectURL(decodeBase64Image(image));
      this.cacheUrls.set(job.imageUrl, blobUrl);
      this.cacheVersions.set(job.imageUrl, version);
      for (const target of targets) this.apply(target, blobUrl);
      this.reportCachedDisplay('disk', performance.now() - requestedAt);
      this.dropPreview(job.imageUrl, false);
      this.showStatus();
    } catch (error) {
      if (isCurrent(this.jobs.get(job.imageUrl))) this.reportError(error);
    } finally {
      this.loading.delete(job.imageUrl);
      const latest = this.jobs.get(job.imageUrl);
      if (!this.stopped && latest?.state === 'completed' && latest.cacheKey && !isCurrent(latest)) void this.showCompleted(latest);
    }
  }

  private apply(target: ImageTarget, blobUrl: string): void {
    if (!target.element.isConnected || !this.visible || this.enabled !== true || this.stopped) return;
    this.adapter.applyImage(target, blobUrl);
    if (target.element.getAttribute('src') === blobUrl) this.applied.set(target.element, { key: target.key, imageUrl: target.originalUrl, blobUrl });
  }

  private pruneImages(targets: ImageTarget[]): void {
    const visibleUrls = new Set(targets.map(target => target.originalUrl));
    for (const imageUrl of this.previews.keys()) if (!visibleUrls.has(imageUrl)) this.dropPreview(imageUrl, true, false);
    const previewTargets = new Map(targets.map(target => [target.element, target]));
    for (const [element, value] of this.previewApplied) {
      const current = previewTargets.get(element);
      if (element.isConnected && current?.key === value.key && current.originalUrl === value.imageUrl && element.getAttribute('src') === value.blobUrl) continue;
      this.restorePreviewElement(element, value);
      this.previewApplied.delete(element);
    }
    const visibleTargets = new Map(targets.map(target => [target.element, target]));
    for (const [element, value] of this.applied) {
      const visible = visibleTargets.get(element);
      const stillOwned = element.getAttribute('src') === value.blobUrl;
      if (element.isConnected && visible?.key === value.key && visible.originalUrl === value.imageUrl && stillOwned) continue;
      // Restore only this owned image. Small job metadata survives; PNG bytes return to T9.
      if (stillOwned) this.adapter.applyImage({ element, key: value.key, originalUrl: value.imageUrl }, value.imageUrl);
      this.applied.delete(element);
    }
    for (const [imageUrl, blobUrl] of this.cacheUrls) {
      if (![...this.applied.values()].some(value => value.blobUrl === blobUrl)) {
        this.urlApi.revokeObjectURL(blobUrl);
        this.cacheUrls.delete(imageUrl);
        this.cacheVersions.delete(imageUrl);
      }
    }
  }

  private cacheVersion(job: DurableImageJob): string {
    return `${job.id}\n${job.cacheKey ?? ''}\n${job.updatedAt ?? ''}`;
  }

  private invalidateCachedImage(imageUrl: string): void {
    const blobUrl = this.cacheUrls.get(imageUrl);
    if (!blobUrl) return;
    for (const [element, value] of this.applied) if (value.imageUrl === imageUrl) {
      if (element.getAttribute('src') === value.blobUrl) this.adapter.applyImage({ element, key: value.key, originalUrl: imageUrl }, imageUrl);
      this.applied.delete(element);
    }
    this.urlApi.revokeObjectURL(blobUrl);
    this.cacheUrls.delete(imageUrl);
    this.cacheVersions.delete(imageUrl);
  }

  private reportCachedDisplay(source: 'memory' | 'disk', loadMs: number): void {
    if (typeof location === 'undefined') return;
    reportAutomaticDiagnostic('cached-display', {
      source, loadMs: Math.round(loadMs), activationToDisplayMs: automaticActivationElapsedMs(),
    });
  }

  private releaseImages(): void {
    for (const blobUrl of this.cacheUrls.values()) this.urlApi.revokeObjectURL(blobUrl);
    this.cacheUrls.clear();
    this.cacheVersions.clear();
    this.applied.clear();
  }

  private showStatus(): void {
    if (!this.visible || this.enabled === false || this.stopped) { this.status.clear(); return; }
    const targets = this.adapter.findImages();
    if (!targets.length) { this.status.clear(); return; }
    const visibleUrls = new Set(targets.map(target => target.originalUrl).filter(imageUrl => !this.suppressed.has(imageUrl)));
    if (!visibleUrls.size) { this.status.clear(); return; }
    const visibleTargets = new Map(targets.map(target => [target.element, target]));
    const jobs = [...this.jobs.values()].filter(job => visibleUrls.has(job.imageUrl));
    const preview = [...this.previews.entries()].find(([imageUrl, value]) => visibleUrls.has(imageUrl) && value.blobUrl
      && [...this.previewApplied.entries()].some(([element, applied]) => visibleTargets.get(element)?.key === applied.key
        && applied.imageUrl === imageUrl && applied.blobUrl === value.blobUrl))?.[1];
    const admitted = [...visibleUrls].filter(imageUrl => this.admitted.has(imageUrl)).length;
    this.status.showJobs(jobs, this.available, admitted, preview ? { translated: preview.translated, total: preview.total } : undefined);
  }

  private receiveUpdate(event: ImageJobUpdate): void {
    if (this.stopped) return;
    this.pushRevision += 1;
    if (event.type === 'job-started') { this.receiveStarted(event); }
    else if (event.type === 'job-completed') {
      if (this.suppressed.has(event.job.imageUrl) && this.suppressed.get(event.job.imageUrl) === event.job.id) return;
      this.pushCompletions.add(event.job.id);
      this.accept({ jobs: [event.job] });
    } else if (event.type === 'preview-invalidated') this.invalidatePreview(event);
    else void this.receivePreview(event);
  }

  private receiveStarted(event: ImageJobStartedUpdate): void {
    const { imageUrl, jobId, generation } = event;
    if (this.retiredGenerations.get(imageUrl)?.has(this.generationKey(jobId, generation))) return;
    this.suppressed.delete(imageUrl);
    this.admitted.add(imageUrl);
    const previous = this.started.get(imageUrl);
    if (previous?.jobId === jobId && previous.generation === generation) return;
    if (previous) this.retire(imageUrl, previous);
    const preview = this.previews.get(imageUrl);
    if (preview) this.retire(imageUrl, preview);
    this.dropPreview(imageUrl, true);
    this.started.set(imageUrl, { jobId, generation });
    this.pushCompletions.delete(jobId);
    const final = this.cacheUrls.get(imageUrl);
    for (const [element, value] of this.applied) if (value.imageUrl === imageUrl) {
      if (element.getAttribute('src') === value.blobUrl) this.adapter.applyImage({ element, key: value.key, originalUrl: imageUrl }, imageUrl);
      this.applied.delete(element);
    }
    if (final) { this.urlApi.revokeObjectURL(final); this.cacheUrls.delete(imageUrl); this.cacheVersions.delete(imageUrl); }
    this.jobs.set(imageUrl, { id: jobId, imageUrl, state: 'running', stage: '后台处理中' });
    this.showStatus();
  }

  private generationKey(jobId: string, generation: string): string { return `${jobId}\n${generation}`; }

  private retire(imageUrl: string, state: Pick<PreviewState, 'jobId' | 'generation'>): void {
    let retired = this.retiredGenerations.get(imageUrl);
    if (!retired) { retired = new Set(); this.retiredGenerations.set(imageUrl, retired); }
    retired.add(this.generationKey(state.jobId, state.generation));
  }

  private async receivePreview(event: ImagePreviewUpdate): Promise<void> {
    const { imageUrl, jobId, generation, preview } = event;
    if (this.stopped || !this.visible || this.enabled !== true || this.suppressed.has(imageUrl) || this.cacheUrls.has(imageUrl) || this.pushCompletions.has(jobId)) return;
    if (this.retiredGenerations.get(imageUrl)?.has(this.generationKey(jobId, generation))) return;
    const started = this.started.get(imageUrl);
    if (!started || started.jobId !== jobId || started.generation !== generation) return;
    const targets = this.adapter.findImages().filter(target => target.originalUrl === imageUrl);
    if (!targets.length) return;
    let state = this.previews.get(imageUrl);
    if (state && (state.jobId !== jobId || state.generation !== generation)) {
      this.retire(imageUrl, state);
      this.dropPreview(imageUrl, true);
      state = undefined;
    }
    if (!state) {
      state = { jobId, generation, sequence: -1, token: 0, translated: 0, total: 0, pending: false };
      this.previews.set(imageUrl, state);
    }
    if (preview.sequence < state.sequence || (preview.sequence === state.sequence && (state.pending || state.blobUrl))) return;
    state.sequence = preview.sequence;
    state.pending = true;
    const token = ++state.token;
    const epoch = this.epoch;
    this.jobs.set(imageUrl, { ...this.jobs.get(imageUrl), id: jobId, imageUrl, state: 'running', stage: '逐段翻译中' });
    try {
      const blob = await this.decodePreview(preview.image, preview.contentType);
      if (this.stopped || !this.visible || this.enabled !== true || epoch !== this.epoch || this.previews.get(imageUrl) !== state || state.token !== token || this.pushCompletions.has(jobId) || this.cacheUrls.has(imageUrl)) return;
      const current = this.adapter.findImages().filter(target => target.originalUrl === imageUrl
        && targets.some(previous => previous.element === target.element && previous.key === target.key));
      if (!current.length) return;
      const oldUrl = state.blobUrl;
      const blobUrl = this.urlApi.createObjectURL(blob);
      state.blobUrl = blobUrl;
      state.translated = preview.translated;
      state.total = preview.total;
      for (const target of current) this.applyPreview(target, blobUrl);
      // A duplicate image might leave the viewport while decoding; do not leave it on a revoked preview.
      if (oldUrl) {
        for (const [element, value] of this.previewApplied) if (value.blobUrl === oldUrl) { this.restorePreviewElement(element, value); this.previewApplied.delete(element); }
        this.urlApi.revokeObjectURL(oldUrl);
      }
      this.showStatus();
    } catch (error) { this.reportError(error); }
    finally { if (this.previews.get(imageUrl) === state && state.token === token) state.pending = false; }
  }

  private applyPreview(target: ImageTarget, blobUrl: string): void {
    if (!this.visible || this.enabled !== true || this.stopped || !target.element.isConnected || this.cacheUrls.has(target.originalUrl)) return;
    this.adapter.applyImage(target, blobUrl);
    if (target.element.getAttribute('src') === blobUrl) this.previewApplied.set(target.element, { key: target.key, imageUrl: target.originalUrl, blobUrl });
  }

  private restorePreviewElement(element: HTMLImageElement, value: AppliedImage): void {
    if (element.getAttribute('src') !== value.blobUrl) return;
    const target = { element, key: value.key, originalUrl: value.imageUrl };
    const final = this.cacheUrls.get(value.imageUrl);
    this.adapter.applyImage(target, final ?? value.imageUrl);
    if (final && element.getAttribute('src') === final) this.applied.set(element, { ...value, blobUrl: final });
  }

  private dropPreview(imageUrl: string, restore: boolean, forget = true): void {
    const state = this.previews.get(imageUrl);
    if (!state) return;
    state.token += 1;
    state.pending = false;
    for (const [element, value] of this.previewApplied) if (value.imageUrl === imageUrl) {
      if (restore) this.restorePreviewElement(element, value);
      this.previewApplied.delete(element);
    }
    if (state.blobUrl) this.urlApi.revokeObjectURL(state.blobUrl);
    state.blobUrl = undefined;
    if (forget) this.previews.delete(imageUrl);
  }

  private clearPreviews(): void {
    for (const imageUrl of this.previews.keys()) this.dropPreview(imageUrl, true, false);
  }

  private invalidatePreview(event: PreviewInvalidatedUpdate): void {
    const state = this.previews.get(event.imageUrl);
    const active = this.started.get(event.imageUrl);
    if (event.generation) this.retire(event.imageUrl, { jobId: event.jobId, generation: event.generation });
    else if (active?.jobId === event.jobId) this.retire(event.imageUrl, active);
    if (state && (state.jobId !== event.jobId || (event.generation && state.generation !== event.generation))) return;
    if (!state && active && (active.jobId !== event.jobId || (event.generation && active.generation !== event.generation))) return;
    if (state) { this.retire(event.imageUrl, state); this.dropPreview(event.imageUrl, true); }
    const job = this.jobs.get(event.imageUrl);
    if (job?.state === 'running') this.jobs.set(event.imageUrl, { ...job, stage: '预览已撤回，等待后台结果' });
    this.showStatus();
  }

  private reportError(error: unknown): void {
    if (this.stopped) return;
    const message = error instanceof Error ? error.message : String(error);
    if (/Extension context invalidated|扩展.*(?:失效|重新加载)|不支持.*扩展消息|Cannot read properties of undefined.*(?:sendMessage|runtime)/i.test(message)) {
      this.stop();
      console.info('[Codex] 扩展已重新加载，请刷新此网页以重新连接已保存的后台队列。');
      return;
    }
    if (this.visible && this.adapter.findImages().length) this.status.showJobs([{ id: 'connection', imageUrl: '', state: 'failed', error: message }], this.available);
    else this.status.clear();
  }
}
