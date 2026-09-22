import type { ExtensionBrowserApi, ExtensionPort } from '../../shared/extensionRuntime';

/** A live native-messaging connection keeps a Chromium extension worker alive during admitted work. */
function openNativeWorkerConnection(api: ExtensionBrowserApi): () => void {
  let released = false;
  let port: ExtensionPort | null = null;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const connect = (): void => {
    if (released || port) return;
    try {
      if (!api.runtime?.connectNative) throw new Error('当前扩展不支持 Native Messaging 持续连接');
      const current = api.runtime.connectNative('local.codex.inline_translator');
      port = current;
      current.onDisconnect.addListener(() => {
        void api.runtime?.lastError;
        if (port === current) port = null;
        if (!released) retry = setTimeout(connect, 1000);
      });
      current.postMessage({ protocolVersion: 1, type: 'connect' });
    } catch {
      const failedPort = port;
      port = null;
      try { failedPort?.disconnect(); } catch { /* Already disconnected. */ }
      if (!released) retry = setTimeout(connect, 1000);
    }
  };
  connect();
  return () => {
    released = true;
    clearTimeout(retry);
    const current = port;
    port = null;
    current?.disconnect();
  };
}


const sharedConnections = new WeakMap<ExtensionBrowserApi, { references: number; close(): void }>();

/** All pool members and cache probes share one native process per extension context. */
export function holdNativeWorkerConnection(api: ExtensionBrowserApi): () => void {
  let shared = sharedConnections.get(api);
  if (!shared) {
    shared = { references: 0, close: openNativeWorkerConnection(api) };
    sharedConnections.set(api, shared);
  }
  shared.references += 1;
  const connection = shared;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    connection.references -= 1;
    if (connection.references === 0) {
      sharedConnections.delete(api);
      connection.close();
    }
  };
}
