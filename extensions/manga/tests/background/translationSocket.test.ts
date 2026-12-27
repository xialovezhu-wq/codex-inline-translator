import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTranslationSocketClient, type TranslationSocketOptions, type TranslationSocketTransport } from '../../apps/extension/src/codex/translationSocket';

type Listener = Parameters<TranslationSocketTransport['addEventListener']>[1];
type Frame = { type: string; id?: string; token?: string; body?: { items: Array<{ id: string; text: string }> } };
class FakeSocket implements TranslationSocketTransport {
  readyState = 0;
  closeCount = 0;
  readonly sent: Frame[] = [];
  private listeners = new Map<string, Set<Listener>>();
  constructor(readonly url: string) {}
  send(data: string): void { if (this.readyState !== 1) throw new Error('socket closed'); this.sent.push(JSON.parse(data)); }
  close(): void { this.closeCount += 1; this.readyState = 3; this.emit('close', {}); }
  open(): void { this.readyState = 1; this.emit('open', {}); }
  remoteClose(): void { this.readyState = 3; this.emit('close', {}); }
  message(value: unknown): void { this.emit('message', { data: JSON.stringify(value) }); }
  addEventListener(type: string, listener: Listener): void { const listeners = this.listeners.get(type) ?? new Set(); listeners.add(listener); this.listeners.set(type, listeners); }
  removeEventListener(type: string, listener: Listener): void { this.listeners.get(type)?.delete(listener); }
  private emit(type: string, event: { data?: unknown }): void { for (const listener of [...this.listeners.get(type) ?? []]) listener(event); }
  starts(): Frame[] { return this.sent.filter(frame => frame.type === 'start'); }
}
const clients: ReturnType<typeof createTranslationSocketClient>[] = [];
function harness(options: TranslationSocketOptions = {}) {
  const sockets: FakeSocket[] = [];
  const getCredentials = vi.fn(async () => ({ origin: 'http://127.0.0.1:43187', token: 'test-local-capability' }));
  const onDisconnected = vi.fn();
  const client = createTranslationSocketClient(getCredentials, { createSocket: url => { const socket = new FakeSocket(url); sockets.push(socket); return socket; }, onDisconnected, ...options });
  clients.push(client);
  return { client, sockets, getCredentials, onDisconnected };
}
const body = (index: number) => ({ items: [{ id: `row-${index}`, text: `source-${index}` }] });
function done(socket: FakeSocket, start: Frame): void {
  const row = start.body!.items[0]!;
  socket.message({ type: 'done', id: start.id, data: { translations: [{ id: row.id, text: `译文-${row.id}` }] } });
}
async function ready(test: ReturnType<typeof harness>, count = 1): Promise<FakeSocket> {
  await vi.waitFor(() => expect(test.sockets).toHaveLength(count));
  const socket = test.sockets[count - 1]!; socket.open();
  expect(socket.starts()).toHaveLength(0);
  expect(socket.sent).toEqual([{ type: 'auth', token: 'test-local-capability' }]);
  socket.message({ type: 'ready' });
  return socket;
}
afterEach(() => { clients.splice(0).forEach(client => client.close()); vi.useRealTimers(); });

