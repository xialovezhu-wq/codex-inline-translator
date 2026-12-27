import { describe, expect, it, vi } from 'vitest';
import type { ModelRuntime } from '@shinobu/model-runtime';
import { nodePipelinePlatform as platform } from '../../benchmark/nodePipelinePlatform';
import type { BubbleDetection } from '../../packages/image-pipeline/src/pipeline/bubbleDetect';
import type { PipelineConfig, Rect, TextRegion } from '../../packages/image-pipeline/src/types';
import { runPipeline } from '../../packages/image-pipeline/src/pipeline/orchestrator';

// Supply only image/recognition results. Matching, geometric merging, bubble
// grouping and reading order must all run together to expose a premature join.
const input = vi.hoisted(() => ({ detect: vi.fn(), ocr: vi.fn(), bubbles: vi.fn() }));
vi.mock('../../packages/image-pipeline/src/pipeline/image', () => ({
  fileToImage: async () => ({ naturalWidth: 180, naturalHeight: 180 }),
  imageToCanvas: () => platform.createCanvas(180, 180),
}));
vi.mock('../../packages/image-pipeline/src/pipeline/visualize', () => ({ drawRegions: (canvas: unknown) => canvas }));
vi.mock('../../packages/image-pipeline/src/pipeline/detect', () => ({ detectTextRegionsWithMask: input.detect }));
vi.mock('../../packages/image-pipeline/src/pipeline/ocr', () => ({ runOcr: input.ocr }));
vi.mock(import('../../packages/image-pipeline/src/pipeline/bubbleDetect'), async original => ({
  ...await original(),
  detectBubbles: input.bubbles,
}));

const config: PipelineConfig = {
  sourceLang: 'auto', targetLang: 'zh-CHS', translator: 'llm', llmProvider: 'openai',
  llmAuthMode: 'openai_oauth', llmBaseUrl: '', llmModel: 'test',
  typesetDebug: false, eraseDebug: false, collectDebugLog: false,
  ocrEngine: 'native_auto', ocrPostFilter: 'off', processMode: 'original',
};
const runtime: ModelRuntime = {
  getSession: vi.fn().mockResolvedValue({ provider: 'cpu' }),
  readModel: vi.fn(), run: vi.fn(), runImage: vi.fn(), readTextResource: vi.fn(),
  releaseSession: vi.fn(), dispose: vi.fn(),
};

async function order(lines: TextRegion[], bubbles: BubbleDetection[], sourceLang = 'auto') {
  input.detect.mockResolvedValue({ regions: lines.map(r => ({ ...r, sourceText: '' })), rawMaskCanvas: null, engine: 'onnx' });
  input.ocr.mockImplementation(async (_image, _regions, engine) => ({
    regions: lines.filter(r => (r.direction === 'v') === (engine !== 'native_auto')),
    actualProvider: 'cpu', debug: null,
  }));
  input.bubbles.mockResolvedValue({ bubbles, actualProvider: 'cpu' });
  return runPipeline(new File(['synthetic'], 'page.png'), { ...config, sourceLang }, () => {}, {
    platform, modelRuntime: runtime, detectionFallbackStrategy: { kind: 'heuristic-only' }, stopAfter: 'order',
  });
}

function line(sourceText: string, y: number): TextRegion {
  return { id: sourceText, sourceText, translatedText: '', direction: 'h', box: { x: 32, y, width: 80, height: 20 } };
}

function bubble(box: Rect): BubbleDetection {
  return { box, score: 1, mask: { ...box, data: new Uint8Array(box.width * box.height).fill(1) } };
}

