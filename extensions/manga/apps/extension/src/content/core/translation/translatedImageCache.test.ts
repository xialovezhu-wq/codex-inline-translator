import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LocalPipelineResult } from '@shinobu/image-pipeline/protocol';
import { base64ToBlob } from '@shinobu/image-pipeline/protocol';
import { defaultExtensionSettings, toPipelineConfig } from '../../../shared/config';
import type { ExtensionExecutionSnapshot } from '../../../shared/extensionControl';
import { createImageTranslationExecutionModule } from './imageTranslationExecution';
import { createTranslatedImageCache, translatedImageCacheKey, type ImageCacheTransport } from './translatedImageCache';

const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
function completedResult(): LocalPipelineResult {
  return {
    status: 'completed', result: base64ToBlob(pngBase64, 'image/png'),
    summary: { image: { width: 1, height: 1 }, detectedRegionCount: 1, stageTimings: [], runtimeStages: [], translationDebug: null, ocrDebug: null, ocrPostFilterDebug: null, typesetDebug: null },
    record: { schemaVersion: 2, workingCopy: { width: 1, height: 1, spec: { strategy: 'source-native' }, sourceToWorkingCopy: { kind: 'identity' } }, ocr: [], translations: [] },
  };
}
function snapshot(model = 'spark', showElapsedTime = false): ExtensionExecutionSnapshot {
  return {
    revision: 1, kind: 'local-pipeline',
    pipelineConfig: { ...toPipelineConfig(defaultExtensionSettings), ocrEngine: 'native_auto', targetLang: 'zh-CHS', processMode: 'translate', llmModel: model },
    display: { showElapsedTime, showStageTimingDetails: false, showRuntimeStages: false, stageTimingCardExpanded: false, showTypesetDebug: false, showEraseDebug: false },
    diagnosticLogEnabled: false, diagnosticSettings: {},
  };
}
function memoryTransport() {
  const saved = new Map<string, unknown>();
  const transport = vi.fn<ImageCacheTransport>(async (path, body) => {
    const payload = body as { key: string };
    if (path === 'image-cache/get') return saved.has(payload.key) ? { hit: true, ...saved.get(payload.key) as object } : { hit: false };
    saved.set(payload.key, body);
    return { saved: true };
  });
  return { saved, transport };
}

beforeEach(() => {
  vi.stubGlobal('FileReader', class {
    result: string | null = null;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    readAsDataURL(blob: Blob) {
      void blob.arrayBuffer().then(bytes => {
        this.result = `data:${blob.type};base64,${Buffer.from(bytes).toString('base64')}`;
        this.onload?.();
      }).catch(() => this.onerror?.());
    }
  });
});
afterEach(() => vi.unstubAllGlobals());

