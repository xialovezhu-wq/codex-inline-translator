// Runtime objects can disappear when an extension is reloaded while a page stays open.
export function getExtensionRuntime() {
  try { return globalThis.chrome?.runtime || globalThis.browser?.runtime; }
  catch (error) { if (isInvalidExtensionContext(error)) return undefined; throw error; }
}
export function extensionContextError() {
  const error = new Error("扩展连接已失效，请刷新此网页以重新连接 Codex 翻译。");
  error.code = "EXTENSION_CONTEXT_UNAVAILABLE";
  return error;
}
export function isInvalidExtensionContext(error) {
  return error?.code === "EXTENSION_CONTEXT_UNAVAILABLE" || /Extension context invalidated/i.test(error?.message || "");
}
export function isExpectedTabDisconnect(error) {
  return /No tab with id[: ]|Invalid tab ID|No frame with id|Frame with ID .* (removed|not found)|Receiving end does not exist|Could not establish connection|The message port closed before a response was received/i.test(error?.message || "");
}

// MV3 chrome.action is not promisified by webextension-polyfill 0.10.
// Always consume lastError inside the native callback, including a closed-tab race.
export function chromeCallback(owner, method, ...args) {
  const runtime = getExtensionRuntime();
  return new Promise((resolve, reject) => {
    if (!runtime || typeof owner?.[method] !== "function") { reject(extensionContextError()); return; }
    try {
      owner[method](...args, result => {
        try {
          const error = runtime.lastError;
          if (error) reject(new Error(error.message)); else resolve(result);
        } catch (error) { reject(error); }
      });
    } catch (error) { reject(error); }
  });
}
export async function ignoreMissingTab(operation) {
  try { return await operation(); }
  catch (error) { if (!isExpectedTabDisconnect(error)) throw error; }
}
