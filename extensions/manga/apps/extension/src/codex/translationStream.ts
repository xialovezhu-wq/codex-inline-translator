import { getExtensionRuntime, type ExtensionPort } from '../shared/extensionRuntime';
import { CODEX_TRANSLATION_STREAM_PORT, isTranslatedItem, isTranslationReply, observePartial, type TranslatedItem, type TranslationReply } from '../shared/translationStreamProtocol';

export function createTranslationStreamClient(connect: () => ExtensionPort) {
  return (body: unknown, signal?: AbortSignal, onPartial?: (item: TranslatedItem) => void): Promise<TranslationReply> => new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new DOMException('已取消', 'AbortError')); return; }
    let port: ExtensionPort;
    try { port = connect(); } catch (error) { reject(error); return; }
    let settled = false;
    const finish = (error?: unknown, result?: TranslationReply) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      port.onMessage.removeListener?.(onMessage);
      port.onDisconnect.removeListener?.(onDisconnect);
      try { port.disconnect(); } catch { /* Already disconnected. */ }
      if (error) reject(error); else resolve(result!);
    };
    const abort = () => { try { port.postMessage({ type: 'cancel' }); } catch {} finish(new DOMException('已取消', 'AbortError')); };
    const onDisconnect = () => {
      try { void getExtensionRuntime()?.getLastErrorMessage(); } catch {}
      finish(new Error('流式翻译连接已断开，未将部分译文标记为完成'));
    };
    const onMessage = (value: unknown) => {
      if (settled || !value || typeof value !== 'object') return;
      const event = value as Record<string, unknown>;
      if (event.type === 'item' && isTranslatedItem(event.item)) observePartial(onPartial, event.item);
      else if (event.type === 'done' && isTranslationReply(event.data)) finish(undefined, event.data);
      else if (event.type === 'error') finish(new Error(String(event.error || '流式翻译失败')));
    };
    const timer = setTimeout(() => finish(new Error('流式翻译超时')), 210_000);
    signal?.addEventListener('abort', abort, { once: true });
    port.onMessage.addListener(onMessage);
    port.onDisconnect.addListener(onDisconnect);
    try { port.postMessage({ type: 'start', body }); } catch (error) { finish(error); }
  });
}

export const callCodexStream = createTranslationStreamClient(() => {
  const runtime = getExtensionRuntime();
  if (!runtime?.connect) throw new Error('扩展连接已失效，请刷新页面。');
  return runtime.connect(CODEX_TRANSLATION_STREAM_PORT);
});
