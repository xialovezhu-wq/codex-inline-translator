import type { PipelineCanvas, PlatformProvider } from '../runtime/platform';

/** Publish speculative inpainting only where the final changed-region mask permits it. */
export function composeChangedInpaint(
  original: PipelineCanvas,
  repaired: PipelineCanvas,
  changedMask: PipelineCanvas,
  platform: PlatformProvider,
): PipelineCanvas {
  const width = original.width, height = original.height;
  if (repaired.width !== width || repaired.height !== height || changedMask.width !== width || changedMask.height !== height) {
    throw new Error('选择性去字合成的图像和遮罩尺寸不一致');
  }
  const originalContext = original.getContext('2d'), repairedContext = repaired.getContext('2d'), maskContext = changedMask.getContext('2d');
  const result = platform.createCanvas(width, height), context = result.getContext('2d');
  if (!originalContext || !repairedContext || !maskContext || !context) throw new Error('无法创建选择性去字合成画布');
  const source = originalContext.getImageData(0, 0, width, height).data;
  const pixels = repairedContext.getImageData(0, 0, width, height).data;
  const mask = maskContext.getImageData(0, 0, width, height).data;
  context.drawImage(original, 0, 0);
  const selected = (x: number, y: number): boolean => mask[(y * width + x) * 4] > 127 && mask[(y * width + x) * 4 + 3] > 0;
  // Avoid rewriting untouched translucent pixels through an ImageData round trip.
  for (let y = 0; y < height; y++) for (let x = 0; x < width;) {
    if (!selected(x, y)) { x++; continue; }
    const start = x;
    while (x < width && selected(x, y)) x++;
    const row = context.createImageData(x - start, 1);
    for (let xx = start; xx < x; xx++) {
      const from = (y * width + xx) * 4, to = (xx - start) * 4;
      for (let c = 0; c < 3; c++) row.data[to + c] = pixels[from + c];
      row.data[to + 3] = source[from + 3];
    }
    context.putImageData(row, start, y);
  }
  return result;
}
