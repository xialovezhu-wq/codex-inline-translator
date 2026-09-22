import type { TextRegion } from '../types';

type FlatArea = { left: number; top: number; right: number; bottom: number; color: number[]; verifiedOuterContext?: boolean };

function maskWithHalo(mask: Float32Array, width: number, height: number): Uint8Array {
  const horizontal = new Uint8Array(mask.length), expanded = new Uint8Array(mask.length);
  const radius = 2;
  for (let y = 0; y < height; y++) {
    let count = 0;
    for (let x = -radius; x < width; x++) {
      if (x + radius < width) count += mask[y * width + x + radius] >= 0.5 ? 1 : 0;
      if (x - radius - 1 >= 0) count -= mask[y * width + x - radius - 1] >= 0.5 ? 1 : 0;
      if (x >= 0) horizontal[y * width + x] = count > 0 ? 1 : 0;
    }
  }
  for (let x = 0; x < width; x++) {
    let count = 0;
    for (let y = -radius; y < height; y++) {
      if (y + radius < height) count += horizontal[(y + radius) * width + x];
      if (y - radius - 1 >= 0) count -= horizontal[(y - radius - 1) * width + x];
      if (y >= 0) expanded[y * width + x] = count > 0 ? 1 : 0;
    }
  }
  return expanded;
}

/** A flat text crop alone is insufficient: check the outside of each connected
 * stroke as well, so masks accidentally touching a balloon outline stay neural. */
function hasFlatSurroundings(
  area: FlatArea, left: number, top: number, right: number, bottom: number,
  source: Uint8ClampedArray, halo: Uint8Array, width: number, height: number,
): boolean {
  const counts = [0, 0, 0, 0], matches = [0, 0, 0, 0];
  for (let y = Math.max(0, top - 5); y < Math.min(height, bottom + 5); y++) {
    for (let x = Math.max(0, left - 5); x < Math.min(width, right + 5); x++) {
      const side = y < top ? 0 : y >= bottom ? 1 : x < left ? 2 : x >= right ? 3 : -1;
      if (side < 0) continue;
      const i = y * width + x, p = i * 4;
      if (halo[i] || source[p + 3] !== 255) continue;
      counts[side]++;
      if (area.color.every((value, c) => Math.abs(source[p + c] - value) <= 5)) matches[side]++;
    }
  }
  return counts.every((count, side) => count >= 4 && matches[side] / count >= 0.97);
}

