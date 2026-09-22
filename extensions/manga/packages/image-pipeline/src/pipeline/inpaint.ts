import type { PlatformProvider, PipelineCanvas } from "../runtime/platform";
import {
  isContextLostRuntimeError,
  type ModelRuntime,
  type RuntimeProvider,
  type TensorTransport,
  type WebNnDeviceType,
  type WorkerSessionHandle,
} from '@shinobu/model-runtime';
import { toErrorMessage } from '../errorMessage';
import { clamp } from "./utils";
import type { Rect, TextRegion } from '../types';
import { fillFlatTextBackgrounds } from './localFlatFill';
import { createCancelledError } from '../protocol';

export type InpaintResult = {
  canvas: PipelineCanvas;
  actualProvider: RuntimeProvider;
  actualWebnnDeviceType?: WebNnDeviceType;
  method: 'local-fill' | 'onnx' | 'hybrid';
  localFilledPixels?: number;
  modelInpaintedPixels?: number;
  modelPatchCount?: number;
};

function checkCancellation(signal?: AbortSignal): void {
  if (signal?.aborted) throw createCancelledError(typeof signal.reason === 'string' ? signal.reason : undefined);
}

/** Tight occupied cells avoid page-grid seams and huge empty crops. Context is
 * added by the caller; every returned core fits a 512px patch with 32px margins. */
export function planInpaintPatches(mask: Float32Array, width: number, height: number): Rect[] {
  const cell = 128, maxCore = 448, columns = Math.ceil(width / cell);
  const cells = new Map<number, Rect>();
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    if (mask[y * width + x] < 0.5) continue;
    const key = Math.floor(y / cell) * columns + Math.floor(x / cell);
    const box = cells.get(key);
    if (!box) cells.set(key, { x, y, width: 1, height: 1 });
    else {
      const right = Math.max(box.x + box.width, x + 1), bottom = Math.max(box.y + box.height, y + 1);
      box.x = Math.min(box.x, x); box.y = Math.min(box.y, y);
      box.width = right - box.x; box.height = bottom - box.y;
    }
  }
  const union = (a: Rect, b: Rect): Rect => {
    const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y);
    return { x, y, width: Math.max(a.x + a.width, b.x + b.width) - x,
      height: Math.max(a.y + a.height, b.y + b.height) - y };
  };
  const patches: Rect[] = [];
  for (const box of cells.values()) {
    let best = -1, bestCost = Infinity, merged = box;
    for (let i = 0; i < patches.length; i++) {
      const candidate = union(patches[i], box);
      if (candidate.width > maxCore || candidate.height > maxCore) continue;
      // Joining distant specks into an almost empty 448px square defeats compact
      // crops. Merge only when it saves source context as well as a core boundary.
      if ((candidate.width + 64) * (candidate.height + 64)
        > (patches[i].width + 64) * (patches[i].height + 64) + (box.width + 64) * (box.height + 64)) continue;
      const cost = candidate.width * candidate.height - patches[i].width * patches[i].height;
      if (cost < bestCost) { best = i; bestCost = cost; merged = candidate; }
    }
    if (best < 0) patches.push(box); else patches[best] = merged;
  }
  return patches;
}

type PatchPlacement = { source: Rect; x: number; y: number };

