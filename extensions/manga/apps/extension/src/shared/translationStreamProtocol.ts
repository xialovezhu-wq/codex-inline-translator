export const CODEX_TRANSLATION_STREAM_PORT = 'codex-text-stream';
export type TranslatedItem = { id: string; text: string };
export type TranslationReply = { translations: TranslatedItem[]; model?: string; effort?: string; serviceTier?: string };
export type TranslationStreamEvent =
  | { type: 'started'; id?: string }
  | { type: 'item'; item: TranslatedItem }
  | { type: 'done'; data: TranslationReply }
  | { type: 'error'; error: string };

export function isTranslatedItem(value: unknown): value is TranslatedItem {
  return !!value && typeof value === 'object' && typeof (value as TranslatedItem).id === 'string' && typeof (value as TranslatedItem).text === 'string';
}
export function isTranslationReply(value: unknown): value is TranslationReply {
  return !!value && typeof value === 'object' && Array.isArray((value as TranslationReply).translations) && (value as TranslationReply).translations.every(isTranslatedItem);
}
export function observePartial(callback: ((item: TranslatedItem) => void) | undefined, item: TranslatedItem): void {
  try { void Promise.resolve(callback?.({ ...item })).catch(() => undefined); } catch { /* A preview observer cannot change the final result. */ }
}

export function validateTranslationReply(value: unknown, expected: readonly TranslatedItem[]): TranslatedItem[] {
  const invalid = () => new Error('完整译文数量或编号不匹配，未将部分译文当作完成结果。');
  if (!isTranslationReply(value) || value.translations.length !== expected.length) throw invalid();
  const wanted = new Set(expected.map(item => item.id));
  if (wanted.size !== expected.length) throw invalid();
  const result = new Map<string, string>();
  for (const item of value.translations) {
    if (!wanted.has(item.id) || result.has(item.id)) throw invalid();
    result.set(item.id, item.text);
  }
  return expected.map(item => {
    const text = result.get(item.id);
    if (typeof text !== 'string' || (item.text.trim() && !text.trim())) throw invalid();
    return { id: item.id, text };
  });
}

/** Read newline-delimited JSON without mistaking a partial response for success. */
export async function readTranslationStream(response: Response, signal?: AbortSignal, onPartial?: (item: TranslatedItem) => void): Promise<TranslationReply> {
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw new Error(typeof data.error === 'string' ? data.error : `翻译连接失败 (${response.status})`);
  }
  if (!response.body) throw new Error('翻译连接没有返回数据流');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let result: TranslationReply | undefined;
  const active = () => { if (signal?.aborted) throw new DOMException('已取消', 'AbortError'); };
  const line = (text: string) => {
    if (!text.trim()) return;
    active();
    const event = JSON.parse(text) as TranslationStreamEvent;
    if (event.type === 'item' && isTranslatedItem(event.item)) observePartial(onPartial, event.item);
    else if (event.type === 'done' && isTranslationReply(event.data)) result = event.data;
    else if (event.type === 'error') throw new Error(event.error || '流式翻译失败');
    else if (event.type !== 'started') throw new Error('翻译数据流格式无效');
  };
  const abort = () => { void reader.cancel().catch(() => undefined); };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    while (!result) {
      active();
      const chunk = await reader.read();
      active();
      buffer += decoder.decode(chunk.value, { stream: !chunk.done });
      if (buffer.length > 1024 * 1024) throw new Error('翻译数据流超过安全大小');
      let boundary: number;
      while (!result && (boundary = buffer.indexOf('\n')) >= 0) {
        const next = buffer.slice(0, boundary); buffer = buffer.slice(boundary + 1); line(next);
      }
      if (chunk.done) { if (!result && buffer.trim()) line(buffer); break; }
    }
    active();
    if (!result) throw new Error('翻译连接提前结束，尚未收到完整译文');
    return result;
  } finally {
    signal?.removeEventListener('abort', abort);
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