/** Conservative shortcut for flat dialogue backgrounds, using source pixels, not OCR colors. */
export function fillFlatTextBackgrounds(
  source: Uint8ClampedArray,
  mask: Float32Array,
  width: number,
  height: number,
  regions: TextRegion[],
): { rgba: Uint8ClampedArray; residualMask: Float32Array; filledPixels: number; maskedPixels: number } {
  const areas: FlatArea[] = [];
  // Only omit the anti-alias halo from background sampling; never grow the erase mask.
  const halo = maskWithHalo(mask, width, height);
  // A merged dialogue box can include balloon edges in its distant corners. The
  // source lines retain the actual text extent and the appropriate sampling scale.
  // Do not relax flatness thresholds just because a larger merge contains more white.
  const textBoxes = regions.flatMap(region => (region.sourceLineGeometries?.length
    ? region.sourceLineGeometries.map(line => line.box) : [region.box]).map(box => ({ box, region })));
  for (const { box, region } of textBoxes) for (const useInnerSamples of [false, true]) {
    const { x, y, width: boxWidth, height: boxHeight } = box;
    if (![x, y, boxWidth, boxHeight].every(Number.isFinite) || boxWidth <= 0 || boxHeight <= 0) continue;
    const padding = Math.max(4, Math.min(12, Math.ceil(Math.min(boxWidth, boxHeight) * 0.15)));
    // Background evidence comes from the text extent, not distant outer corners
    // that may contain the balloon boundary. Every filled component is checked
    // independently below, including its exterior context.
    const samplePadding = useInnerSamples ? 0 : padding;
    const left = Math.max(0, Math.floor(x - samplePadding));
    const top = Math.max(0, Math.floor(y - samplePadding));
    const right = Math.min(width, Math.ceil(x + boxWidth + samplePadding));
    const bottom = Math.min(height, Math.ceil(y + boxHeight + samplePadding));
    if (right <= left || bottom <= top) continue;
    const histograms = [new Uint32Array(256), new Uint32Array(256), new Uint32Array(256)];
    let samples = 0, unmaskedSamples = 0;
    for (let yy = top; yy < bottom; yy++) for (let xx = left; xx < right; xx++) {
      const i = yy * width + xx, p = i * 4;
      if (mask[i] >= 0.5 || source[p + 3] !== 255) continue;
      unmaskedSamples++;
      if (useInnerSamples && halo[i]) continue;
      samples++;
      for (let c = 0; c < 3; c++) histograms[c][source[p + c]]++;
    }
    // A heavily masked crop or translucent backdrop does not provide enough evidence.
    if (samples < 32 || samples < (useInnerSamples ? unmaskedSamples : (right - left) * (bottom - top)) * 0.25) continue;
    const color = histograms.map(histogram => {
      let sum = 0;
      for (let value = 0; value < 256; value++) {
        sum += histogram[value];
        if (sum >= samples / 2) return value;
      }
      return 255;
    });
    const counts = new Uint32Array(9), matches = new Uint32Array(9);
    let totalMatches = 0, deviation = 0;
    for (let yy = top; yy < bottom; yy++) for (let xx = left; xx < right; xx++) {
      const i = yy * width + xx, p = i * 4;
      if ((useInnerSamples ? halo[i] : mask[i] >= 0.5) || source[p + 3] !== 255) continue;
      const cell = Math.min(2, Math.floor((yy - top) * 3 / (bottom - top))) * 3
        + Math.min(2, Math.floor((xx - left) * 3 / (right - left)));
      counts[cell]++;
      const difference = Math.max(...color.map((value, c) => Math.abs(source[p + c] - value)));
      // Bound outlier contribution, while still rejecting broad gradients and screen tones.
      deviation += Math.min(20, difference);
      if (difference <= 5) { matches[cell]++; totalMatches++; }
    }
    // Check local cells too: a small textured corner must not be hidden by a large white area.
    if (totalMatches / samples < 0.985 || deviation / samples > 1.25) continue;
    if (counts.some((count, i) => (!useInnerSamples && count < 8) || (count >= 8 && matches[i] / count < 0.97))) continue;
    if (useInnerSamples) {
      // A cell fully occupied by ink + halo has no background evidence; require
      // evidence along all three parts of the text axis instead of inventing it.
      const vertical = boxHeight > boxWidth;
      if ([0, 1, 2].some(part => [0, 1, 2].reduce((sum, cross) => sum + counts[vertical ? part * 3 + cross : cross * 3 + part], 0) < 8)) continue;
    }
    areas.push(useInnerSamples ? { left: Math.max(0, Math.floor(region.box.x - padding)), top: Math.max(0, Math.floor(region.box.y - padding)),
      right: Math.min(width, Math.ceil(region.box.x + region.box.width + padding)),
      bottom: Math.min(height, Math.ceil(region.box.y + region.box.height + padding)), color }
      : { left, top, right, bottom, color, verifiedOuterContext: true });
  }

  const rgba = new Uint8ClampedArray(source);
  const residualMask = new Float32Array(mask);
  let maskedPixels = 0;
  for (const value of mask) if (value >= 0.5) maskedPixels++;
  if (areas.length === 0 || maskedPixels === 0) return { rgba, residualMask, filledPixels: 0, maskedPixels };

  // Keep whole connected strokes together. A stroke extending out of the verified flat area
  // remains entirely with the neural model instead of receiving a partly flat replacement.
  const visited = new Uint8Array(width * height);
  const queue = new Int32Array(maskedPixels);
  let filledPixels = 0;
  for (let seed = 0; seed < mask.length; seed++) {
    if (mask[seed] < 0.5 || visited[seed]) continue;
    let head = 0, tail = 1;
    queue[0] = seed; visited[seed] = 1;
    let left = width, top = height, right = 0, bottom = 0;
    while (head < tail) {
      const i = queue[head++], x = i % width, y = Math.floor(i / width);
      left = Math.min(left, x); top = Math.min(top, y);
      right = Math.max(right, x + 1); bottom = Math.max(bottom, y + 1);
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx, yy = y + dy;
        if (xx < 0 || xx >= width || yy < 0 || yy >= height) continue;
        const next = yy * width + xx;
        if (visited[next] || mask[next] < 0.5) continue;
        visited[next] = 1; queue[tail++] = next;
      }
    }
    const area = areas.find(area => left >= area.left && top >= area.top && right <= area.right && bottom <= area.bottom
      && (area.verifiedOuterContext || hasFlatSurroundings(area, left, top, right, bottom, source, halo, width, height)));
    if (!area) continue;
    for (let index = 0; index < tail; index++) {
      const i = queue[index], p = i * 4;
      // Preserve alpha, as well as every byte outside the refined text mask.
      for (let c = 0; c < 3; c++) rgba[p + c] = area.color[c];
      residualMask[i] = 0;
    }
    filledPixels += tail;
  }
  return { rgba, residualMask, filledPixels, maskedPixels };
}