function packInpaintPatches(cores: Rect[], width: number, height: number): PatchPlacement[][] {
  const crops = cores.map(core => {
    const x = Math.max(0, core.x - 32), y = Math.max(0, core.y - 32);
    return { x, y, width: Math.min(width, core.x + core.width + 32) - x,
      height: Math.min(height, core.y + core.height + 32) - y };
  }).sort((a, b) => b.height - a.height || b.width - a.width);
  const bins: Array<{ placements: PatchPlacement[]; shelves: Array<{ y: number; height: number; right: number }> }> = [];
  for (const source of crops) {
    let placed = false;
    for (const bin of bins) {
      const shelf = bin.shelves.find(row => source.height <= row.height && row.right + source.width <= 512);
      if (shelf) {
        bin.placements.push({ source, x: shelf.right, y: shelf.y });
        shelf.right += source.width + 8; placed = true; break;
      }
      const y = bin.shelves.reduce((bottom, row) => Math.max(bottom, row.y + row.height + 8), 0);
      if (y + source.height > 512) continue;
      bin.shelves.push({ y, height: source.height, right: source.width + 8 });
      bin.placements.push({ source, x: 0, y }); placed = true; break;
    }
    if (!placed) bins.push({ placements: [{ source, x: 0, y: 0 }],
      shelves: [{ y: 0, height: source.height, right: source.width + 8 }] });
  }
  return bins.map(bin => bin.placements);
}

type InpaintInputNormalize = "zero_to_one" | "minus_one_to_one";
type InpaintOutputNormalize = InpaintInputNormalize | "zero_to_255";
type InpaintMaskFill = "zero_before_normalize" | "zero_after_normalize";

function pickInpaintTensor(outputs: Record<string, TensorTransport>): TensorTransport | null {
  for (const value of Object.values(outputs)) {
    if (value.dims.length === 4 && value.dims[0] === 1 && value.dims[1] === 3) {
      return value;
    }
  }
  return null;
}

function preprocessInpaintImage(
  source: PipelineCanvas,
  mask: PipelineCanvas,
  size: number,
  normalize: InpaintInputNormalize,
  maskFill: InpaintMaskFill,
  platform: PlatformProvider,
): {
  image: TensorTransport;
  mask: TensorTransport;
  sourceRgba: Uint8ClampedArray;
  maskBinary: Float32Array;
} {
  const imageCanvas = platform.createCanvas(size, size);
  const imageCtx = imageCanvas.getContext("2d", { willReadFrequently: true });
  if (!imageCtx) {
    throw new Error("去字 ONNX 图像预处理失败");
  }
  imageCtx.drawImage(source, 0, 0, size, size);
  const imageData = imageCtx.getImageData(0, 0, size, size).data;

  const maskCanvas = platform.createCanvas(size, size);
  const maskCtx = maskCanvas.getContext("2d", { willReadFrequently: true });
  if (!maskCtx) {
    throw new Error("去字 ONNX 遮罩预处理失败");
  }
  maskCtx.drawImage(mask, 0, 0, size, size);
  const maskData = maskCtx.getImageData(0, 0, size, size).data;

  const area = size * size;
  const imageOut = new Float32Array(3 * area);
  const maskOut = new Float32Array(area);
  const sourceRgba = new Uint8ClampedArray(imageData);
  for (let i = 0, p = 0; i < area; i += 1, p += 4) {
    const maskValue = maskData[p] > 127 ? 1 : 0;
    maskOut[i] = maskValue;
    const sourceR = imageData[p];
    const sourceG = imageData[p + 1];
    const sourceB = imageData[p + 2];
    if (normalize === "minus_one_to_one") {
      const r = sourceR / 127.5 - 1;
      const g = sourceG / 127.5 - 1;
      const b = sourceB / 127.5 - 1;
      if (maskValue === 1) {
        const fill = maskFill === "zero_after_normalize" ? 0 : -1;
        imageOut[i] = fill;
        imageOut[area + i] = fill;
        imageOut[2 * area + i] = fill;
      } else {
        imageOut[i] = r;
        imageOut[area + i] = g;
        imageOut[2 * area + i] = b;
      }
    } else {
      imageOut[i] = maskValue === 1 ? 0 : sourceR / 255;
      imageOut[area + i] = maskValue === 1 ? 0 : sourceG / 255;
      imageOut[2 * area + i] = maskValue === 1 ? 0 : sourceB / 255;
    }
  }
  return {
    image: { data: imageOut, dims: [1, 3, size, size], type: "float32" },
    mask: { data: maskOut, dims: [1, 1, size, size], type: "float32" },
    sourceRgba,
    maskBinary: maskOut
  };
}

