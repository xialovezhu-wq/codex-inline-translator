/** Decode image bytes without allocating an intermediate Array for every pixel byte. */
export function decodeBase64Image(image: string, contentType = 'image/png'): Blob {
  const native = (Uint8Array as unknown as { fromBase64?: (value: string) => Uint8Array<ArrayBuffer> }).fromBase64;
  if (native) return new Blob([native.call(Uint8Array, image)], { type: contentType });
  const raw = atob(image);
  const bytes = new Uint8Array(raw.length);
  for (let index = 0; index < raw.length; index += 1) bytes[index] = raw.charCodeAt(index);
  return new Blob([bytes], { type: contentType });
}
