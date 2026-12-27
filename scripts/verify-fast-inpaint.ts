import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCanvas, loadImage } from '../extensions/manga/node_modules/canvas/index.js';
import { nodePipelinePlatform as platform } from '../extensions/manga/benchmark/nodePipelinePlatform.ts';
import { runInpaint } from '../extensions/manga/packages/image-pipeline/src/pipeline/inpaint.ts';
import { mergeHorizontalBubbleLines } from '../extensions/manga/packages/image-pipeline/src/pipeline/mergeBubbleLines.ts';
import type { TextRegion } from '../extensions/manga/packages/image-pipeline/src/types.ts';
import type { ModelRuntime } from '../extensions/manga/packages/model-runtime/src/index.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const region = (x: number, y: number, width: number, height: number): TextRegion => ({
  id: `${x}-${y}`, box: { x, y, width, height }, sourceText: 'TEXT', translatedText: '',
});
const unavailable = new Proxy({}, { get: () => () => { throw new Error('Flat background unexpectedly loaded/called ONNX'); } }) as ModelRuntime;
const snapshot = (canvas: any) => canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
function assertOutsideUnchanged(before: Uint8ClampedArray, after: Uint8ClampedArray, mask: Uint8ClampedArray) {
  let checked = 0;
  for (let p = 0; p < mask.length; p += 4) if (mask[p] <= 127) {
    for (let c = 0; c < 4; c++) assert.equal(after[p + c], before[p + c], `non-mask byte ${p + c}`);
    checked++;
  }
  return checked;
}

const canvas = createCanvas(360, 200), ctx = canvas.getContext('2d');
ctx.fillStyle = 'rgb(237,224,196)'; ctx.fillRect(0, 0, 180, 200);
ctx.fillStyle = 'rgb(24,32,43)'; ctx.fillRect(180, 0, 180, 200);
ctx.fillStyle = 'black'; ctx.fillRect(0, 170, 360, 30); // Deliberate dark art outside the text mask.
ctx.fillStyle = 'rgba(80,100,120,0.5)'; ctx.clearRect(0, 180, 20, 20); ctx.fillRect(0, 180, 20, 20);
const mask = createCanvas(360, 200), mc = mask.getContext('2d'); mc.fillStyle = 'white';
for (const [x, color] of [[45, 'black'], [225, 'white']] as const) {
  ctx.fillStyle = color;
  for (let i = 0; i < 3; i++) { ctx.fillRect(x + i * 17, 60, 6, 28); mc.fillRect(x + i * 17 - 2, 58, 10, 32); }
}
const source = snapshot(canvas), binary = snapshot(mask), started = performance.now();
const flat = await runInpaint(canvas, mask, platform, unavailable, [region(43, 58, 50, 32), region(223, 58, 50, 32)]);
const flatMs = performance.now() - started, pixels = snapshot(flat.canvas);
assert.equal(flat.method, 'local-fill'); assert.equal(flat.actualProvider, 'cpu'); assert.equal(flat.modelInpaintedPixels, 0);
const checked = assertOutsideUnchanged(source, pixels, binary);
for (let p = 0; p < binary.length; p += 4) if (binary[p] > 127) {
  const expected = (p / 4) % 360 < 180 ? [237, 224, 196] : [24, 32, 43];
  for (let c = 0; c < 3; c++) assert.equal(pixels[p + c], expected[c]);
}

// The gap between two flat dialogue lines can contain artwork inside the merged box.
const dialogue = createCanvas(128, 112), inkMask = createCanvas(dialogue.width, dialogue.height);
const page = dialogue.getContext('2d'), ink = inkMask.getContext('2d');
page.fillStyle = 'white';
page.fillRect(0, 0, dialogue.width, dialogue.height);
page.fillStyle = 'black';
page.fillRect(24, 53, 80, 6);
const background = snapshot(dialogue);
const { width, height } = dialogue;
const bubbleMask = { x: 0, y: 0, width, height, data: new Uint8Array(width * height).fill(1) };
ink.fillStyle = 'white';
const lines = [14, 74].map(y => {
  page.fillRect(58, y + 4, 8, 16);
  ink.fillRect(58, y + 4, 8, 16);
  return { ...region(24, y, 80, 24), direction: 'h' as const, bubbleMask };
});
const merged = mergeHorizontalBubbleLines(lines);
assert.equal(merged.length, 1);
const erased = await runInpaint(dialogue, inkMask, platform, unavailable, merged);
assert.equal(erased.method, 'local-fill');
assert.deepEqual(snapshot(erased.canvas), background,
  'Both lines should be erased without changing the artwork in the gap.');

