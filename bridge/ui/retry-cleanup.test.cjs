const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
// Reuse the installed web-extension test DOM; no browser, network, or user queue is accessed.
const root = path.resolve(__dirname, '../..');
const pnpm = path.join(root, 'extensions/web/node_modules/.pnpm');
const jsdomPackage = fs.readdirSync(pnpm).find(name => name.startsWith('jsdom@'));
const { JSDOM } = require(path.join(pnpm, jsdomPackage, 'node_modules/jsdom'));
const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
const source = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
const settle = async () => { for (let index = 0; index < 20; index++) await Promise.resolve(); };
const savedSettings = { model: 'gpt-5.3-codex-spark', effort: 'xhigh', serviceTier: 'default', readingDirection: 'auto' };
const initialQueue = { enabled: true, available: true, counts: { queued: 4, running: 2, completed: 8, failed: 3 }, jobs: [] };
async function harness() {
  const dom = new JSDOM(html, { url: 'http://127.0.0.1:43187/', runScripts: 'outside-only' });
  const { window } = dom;
  Object.defineProperty(window.document, 'hidden', { value: false });
  const intervals = [];
  window.setInterval = callback => { intervals.push(callback); return intervals.length; };
  let clearResponse = async () => ({ cleared: 0, pending: 0, running: 0, failed: 0, snapshot: initialQueue });
  let queueResponse = async () => initialQueue;
  let confirms = 0;
  window.confirm = () => { confirms++; throw new Error('No confirmation should be requested'); };
  const calls = [];
  window.fetch = async (url, options) => {
    calls.push({ url, options });
    let data = {};
    if (url === '/v1/status') data = { authenticated: true, version: 'test', settings: savedSettings, completed: 8, cacheHits: 0, queue: 0 };
    else if (url === '/v1/models') data = { models: [
      { model: 'gpt-5.3-codex-spark', displayName: 'Spark', supportedReasoningEfforts: [{ reasoningEffort: 'xhigh' }], serviceTiers: [] },
      { model: 'gpt-5.6-luna', displayName: 'Luna', supportedReasoningEfforts: [{ reasoningEffort: 'high' }, { reasoningEffort: 'xhigh' }], serviceTiers: [{ id: 'fast' }] },
    ] };
    else if (url === '/v1/state') data = { enabled: true };
    else if (url === '/v1/image-jobs/status') data = await queueResponse();
    else if (['/v1/image-jobs/clear-retries', '/v1/image-jobs/clear-queue'].includes(url)) data = await clearResponse();
    else if (url === '/v1/image-cache/stats') data = { available: true, entries: 8, bytes: 1024, maxBytes: null };
    return { ok: true, json: async () => data };
  };
  const app = await window.eval(`(async () => {${source}\nreturn { clearRetryTasks, clearQueueTasks, refreshImageJobs, refresh };})()`);
  await settle();
  return { dom, window, app, calls, intervals, confirms: () => confirms, setClear: value => { clearResponse = value; }, setQueue: value => { queueResponse = value; } };
}
function choose(window, id, value) {
  const element = window.document.getElementById(id);
  element.value = value; element.dispatchEvent(new window.Event('change', { bubbles: true }));
}

test('clear whole queue has its own endpoint, excludes duplicate actions, and preserves settings and completed count', async () => {
  const h = await harness();
  try {
    const $ = id => h.window.document.getElementById(id);
    assert.match($('queue-cleanup-scope').textContent, /所有待处理、处理中及失败任务/);
    choose(h.window,'model','gpt-5.6-luna');choose(h.window,'effort','high');
    const model=$('model');let finish;
    h.setClear(()=>new Promise(resolve=>{finish=resolve;}));
    const pending=h.app.clearQueueTasks();
    assert.equal($('clear-queue-image-jobs').disabled,true);
    await h.app.clearRetryTasks();await h.app.clearQueueTasks();
    finish({cleared:9,pending:4,running:2,failed:3,snapshot:{...initialQueue,counts:{queued:0,running:0,failed:0,completed:8}}});
    await pending;
    assert.equal(h.calls.filter(c=>c.url==='/v1/image-jobs/clear-queue').length,1);
    assert.equal(h.calls.filter(c=>c.url==='/v1/image-jobs/clear-retries').length,0);
    assert.equal($('jobs-queued').textContent,'0');assert.equal($('jobs-running').textContent,'0');assert.equal($('jobs-failed').textContent,'0');
    assert.equal($('jobs-completed').textContent,'8');assert.equal($('model'),model);assert.equal(model.value,'gpt-5.6-luna');assert.equal($('effort').value,'high');
    assert.match($('image-jobs-action').textContent,/清除 9 个任务/);assert.equal($('clear-queue-image-jobs').disabled,false);
    assert.equal(h.calls.some(c=>c.url.includes('cache/clear')),false);assert.equal(h.confirms(),0);
  } finally { h.dom.window.close(); }
});

