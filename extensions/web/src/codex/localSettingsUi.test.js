const fs = require('fs');
const path = require('path');
const html = fs.readFileSync(path.resolve(__dirname, '../../../../bridge/ui/index.html'), 'utf8');
const source = fs.readFileSync(path.resolve(__dirname, '../../../../bridge/ui/app.js'), 'utf8');
const AsyncFunction = new Function('return Object.getPrototypeOf(async function () {}).constructor')();
const settle = async () => { for (let index = 0; index < 20; index++) await Promise.resolve(); };
const settings = { model: 'gpt-5.3-codex-spark', effort: 'xhigh', serviceTier: 'default', readingDirection: 'auto' };
const catalog = [
  { model: 'gpt-5.3-codex-spark', displayName: 'Codex Spark', supportedReasoningEfforts: [{ reasoningEffort: 'xhigh' }], serviceTiers: [] },
  { model: 'gpt-5.6-luna', displayName: 'Luna', supportedReasoningEfforts: ['low', 'high', 'xhigh'].map(reasoningEffort => ({ reasoningEffort })), serviceTiers: [{ id: 'fast' }] },
];
let callbacks, api, status, modelsReply, saveReply;
function change(id, value) {
  const element = document.getElementById(id);
  element.value = value;
  element.dispatchEvent(new Event('change', { bubbles: true }));
}
async function boot() {
  const run = new AsyncFunction(source + '\nreturn { refresh, saveSettings };');
  const controls = await run();
  await settle();
  return controls;
}
beforeEach(() => {
  document.open(); document.write(html); document.close();
  Object.defineProperty(document, 'hidden', { configurable: true, value: false });
  sessionStorage.clear();
  callbacks = [];
  jest.spyOn(global, 'setInterval').mockImplementation((callback, delay) => { callbacks.push({ callback, delay }); return callbacks.length; });
  status = { authenticated: true, settings: { ...settings }, version: 'test', completed: 1, cacheHits: 2, activeCount: 0, pending: 0, concurrency: 3 };
  modelsReply = async () => ({ models: catalog });
  saveReply = async () => ({ settings });
  api = jest.fn(async (url, options) => {
    const route = url.replace('/v1/', '');
    let value;
    if (route === 'status') value = status;
    else if (route === 'models') value = await modelsReply();
    else if (route === 'settings') value = await saveReply(options);
    else if (route === 'state') value = { enabled: true };
    else if (route === 'image-jobs/status') value = { enabled: true, available: true, counts: { queued: 0, running: 0, completed: 1, failed: 0 }, jobs: [] };
    else if (route === 'image-cache/stats') value = { available: true, entries: 1, bytes: 100, maxBytes: null };
    else value = {};
    return { ok: true, json: async () => value };
  });
  global.fetch = api;
});
afterEach(() => { jest.restoreAllMocks(); delete global.fetch; document.documentElement.removeAttribute('data-codex-translator-ui'); document.documentElement.removeAttribute('translate'); document.documentElement.className = ''; });

test('settings markup is protected from both extension and browser translation', () => {
  expect(document.documentElement.getAttribute('data-codex-translator-ui')).toBe('settings');
  expect(document.body.matches('.notranslate[translate="no"]')).toBe(true);
  expect(document.querySelector('meta[name="google"]').content).toBe('notranslate');
});

test('periodic status refresh preserves unsaved choices and the same edit controls', async () => {
  const form = document.getElementById('settings');
  const fields = [...form.querySelectorAll('input, select')];
  // A detached control still reports its last value.
  const detached = () => fields.filter(field => !field.isConnected || field.form !== form);
  const controls = await boot();
  expect(detached()).toEqual([]);
  const nodes = ['model', 'effort', 'tier'].map(id => document.getElementById(id));
  change('model', 'gpt-5.6-luna'); change('effort', 'high'); change('tier', 'fast');
  const direction = document.querySelector('[name="readingDirection"]');
  direction.value = 'rtl'; direction.dispatchEvent(new Event('input', { bubbles: true }));
  const replacements = nodes.map(node => jest.spyOn(node, 'replaceChildren'));
  status.completed = 42;
  for (let round = 0; round < 3; round++) { callbacks.forEach(({ callback }) => callback()); await settle(); }
  await controls.refresh();
  expect(nodes.map(node => node.value)).toEqual(['gpt-5.6-luna', 'high', 'fast']);
  expect(direction.value).toBe('rtl');
  expect(detached()).toEqual([]);
  expect(document.getElementById('completed').textContent).toBe('42');
  nodes.forEach(node => expect(document.getElementById(node.id)).toBe(node));
  replacements.forEach(spy => expect(spy).not.toHaveBeenCalled());
  expect(document.getElementById('save-status').textContent).toBe('有未保存的修改');
  expect(api.mock.calls.filter(([url]) => url === '/v1/models')).toHaveLength(1);
});

test('overlapping initial refreshes hydrate once and preserve edits made while model discovery is pending', async () => {
  let finishModels;
  const catalogReady = new Promise(resolve => { finishModels = resolve; });
  modelsReply = () => catalogReady;
  const controls = await boot();
  change('model', 'gpt-5.6-luna');
  const direction = document.querySelector('[name="readingDirection"]');
  direction.value = 'ltr'; direction.dispatchEvent(new Event('change', { bubbles: true }));
  const pending = controls.refresh();
  callbacks.filter(item => item.delay === 10000).forEach(item => item.callback());
  finishModels({ models: catalog }); await pending; await settle();
  expect(document.getElementById('model').value).toBe('gpt-5.6-luna');
  expect(direction.value).toBe('ltr');
  expect(api.mock.calls.filter(([url]) => url === '/v1/models')).toHaveLength(1);
});

test('a save response does not clear edits made after submission or rewrite their controls', async () => {
  const controls = await boot();
  change('model', 'gpt-5.6-luna'); change('effort', 'high');
  let finishSave;
  saveReply = () => new Promise(resolve => { finishSave = resolve; });
  const saving = controls.saveSettings({ preventDefault() {} });
  change('effort', 'xhigh');
  finishSave({ settings: { ...settings, model: 'gpt-5.6-luna', effort: 'high' } });
  await saving;
  expect(document.getElementById('effort').value).toBe('xhigh');
  expect(document.getElementById('save-status').textContent).toContain('当前修改尚未保存');
  const submitted = api.mock.calls.find(([url]) => url === '/v1/settings');
  expect(JSON.parse(submitted[1].body).effort).toBe('high');
});

test('exclusion section anchor preserves the session token on page refresh', async () => {
  const token = 'a'.repeat(64);
  sessionStorage.setItem('translator-token', token);
  history.replaceState(null, '', '#page-exclusions');
  try {
    await boot();
    expect(sessionStorage.getItem('translator-token')).toBe(token);
    expect(location.hash).toBe('#page-exclusions');
    expect(api.mock.calls.every(([, options]) => options.headers.Authorization === 'Bearer ' + token)).toBe(true);
  } finally { history.replaceState(null, '', location.pathname); }
});
