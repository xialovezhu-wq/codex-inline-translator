/* global chrome */
const message = document.getElementById('message');
const toggle = document.getElementById('enabled');
let enabled = false;
let revision = 0;
let pageUrl = '';
let exclusions = [];
let changingExclusion = false;
function send(path, body) {
  return new Promise((resolve, reject) => chrome.runtime.sendMessage({ action: 'CODEX_LOCAL', args: { path, body } }, r => {
    const error = chrome.runtime.lastError;
    if (error || !r?.ok) reject(new Error(error?.message || r?.error || '连接失败'));
    else resolve(r.data);
  }));
}
function render(state) {
  if (Number.isFinite(state.revision) && state.revision < revision) return;
  revision = state.revision ?? revision;
  enabled = (state.globalEnabled ?? state.enabled) === true;
  exclusions = state.excludedPages || [];
  let parsed;
  try { parsed = new URL(pageUrl); parsed.hash = ''; } catch (_) {}
  const valid = parsed && ['http:', 'https:'].includes(parsed.protocol);
  let excluded = false;
  for (const scope of ['page', 'site']) {
    const url = valid ? (scope === 'site' ? parsed.origin : parsed.href) : '';
    const matched = exclusions.some(rule => rule.scope === scope && rule.url === url);
    excluded ||= matched;
    const button = document.getElementById('exclude-' + scope);
    const label = scope === 'page' ? '此网页' : '此网站';
    button.textContent = matched ? `恢复${label}自动翻译` : `不自动翻译${label}`;
    button.dataset.action = matched ? 'remove' : 'add';
    button.disabled = !valid || changingExclusion;
  }
  document.getElementById('page-state').textContent = !valid ? '请选择普通网页设置排除' : excluded ? '当前网页已排除，保留原文' : enabled ? '当前网页自动翻译已开启' : '当前网页未排除，总开关已关闭';
  toggle.textContent = enabled ? 'ON · 自动翻译已开启' : 'OFF · 自动翻译已关闭';
  toggle.setAttribute('aria-checked', String(enabled));
  toggle.dataset.enabled = String(enabled);
  toggle.disabled = false;
  const s = state.settings || {};
  document.getElementById('state').textContent = [s.model, s.effort, s.serviceTier === 'fast' ? 'Fast' : s.model?.includes('spark') ? 'Spark 原生速度' : 'Standard'].filter(Boolean).join(' · ');
}
async function perform(fn) {
  try { await fn(); }
  catch (e) { message.textContent = e.message; }
}
toggle.onclick = () => perform(async () => {
  toggle.disabled = true;
  try {
    render(await send('enabled', { enabled: !enabled }));
    message.textContent = enabled ? '当前可见标签页将自动替换为简体中文，新出现的文字也会继续翻译。' : '已停止自动翻译及待处理请求。';
  } finally { toggle.disabled = false; }
});
document.getElementById('restore').onclick = () => perform(async () => {
  render(await send('enabled', { enabled: false }));
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab?.id) await chrome.tabs.sendMessage(tab.id, { action: 'CODEX_RESTORE' });
  message.textContent = '自动翻译已关闭，当前页已恢复原文。';
});
document.getElementById('listen').onclick = () => perform(async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) throw new Error('请先选择视频标签页。');
  const result = await chrome.runtime.sendMessage({ action: 'CODEX_SPEECH', args: { tabId: tab.id } });
  if (!result?.ok) throw new Error(result?.error || '听译启动失败');
  document.getElementById('listen').textContent = result.active ? '停止本地听译' : '本地听译当前标签页';
  message.textContent = result.active ? '本地听译已开启。' : '本地听译已停止。';
});
document.getElementById('settings').onclick = () => perform(() => send('open-settings'));
async function refreshState() {
  const [tab] = await chrome.tabs.query({active:true,currentWindow:true});
  pageUrl = tab?.url || '';
  render(await send('state'));
}
for (const scope of ['page', 'site']) {
  document.getElementById('exclude-' + scope).onclick = () => perform(async () => {
    const action = document.getElementById('exclude-' + scope).dataset.action;
    changingExclusion = true;
    document.getElementById('exclude-page').disabled = true;
    document.getElementById('exclude-site').disabled = true;
    try {
      await send('exclusions', {action, scope});
      message.textContent = action === 'add' ? '已保存排除，自动翻译将停止并恢复原文。' : '已移除此排除；其他排除规则和总开关仍然生效。';
    } finally { changingExclusion = false; await refreshState(); }
  });
}
perform(refreshState);
setInterval(() => perform(refreshState), 1500);
