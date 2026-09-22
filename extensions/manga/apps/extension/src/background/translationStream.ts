import type { ExtensionBrowserApi, ExtensionPort } from '../shared/extensionRuntime';
import { CODEX_TRANSLATION_STREAM_PORT, type TranslatedItem, type TranslationReply } from '../shared/translationStreamProtocol';

type Translate = (body: unknown, signal: AbortSignal, onPartial: (item: TranslatedItem) => void) => Promise<TranslationReply>;

export function registerTranslationStream(api: ExtensionBrowserApi, translate: Translate): void {
  api.runtime?.onConnect?.addListener(port => { if (port.name === CODEX_TRANSLATION_STREAM_PORT) handleTranslationStreamPort(port, translate); });
}

export function handleTranslationStreamPort(port: ExtensionPort, translate: Translate): void {
  let controller: AbortController | null = null;
  let started = false;
  let closed = false;
  const send = (value: unknown) => {
    if (closed) return;
    try { port.postMessage(value); } catch { close(); }
  };
  const close = () => {
    if (closed) return;
    closed = true;
    controller?.abort();
    port.onMessage.removeListener?.(onMessage);
    port.onDisconnect.removeListener?.(close);
  };
  const onMessage = (value: unknown) => {
    if (closed || !value || typeof value !== 'object') return;
    const message = value as Record<string, unknown>;
    if (message.type === 'cancel') { close(); return; }
    if (message.type !== 'start' || started) return;
    started = true;
    const body = message.body;
    if (!body || typeof body !== 'object' || !Array.isArray((body as { items?: unknown }).items)) { send({ type: 'error', error: '翻译请求格式无效' }); close(); return; }
    controller = new AbortController();
    const active = controller;
    void translate(body, active.signal, item => { if (!active.signal.aborted) send({ type: 'item', item }); })
      .then(data => { if (!active.signal.aborted) send({ type: 'done', data }); })
      .catch(error => { if (!closed) send({ type: 'error', error: error instanceof Error ? error.message : String(error) }); })
      .finally(close);
  };
  port.onMessage.addListener(onMessage);
  port.onDisconnect.addListener(close);
}
