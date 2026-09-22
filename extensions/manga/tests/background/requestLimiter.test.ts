import { describe, expect, it, vi } from 'vitest';
import { createRequestLimiter } from '../../apps/extension/src/codex/requestLimiter';
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }

describe('OCR HTTP request limiter', () => {
  it('runs at most three HTTP requests and releases slots when work finishes', async () => {
    const limit = createRequestLimiter(3); const gates = Array.from({ length: 6 }, () => deferred<number>());
    let active = 0, peak = 0; const entered: number[] = [];
    const requests = gates.map((gate, index) => limit(async () => { active += 1; peak = Math.max(peak, active); entered.push(index); try { return await gate.promise; } finally { active -= 1; } }));
    await vi.waitFor(() => expect(entered).toHaveLength(3));
    gates[0]!.resolve(0); await vi.waitFor(() => expect(entered).toHaveLength(4));
    gates.slice(1).forEach((gate, index) => gate.resolve(index + 1));
    expect(await Promise.all(requests)).toEqual([0, 1, 2, 3, 4, 5]); expect(peak).toBe(3);
  });
  it('does not invoke an HTTP operation cancelled while queued', async () => {
    const limit = createRequestLimiter(3); const block = deferred<void>();
    const running = Array.from({ length: 3 }, () => limit(() => block.promise));
    const controller = new AbortController(); const fetch = vi.fn(async () => undefined);
    const pending = limit(fetch, controller.signal); const rejected = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    controller.abort(); await rejected;
    block.resolve(); await Promise.all(running); expect(fetch).not.toHaveBeenCalled();
  });
  it('cancels only the active request using that signal and lets another queued request proceed', async () => {
    const limit = createRequestLimiter(3); const controller = new AbortController(); const entered = deferred<void>();
    const first = limit(() => new Promise<void>((_resolve, reject) => { entered.resolve(); controller.signal.addEventListener('abort', () => reject(new DOMException('已取消', 'AbortError')), { once: true }); }), controller.signal);
    const rejected = expect(first).rejects.toMatchObject({ name: 'AbortError' });
    const other = deferred<string>(); const second = limit(() => other.promise); const third = limit(() => other.promise);
    const next = vi.fn(async () => 'next'); const fourth = limit(next);
    await entered.promise; controller.abort(); await rejected;
    expect(await fourth).toBe('next'); expect(next).toHaveBeenCalledOnce();
    other.resolve('healthy'); expect(await Promise.all([second, third])).toEqual(['healthy', 'healthy']);
  });
});
