export const IMAGE_JOB_UPDATES_PORT = 'codex-image-updates';

export type ImageJobRecord = {
  id: string; imageUrl: string; pageUrl?: string;
  state: 'queued' | 'running' | 'completed' | 'failed';
  stage?: string; error?: string; cacheKey?: string; outcome?: string; position?: number; updatedAt?: string | number;
};
export type ImagePreviewUpdate = {
  type: 'image-preview'; jobId: string; imageUrl: string; generation: string;
  preview: { sequence: number; image: string; contentType: 'image/png'; translated: number; total: number };
};
export type ImageJobStartedUpdate = { type: 'job-started'; jobId: string; imageUrl: string; generation: string };
export type PreviewInvalidatedUpdate = { type: 'preview-invalidated'; jobId: string; imageUrl: string; generation?: string };
export type ImageJobUpdate =
  | { type: 'job-completed'; job: ImageJobRecord & { state: 'completed' } }
  | ImageJobStartedUpdate
  | ImagePreviewUpdate
  | PreviewInvalidatedUpdate;
export type ImageJobSubscriptionRequest = { type: 'subscribe' | 'prioritize'; imageUrls: string[] };

function record(value: unknown): value is Record<string, unknown> { return !!value && typeof value === 'object' && !Array.isArray(value); }
export function isImageJobUpdate(value: unknown): value is ImageJobUpdate {
  if (!record(value)) return false;
  if (value.type === 'job-completed') return record(value.job) && value.job.state === 'completed' && typeof value.job.id === 'string' && typeof value.job.imageUrl === 'string';
  if (typeof value.jobId !== 'string' || typeof value.imageUrl !== 'string') return false;
  if (value.type === 'job-started') return typeof value.generation === 'string' && value.generation.length > 0;
  if (value.type === 'preview-invalidated') return value.generation === undefined || typeof value.generation === 'string';
  if (value.type !== 'image-preview' || typeof value.generation !== 'string' || !value.generation || !record(value.preview)) return false;
  const p = value.preview;
  return p.contentType === 'image/png' && typeof p.image === 'string' && p.image.length > 0
    && Number.isInteger(p.sequence) && Number(p.sequence) >= 0
    && Number.isInteger(p.translated) && Number(p.translated) >= 0
    && Number.isInteger(p.total) && Number(p.total) >= Number(p.translated);
}
export function isImageJobSubscriptionRequest(value: unknown): value is ImageJobSubscriptionRequest {
  return record(value) && (value.type === 'subscribe' || value.type === 'prioritize') && Array.isArray(value.imageUrls)
    && value.imageUrls.every(url => typeof url === 'string');
}