describe('multiplexed local translation socket', () => {
  it('authenticates once and routes thirty interleaved requests without exposing the token in the URL', async () => {
    const test = harness();
    const partials = Array.from({ length: 30 }, () => vi.fn());
    const requests = Array.from({ length: 30 }, (_, index) => test.client.translate(body(index), undefined, partials[index]));
    const results = Promise.all(requests);
    const socket = await ready(test);
    await vi.waitFor(() => expect(socket.starts()).toHaveLength(30));
    expect(socket.url).toBe('ws://127.0.0.1:43187/v1/translation-socket');
    expect(socket.url).not.toContain('test-local-capability');
    for (const start of [...socket.starts()].reverse()) {
      const row = start.body!.items[0]!;
      socket.message({ type: 'item', id: start.id, item: { id: row.id, text: `部分-${row.id}` } });
      done(socket, start);
    }
    const replies = await results;
    replies.forEach((reply, index) => expect(reply.translations).toEqual([{ id: `row-${index}`, text: `译文-row-${index}` }]));
    partials.forEach((partial, index) => expect(partial).toHaveBeenCalledWith({ id: `row-${index}`, text: `部分-row-${index}` }));
    expect(test.getCredentials).toHaveBeenCalledOnce(); expect(socket.closeCount).toBe(0);
  });

  it('cancels one ID without closing the socket and keeps its slot until the server releases it', async () => {
    const test = harness(); const controller = new AbortController(); const partial = vi.fn();
    const cancelled = test.client.translate(body(0), controller.signal, partial);
    const rejected = expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
    const others = Array.from({ length: 30 }, (_, index) => test.client.translate(body(index + 1)));
    const completed = Promise.all(others);
    const socket = await ready(test);
    await vi.waitFor(() => expect(socket.starts()).toHaveLength(30));
    const first = socket.starts()[0]!;
    controller.abort(); await rejected;
    expect(socket.sent).toContainEqual({ type: 'cancel', id: first.id });
    expect(socket.starts()).toHaveLength(30); expect(socket.closeCount).toBe(0);
    socket.message({ type: 'item', id: first.id, item: { id: 'row-0', text: 'late partial' } });
    expect(partial).not.toHaveBeenCalled();
    socket.message({ type: 'error', id: first.id, error: { code: 'TASK_CANCELLED', message: '翻译已取消', retryable: false } });
    await vi.waitFor(() => expect(socket.starts()).toHaveLength(31));
    expect(new Set(socket.starts().map(start => start.id)).size).toBe(31);
    for (const start of socket.starts().slice(1)) done(socket, start);
    expect(await completed).toHaveLength(30); expect(socket.closeCount).toBe(0);
  });

  it('preserves a model refusal for one request and keeps other requests usable', async () => {
    const test = harness(); const failed = test.client.translate(body(1));
    const rejection = expect(failed).rejects.toMatchObject({ message: '模型拒绝该请求', code: 'MODEL_REFUSED', retryable: false });
    const healthy = test.client.translate(body(2)); const socket = await ready(test);
    await vi.waitFor(() => expect(socket.starts()).toHaveLength(2));
    socket.message({ type: 'error', id: socket.starts()[0]!.id, error: { message: '模型拒绝该请求', code: 'MODEL_REFUSED', retryable: false } });
    done(socket, socket.starts()[1]!); await rejection; expect((await healthy).translations[0]!.id).toBe('row-2');
    const next = test.client.translate(body(3)); await vi.waitFor(() => expect(socket.starts()).toHaveLength(3)); done(socket, socket.starts()[2]!); await next;
    expect(test.sockets).toHaveLength(1); expect(socket.closeCount).toBe(0);
  });

  it('rejects every owned request on socket loss and reconnects on the next call', async () => {
    const test = harness(); const requests = Array.from({ length: 31 }, (_, index) => test.client.translate(body(index)));
    const results = Promise.allSettled(requests); const first = await ready(test);
    await vi.waitFor(() => expect(first.starts()).toHaveLength(30)); first.remoteClose();
    for (const result of await results) {
      expect(result.status).toBe('rejected');
      if (result.status === 'rejected') expect(result.reason).toMatchObject({ message: expect.stringContaining('连接已断开'), retryable: true });
    }
    expect(test.onDisconnected).toHaveBeenCalledOnce();
    const next = test.client.translate(body(99)); const second = await ready(test, 2);
    await vi.waitFor(() => expect(second.starts()).toHaveLength(1));
    first.message({ type: 'done', id: first.starts()[0]!.id, data: { translations: [] } });
    done(second, second.starts()[0]!); expect((await next).translations[0]!.id).toBe('row-99');
    expect(test.getCredentials).toHaveBeenCalledTimes(2);
  });

  it('does not turn a partial response into success when final row IDs are wrong', async () => {
    const test = harness(); const partial = vi.fn(); const request = test.client.translate(body(1), undefined, partial);
    const rejected = expect(request).rejects.toThrow('完整译文数量或编号不匹配'); const socket = await ready(test);
    await vi.waitFor(() => expect(socket.starts()).toHaveLength(1)); const id = socket.starts()[0]!.id;
    socket.message({ type: 'item', id, item: { id: 'row-1', text: '预览' } });
    socket.message({ type: 'done', id, data: { translations: [{ id: 'wrong-row', text: '错配' }] } });
    await rejected; expect(partial).toHaveBeenCalledOnce(); expect(socket.closeCount).toBe(0);
  });

  it('bounds authentication and clears all request timers on failure', async () => {
    vi.useFakeTimers(); const test = harness({ connectTimeoutMs: 100, requestTimeoutMs: 500 });
    const request = test.client.translate(body(1)); const rejected = expect(request).rejects.toThrow('建立或认证连接超时');
    await vi.advanceTimersByTimeAsync(0); test.sockets[0]!.open();
    await vi.advanceTimersByTimeAsync(100); await rejected;
    expect(test.sockets[0]!.closeCount).toBe(1); expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps a per-request total deadline while leaving the shared connection open', async () => {
    vi.useFakeTimers(); const test = harness({ requestTimeoutMs: 1000 });
    const request = test.client.translate(body(1)); const rejected = expect(request).rejects.toMatchObject({ code: 'TRANSLATION_TIMEOUT' });
    await vi.advanceTimersByTimeAsync(0); const socket = test.sockets[0]!; socket.open(); socket.message({ type: 'ready' });
    await vi.advanceTimersByTimeAsync(0); const id = socket.starts()[0]!.id;
    await vi.advanceTimersByTimeAsync(1000); await rejected;
    expect(socket.sent).toContainEqual({ type: 'cancel', id }); expect(socket.closeCount).toBe(0);
    socket.message({ type: 'error', id, error: { code: 'TASK_CANCELLED', message: '翻译已取消' } });
    expect(vi.getTimerCount()).toBe(0);
  });
});