function readCanvasRgba(source: PipelineCanvas, width: number, height: number, platform: PlatformProvider): Uint8ClampedArray {
  const canvas = platform.createCanvas(width, height);
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) {
    throw new Error("去字 ONNX 读取原图失败");
  }
  ctx.drawImage(source, 0, 0, width, height);
  return new Uint8ClampedArray(ctx.getImageData(0, 0, width, height).data);
}

function readMaskBinary(mask: PipelineCanvas, width: number, height: number, platform: PlatformProvider): Float32Array {
  const canvas = platform.createCanvas(width, height);
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) {
    throw new Error("去字 ONNX 读取遮罩失败");
  }
  ctx.drawImage(mask, 0, 0, width, height);
  const data = ctx.getImageData(0, 0, width, height).data;
  const out = new Float32Array(width * height);
  for (let i = 0, p = 0; i < out.length; i += 1, p += 4) {
    out[i] = data[p] > 127 ? 1 : 0;
  }
  return out;
}

function resizeRgba(
  sourceRgba: Uint8ClampedArray,
  sourceWidth: number,
  sourceHeight: number,
  outWidth: number,
  outHeight: number,
  platform: PlatformProvider,
): Uint8ClampedArray {
  const sourceCanvas = platform.createCanvas(sourceWidth, sourceHeight);
  const sourceCtx = sourceCanvas.getContext("2d");
  if (!sourceCtx) {
    throw new Error("去字 ONNX 图像缩放失败");
  }
  const sourceImage = sourceCtx.createImageData(sourceWidth, sourceHeight);
  sourceImage.data.set(sourceRgba);
  sourceCtx.putImageData(sourceImage, 0, 0);

  const outCanvas = platform.createCanvas(outWidth, outHeight);
  const outCtx = outCanvas.getContext("2d", { willReadFrequently: true });
  if (!outCtx) {
    throw new Error("去字 ONNX 图像缩放失败");
  }
  outCtx.drawImage(sourceCanvas, 0, 0, outWidth, outHeight);
  return new Uint8ClampedArray(outCtx.getImageData(0, 0, outWidth, outHeight).data);
}

function decodeInpaintTensor(
  tensor: TensorTransport,
  width: number,
  height: number,
  normalize: InpaintOutputNormalize
): Uint8ClampedArray {
  const area = width * height;
  const data = tensor.data;
  if (!(data instanceof Float32Array)) {
    throw new Error("去字 ONNX 输出类型不支持");
  }
  const out = new Uint8ClampedArray(area * 4);
  for (let i = 0, p = 0; i < area; i += 1, p += 4) {
    const r = data[i];
    const g = data[area + i];
    const b = data[2 * area + i];
    const rr =
      normalize === "minus_one_to_one" ? (r + 1) * 127.5 : normalize === "zero_to_255" ? r : r * 255;
    const gg =
      normalize === "minus_one_to_one" ? (g + 1) * 127.5 : normalize === "zero_to_255" ? g : g * 255;
    const bb =
      normalize === "minus_one_to_one" ? (b + 1) * 127.5 : normalize === "zero_to_255" ? b : b * 255;
    out[p] = clamp(Math.round(rr), 0, 255);
    out[p + 1] = clamp(Math.round(gg), 0, 255);
    out[p + 2] = clamp(Math.round(bb), 0, 255);
    out[p + 3] = 255;
  }
  return out;
}