describe('bubble ownership during geometric line merging', () => {
  it.each(['auto', 'ja'])('keeps close lines in different bubbles separate for %s', async sourceLang => {
    const a = line('Ask', 28), b = line('Reply', 52);
    // Overlapping detector boxes, separate foreground in cropped image coordinates.
    const top = bubble({ x: 24, y: 24, width: 96, height: 32 });
    const bottom = bubble({ x: 24, y: 44, width: 96, height: 32 });
    top.mask.data.fill(0, 26 * top.mask.width);
    bottom.mask.data.fill(0, 0, 6 * bottom.mask.width);
    const page = await order([b, a], [bottom, top], sourceLang);
    expect(page.detectedRegions.map(r => r.sourceText)).toEqual([a.sourceText, b.sourceText]);
    const [first, second] = page.detectedRegions;
    expect(first.bubbleMask).toBe(top.mask);
    expect(second.bubbleMask).toBe(bottom.mask);
    expect([first.bubbleBox, second.bubbleBox]).toEqual([top.box, bottom.box]);
    expect(first.sourceLineGeometries?.map(g => g.box)).toEqual([a.box]);
    expect(second.sourceLineGeometries?.map(g => g.box)).toEqual([b.box]);
  });

  it('still merges the same close lines in one bubble, preserving order and geometry', async () => {
    const a = line('First', 28), b = line('Second', 52);
    const shared = bubble({ x: 24, y: 24, width: 96, height: 52 });
    const page = await order([b, a], [shared]);
    expect(page.detectedRegions.map(r => r.sourceText)).toEqual([a.sourceText + '\n' + b.sourceText]);
    expect(page.detectedRegions[0].bubbleMask).toBe(shared.mask);
    expect(page.detectedRegions[0].sourceLineGeometries?.map(g => g.box)).toEqual([a.box, b.box]);
    expect(page.stageRegions.ordered[0].bubbleMask).toBeUndefined();
    expect(page.stageRegions.ocr.map(r => r.bubbleBox)).toEqual([undefined, undefined]);
  });

  it('retains the owner of both lines when the merged center falls in another mask', async () => {
    const a = line('First', 28), b = line('Second', 52);
    const shared = bubble({ x: 24, y: 24, width: 96, height: 52 });
    const inset = bubble({ x: 60, y: 47, width: 24, height: 6 });
    const { detectedRegions } = await order([a, b], [shared, inset]);
    expect(detectedRegions.map(r => r.sourceText)).toEqual([a.sourceText + '\n' + b.sourceText]);
    expect(detectedRegions[0].bubbleBox).toEqual(shared.box);
    expect(detectedRegions[0].bubbleMask).toBe(shared.mask);
  });

  it('preserves separate vertical speakers in right-to-left reading order', async () => {
    const left: TextRegion = { ...line('Left', 28), direction: 'v', box: { x: 32, y: 28, width: 20, height: 80 } };
    const right: TextRegion = { ...line('Right', 28), direction: 'v', box: { ...left.box, x: 56 } };
    const a = bubble(left.box), b = bubble(right.box);
    const { detectedRegions } = await order([left, right], [a, b], 'ja');
    expect(detectedRegions.map(r => r.sourceText)).toEqual([right.sourceText, left.sourceText]);
    expect(detectedRegions[0].bubbleMask).toBe(b.mask);
    expect(detectedRegions[1].bubbleMask).toBe(a.mask);
  });

  it('keeps unboxed narration from bridging neighboring bubbles', async () => {
    const a = line('Ask', 28), note = line('Later', 52), b = line('Reply', 76);
    const top = bubble(a.box), bottom = bubble(b.box);
    const { detectedRegions } = await order([b, note, a], [top, bottom]);
    expect(detectedRegions.map(r => r.sourceText)).toEqual([a.sourceText, note.sourceText, b.sourceText]);
    expect(detectedRegions[0].bubbleMask).toBe(top.mask);
    expect(detectedRegions[1].bubbleMask).toBeUndefined();
    expect(detectedRegions[1].bubbleBox).toBeUndefined();
    expect(detectedRegions[2].bubbleMask).toBe(bottom.mask);
  });

  it('does not claim narration when the detection has an empty mask', async () => {
    const a = line('Later', 28), b = line('that day', 52);
    const empty = bubble({ x: 24, y: 24, width: 96, height: 52 });
    empty.mask = { x: 24, y: 24, width: 0, height: 0, data: new Uint8Array() };
    for (const candidates of [[], [empty]]) {
      const { detectedRegions } = await order([b, a], candidates);
      expect(detectedRegions.map(r => r.sourceText)).toEqual([a.sourceText + '\n' + b.sourceText]);
      expect(detectedRegions[0].bubbleMask).toBeUndefined();
      expect(detectedRegions[0].bubbleBox).toBeUndefined();
    }
  });
});
