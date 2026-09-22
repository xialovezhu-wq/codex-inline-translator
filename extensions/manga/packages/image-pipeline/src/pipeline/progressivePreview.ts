import type { PipelineCanvas, PlatformProvider } from '../runtime/platform';
import type { PipelineProgress, TextRegion } from '../types';
import { blobToBase64, canvasToPngBlobSync } from '../protocol';
import { refineTextMask } from './maskRefinement';
import { composeChangedInpaint } from './selectiveInpaint';
import { drawTypeset } from './typeset';

type PreviewPayload = NonNullable<PipelineProgress['preview']>;
type Snapshot = { regions: TextRegion[]; signature: string; completed: number; version: number };
type PreviewOptions = {
  original: PipelineCanvas;
  detectionMask: PipelineCanvas;
  regions: TextRegion[];
  platform: PlatformProvider;
  targetLang: string;
  signal: AbortSignal;
  emit(preview: PreviewPayload): void;
  onSuppressed?(reason: 'size-limit' | 'render-error'): void;
  encode?(canvas: PipelineCanvas): Blob | Promise<Blob>;
  intervalMs?: number;
  drainTimeoutMs?: number;
  maxPngBytes?: number;
};

function releaseCanvas(canvas: PipelineCanvas): void {
  if (canvas.dispose) canvas.dispose();
  else { canvas.width = 0; canvas.height = 0; }
}
const comparable = (text: string): string => text.replace(/\s+/g, '').trim();

/** One coalescing renderer per image. It never mutates final artifacts or source geometry. */
export function createProgressivePreview(options: PreviewOptions) {
  const canonical = options.regions.filter(region => region.sourceText.trim());
  const originals = new Map(canonical.map(region => [region.id, region]));
  const completed = new Map<string, TextRegion>();
  const intervalMs = options.intervalMs ?? 200;
  const maxPngBytes = options.maxPngBytes ?? 8 * 1024 * 1024;
  let repaired: PipelineCanvas | null = null;
  let latest: Snapshot | null = null;
  let version = 0, sequence = 0, lastStart = -Infinity;
  let lastSignature = '';
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let rendering: Promise<void> | null = null;
  let closing: Promise<void> | null = null;

  const close = (): void => {
    closed = true;
    latest = null;
    repaired = null;
    completed.clear();
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
  options.signal.addEventListener('abort', close, { once: true });
  if (options.signal.aborted) close();
  const active = (): boolean => !closed && !options.signal.aborted;
  const suppress = (reason: 'size-limit' | 'render-error'): void => {
    const notify = active();
    close();
    if (notify) {
      try { options.onSuppressed?.(reason); } catch { /* Optional diagnostics cannot reject final output. */ }
    }
  };

  const schedule = (): void => {
    if (!active() || !repaired || !latest || rendering || timer !== undefined || latest.signature === lastSignature) return;
    timer = setTimeout(() => {
      timer = undefined;
      if (!active() || !repaired || !latest || rendering) return;
      const snapshot = latest, repair = repaired;
      lastStart = performance.now();
      rendering = render(snapshot, repair).catch(() => {
        suppress('render-error');
      }).finally(() => {
        rendering = null;
        schedule();
      });
    }, Math.max(0, lastStart + intervalMs - performance.now()));
  };

  const render = async (snapshot: Snapshot, repair: PipelineCanvas): Promise<void> => {
    const owned = new Set<PipelineCanvas>();
    try {
      if (!active()) return;
      const mask = refineTextMask(options.original, snapshot.regions, options.detectionMask, options.platform, {
        method: 'fit_text', kernelSize: 3,
      }).refinedMaskCanvas;
      owned.add(mask);
      const selected = composeChangedInpaint(options.original, repair, mask, options.platform);
      owned.add(selected);
      const output = await drawTypeset(selected, snapshot.regions, options.targetLang, {
        debugMode: false, renderText: true, collectDebugLog: false,
      }, options.platform);
      if (output.canvas !== options.original && output.canvas !== repair) owned.add(output.canvas);
      if (!active() || snapshot.version !== latest?.version) return;

      // A typesetter may expand a bubble layout. Restore source text rectangles
      // that have no changed complete translation, including their edge pixels.
      const changed = new Set(snapshot.regions.map(region => region.id));
      const context = output.canvas.getContext('2d');
      if (!context) throw new Error('预览画布不可用');
      for (const region of canonical) {
        if (changed.has(region.id)) continue;
        const left = Math.max(0, Math.floor(region.box.x - 2)), top = Math.max(0, Math.floor(region.box.y - 2));
        const right = Math.min(options.original.width, Math.ceil(region.box.x + region.box.width + 2));
        const bottom = Math.min(options.original.height, Math.ceil(region.box.y + region.box.height + 2));
        if (right <= left || bottom <= top) continue;
        context.clearRect(left, top, right - left, bottom - top);
        context.drawImage(options.original, left, top, right - left, bottom - top, left, top, right - left, bottom - top);
      }
      const blob = await (options.encode?.(output.canvas) ?? canvasToPngBlobSync(output.canvas));
      if (!active() || snapshot.version !== latest?.version) return;
      if (blob.size > maxPngBytes) {
        suppress('size-limit');
        return;
      }
      const image = await blobToBase64(blob);
      if (!active() || snapshot.version !== latest?.version || snapshot.signature === lastSignature) return;
      lastSignature = snapshot.signature;
      options.emit({ sequence: ++sequence, image, contentType: 'image/png', translated: snapshot.completed, total: canonical.length });
    } finally {
      for (const canvas of owned) releaseCanvas(canvas);
    }
  };

  return {
    offer(regions: TextRegion[]): void {
      if (!active()) return;
      for (const candidate of regions) {
        const original = originals.get(candidate.id);
        if (!original || typeof candidate.translatedText !== 'string' || !candidate.translatedText.trim()) continue;
        completed.set(candidate.id, {
          ...original,
          translatedText: candidate.translatedText,
          ...(candidate.translatedColumns?.every(column => typeof column === 'string')
            ? { translatedColumns: [...candidate.translatedColumns] } : {}),
        });
      }
      const changed = canonical.flatMap(region => {
        const translated = completed.get(region.id);
        return translated && comparable(translated.translatedText) !== comparable(region.sourceText) ? [translated] : [];
      });
      if (!changed.length) return;
      const signature = JSON.stringify(changed.map(region => [region.id, region.translatedText, region.translatedColumns]));
      if (signature === latest?.signature || signature === lastSignature) return;
      latest = { regions: changed, signature, completed: completed.size, version: ++version };
      schedule();
    },
    ready(canvas: PipelineCanvas): void {
      if (!active()) return;
      repaired = canvas;
      schedule();
    },
    /** Invalidates emissions immediately; a stuck optional PNG export cannot hold the final result. */
    stopAndDrain(): Promise<void> {
      close();
      options.signal.removeEventListener('abort', close);
      if (closing) return closing;
      if (!rendering) return Promise.resolve();
      const activeRender = rendering;
      let deadline: ReturnType<typeof setTimeout> | undefined;
      closing = Promise.race([
        activeRender,
        new Promise<void>(resolve => { deadline = setTimeout(resolve, options.drainTimeoutMs ?? 500); }),
      ]).finally(() => { if (deadline !== undefined) clearTimeout(deadline); });
      return closing;
    },
  };
}