function composeInpaintResult(
  sourceRgba: Uint8ClampedArray,
  inpaintedRgba: Uint8ClampedArray,
  maskBinary: Float32Array,
  width: number,
  height: number,
  platform: PlatformProvider,
  originalCanvas: PipelineCanvas,
): PipelineCanvas {
  const canvas = platform.createCanvas(width, height);
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error("去字 ONNX 合成失败");
  }
  ctx.drawImage(originalCanvas, 0, 0);
  // Write only mask runs. Rewriting untouched translucent pixels with ImageData can
  // change their RGB bytes through Canvas's premultiplied-alpha round trip.
  for (let y = 0; y < height; y++) for (let x = 0; x < width;) {
    if (maskBinary[y * width + x] < 0.5) { x++; continue; }
    const start = x;
    while (x < width && maskBinary[y * width + x] >= 0.5) x++;
    const image = ctx.createImageData(x - start, 1);
    for (let xx = start; xx < x; xx++) {
      const p = (y * width + xx) * 4, target = (xx - start) * 4;
      for (let c = 0; c < 3; c++) image.data[target + c] = inpaintedRgba[p + c];
      image.data[target + 3] = sourceRgba[p + 3];
    }
    ctx.putImageData(image, start, y);
  }
  return canvas;
}

function isLikelyInvalidInpaintResult(
  sourceRgba: Uint8ClampedArray,
  inpaintedRgba: Uint8ClampedArray,
  maskBinary: Float32Array
): boolean {
  let maskedCount = 0;
  let sourceLumaSum = 0;
  let inpaintLumaSum = 0;
  let nearlyBlackCount = 0;

  for (let i = 0, p = 0; i < maskBinary.length; i += 1, p += 4) {
    if (maskBinary[i] < 0.5) {
      continue;
    }
    maskedCount += 1;

    const sourceLuma =
      sourceRgba[p] * 0.299 + sourceRgba[p + 1] * 0.587 + sourceRgba[p + 2] * 0.114;
    const inpaintLuma =
      inpaintedRgba[p] * 0.299 + inpaintedRgba[p + 1] * 0.587 + inpaintedRgba[p + 2] * 0.114;

    sourceLumaSum += sourceLuma;
    inpaintLumaSum += inpaintLuma;
    if (inpaintLuma <= 8) {
      nearlyBlackCount += 1;
    }
  }

  if (maskedCount < 64) {
    return false;
  }

  const sourceMean = sourceLumaSum / maskedCount;
  const inpaintMean = inpaintLumaSum / maskedCount;
  const blackRatio = nearlyBlackCount / maskedCount;

  return sourceMean >= 40 && inpaintMean <= 10 && blackRatio >= 0.9;
}

