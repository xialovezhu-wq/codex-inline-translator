const hashToken = location.hash.slice(1);
const token = (/^[a-f0-9]{64}$/i.test(hashToken) ? hashToken : '') || sessionStorage.getItem('translator-token') || '';
if (token) { sessionStorage.setItem('translator-token', token); if (/^[a-f0-9]{64}$/i.test(hashToken)) history.replaceState(null, '', location.pathname); }
const $ = id => document.getElementById(id);
const setText = (id, value) => { const element = $(id); const text = String(value ?? ''); if (element.textContent !== text) element.textContent = text; };
let models = [];
let initialized = false;
let refreshInFlight = null;
let saving = false;
let editRevision = 0;
const dirtyFields = new Set();
const form = $('settings');

async function request(path, body) {
  const response = await fetch('/v1/' + path, { method: body === undefined ? 'GET' : 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || '连接失败');
  return data;
}
function selectSupported(element, requested, fallback) {
  const choices = [...element.options].map(option => option.value);
  element.value = choices.includes(requested) ? requested : choices.includes(fallback) ? fallback : choices[0] || '';
}
function fillSpeed(value) {
  const model = models.find(item => item.model === $('model').value);
  const fast = model?.serviceTiers?.some(tier => tier.id === 'priority' || tier.id === 'fast');
  $('tier').replaceChildren(new Option(model?.model.includes('spark') ? 'Spark 原生速度' : 'Standard', 'default'), ...(fast ? [new Option('Fast', 'fast')] : []));
  selectSupported($('tier'), value, fast ? 'fast' : 'default');
}
function fillEfforts(value) {
  const model = models.find(item => item.model === $('model').value);
  $('effort').replaceChildren(...(model?.supportedReasoningEfforts || [{ reasoningEffort: 'low' }]).map(item => new Option(({ low: '低（low）', medium: '中（medium）', high: '高（high）', xhigh: '极高（xhigh）', max: '最高（max）', ultra: 'Ultra' })[item.reasoningEffort] || item.reasoningEffort, item.reasoningEffort)));
  selectSupported($('effort'), value, model?.model.includes('spark') ? 'xhigh' : 'low');
}
async function initializeSettings(settings) {
  models = (await request('models')).models;
  // Capture at response time: edits made while model discovery was pending remain authoritative.
  const draft = Object.fromEntries(new FormData(form));
  const model = dirtyFields.has('model') ? draft.model : settings.model;
  const modelOptions = models.map(item => new Option(item.displayName, item.model));
  if (model && !models.some(item => item.model === model)) modelOptions.push(new Option(model, model));
  $('model').replaceChildren(...modelOptions);
  selectSupported($('model'), model, models[0]?.model);
  fillEfforts(dirtyFields.has('effort') ? draft.effort : settings.effort);
  fillSpeed(dirtyFields.has('serviceTier') ? draft.serviceTier : settings.serviceTier);
  for (const [name, value] of Object.entries(settings)) {
    if (['model', 'effort', 'serviceTier'].includes(name) || dirtyFields.has(name)) continue;
    const element = form.elements.namedItem(name);
    if (element) element.value = value;
  }
  initialized = true;
}
function renderStatus(status) {
  setText('connection', status.authenticated ? 'Pro 订阅已连接' : '未连接订阅');
  $('connection').classList.toggle('ok', status.authenticated);
  setText('plan', status.authenticated ? status.plan || 'ChatGPT' : '未登录');
  setText('queue', status.activeCount === undefined ? status.queue : `${status.pending} / ${status.activeCount}（最多 ${status.concurrency} 个并发）`);
  setText('completed', status.completed);
  setText('cache', status.cacheHits);
  setText('runtime', status.version ? status.version + ' · ' + status.settings.model + ' / ' + status.settings.effort + ' / ' + (status.settings.serviceTier === 'fast' ? 'Fast' : status.settings.model.includes('spark') ? 'Spark 原生速度' : 'Standard') : '');
  setText('error', status.error || status.lastError || '');
  const limits = status.limits;
  const buckets = limits?.primary ? [limits] : Object.values(limits || {});
  setText('quota', buckets.flatMap(bucket => [bucket.primary, bucket.secondary].filter(Boolean).map(window => `${bucket.limitName || bucket.limitId || 'Codex'} · ${Math.round(window.windowDurationMins / 60 * 10) / 10} 小时：已用 ${window.usedPercent}%`)).join(' · '));
}
function refresh() {
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = (async () => {
    try {
      const status = await request('status');
      renderStatus(status);
      if (!initialized && status.authenticated) await initializeSettings(status.settings);
    } catch (error) { setText('connection', '连接失败'); setText('error', error.message); }
    finally { refreshInFlight = null; }
  })();
  return refreshInFlight;
}
function markDirty(event) {
  const name = event.target.name;
  if (!name) return;
  dirtyFields.add(name);
  editRevision += 1;
  setText('save-status', '有未保存的修改');
}
form.addEventListener('input', markDirty);
form.addEventListener('change', markDirty);
$('model').addEventListener('change', () => {
  fillEfforts();
  fillSpeed();
  dirtyFields.add('effort'); dirtyFields.add('serviceTier');
});
async function saveSettings(event) {
  event.preventDefault();
  if (saving) return;
  saving = true;
  const revision = editRevision;
  const submitted = Object.fromEntries(new FormData(form));
  try {
    await request('settings', submitted);
    if (revision === editRevision) { dirtyFields.clear(); setText('save-status', '已保存，下一批翻译生效'); }
    else setText('save-status', '已保存提交时的设置；当前修改尚未保存');
    await refresh();
  } catch (error) { setText('error', error.message); }
  finally { saving = false; }
}
form.addEventListener('submit', saveSettings);
$('refresh').addEventListener('click', refresh);
$('cancel').addEventListener('click', async () => { await request('cancel', {}); await refresh(); });
$('clear').addEventListener('click', async () => { await request('cache/clear', {}); await refresh(); });
void refresh();
setInterval(() => { if (!document.hidden) void refresh(); }, 10000);

try{const install=await request("installation");$("web-path").value=install.paths?.web||"";$("manga-path").value=install.paths?.manga||"";}catch{}
$("copy-web").onclick=()=>navigator.clipboard.writeText($("web-path").value);$("copy-manga").onclick=()=>navigator.clipboard.writeText($("manga-path").value);

let automaticEnabled=false;
function renderAutomatic(state){renderExclusions(state.excludedPages || []);automaticEnabled=state.enabled===true;setText('auto-toggle',automaticEnabled?'关闭自动翻译':'开启自动翻译');$('auto-toggle').setAttribute('aria-checked',String(automaticEnabled));setText('auto-status',automaticEnabled?'已开启 · 返回阅读页面即可自动翻译':'已关闭 · 不会自动处理新内容');}
async function refreshAutomatic(){try{renderAutomatic(await request('state'));}catch(e){setText('auto-status',e.message);}}
$('auto-toggle').onclick=async()=>{const button=$('auto-toggle');button.disabled=true;try{renderAutomatic(await request('enabled',{enabled:!automaticEnabled}));}catch(e){setText('error',e.message);}finally{button.disabled=false;}};
await refreshAutomatic();setInterval(()=>{if(!document.hidden)refreshAutomatic();},1000);

async function refreshImageCache(force=false){try{const cache=await request('image-cache/stats'+(force?'?refresh=true':''));setText('image-cache-status',cache.available?`T9 译图缓存：${cache.entries} 张 · ${Math.round(cache.bytes/1024/1024)} MB${cache.maxBytes===null?' · 不设容量上限，保留到主动清理':' / '+Math.round(cache.maxBytes/1024/1024)+' MB'}。只按需读取，不常驻内存。`:'T9 数据盘未连接：暂不读取或保存译图缓存。');}catch{}}
$('clear-images').onclick=async()=>{const button=$('clear-images');button.disabled=true;try{const result=await request('image-cache/clear',{});await refreshImageCache();setText('image-cache-action',result.cleared?'T9 译图缓存已清空，下次打开图片会重新翻译。':'T9 数据盘未连接，未清理任何缓存。');}catch(error){setText('image-cache-action',error.message);}finally{button.disabled=false;}};
$('refresh').addEventListener('click',()=>void refreshImageCache(true));
void refreshImageCache();setInterval(()=>{if(!document.hidden)refreshImageCache();},15000);

let imageJobsRevision = 0;
function renderImageJobs(state) {
  for (const name of ['queued', 'running', 'completed', 'failed']) setText('jobs-' + name, String(state.counts[name]));
  setText('image-jobs-state', !state.enabled ? '已暂停' : !state.available ? '等待 T9' : state.counts.running ? '后台处理中' : state.counts.queued ? '等待后台处理' : '队列空闲');
  const active = state.jobs.find(job => job.state === 'running');
  const failed = state.jobs.find(job => job.state === 'failed');
  setText('image-jobs-current', active ? active.stage : failed ? '最近失败：' + failed.error : '');
}
async function refreshImageJobs() {
  const revision = imageJobsRevision;
  try {
    const state = await request('image-jobs/status', { summary: true });
    if (revision === imageJobsRevision) renderImageJobs(state);
  } catch (error) {
    if (revision !== imageJobsRevision) return;
    setText('image-jobs-state', '连接失败'); setText('image-jobs-current', error.message);
  }
}
function disableImageJobActions(disabled) {
  $('retry-image-jobs').disabled = disabled;
  $('clear-retry-image-jobs').disabled = disabled;
  $('clear-queue-image-jobs').disabled = disabled;
}
async function clearRetryTasks() { return clearImageTasks(false); }
async function clearQueueTasks() { return clearImageTasks(true); }
async function clearImageTasks(all) {
  if ($(all ? 'clear-queue-image-jobs' : 'clear-retry-image-jobs').disabled) return;
  disableImageJobActions(true);
  imageJobsRevision += 1;
  setText('image-jobs-action', all ? '正在停止并清空全部队列…' : '正在停止并清理失败/重试任务…');
  try {
    const result = await request(all ? 'image-jobs/clear-queue' : 'image-jobs/clear-retries', {});
    imageJobsRevision += 1;
    if (result.snapshot) renderImageJobs(result.snapshot);
    else await refreshImageJobs();
    setText('image-jobs-action', all ? `已从当前队列清除 ${result.cleared} 个任务：待处理 ${result.pending} 个、处理中 ${result.running} 个、失败 ${result.failed} 个。已完成译图保留。` : `已清除 ${result.cleared} 个失败/重试任务，其中停止 ${result.running} 个运行中重试。`);
  } catch (error) { setText('image-jobs-action', '未能确认清理结果：' + error.message); }
  finally { disableImageJobActions(false); }
}
$('clear-retry-image-jobs').onclick = clearRetryTasks;
$('clear-queue-image-jobs').onclick = clearQueueTasks;
$('retry-image-jobs').onclick = async () => {
  if ($('retry-image-jobs').disabled) return;
  disableImageJobActions(true);
  imageJobsRevision += 1;
  try {
    await request('image-jobs/retry', {});
    imageJobsRevision += 1;
    setText('image-jobs-action', '失败图片已重新加入队列');
    await refreshImageJobs();
  } catch (error) { setText('image-jobs-action', error.message); }
  finally { disableImageJobActions(false); }
};
void refreshImageJobs(); setInterval(() => { if (!document.hidden) void refreshImageJobs(); }, 1000);

function renderExclusions(rules) {
  const list = $('exclusion-list');
  const key = JSON.stringify(rules);
  if (list.dataset.rules === key) return;
  list.dataset.rules = key;
  list.replaceChildren();
  if (!rules.length) { const item = document.createElement('li'); item.textContent = '暂无不翻译规则'; list.append(item); return; }
  for (const rule of rules) {
    const item = document.createElement('li');
    const label = document.createElement('span');
    label.textContent = (rule.scope === 'site' ? '整个网站 · ' : '单个网页 · ') + rule.url;
    const button = document.createElement('button');
    button.type = 'button'; button.className = 'quiet'; button.textContent = '恢复自动翻译';
    button.setAttribute('aria-label', '恢复自动翻译：' + rule.url);
    button.onclick = async () => {
      button.disabled = true;
      try { renderAutomatic(await request('exclusions', {action:'remove', ...rule})); setText('exclusion-status', '已移除该规则；若另有网站规则，仍会保持不翻译。'); }
      catch (error) { setText('exclusion-status', error.message); button.disabled = false; }
    };
    item.append(label, button); list.append(item);
  }
}
$('exclusion-form').addEventListener('submit', async event => {
  event.preventDefault();
  const button = $('add-exclusion'); if (button.disabled) return;
  const value = $('exclusion-url').value;
  button.disabled = true;
  try {
    renderAutomatic(await request('exclusions', {action:'add', scope:$('exclusion-scope').value, url:value}));
    if ($('exclusion-url').value === value) $('exclusion-url').value = '';
    setText('exclusion-status', '已保存：该范围内的网页不再自动翻译。');
  } catch (error) { setText('exclusion-status', error.message); }
  finally { button.disabled = false; }
});
