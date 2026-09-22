import { isTranslatedItem, isTranslationReply, observePartial, validateTranslationReply, type TranslatedItem, type TranslationReply } from '../shared/translationStreamProtocol';

type Credentials = { origin: string; token: string };
type SocketEvent = { data?: unknown };
type SocketListener = (event: SocketEvent) => void;
export interface TranslationSocketTransport {
  readonly readyState: number;
  send(data: string): void;
  close(): void;
  addEventListener(type: 'open' | 'message' | 'error' | 'close', listener: SocketListener): void;
  removeEventListener(type: 'open' | 'message' | 'error' | 'close', listener: SocketListener): void;
}
export type TranslationSocketOptions = {
  createSocket?: (url: string) => TranslationSocketTransport;
  onDisconnected?: () => void;
  connectTimeoutMs?: number;
  requestTimeoutMs?: number;
};
type Task = {
  id: string;
  body: unknown;
  expected: TranslatedItem[];
  signal?: AbortSignal;
  onPartial?: (item: TranslatedItem) => void;
  abort(): void;
  timer: ReturnType<typeof setTimeout>;
  sent: boolean;
  settled: boolean;
  resolve(reply: TranslationReply): void;
  reject(error: unknown): void;
};
type Session = {
  socket: TranslationSocketTransport | null;
  closed: boolean;
  ready: boolean;
  readyPromise: Promise<Session>;
  resolveReady(value: Session): void;
  rejectReady(error: unknown): void;
  timer: ReturnType<typeof setTimeout>;
  cleanup(): void;
};

const MAX_ACTIVE = 30;
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const cancelled = () => new DOMException('已取消', 'AbortError');
const disconnected = (detail = '') => Object.assign(new Error(`本机翻译连接已断开${detail ? `：${detail}` : '，等待后台重试'}`), { code: 'TRANSLATION_SOCKET_DISCONNECTED', retryable: true });
function remoteError(value: unknown): Error {
  const text = typeof value === 'string' ? value : isRecord(value) && typeof value.message === 'string' ? value.message : '本机翻译失败';
  return Object.assign(new Error(text), isRecord(value) ? {
    ...(typeof value.code === 'string' ? { code: value.code } : {}),
    ...(typeof value.retryable === 'boolean' ? { retryable: value.retryable } : {}),
  } : {});
}