async function runInpaintByOnnx(
  originalCanvas: PipelineCanvas,
  refinedMaskCanvas: PipelineCanvas,
  platform: PlatformProvider,
  modelRuntime: ModelRuntime,
  signal?: AbortSignal,
): Promise<InpaintResult> {
  checkCancellation(signal);
  const model = await modelRuntime.readModel("inpaint");
  checkCancellation(signal);
  const primaryHandle = await modelRuntime.getSession("inpaint", ["webgpu", "webnn", "wasm"]);
  checkCancellation(signal);
  const size = model.input?.[0] ?? 512;
  const normalize = model.normalize ?? "zero_to_one";
  const outputNormalize = model.outputNormalize ?? normalize;
  const maskFill = model.maskFill ?? "zero_before_normalize";
  if (refinedMaskCanvas.width <= 0 || refinedMaskCanvas.height <= 0) {
    throw new Error("去字 ONNX 缺少有效 refined mask，已禁用文本框遮罩回退");
  }
  const feeds = preprocessInpaintImage(originalCanvas, refinedMaskCanvas, size, normalize, maskFill, platform);
  const runWithHandle = async (handle: WorkerSessionHandle): Promise<Record<string, TensorTransport>> => {
    checkCancellation(signal);
    const imageName = handle.inputNames[0];
    const maskName = model.maskInputName ?? handle.inputNames[1];
    if (!imageName || !maskName) {
      throw new Error("去字 ONNX 模型输入定义不完整");
    }
    const result = await modelRuntime.run(handle.sessionId, {
      [imageName]: feeds.image,
      [maskName]: feeds.mask
    });
    checkCancellation(signal);
    if (result.error) throw new Error(result.error);
    return result.outputs;
  };

  const decodeOutputs = (outputs: Record<string, TensorTransport>): Uint8ClampedArray => {
    const outTensor = pickInpaintTensor(outputs);
    if (!outTensor) {
      throw new Error("去字 ONNX 模型输出未匹配到图像张量");
    }
    return decodeInpaintTensor(outTensor, size, size, outputNormalize);
  };

  let actualProvider: RuntimeProvider = primaryHandle.provider;
  let actualWebnnDeviceType = primaryHandle.webnnDeviceType;
  let outputTensors: Record<string, TensorTransport>;
  try {
    outputTensors = await runWithHandle(primaryHandle);
  } catch (error) {
    checkCancellation(signal);
    const message = toErrorMessage(error);
    const reason = isContextLostRuntimeError(error) ? "context lost" : "run failed";
    if (primaryHandle.provider === "wasm") {
      throw error;
    }

    const fallbackPlans: RuntimeProvider[][] = [];
    if (primaryHandle.provider === "webgpu") {
      fallbackPlans.push(["webnn", "wasm"]);
    }
    fallbackPlans.push(["wasm"]);

    let recovered: Record<string, TensorTransport> | null = null;
    let lastFallbackError: unknown = null;
    console.warn(`[inpaint] ${primaryHandle.provider} ${reason}, 尝试回退: ${message}`);

    for (const preferred of fallbackPlans) {
      checkCancellation(signal);
      try {
        const handle = await modelRuntime.getSession("inpaint", preferred);
        recovered = await runWithHandle(handle);
        if (handle.provider !== primaryHandle.provider) {
          console.warn(`[inpaint] 已回退到 ${handle.provider}`);
          actualProvider = handle.provider;
          actualWebnnDeviceType = handle.webnnDeviceType;
        }
        break;
      } catch (fallbackError) {
        checkCancellation(signal);
        lastFallbackError = fallbackError;
      }
    }

    if (!recovered) {
      const fallbackMessage = lastFallbackError ? toErrorMessage(lastFallbackError) : "未知错误";
      throw new Error(`去字推理失败且回退失败: ${message} | fallback: ${fallbackMessage}`);
    }

    outputTensors = recovered;
  }

  let inpaintedRgba = decodeOutputs(outputTensors);

  if (
    actualProvider === "webnn" &&
    isLikelyInvalidInpaintResult(feeds.sourceRgba, inpaintedRgba, feeds.maskBinary)
  ) {
    const wasmHandle = await modelRuntime.getSession("inpaint", ["wasm"]);
    const wasmOutputTensors = await runWithHandle(wasmHandle);
    inpaintedRgba = decodeOutputs(wasmOutputTensors);
    actualProvider = "wasm";
    actualWebnnDeviceType = undefined;
  }

  const outputWidth = originalCanvas.width;
  const outputHeight = originalCanvas.height;
  const originalSourceRgba = readCanvasRgba(originalCanvas, outputWidth, outputHeight, platform);
  const originalMaskBinary = readMaskBinary(refinedMaskCanvas, outputWidth, outputHeight, platform);
  const inpaintedRgbaAtOriginalSize = resizeRgba(inpaintedRgba, size, size, outputWidth, outputHeight, platform);

  const canvas = composeInpaintResult(
    originalSourceRgba,
    inpaintedRgbaAtOriginalSize,
    originalMaskBinary,
    outputWidth,
    outputHeight,
    platform,
    originalCanvas
  );

  return { canvas, actualProvider, actualWebnnDeviceType, method: 'onnx', modelPatchCount: 1 };
}

