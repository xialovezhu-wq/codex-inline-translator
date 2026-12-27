import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = process.cwd();
const read = (path: string): string => readFileSync(resolve(root, path), 'utf8');

const legacyRpcNames = [
  'runOcrBatchDecode',
  'runOcrSplitBatchDecode',
  'runOcrSingleDecode',
  'runOcrColorBatch',
  'runOcrColorSingle',
];

describe('ONNX Worker production contract', () => {
  it('exposes only the current session, probe, and detector operations', () => {
    const workerTypes = read('packages/model-runtime/src/runtime/onnxWorkerTypes.ts');
    for (const operation of [
      'init(',
      'createSession(',
      'runInference(',
      'probeRuntime(',
      'probePaddleGraphCapture(',
      'runDetectWithGpuPreprocess(',
      'disposeSession(',
      'disposeAll(',
    ]) {
      expect(workerTypes).toContain(operation);
    }
    for (const legacyRpc of legacyRpcNames) {
      expect(workerTypes).not.toContain(legacyRpc);
    }
  });

  it('contains no legacy AR RPC implementation in any production bridge or Worker', () => {
    const productionSources = [
      'packages/model-runtime/src/runtime/onnxWorkerBridge.ts',
      'packages/model-runtime/src/runtime/onnxNodeBridge.ts',
      'packages/model-runtime/src/workers/onnx-worker.ts',
    ].map(read).join('\n');

    for (const token of [
      ...legacyRpcNames,
      'decodeAutoregressive',
      'gpuArgmax',
      'ocr_encoder',
      'ocr_decoder',
      'fg_ind',
    ]) {
      expect(productionSources).not.toContain(token);
    }
  });

  it('serializes every ONNX Worker inference run through one global queue', () => {
    const worker = read('packages/model-runtime/src/workers/onnx-worker.ts');
    expect(worker).toContain('const inferenceQueue = new SerialInferenceQueue()');
    expect(worker.match(/\.run\(/g)).toHaveLength(3);

    const runInference = worker.slice(
      worker.indexOf('async function runInference('),
      worker.indexOf('// Runtime self-check'),
    );
    const gpuDetect = worker.slice(
      worker.indexOf('async function runDetectWithGpuPreprocess('),
      worker.indexOf('async function probePaddleGraphCapture('),
    );
    const graphCapture = worker.slice(
      worker.indexOf('async function probePaddleGraphCapture('),
      worker.indexOf('// Dispose'),
    );

    for (const queuedRun of [runInference, gpuDetect, graphCapture]) {
      expect(queuedRun).toContain('inferenceQueue.enqueue');
      expect(queuedRun).toMatch(/\.run\(/);
    }
  });

  it('keeps the current benchmark commands and declared production models', () => {
    const packageJson = JSON.parse(read('package.json')) as { scripts: Record<string, string> };
    expect(packageJson.scripts['bench:browser-paddle-profile']).toContain('run-browser-paddle-profile.ts');
    expect(packageJson.scripts['bench:browser-pipeline-batch']).toContain(
      'run-browser-pipeline-batch.ts',
    );

    const manifest = JSON.parse(read('public/models/models.json')) as { models: Record<string, unknown> };
    expect(Object.keys(manifest.models).sort()).toEqual([
      'bubble',
      'detector',
      'inpaint',
      'paddleocr_english_rec',
      'paddleocr_korean_rec',
      'paddleocr_v6_medium_rec',
    ]);
    expect(manifest.models.detector).toEqual(expect.objectContaining({
      url: '/models/detector.ort',
      size: 94863096,
      sha256: '0e9c3979e73092a56404c835e63d9894e7d94b50b356ee29e84ee6a32d65f7d9',
    }));

    const releaseGuard = read('scripts/check-release-boundaries.mjs');
    for (const legacyModel of [
      'ocr.onnx',
      'ocr_encoder.onnx',
      'ocr_decoder.onnx',
      'PP-OCRv6_small_rec.onnx',
      'lama_fp32.onnx',
    ]) {
      expect(releaseGuard).toContain(legacyModel);
    }
  });
});