it('reserves HTTP capacity for control reads while the bridge handles OCR and both translation modes', async ({ onTestFinished }) => {
  vi.useFakeTimers();
  onTestFinished(() => { vi.unstubAllGlobals(); });
  vi.stubGlobal('chrome', { runtime: {
    sendNativeMessage(_host: string, _message: unknown, reply: (value: unknown) => void) {
      reply({ origin: 'http://127.0.0.1:43187', token: 'test-local-capability' });
    },
  } });
  const sockets: FakeSocket[] = [];
  vi.stubGlobal('WebSocket', class extends FakeSocket {
    constructor(url: string) { super(url); sockets.push(this); }
  });
  const http: string[] = [];
  let finishOCR!: () => void;
  const pending = new Promise<void>(resolve => { finishOCR = resolve; });
  vi.stubGlobal('fetch', async (url: string) => {
    const path = new URL(url).pathname;
    http.push(path);
    if (path === '/v1/ocr') await pending;
    return { ok: true, json: async () => ({ enabled: true }) };
  });

  // Exercise the real bridge: isolated limiter and socket tests cannot detect a route bypass.
  const { handleCodexMessage, localTranslationStream } = await import('../../apps/extension/src/codex/bridge');
  const translations = Array.from({ length: 30 }, (_, i) => i % 2
    ? localTranslationStream(body(i), new AbortController().signal, vi.fn())
    : handleCodexMessage({ path: 'translate', body: body(i) }).then(reply => {
        if (!reply.ok) throw new Error(reply.error);
        return reply.data;
      }));
  const ocr = Array.from({ length: 30 }, (_, i) => handleCodexMessage({ path: 'ocr', body: { image: String(i) } }));
  await vi.advanceTimersByTimeAsync(0);
  expect(sockets).toHaveLength(1);
  const socket = sockets[0]!;
  socket.open();
  socket.message({ type: 'ready' });
  await vi.advanceTimersByTimeAsync(0);
  expect(socket.starts()).toHaveLength(30);
  expect(http).toEqual(Array(3).fill('/v1/ocr'));

  const control = vi.fn();
  void handleCodexMessage({ path: 'state' }).then(control);
  await vi.advanceTimersByTimeAsync(0);
  expect(control).toHaveBeenCalledWith({ ok: true, data: { enabled: true } });

  finishOCR();
  for (const frame of socket.starts()) done(socket, frame);
  expect((await Promise.all(ocr)).every(reply => reply.ok)).toBe(true);
  expect(http.filter(path => path === '/v1/ocr')).toHaveLength(30);
  (await Promise.all(translations)).forEach((result, i) => {
    expect(result).toMatchObject({ translations: [{ id: 'row-' + i }] });
  });
  socket.remoteClose();
});