async function runCompactInpaintPatches(
  original: PipelineCanvas, maskCanvas: PipelineCanvas, platform: PlatformProvider,
  runtime: ModelRuntime, signal?: AbortSignal,
): Promise<InpaintResult> {
  const width = original.width, height = original.height;
  const source = readCanvasRgba(original, width, height, platform);
  const mask = readMaskBinary(maskCanvas, width, height, platform), remaining = new Float32Array(mask);
  const repairedPixels = new Uint8ClampedArray(source);
  const patches = packInpaintPatches(planInpaintPatches(mask, width, height), width, height);
  let actualProvider: RuntimeProvider = 'cpu', actualWebnnDeviceType: WebNnDeviceType | undefined;
  let modelPatchCount = 0;
  for (const placements of patches) {
    checkCancellation(signal);
    const imageTile = platform.createCanvas(512, 512), maskTile = platform.createCanvas(512, 512);
    let repaired: InpaintResult | undefined;
    try {
      const imageContext = imageTile.getContext('2d'), maskContext = maskTile.getContext('2d');
      if (!imageContext || !maskContext) throw new Error('无法创建紧凑去字补丁');
      // Each crop keeps its native resolution and 32px of source context. Packing
      // several independent crops amortizes one fixed-size neural inference; the
      // extra gutter and context are never copied back to the source image.
      imageContext.fillStyle = 'white'; imageContext.fillRect(0, 0, 512, 512);
      const tileMask = maskContext.createImageData(512, 512);
      let count = 0;
      for (const placement of placements) {
        const { source: crop, x: targetX, y: targetY } = placement;
        imageContext.drawImage(original, crop.x, crop.y, crop.width, crop.height, targetX, targetY, crop.width, crop.height);
        for (let y = 0; y < crop.height; y++) for (let x = 0; x < crop.width; x++) {
          const local = ((targetY + y) * 512 + targetX + x) * 4, global = (crop.y + y) * width + crop.x + x;
          if (remaining[global] < 0.5) continue;
          remaining[global] = 0; count++;
          tileMask.data[local] = tileMask.data[local + 1] = tileMask.data[local + 2] = tileMask.data[local + 3] = 255;
        }
      }
      // A previous overlapping crop may already have handled this entire core.
      if (!count) continue;
      maskContext.putImageData(tileMask, 0, 0);
      repaired = await runInpaintByOnnx(imageTile, maskTile, platform, runtime, signal);
      checkCancellation(signal);
      modelPatchCount++;
      actualProvider = repaired.actualProvider; actualWebnnDeviceType = repaired.actualWebnnDeviceType;
      const pixels = repaired.canvas.getContext('2d')!.getImageData(0, 0, 512, 512).data;
      for (const { source: crop, x: targetX, y: targetY } of placements) {
        for (let y = 0; y < crop.height; y++) for (let x = 0; x < crop.width; x++) {
          const local = ((targetY + y) * 512 + targetX + x) * 4, global = (crop.y + y) * width + crop.x + x;
          if (tileMask.data[local] <= 127) continue;
          for (let c = 0; c < 3; c++) repairedPixels[global * 4 + c] = pixels[local + c];
        }
      }
    } finally {
      imageTile.dispose?.(); maskTile.dispose?.(); repaired?.canvas.dispose?.();
    }
  }
  checkCancellation(signal);
  return { canvas: composeInpaintResult(source, repairedPixels, mask, width, height, platform, original),
    actualProvider, actualWebnnDeviceType, method: 'onnx', modelPatchCount };
}

