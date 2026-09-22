import { afterEach, describe, expect, it, vi } from 'vitest';
import { ImageJobSubscription } from './imageJobSubscription';
import type { ExtensionPort } from '../shared/extensionRuntime';
import { IMAGE_JOB_UPDATES_PORT, isImageJobUpdate } from '../shared/imageJobEvents';

function fakePort(): ExtensionPort & { emit(message: unknown): void; drop(): void } {
  const messages = new Set<(message: unknown, port: ExtensionPort) => void>();
  const disconnects = new Set<(port: ExtensionPort) => void>();
  const port = {
    name: IMAGE_JOB_UPDATES_PORT,
    postMessage: vi.fn(), disconnect: vi.fn(),
    onMessage: { addListener: (listener: (message: unknown, port: ExtensionPort) => void) => { messages.add(listener); }, removeListener: (listener: (message: unknown, port: ExtensionPort) => void) => { messages.delete(listener); } },
    onDisconnect: { addListener: (listener: (port: ExtensionPort) => void) => { disconnects.add(listener); }, removeListener: (listener: (port: ExtensionPort) => void) => { disconnects.delete(listener); } },
    emit(message: unknown) { for (const listener of messages) listener(message, port); },
    drop() { for (const listener of [...disconnects]) listener(port); },
  };
  return port;
}
const completed = { type: 'job-completed', job: { id: 'one', imageUrl: 'https://reader.test/a.jpg', state: 'completed', cacheKey: 'key' } };
afterEach(() => vi.useRealTimers());

describe('image job view subscription', () => {
  it('disconnects one view without cancelling jobs or interfering with another view', () => {
    const first = fakePort(); const second = fakePort();
    const onFirst = vi.fn(); const onSecond = vi.fn();
    const one = new ImageJobSubscription({ connect: () => first, onUpdate: onFirst, onHealthChange: vi.fn() });
    const two = new ImageJobSubscription({ connect: () => second, onUpdate: onSecond, onHealthChange: vi.fn() });
    one.setImageUrls(['https://reader.test/a.jpg']); two.setImageUrls(['https://reader.test/a.jpg']);
    one.disconnect(); first.emit(completed); second.emit(completed);
    expect(onFirst).not.toHaveBeenCalled(); expect(onSecond).toHaveBeenCalledOnce();
    expect(first.disconnect).toHaveBeenCalledOnce(); expect(second.disconnect).not.toHaveBeenCalled();
    expect(first.postMessage).toHaveBeenCalledWith({ type: 'subscribe', imageUrls: ['https://reader.test/a.jpg'] });
    expect(vi.mocked(first.postMessage).mock.calls.every(([message]) => (message as { type: string }).type === 'subscribe')).toBe(true);
    two.disconnect();
  });

  it('reconnects after worker loss, re-subscribes current visible URLs, and accepts immediate replay', async () => {
    vi.useFakeTimers();
    const first = fakePort(); const next = fakePort();
    const connect = vi.fn().mockReturnValueOnce(first).mockReturnValue(next);
    const onUpdate = vi.fn(); const onHealthChange = vi.fn();
    const client = new ImageJobSubscription({ connect, onUpdate, onHealthChange });
    client.setImageUrls(['https://reader.test/a.jpg', 'https://reader.test/a.jpg']);
    expect(first.postMessage).toHaveBeenCalledTimes(1);
    first.drop(); expect(onHealthChange).toHaveBeenLastCalledWith(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(next.postMessage).toHaveBeenCalledWith({ type: 'subscribe', imageUrls: ['https://reader.test/a.jpg'] });
    next.emit({ type: 'job-started', jobId: 'one', imageUrl: 'https://reader.test/a.jpg', generation: 'g2' });
    next.emit(completed);
    expect(onUpdate).toHaveBeenCalledTimes(2);
    expect(onHealthChange).toHaveBeenLastCalledWith(true);
    client.disconnect();
    await vi.advanceTimersByTimeAsync(30000);
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it('updates the current-view subscription and handles unavailable or invalidated runtime without throwing', async () => {
    vi.useFakeTimers();
    const port = fakePort();
    const connect = vi.fn().mockImplementationOnce(() => { throw new Error('Extension context invalidated.'); }).mockReturnValue(port);
    const onUpdate = vi.fn();
    const client = new ImageJobSubscription({ connect, onUpdate, onHealthChange: vi.fn() });
    expect(() => client.setImageUrls(['https://reader.test/a.jpg'])).not.toThrow();
    await vi.advanceTimersByTimeAsync(1000);
    client.setImageUrls(['https://reader.test/b.jpg']);
    expect(port.postMessage).toHaveBeenLastCalledWith({ type: 'subscribe', imageUrls: ['https://reader.test/b.jpg'] });
    port.emit({ type: 'image-preview', imageUrl: 'b' }); expect(onUpdate).not.toHaveBeenCalled();
    client.setImageUrls([]);
    expect(port.disconnect).toHaveBeenCalledOnce();
  });

  it('validates the progressive event counters and required generation', () => {
    expect(isImageJobUpdate({ type: 'image-preview', jobId: 'one', imageUrl: 'a', generation: 'g1', preview: { sequence: 1, image: 'base64', contentType: 'image/png', translated: 1, total: 2 } })).toBe(true);
    expect(isImageJobUpdate({ type: 'image-preview', jobId: 'one', imageUrl: 'a', generation: '', preview: { sequence: 1, image: 'base64', contentType: 'image/png', translated: 5, total: 2 } })).toBe(false);
  });
});