test('explicit cleanup disables duplicate actions, reports exact counts, and preserves dirty controls', async () => {
  const h = await harness();
  try {
    const $ = id => h.window.document.getElementById(id);
    assert.equal(h.calls.filter(call => call.url === '/v1/image-jobs/clear-retries').length, 0);
    assert.match($('retry-cleanup-scope').textContent, /保留已完成的 T9 译图和正常首次待处理任务/);
    choose(h.window, 'model', 'gpt-5.6-luna'); choose(h.window, 'effort', 'high'); choose(h.window, 'tier', 'fast');
    const controls = ['model', 'effort', 'tier'].map($);
    let finish;
    h.setClear(() => new Promise(resolve => { finish = resolve; }));
    const pending = h.app.clearRetryTasks();
    assert.equal($('clear-retry-image-jobs').disabled, true);
    assert.equal($('retry-image-jobs').disabled, true);
    await h.app.clearRetryTasks();
    h.intervals.forEach(callback => callback()); await settle();
    finish({ cleared: 6, pending: 2, running: 1, failed: 3, snapshot: { ...initialQueue, counts: { queued: 2, running: 1, completed: 8, failed: 0 } } });
    await pending;
    assert.equal($('image-jobs-action').textContent, '已清除 6 个失败/重试任务，其中停止 1 个运行中重试。');
    assert.equal($('clear-retry-image-jobs').disabled, false);
    assert.equal($('retry-image-jobs').disabled, false);
    assert.equal($('jobs-completed').textContent, '8');
    assert.equal($('jobs-queued').textContent, '2');
    assert.deepEqual(controls.map(control => control.value), ['gpt-5.6-luna', 'high', 'fast']);
    controls.forEach(control => assert.equal($(control.id), control));
    assert.equal($('save-status').textContent, '有未保存的修改');
    const clearCalls = h.calls.filter(call => call.url === '/v1/image-jobs/clear-retries');
    assert.equal(clearCalls.length, 1); assert.equal(clearCalls[0].options.method, 'POST'); assert.equal(clearCalls[0].options.body, '{}');
    assert.equal(h.calls.some(call => ['/v1/image-cache/clear', '/v1/cache/clear', '/v1/cancel', '/v1/settings'].includes(call.url)), false);
    assert.equal(h.confirms(), 0);
  } finally { h.dom.window.close(); }
});

test('a late pre-cleanup status reply cannot overwrite the cleanup snapshot', async () => {
  const h = await harness();
  try {
    let finishOld;
    h.setQueue(() => new Promise(resolve => { finishOld = resolve; }));
    const old = h.app.refreshImageJobs();
    h.setClear(async () => ({ cleared: 3, pending: 0, running: 0, failed: 3, snapshot: { ...initialQueue, counts: { ...initialQueue.counts, failed: 0 } } }));
    await h.app.clearRetryTasks();
    finishOld(initialQueue); await old;
    assert.equal(h.window.document.getElementById('jobs-failed').textContent, '0');
  } finally { h.dom.window.close(); }
});

test('failure re-enables cleanup and displays an uncertain result rather than fake cleared counts', async () => {
  const h = await harness();
  try {
    h.setClear(async () => { throw new Error('mock transport unavailable'); });
    await h.app.clearRetryTasks();
    assert.equal(h.window.document.getElementById('clear-retry-image-jobs').disabled, false);
    assert.match(h.window.document.getElementById('image-jobs-action').textContent, /未能确认清理结果：mock transport unavailable/);
    assert.equal(h.confirms(), 0);
  } finally { h.dom.window.close(); }
});

test('settings request a queue summary and still render a full reply from an older bridge', async () => {
  const h = await harness();
  try {
    const text = id => h.window.document.getElementById(id).textContent;
    h.setQueue(async () => ({ ...initialQueue, jobs: [
      { id: 'old-1', state: 'failed', error: 'bad image' },
      { id: 'old-2', state: 'running', stage: '识别中' },
    ] }));
    await h.app.refreshImageJobs();
    const poll = h.calls.filter(call => call.url === '/v1/image-jobs/status').at(-1);
    assert.equal(poll.options.method, 'POST');
    assert.deepEqual(JSON.parse(poll.options.body), { summary: true });
    assert.equal(text('image-jobs-current'), '识别中');
    h.setQueue(async () => ({ ...initialQueue, available: false, counts: { ...initialQueue.counts, running: 0 }, jobs: [{ state: 'failed', error: 'bad image' }] }));
    await h.app.refreshImageJobs();
    assert.equal(text('jobs-running'), '0');
    assert.equal(text('image-jobs-state'), '等待 T9');
    assert.equal(text('image-jobs-current'), '最近失败：bad image');
  } finally { h.dom.window.close(); }
});