export async function runInpaint(
  originalCanvas: PipelineCanvas,
  refinedMaskCanvas: PipelineCanvas,
  platform: PlatformProvider,
  modelRuntime: ModelRuntime,
  regions?: TextRegion[],
  signal?: AbortSignal,
): Promise<InpaintResult> {
  checkCancellation(signal);
  if (regions?.length) {
    const width = originalCanvas.width, height = originalCanvas.height;
    const source = readCanvasRgba(originalCanvas, width, height, platform);
    const mask = readMaskBinary(refinedMaskCanvas, width, height, platform);
    const flat = fillFlatTextBackgrounds(source, mask, width, height, regions);
    if (flat.filledPixels > 0 || flat.maskedPixels === 0) {
      const canvas = composeInpaintResult(source, flat.rgba, mask, width, height, platform, originalCanvas);
      const modelInpaintedPixels = flat.maskedPixels - flat.filledPixels;
      if (modelInpaintedPixels === 0) {
        return { canvas, actualProvider: 'cpu', method: 'local-fill', localFilledPixels: flat.filledPixels, modelInpaintedPixels, modelPatchCount: 0 };
      }
      const residual = platform.createCanvas(width, height);
      const residualContext = residual.getContext('2d');
      if (!residualContext) throw new Error('无法创建剩余去字遮罩');
      const residualImage = residualContext.createImageData(width, height);
      for (let i = 0; i < flat.residualMask.length; i++) {
        const value = flat.residualMask[i] >= 0.5 ? 255 : 0;
        residualImage.data.set([value, value, value, 255], i * 4);
      }
      residualContext.putImageData(residualImage, 0, 0);
      try {
        const repaired = await runCompactInpaintPatches(canvas, residual, platform, modelRuntime, signal);
        return { ...repaired, method: 'hybrid', localFilledPixels: flat.filledPixels, modelInpaintedPixels };
      } finally {
        canvas.dispose?.(); residual.dispose?.();
      }
    }
    return runCompactInpaintPatches(originalCanvas, refinedMaskCanvas, platform, modelRuntime, signal);
  }
  if (Math.max(originalCanvas.width, originalCanvas.height) > 1024) {
    const width = originalCanvas.width, height = originalCanvas.height;
    const result = platform.createCanvas(width, height);
    const outputContext = result.getContext('2d');
    const maskContext = refinedMaskCanvas.getContext('2d');
    if (!outputContext || !maskContext) throw new Error('无法创建局部去字画布');
    outputContext.drawImage(originalCanvas, 0, 0);
    let actualProvider: RuntimeProvider = 'wasm';
    let actualWebnnDeviceType: WebNnDeviceType | undefined;
    let modelPatchCount = 0;
    const core = 512, padding = 96;
    for (let y = 0; y < height; y += core) for (let x = 0; x < width; x += core) {
      checkCancellation(signal);
      const w = Math.min(core, width - x), h = Math.min(core, height - y);
      const pixels = maskContext.getImageData(x, y, w, h).data;
      let hasText = false;
      for (let i = 0; i < pixels.length; i += 4) if (pixels[i] > 127 && pixels[i + 3] > 0) {hasText = true;break;}
      if (!hasText) continue;
      const left = Math.max(0, x - padding), top = Math.max(0, y - padding);
      const right = Math.min(width, x + w + padding), bottom = Math.min(height, y + h + padding);
      const imageTile = platform.createCanvas(right - left, bottom - top);
      const maskTile = platform.createCanvas(right - left, bottom - top);
      let repaired: InpaintResult | undefined;
      try {
        imageTile.getContext('2d')?.drawImage(originalCanvas, left, top, right - left, bottom - top, 0, 0, right - left, bottom - top);
        maskTile.getContext('2d')?.drawImage(refinedMaskCanvas, left, top, right - left, bottom - top, 0, 0, right - left, bottom - top);
        repaired = await runInpaintByOnnx(imageTile, maskTile, platform, modelRuntime, signal);
        modelPatchCount++;
        outputContext.clearRect(x, y, w, h);
        outputContext.drawImage(repaired.canvas, x - left, y - top, w, h, x, y, w, h);
        actualProvider = repaired.actualProvider;actualWebnnDeviceType = repaired.actualWebnnDeviceType;
      } finally {
        imageTile.dispose?.();maskTile.dispose?.();repaired?.canvas.dispose?.();
      }
    }
    return {canvas: result, actualProvider, actualWebnnDeviceType, method: 'onnx', modelPatchCount};
  }
  return runInpaintByOnnx(originalCanvas, refinedMaskCanvas, platform, modelRuntime, signal);
}
