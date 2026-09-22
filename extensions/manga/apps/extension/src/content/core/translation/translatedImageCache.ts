import { isCurrentPipelineRecord } from '@shinobu/image-pipeline';
import type { LocalPipelineArtifactSummary, LocalPipelineResult } from '@shinobu/image-pipeline/protocol';
import { base64ToBlob, blobToBase64 } from '@shinobu/image-pipeline/protocol';
import { callCodex } from '../../../codex/bridge';

export const TRANSLATED_IMAGE_CACHE_REVISION = 'native-auto-vertical-v3';
const targetLanguage = 'zh-CHS';
const pngSignature = [137, 80, 78, 71, 13, 10, 26, 10];

export interface TranslatedImageCache {
  get(key: string, signal: AbortSignal): Promise<LocalPipelineResult | null>;
  put(key: string, result: LocalPipelineResult, signal: AbortSignal): Promise<void>;
}

export type ImageCacheTransport = (path: string, body: unknown, signal: AbortSignal) => Promise<unknown>;

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw signal.reason ?? new DOMException('已取消', 'AbortError');
}

function toHex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer), byte => byte.toString(16).padStart(2, '0')).join('');
}

/** Content, target, and pipeline version identify the result; the selected model does not. */
export async function translatedImageCacheKey(file: Blob, signal: AbortSignal): Promise<string> {
  throwIfAborted(signal);
  const bytes = await file.arrayBuffer();
  throwIfAborted(signal);
  const contentHash = toHex(await crypto.subtle.digest('SHA-256', bytes));
  throwIfAborted(signal);
  const identity = new TextEncoder().encode(`${TRANSLATED_IMAGE_CACHE_REVISION}\n${targetLanguage}\n${contentHash}`);
  const key = toHex(await crypto.subtle.digest('SHA-256', identity));
  throwIfAborted(signal);
  return key;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isSummary(value: unknown): value is LocalPipelineArtifactSummary {
  return isRecord(value) && isRecord(value.image)
    && typeof value.image.width === 'number' && value.image.width > 0
    && typeof value.image.height === 'number' && value.image.height > 0
    && typeof value.detectedRegionCount === 'number'
    && Array.isArray(value.stageTimings) && Array.isArray(value.runtimeStages);
}

async function isPng(blob: Blob): Promise<boolean> {
  const signature = new Uint8Array(await blob.slice(0, 8).arrayBuffer());
  return signature.length === 8 && pngSignature.every((byte, index) => signature[index] === byte);
}

/** The backend owns T9 persistence; this client keeps no in-memory image index or preload list. */
export function createTranslatedImageCache(
  transport: ImageCacheTransport = callCodex,
): TranslatedImageCache {
  return {
    async get(key, signal) {
      throwIfAborted(signal);
      const reply = await transport('image-cache/get', { key }, signal);
      throwIfAborted(signal);
      if (!isRecord(reply) || reply.hit !== true || typeof reply.image !== 'string'
        || !isRecord(reply.metadata) || !isSummary(reply.metadata.summary)
        || !isCurrentPipelineRecord(reply.metadata.record)) return null;
      const image = base64ToBlob(reply.image, 'image/png');
      if (!await isPng(image)) return null;
      throwIfAborted(signal);
      return { status: 'completed', result: image, record: reply.metadata.record, summary: reply.metadata.summary };
    },
    async put(key, result, signal) {
      throwIfAborted(signal);
      if (result.status !== 'completed' || !result.result.size || !await isPng(result.result)) return;
      throwIfAborted(signal);
      const image = await blobToBase64(result.result);
      throwIfAborted(signal);
      await transport('image-cache/put', { key, image, metadata: { record: result.record, summary: result.summary } }, signal);
      throwIfAborted(signal);
    },
  };
}
