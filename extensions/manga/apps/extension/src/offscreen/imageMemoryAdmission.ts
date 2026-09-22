export type ImageDimensions = { width: number; height: number };
export type ImageDimensionReader = (file: Blob, signal: AbortSignal) => Promise<ImageDimensions>;

export const IMAGE_RESIDENT_BYTES_PER_PIXEL = 48;
export const IMAGE_RESIDENT_FIXED_BYTES = 4 * 1024 * 1024;
export const DEFAULT_IMAGE_RESIDENT_BYTE_BUDGET = 3 * 1024 * 1024 * 1024;

export function estimateImageResidentBytes(dimensions: ImageDimensions, encodedBytes = 0): number {
  const { width, height } = dimensions;
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0
    || !Number.isSafeInteger(encodedBytes) || encodedBytes < 0) throw new Error('图片尺寸或字节数无效');
  const bytes = width * height * IMAGE_RESIDENT_BYTES_PER_PIXEL + IMAGE_RESIDENT_FIXED_BYTES + encodedBytes;
  if (!Number.isSafeInteger(bytes)) throw new Error('图片尺寸超出可估算范围');
  return bytes;
}

/** Reservation spans include page cleanup, not just its public result promise. */
export class ImageMemoryAdmission {
  private readonly reservations = new Map<string, number>();
  private bytes = 0;
  constructor(readonly concurrency: number, readonly byteBudget: number) {
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 30) throw new RangeError('图片并发必须为 1–30');
    if (!Number.isSafeInteger(byteBudget) || byteBudget <= 0) throw new RangeError('图片内存预算必须为正整数字节数');
  }
  get activeCount(): number { return this.reservations.size; }
  get residentBytes(): number { return this.bytes; }
  canAdmit(bytes: number): boolean {
    return this.activeCount < this.concurrency
      && (this.activeCount === 0 || this.bytes + bytes <= this.byteBudget);
  }
  reserve(id: string, bytes: number): void {
    if (!Number.isSafeInteger(bytes) || bytes <= 0 || this.reservations.has(id) || !this.canAdmit(bytes)) throw new Error('无法保留图片执行内存');
    this.reservations.set(id, bytes); this.bytes += bytes;
  }
  release(id: string): void {
    const bytes = this.reservations.get(id);
    if (bytes === undefined) return;
    this.reservations.delete(id); this.bytes -= bytes;
  }
}

function checkAbort(signal: AbortSignal): void {
  if (signal.aborted) throw signal.reason ?? new DOMException('图片尺寸读取已取消', 'AbortError');
}

/** Called serially by the host. The probe bitmap/URL is released before admission. */
export const readBrowserImageDimensions: ImageDimensionReader = async (file, signal) => {
  checkAbort(signal);
  if (typeof globalThis.createImageBitmap === 'function') {
    let bitmap: ImageBitmap | undefined;
    try {
      bitmap = await globalThis.createImageBitmap(file);
      checkAbort(signal);
      return { width: bitmap.width, height: bitmap.height };
    } catch (error) {
      checkAbort(signal);
      if (typeof Image === 'undefined') throw error;
    } finally { bitmap?.close(); }
  }
  if (typeof Image === 'undefined') throw new Error('当前环境无法读取图片尺寸');
  const url = URL.createObjectURL(file), image = new Image();
  try {
    return await new Promise<ImageDimensions>((resolve, reject) => {
      const abort = (): void => { image.src = ''; reject(signal.reason ?? new DOMException('图片尺寸读取已取消', 'AbortError')); };
      const finish = (): void => signal.removeEventListener('abort', abort);
      signal.addEventListener('abort', abort, { once: true });
      image.onload = () => { finish(); resolve({ width: image.naturalWidth, height: image.naturalHeight }); };
      image.onerror = () => { finish(); reject(new Error('图片尺寸读取失败')); };
      if (signal.aborted) abort(); else image.src = url;
    });
  } finally { image.onload = image.onerror = null; image.src = ''; URL.revokeObjectURL(url); }
};
