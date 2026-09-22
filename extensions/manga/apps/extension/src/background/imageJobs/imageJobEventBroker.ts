import type { ExtensionBrowserApi, ExtensionPort } from '../../shared/extensionRuntime';
import { IMAGE_JOB_UPDATES_PORT, isImageJobSubscriptionRequest, isImageJobUpdate, type ImageJobRecord, type ImageJobStartedUpdate, type ImageJobUpdate, type ImagePreviewUpdate, type PreviewInvalidatedUpdate } from '../../shared/imageJobEvents';

type Started = Omit<ImageJobStartedUpdate, 'type'>;
type Preview = Omit<ImagePreviewUpdate, 'type'>;
type Invalidated = Omit<PreviewInvalidatedUpdate, 'type'>;
type Completion = Extract<ImageJobUpdate, { type: 'job-completed' }>;
const MAX_PREVIEW_BASE64 = Math.ceil(8 * 1024 * 1024 / 3) * 4 + 32;

/** Page ports own subscriptions only; they never own or cancel the image job. */
export class ImageJobEventBroker {
  private subscribers = new Map<ExtensionPort, Set<string>>();
  private executions = new Map<string, ImageJobStartedUpdate>();
  private previews = new Map<string, ImagePreviewUpdate>();
  private previewBytes = 0;
  private sequences = new Map<string, number>();
  private retired = new Set<string>();
  private completions = new Map<string, Completion>();
  private invalidations = new Map<string, PreviewInvalidatedUpdate>();
  private stopped = false;

  constructor(private readonly options: { onPrioritize?: (imageUrls: string[]) => void; consumeLastError?: () => void; previewByteLimit?: number } = {}) {
    if (options.previewByteLimit !== undefined && (!Number.isSafeInteger(options.previewByteLimit) || options.previewByteLimit < 0)) throw new RangeError('Invalid preview byte limit');
  }

  getPreviewSnapshot(): { count: number; retainedBytes: number; limitBytes: number } {
    return { count: this.previews.size, retainedBytes: this.previewBytes, limitBytes: this.options.previewByteLimit ?? 64 * 1024 * 1024 };
  }

  register(api: ExtensionBrowserApi): void {
    api.runtime?.onConnect?.addListener(port => { if (port.name === IMAGE_JOB_UPDATES_PORT) this.attach(port); });
  }

