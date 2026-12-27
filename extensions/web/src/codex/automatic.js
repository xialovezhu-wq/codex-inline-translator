import { callCodex } from "./bridge";
import { getExtensionRuntime, isInvalidExtensionContext } from "./runtime";

// One cheap request per visible frame per second; no auth/model discovery here.
// Hidden tabs fail closed and refresh authoritative state before resuming.
export function startAutomaticTranslation({ manager, setSubtitleEnabled = () => {} }) {
  let timer;
  let stopped = false;
  let epoch = 0;
  let delay = 1000;
  let active = false;
  let inFlight;
  const messageEvent = getExtensionRuntime()?.onMessage;
  const visible = () => document.visibilityState !== "hidden";
  const apply = (enabled) => {
    const next = enabled === true && visible() && !stopped;
    if (next === active) return;
    active = next;
    manager.setAutomaticEnabled(next);
    setSubtitleEnabled(next);
  };
  const schedule = () => {
    clearTimeout(timer);
    if (!stopped && visible()) timer = setTimeout(poll, delay);
  };
  const poll = async () => {
    if (stopped || !visible()) return;
    const version = epoch;
    const controller = new AbortController();
    inFlight = controller;
    // A hung local daemon must not keep automatic translation enabled indefinitely.
    const timeout = setTimeout(() => controller.abort(), 3000);
    try {
      const state = await callCodex("state", undefined, controller.signal, { enabledOnly: true });
      if (version === epoch && !stopped) {
        delay = 1000;
        apply(state.enabled);
      }
    } catch (error) {
      if (isInvalidExtensionContext(error)) {
        stop();
        console.warn("[Codex] 扩展已重新加载，请刷新此网页以恢复自动翻译。");
        return;
      }
      if (version === epoch) {
        apply(false);
        delay = Math.min(delay * 2, 15000);
      }
    } finally {
      clearTimeout(timeout);
      if (inFlight === controller) inFlight = null;
      if (version === epoch) schedule();
    }
  };
  const refresh = () => {
    epoch += 1;
    clearTimeout(timer);
    inFlight?.abort();
    apply(false);
    if (visible() && !stopped) void poll();
  };
  const message = (event) => {
    if (event.action === "CODEX_STATE_REFRESH") { refresh(); return false; }
    if (event.action !== "CODEX_STATE") return false;
    epoch += 1;
    inFlight?.abort();
    delay = 1000;
    apply(event.state?.enabled);
    schedule();
    return false;
  };
  const stop = () => {
    stopped = true;
    epoch += 1;
    clearTimeout(timer);
    inFlight?.abort();
    apply(false);
    document.removeEventListener("visibilitychange", refresh);
    window.removeEventListener("pagehide", pagehide);
    window.removeEventListener("pageshow", pageshow);
    try { messageEvent?.removeListener?.(message); }
    catch (error) { if (!isInvalidExtensionContext(error)) console.error("[Codex] Listener cleanup failed", error); }
  };
  const pagehide = (event) => {
    if (!event.persisted) stop();
    else { epoch += 1; clearTimeout(timer); inFlight?.abort(); apply(false); }
  };
  const pageshow = (event) => { if (event.persisted) refresh(); };
  manager.setAutomaticEnabled(false);
  setSubtitleEnabled(false);
  if (!messageEvent?.addListener) {
    console.warn("[Codex] 当前脚本没有扩展消息连接；请刷新网页以加载隔离环境中的翻译脚本。");
    return stop;
  }
  try { messageEvent.addListener(message); }
  catch (error) {
    stop();
    if (!isInvalidExtensionContext(error)) throw error;
    console.warn("[Codex] 扩展已重新加载，请刷新此网页以恢复自动翻译。");
    return stop;
  }
  document.addEventListener("visibilitychange", refresh);
  window.addEventListener("pagehide", pagehide);
  window.addEventListener("pageshow", pageshow);
  void poll();
  return stop;
}
