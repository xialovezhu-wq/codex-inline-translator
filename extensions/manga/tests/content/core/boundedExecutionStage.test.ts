import { afterEach, describe, expect, it, vi } from 'vitest';
import { boundedExecutionStage } from '../../../apps/extension/src/content/core/translation/boundedExecutionStage';

afterEach(() => vi.useRealTimers());
describe('bounded image preparation', () => {
  it('ends a stalled preparatory operation and aborts its underlying signal at the deadline', async () => {
    vi.useFakeTimers();
    let receivedSignal!: AbortSignal;
    const result = boundedExecutionStage(signal => {
      receivedSignal = signal;
      return new Promise<string>(() => undefined);
    }, new AbortController().signal, 100, 'prepare timeout');
    const rejected = expect(result).rejects.toMatchObject({ code: 'IMAGE_TRANSLATION_STAGE_TIMEOUT', message: 'prepare timeout' });
    await vi.advanceTimersByTimeAsync(100);
    await rejected;
    expect(receivedSignal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('propagates cancellation without waiting for the remaining deadline', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    let receivedSignal!: AbortSignal;
    const result = boundedExecutionStage(signal => {
      receivedSignal = signal;
      return new Promise<string>(() => undefined);
    }, controller.signal, 1000, 'prepare timeout');
    const rejected = expect(result).rejects.toBe('cancelled');
    await Promise.resolve();
    controller.abort('cancelled');
    await rejected;
    expect(receivedSignal.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