/** One authenticated local socket; completion/cancellation of one ID never closes another request. */
export function createTranslationSocketClient(getCredentials: () => Promise<Credentials>, options: TranslationSocketOptions = {}) {
  const createSocket = options.createSocket ?? (url => new WebSocket(url) as unknown as TranslationSocketTransport);
  const pending: Task[] = [];
  const active = new Map<string, Task>();
  let session: Session | null = null;
  let pumping = false;
  let stopped = false;

  const settle = (task: Task, error?: unknown, reply?: TranslationReply): void => {
    if (task.settled) return;
    task.settled = true;
    clearTimeout(task.timer);
    task.signal?.removeEventListener('abort', task.abort);
    task.onPartial = undefined;
    task.body = undefined;
    task.expected = [];
    if (error !== undefined) task.reject(error); else task.resolve(reply!);
  };

  const breakSession = (target: Session, error: Error): void => {
    if (target.closed) return;
    target.closed = true;
    clearTimeout(target.timer);
    target.cleanup();
    try { target.socket?.close(); } catch { /* Already gone. */ }
    if (session !== target) return;
    session = null;
    target.rejectReady(error);
    for (const task of active.values()) settle(task, error);
    active.clear();
    for (const task of pending.splice(0)) settle(task, error);
    try { options.onDisconnected?.(); } catch { /* Connection observers are best-effort. */ }
  };

  const release = (task: Task, error?: unknown, reply?: TranslationReply): void => {
    active.delete(task.id);
    const index = pending.indexOf(task);
    if (index >= 0) pending.splice(index, 1);
    settle(task, error, reply);
    void pump();
  };

  const connect = (): Promise<Session> => {
    if (session && !session.closed) return session.readyPromise;
    let resolveReady!: (value: Session) => void;
    let rejectReady!: (error: unknown) => void;
    const readyPromise = new Promise<Session>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
    const target: Session = {
      socket: null, closed: false, ready: false, readyPromise, resolveReady, rejectReady,
      timer: setTimeout(() => breakSession(target, disconnected('建立或认证连接超时')), options.connectTimeoutMs ?? 10_000),
      cleanup: () => undefined,
    };
    session = target;
    void Promise.resolve().then(getCredentials).then(credentials => {
      if (target.closed || stopped) return;
      const url = new URL('/v1/translation-socket', credentials.origin);
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
      // The capability token travels only in the first authenticated message, never in the URL.
      const socket = createSocket(url.toString());
      target.socket = socket;
      const onOpen: SocketListener = () => {
        socket.removeEventListener('open', onOpen);
        try { socket.send(JSON.stringify({ type: 'auth', token: credentials.token })); }
        catch { breakSession(target, disconnected()); }
      };
      const onClose: SocketListener = () => breakSession(target, disconnected());
      const onError: SocketListener = () => breakSession(target, disconnected());
      const onMessage: SocketListener = event => {
        if (target.closed) return;
        let value: unknown;
        try {
          if (typeof event.data !== 'string') throw new Error();
          value = JSON.parse(event.data);
        } catch { breakSession(target, disconnected('返回的数据格式无效')); return; }
        if (!isRecord(value)) { breakSession(target, disconnected('返回的数据格式无效')); return; }
        if (value.type === 'ready' && !target.ready) {
          target.ready = true;
          clearTimeout(target.timer);
          target.resolveReady(target);
          return;
        }
        if (typeof value.id !== 'string') {
          if (value.type === 'error') breakSession(target, disconnected(remoteError(value.error).message));
          return;
        }
        if (!target.ready) { breakSession(target, disconnected('认证尚未完成')); return; }
        const task = active.get(value.id);
        if (!task) return; // A late frame never belongs to a newer request.
        if (value.type === 'item') {
          const item = value.item;
          if (!task.settled && isTranslatedItem(item) && task.expected.some(expected => expected.id === item.id)) observePartial(task.onPartial, item);
          return;
        }
        if (value.type === 'done') {
          if (task.settled) { release(task); return; }
          try {
            if (!isTranslationReply(value.data)) throw new Error('完整译文格式无效，未将预览当作完成结果');
            const translations = validateTranslationReply(value.data, task.expected);
            release(task, undefined, { ...value.data, translations });
          } catch (error) { release(task, error); }
          return;
        }
        if (value.type === 'error') release(task, remoteError(value.error));
      };
      target.cleanup = () => {
        socket.removeEventListener('open', onOpen);
        socket.removeEventListener('message', onMessage);
        socket.removeEventListener('error', onError);
        socket.removeEventListener('close', onClose);
      };
      socket.addEventListener('open', onOpen);
      socket.addEventListener('message', onMessage);
      socket.addEventListener('error', onError);
      socket.addEventListener('close', onClose);
      if (socket.readyState === 1) onOpen({});
    }).catch(error => breakSession(target, disconnected(error instanceof Error ? error.message : '建立连接失败')));
    return readyPromise;
  };

  async function pump(): Promise<void> {
    if (stopped || pumping || !pending.length || active.size >= MAX_ACTIVE) return;
    pumping = true;
    try {
      const current = await connect();
      while (!current.closed && current.ready && pending.length && active.size < MAX_ACTIVE) {
        const task = pending.shift()!;
        if (task.settled) continue;
        if (task.signal?.aborted) { settle(task, cancelled()); continue; }
        let message: string;
        try { message = JSON.stringify({ type: 'start', id: task.id, body: task.body }); }
        catch (error) { settle(task, error); continue; }
        active.set(task.id, task);
        task.sent = true;
        try { current.socket!.send(message); }
        catch { breakSession(current, disconnected()); break; }
      }
    } catch { /* connect() rejects each owned request; a new request will reconnect. */ }
    finally {
      pumping = false;
      if (!stopped && pending.length && active.size < MAX_ACTIVE) void pump();
    }
  }

  const translate = (body: unknown, signal?: AbortSignal, onPartial?: (item: TranslatedItem) => void): Promise<TranslationReply> => {
    if (stopped) return Promise.reject(disconnected('客户端已停止'));
    if (signal?.aborted) return Promise.reject(cancelled());
    if (!isRecord(body) || !Array.isArray(body.items) || !body.items.length || !body.items.every(isTranslatedItem)) return Promise.reject(new Error('翻译请求格式无效'));
    const expected = body.items.map(item => ({ ...item }));
    return new Promise((resolve, reject) => {
      const task: Task = {
        id: crypto.randomUUID(), body, expected, signal, onPartial, sent: false, settled: false, resolve, reject,
        timer: undefined as unknown as ReturnType<typeof setTimeout>,
        abort: () => cancel(task, cancelled()),
      };
      task.timer = setTimeout(() => cancel(task, Object.assign(new Error('翻译超时'), { code: 'TRANSLATION_TIMEOUT', retryable: true })), options.requestTimeoutMs ?? 210_000);
      signal?.addEventListener('abort', task.abort, { once: true });
      pending.push(task);
      if (signal?.aborted) task.abort();
      void pump();
    });
  };

  function cancel(task: Task, error: Error): void {
    if (task.settled) return;
    if (task.sent && active.has(task.id)) {
      // The server's terminal frame acknowledges that the cancelled execution released its slot.
      settle(task, error);
      try { session?.socket?.send(JSON.stringify({ type: 'cancel', id: task.id })); }
      catch { if (session) breakSession(session, disconnected()); }
    } else release(task, error);
  }

  return {
    translate,
    close(): void {
      stopped = true;
      if (session) breakSession(session, disconnected('客户端已停止'));
      else for (const task of pending.splice(0)) settle(task, disconnected('客户端已停止'));
    },
  };
}