let calls = 0;
const fake = {
  readModel: async () => ({ input: [32, 32], normalize: 'zero_to_one', maskInputName: 'mask' }),
  getSession: async () => ({ sessionId: 'fake', provider: 'cpu', inputNames: ['image', 'mask'] }),
  run: async () => {
    calls++;
    const output = new Float32Array(3 * 32 * 32); output.fill(1, 0, 32 * 32); output.fill(1, 2 * 32 * 32);
    return { outputs: { image: { type: 'float32', dims: [1, 3, 32, 32], data: output } } };
  },
} as unknown as ModelRuntime;
// Same geometry, but a real gradient behind the second text region must remain with ONNX.
for (let x = 180; x < 360; x++) { ctx.fillStyle = `rgb(${x - 150},${x - 150},${x - 150})`; ctx.fillRect(x, 0, 1, 160); }
ctx.fillStyle = 'black'; for (let i = 0; i < 3; i++) ctx.fillRect(225 + i * 17, 60, 6, 28);
const mixedSource = snapshot(canvas);
const hybrid = await runInpaint(canvas, mask, platform, fake, [region(43, 58, 50, 32), region(223, 58, 50, 32)]);
assert.equal(hybrid.method, 'hybrid'); assert.equal(calls, 1); assert.ok(hybrid.modelInpaintedPixels! > 0);
const mixedPixels = snapshot(hybrid.canvas); assertOutsideUnchanged(mixedSource, mixedPixels, binary);
assert.deepEqual([...hybrid.canvas.getContext('2d')!.getImageData(46, 65, 1, 1).data], [237, 224, 196, 255]);
assert.deepEqual([...hybrid.canvas.getContext('2d')!.getImageData(226, 65, 1, 1).data], [255, 0, 255, 255]);
const textured = await runInpaint(canvas, mask, platform, fake, [region(223, 58, 50, 32)]);
assert.equal(textured.method, 'onnx'); assert.equal(calls, 2);

// Without region evidence, retain the existing neural tiling path, including boundary crops.
const tall = createCanvas(1200, 1800), tm = createCanvas(1200, 1800);
tall.getContext('2d').fillRect(0, 0, 1200, 1800); tm.getContext('2d').fillStyle = 'white';
for (const [x, y, w, h] of [[498, 500, 28, 24], [1110, 1620, 35, 25]]) tm.getContext('2d').fillRect(x, y, w, h);
const beforeTiles = calls;
await runInpaint(tall, tm, platform, fake);
assert.equal(calls - beforeTiles, 5);

const samples: object[] = [];
if (process.argv.includes('--samples')) {
  const { createNodeModelRuntime } = await import('../extensions/manga/packages/model-runtime/src/node.ts');
  const { detectByOnnx } = await import('../extensions/manga/packages/image-pipeline/src/pipeline/detect/onnxDetect.ts');
  const { refineTextMask } = await import('../extensions/manga/packages/image-pipeline/src/pipeline/maskRefinement/index.ts');
  const modelRoot = join(root, 'extensions/manga/public/models');
  const runtime = createNodeModelRuntime({ modelRoot, manifestRoot: modelRoot });
  const records = JSON.parse(readFileSync(join(root, 'proofs/manga-verification.json'), 'utf8'));
  try {
    for (const language of ['en', 'ja', 'ko']) {
      const path = join(root, `proofs/manga-${language}-before.png`);
      const input = await loadImage(path), original = createCanvas(input.width, input.height);
      original.getContext('2d').drawImage(input, 0, 0);
      const detections = await detectByOnnx(await platform.loadImage(path), platform, runtime);
      assert.ok(detections.rawMaskCanvas);
      const regions = records.find((record: any) => record.language === language).translations;
      const refined = refineTextMask(original, regions, detections.rawMaskCanvas!, platform);
      const started = performance.now();
      const result = await runInpaint(original, refined.refinedMaskCanvas, platform, unavailable, regions);
      const elapsedMs = performance.now() - started;
      assert.equal(result.method, 'local-fill'); assert.ok(result.localFilledPixels! > 0);
      const originalPixels = snapshot(original), finalPixels = snapshot(result.canvas), maskPixels = snapshot(refined.refinedMaskCanvas);
      const unchangedPixels = assertOutsideUnchanged(originalPixels, finalPixels, maskPixels);
      for (let p = 0; p < maskPixels.length; p += 4) if (maskPixels[p] > 127) {
        assert.deepEqual([...finalPixels.slice(p, p + 3)], [255, 255, 255]);
      }
      samples.push({ language, elapsedMs, method: result.method, maskedPixels: result.localFilledPixels, unchangedPixels, onnxInpaintCalls: 0 });
    }
  } finally { await runtime.dispose(); }
}
console.log(JSON.stringify({ flatMs, nonMaskPixelsVerified: checked, coloredAndDarkBackgrounds: 'passed', texturedFallback: 'passed', hybridMaskIsolation: 'passed', legacyTileCalls: 5, samples }, null, 2));