describe('durable translated-image cache', () => {
  it('reuses saved exact content across new modules and model switches without running the pipeline', async () => {
    const { transport, saved } = memoryTransport();
    const run = vi.fn(async () => completedResult());
    const firstFile = new File(['original-page'], 'page.png');
    const first = createImageTranslationExecutionModule({ prepareExecution: async () => snapshot('spark'), runLocalPipeline: run, imageCache: createTranslatedImageCache(transport) });
    await first.start({ source: { kind: 'prepared-file', file: firstFile } }).result;
    expect(saved.size).toBe(1);
    const currentFile = new File(['original-page'], 'renamed-page.png');
    const second = createImageTranslationExecutionModule({ prepareExecution: async () => snapshot('luna', true), runLocalPipeline: run, imageCache: createTranslatedImageCache(transport) });
    const hit = await second.start({ source: { kind: 'prepared-file', file: currentFile } }).result;
    expect(run).toHaveBeenCalledOnce();
    expect(hit.status).toBe('completed');
    expect(hit.source.file).toBe(currentFile);
    expect(hit.display.showElapsedTime).toBe(true);
    expect(hit.elapsedMs).toBeGreaterThanOrEqual(0);
    expect(await hit.image.arrayBuffer()).toEqual(await completedResult().result.arrayBuffer());
    expect(transport.mock.calls.map(call => call[0])).toEqual(['image-cache/get', 'image-cache/put', 'image-cache/get']);
  });

  it('misses when the downloaded original bytes change at the same URL', async () => {
    const { transport, saved } = memoryTransport();
    const run = vi.fn(async () => completedResult());
    let bytes = 'page-one';
    const module = createImageTranslationExecutionModule({
      prepareExecution: async () => snapshot(), runLocalPipeline: run, imageCache: createTranslatedImageCache(transport),
      downloadImage: async () => { const file = new File([bytes], 'source.png'); return { file, blob: file }; },
    });
    const source = { kind: 'remote-image' as const, url: 'https://example.test/same-url.png' };
    await module.start({ source }).result;
    bytes = 'page-two';
    await module.start({ source }).result;
    expect(run).toHaveBeenCalledTimes(2);
    expect(saved.size).toBe(2);
  });

  it('does not save failures or no-text outcomes', async () => {
    const { transport, saved } = memoryTransport();
    const file = new File(['original'], 'page.png');
    const failed = createImageTranslationExecutionModule({ prepareExecution: async () => snapshot(), imageCache: createTranslatedImageCache(transport), runLocalPipeline: async () => { throw new Error('test pipeline failure'); } });
    await expect(failed.start({ source: { kind: 'prepared-file', file } }).result).rejects.toThrow('test pipeline failure');
    const empty = createImageTranslationExecutionModule({ prepareExecution: async () => snapshot(), imageCache: createTranslatedImageCache(transport), runLocalPipeline: async () => ({ ...completedResult(), status: 'no-translatable-text' }) });
    await empty.start({ source: { kind: 'prepared-file', file } }).result;
    expect(saved.size).toBe(0);
    expect(transport.mock.calls.every(call => call[0] === 'image-cache/get')).toBe(true);
  });

  it('returns the successful pipeline image even if cache reads and writes fail', async () => {
    const transport = vi.fn<ImageCacheTransport>(async () => { throw new Error('T9 unavailable'); });
    const run = vi.fn(async () => completedResult());
    const module = createImageTranslationExecutionModule({ prepareExecution: async () => snapshot(), runLocalPipeline: run, imageCache: createTranslatedImageCache(transport) });
    const result = await module.start({ source: { kind: 'prepared-file', file: new File(['original'], 'page.png') } }).result;
    expect(result.status).toBe('completed');
    expect(run).toHaveBeenCalledOnce();
    expect(transport.mock.calls.map(call => call[0])).toEqual(['image-cache/get', 'image-cache/put']);
  });

  it('does not run OCR/pipeline or save a cache result after cancellation during lookup', async () => {
    let entered!: () => void;
    const lookupStarted = new Promise<void>(resolve => { entered = resolve; });
    let finish!: (value: unknown) => void;
    const transport = vi.fn<ImageCacheTransport>(async () => { entered(); return new Promise(resolve => { finish = resolve; }); });
    const run = vi.fn(async () => completedResult());
    const module = createImageTranslationExecutionModule({ prepareExecution: async () => snapshot(), runLocalPipeline: run, imageCache: createTranslatedImageCache(transport) });
    const task = module.start({ source: { kind: 'prepared-file', file: new File(['original'], 'page.png') } });
    const rejected = expect(task.result).rejects.toBeDefined();
    await lookupStarted;
    task.cancel('master-off');
    finish({ hit: false });
    await rejected;
    expect(run).not.toHaveBeenCalled();
    expect(transport).toHaveBeenCalledOnce();
  });

  it('does not treat a transport cancellation as a cache miss', async () => {
    const run = vi.fn(async () => completedResult());
    const transport = vi.fn<ImageCacheTransport>(async () => { throw new DOMException('cache lookup cancelled', 'AbortError'); });
    const module = createImageTranslationExecutionModule({ prepareExecution: async () => snapshot(), runLocalPipeline: run, imageCache: createTranslatedImageCache(transport) });
    await expect(module.start({ source: { kind: 'prepared-file', file: new File(['original'], 'page.png') } }).result).rejects.toThrow('cache lookup cancelled');
    expect(run).not.toHaveBeenCalled();
    expect(transport).toHaveBeenCalledOnce();
  });

  it('uses a 64-character content-derived key with no filename dependency', async () => {
    const signal = new AbortController().signal;
    const key = await translatedImageCacheKey(new File(['same'], 'one.png'), signal);
    expect(key).toMatch(/^[a-f0-9]{64}$/);
    expect(await translatedImageCacheKey(new File(['same'], 'two.jpg'), signal)).toBe(key);
    expect(await translatedImageCacheKey(new File(['different'], 'one.png'), signal)).not.toBe(key);
  });
});
