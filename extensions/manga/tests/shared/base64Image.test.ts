import { afterEach, describe, expect, it, vi } from 'vitest';
import { decodeBase64Image } from '../../apps/extension/src/shared/base64Image';

afterEach(() => vi.restoreAllMocks());
describe('cached image byte decoding', () => {
  it('preserves all byte values and a multi-megabyte image without the iterable-array conversion', async () => {
    const source = Buffer.alloc(3 * 1024 * 1024);
    for (let index = 0; index < source.length; index += 1) source[index] = index % 256;
    const oldConversion = vi.spyOn(Uint8Array, 'from');
    const blob = decodeBase64Image(source.toString('base64'));
    expect(blob.type).toBe('image/png');
    expect(Buffer.from(await blob.arrayBuffer()).equals(source)).toBe(true);
    expect(oldConversion).not.toHaveBeenCalled();
  });
  it('rejects corrupt input rather than displaying broken bytes', () => {
    expect(() => decodeBase64Image('%%%')).toThrow();
  });
});