  attach(port: ExtensionPort): void {
    if (this.stopped || port.name !== IMAGE_JOB_UPDATES_PORT) return;
    this.subscribers.set(port, new Set());
    const disconnect = () => {
      try { this.options.consumeLastError?.(); } catch {}
      this.subscribers.delete(port);
      port.onMessage.removeListener?.(message);
      port.onDisconnect.removeListener?.(disconnect);
      this.prioritize();
    };
    const message = (value: unknown) => {
      if (this.stopped || !isImageJobSubscriptionRequest(value)) return;
      const urls = new Set(value.imageUrls.slice(0, 2048).filter(url => /^https?:\/\//i.test(url) && url.length <= 8192));
      if (value.type === 'subscribe') {
        this.subscribers.set(port, urls);
        for (const event of this.executions.values()) if (urls.has(event.imageUrl)) {
          this.send(port, event);
          const preview = this.previews.get(event.jobId);
          if (preview?.generation === event.generation) this.send(port, preview);
        }
        for (const [url, event] of this.completions) if (urls.has(url)) this.send(port, event);
      }
      this.prioritize();
    };
    port.onMessage.addListener(message);
    port.onDisconnect.addListener(disconnect);
  }

  started(value: Started): void {
    if (this.stopped || this.retired.has(this.key(value))) return;
    this.flushInvalidation(value.jobId);
    const previous = this.executions.get(value.jobId);
    if (previous?.generation === value.generation) return;
    if (previous) {
      this.retire(previous);
      this.broadcast({ type: 'preview-invalidated', jobId: previous.jobId, imageUrl: previous.imageUrl, generation: previous.generation });
    }
    const event: ImageJobStartedUpdate = { type: 'job-started', jobId: value.jobId, imageUrl: value.imageUrl, generation: value.generation };
    this.executions.set(value.jobId, event);
    this.dropPreview(value.jobId);
    this.sequences.delete(value.jobId);
    this.completions.delete(value.imageUrl);
    this.broadcast(event);
  }

  preview(value: Preview): void {
    if (this.stopped || value.preview.image.length > MAX_PREVIEW_BASE64) return;
    const current = this.executions.get(value.jobId);
    if (!current || current.generation !== value.generation || current.imageUrl !== value.imageUrl || this.retired.has(this.key(value))) return;
    if ((this.sequences.get(value.jobId) ?? -1) >= value.preview.sequence) return;
    const event: ImagePreviewUpdate = { type: 'image-preview', jobId: value.jobId, imageUrl: value.imageUrl, generation: value.generation, preview: { sequence: value.preview.sequence, image: value.preview.image, contentType: 'image/png', translated: value.preview.translated, total: value.preview.total } };
    if (!isImageJobUpdate(event)) return;
    this.sequences.set(value.jobId, value.preview.sequence);
    this.dropPreview(value.jobId);
    this.previews.set(value.jobId, event);
    // Count two bytes per Base64 character to cover a UTF-16 backing string.
    this.previewBytes += event.preview.image.length * 2;
    this.trimPreviews();
    this.broadcast(event);
  }

  invalidated(value: Invalidated): void {
    if (this.stopped) return;
    if (value.generation) this.retire({ jobId: value.jobId, generation: value.generation });
    const current = this.executions.get(value.jobId);
    if (current && value.generation && current.generation !== value.generation) return;
    if (current) this.retire(current);
    this.executions.delete(value.jobId);
    this.dropPreview(value.jobId);
    this.sequences.delete(value.jobId);
    const event: PreviewInvalidatedUpdate = { type: 'preview-invalidated', jobId: value.jobId, imageUrl: value.imageUrl, ...(value.generation ? { generation: value.generation } : {}) };
    this.invalidations.set(value.jobId, event);
    // A successful completion follows invalidation in the same tick. In that
    // case keep the displayed preview until the final T9 image is decoded.
    queueMicrotask(() => { if (this.invalidations.get(value.jobId) === event) this.flushInvalidation(value.jobId); });
  }

  completed(value: unknown): void {
    if (this.stopped || !value || typeof value !== 'object') return;
    const job = value as Partial<ImageJobRecord>;
    if (job.state !== 'completed' || typeof job.id !== 'string' || typeof job.imageUrl !== 'string') return;
    const current = this.executions.get(job.id);
    if (current) this.retire(current);
    this.executions.delete(job.id);
    this.dropPreview(job.id);
    this.sequences.delete(job.id);
    this.invalidations.delete(job.id);
    const safe: Completion['job'] = { id: job.id, imageUrl: job.imageUrl, state: 'completed',
      ...(typeof job.cacheKey === 'string' ? { cacheKey: job.cacheKey } : {}),
      ...(typeof job.outcome === 'string' ? { outcome: job.outcome } : {}),
      ...(typeof job.stage === 'string' ? { stage: job.stage } : {}) };
    const event: Completion = { type: 'job-completed', job: safe };
    this.completions.delete(job.imageUrl);
    this.completions.set(job.imageUrl, event);
    while (this.completions.size > 128) this.completions.delete(this.completions.keys().next().value!);
    this.broadcast(event);
  }

  observeJobs(values: unknown): void {
    if (!Array.isArray(values)) return;
    for (const value of values) if (value && typeof value === 'object') {
      const job = value as Partial<ImageJobRecord>;
      if (job.state === 'completed') this.completed(job);
      else if (typeof job.imageUrl === 'string') this.completions.delete(job.imageUrl);
    }
  }

  clearPreviews(): void {
    for (const current of [...this.executions.values()]) this.invalidated(current);
  }

  dispose(): void {
    this.clearPreviews();
    for (const id of [...this.invalidations.keys()]) this.flushInvalidation(id);
    this.stopped = true;
    for (const port of this.subscribers.keys()) try { port.disconnect(); } catch {}
    this.subscribers.clear(); this.completions.clear(); this.retired.clear();
    this.prioritize();
  }

  private dropPreview(id: string): void {
    const previous = this.previews.get(id);
    if (!previous) return;
    this.previewBytes -= previous.preview.image.length * 2;
    this.previews.delete(id);
  }
  private trimPreviews(): void {
    const limit = this.options.previewByteLimit ?? 64 * 1024 * 1024;
    if (this.previewBytes <= limit) return;
    const visible = new Set([...this.subscribers.values()].flatMap(urls => [...urls]));
    const candidates = [...this.previews.values()].sort((a, b) => Number(visible.has(a.imageUrl)) - Number(visible.has(b.imageUrl)));
    for (const preview of candidates) {
      if (this.previewBytes <= limit) break;
      this.dropPreview(preview.jobId);
    }
  }
  private key(value: { jobId: string; generation: string }): string { return `${value.jobId}\n${value.generation}`; }
  private retire(value: { jobId: string; generation: string }): void {
    this.retired.add(this.key(value));
    while (this.retired.size > 512) this.retired.delete(this.retired.values().next().value!);
  }
  private flushInvalidation(id: string): void {
    const event = this.invalidations.get(id);
    if (!event) return;
    this.invalidations.delete(id); this.broadcast(event);
  }
  private broadcast(event: ImageJobUpdate): void {
    const url = event.type === 'job-completed' ? event.job.imageUrl : event.imageUrl;
    for (const [port, urls] of this.subscribers) if (urls.has(url)) this.send(port, event);
  }
  private send(port: ExtensionPort, event: ImageJobUpdate): void {
    try { port.postMessage(event); } catch { this.subscribers.delete(port); this.prioritize(); }
  }
  private prioritize(): void {
    try { this.options.onPrioritize?.([...new Set([...this.subscribers.values()].flatMap(urls => [...urls]))]); } catch {}
  }
}
