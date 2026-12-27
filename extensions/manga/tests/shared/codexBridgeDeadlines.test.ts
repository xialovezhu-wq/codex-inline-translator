import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callCodex, localRequest } from '../../apps/extension/src/codex/bridge';

type Reply = (message: unknown) => void;

// Observe settlement without waiting for a real test timeout if a deadline is missing.
function observe(request: Promise<unknown>) {
  const settled = vi.fn();
  void request.then(value => settled({ value }), error => settled({ error }));
  return settled;
}

function worker() {
  const sendMessage = vi.fn<(message: { path: string }, reply: Reply) => void>();
  vi.stubGlobal('chrome', { runtime: { sendMessage } });
  return sendMessage;
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('local bridge deadlines', () => {
  it('expires a shared native handshake, then reconnects independently of the late reply', async () => {
    const sendNativeMessage = vi.fn<(host: string, request: unknown, reply: Reply) => void>();
    vi.stubGlobal('chrome', { runtime: { sendNativeMessage } });
    const fetch = vi.fn(async (url: string) => ({ ok: true, json: async () => url }));
    vi.stubGlobal('fetch', fetch);

    const first = observe(localRequest('state'));
    const second = observe(localRequest('status'));
    expect(sendNativeMessage).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(4_999);
    expect(first).not.toHaveBeenCalled();
    expect(second).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(first).toHaveBeenCalledWith({ error: expect.any(Error) });
    expect(second).toHaveBeenCalledWith({ error: expect.any(Error) });

    const retry = observe(localRequest('state'));
    expect(sendNativeMessage).toHaveBeenCalledTimes(2);
    sendNativeMessage.mock.calls[0][2]({ origin: 'https://old.invalid', token: 'old' });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).not.toHaveBeenCalled();
    sendNativeMessage.mock.calls[1][2]({ origin: 'https://current.invalid', token: 'current' });
    await vi.advanceTimersByTimeAsync(0);
    expect(retry).toHaveBeenCalledWith({ value: 'https://current.invalid/v1/state' });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each(['state', 'diagnostic', 'image-jobs/enqueue', 'image-jobs/status', 'image-cache/get'])(
    'bounds a missing %s reply without cancelling admitted work',
    async path => {
      const send = worker();
      const controller = new AbortController();
      const first = observe(callCodex(path, {}, controller.signal));
      await vi.advanceTimersByTimeAsync(9_999);
      expect(first).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(first).toHaveBeenCalledWith({ error: expect.any(Error) });

      controller.abort();
      const retry = callCodex(path, {});
      expect(send.mock.calls.map(([message]) => message.path)).toEqual([path, path]);
      send.mock.calls[0][1]({ ok: true, data: 'late' });
      send.mock.calls[1][1]({ ok: true, data: 'current' });
      await expect(retry).resolves.toBe('current');
    },
  );

  it.each(['translate', 'ocr'])('allows %s to finish after the control deadline', async path => {
    const send = worker();
    const work = observe(callCodex(path, { id: 'ongoing' }));
    await vi.advanceTimersByTimeAsync(10_001);
    expect(work).not.toHaveBeenCalled();
    send.mock.calls[0][1]({ ok: true, data: 'done' });
    await vi.advanceTimersByTimeAsync(0);
    expect(work).toHaveBeenCalledWith({ value: 'done' });
    expect(send).toHaveBeenCalledOnce();
  });
});
