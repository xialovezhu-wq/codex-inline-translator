const fs = require('fs');
const path = require('path');
const vm = require('vm');
const manifest = require('../../public/manifest.json');
const popupFile = path.resolve(__dirname, '../../public', manifest.action.default_popup);
const popup = new DOMParser().parseFromString(fs.readFileSync(popupFile, 'utf8'), 'text/html');
const asset = file => fs.readFileSync(path.join(path.dirname(popupFile), file), 'utf8');
const scripts = [...popup.querySelectorAll('script[src]')].map(tag => asset(tag.getAttribute('src')));
const settle = () => new Promise(resolve => setTimeout(resolve, 0));

beforeAll(() => {
  for (const link of popup.querySelectorAll('link[rel="stylesheet"]')) {
    const style = document.createElement('style');
    style.textContent = asset(link.getAttribute('href'));
    document.head.append(style);
  }
});

async function openPopup(chrome) {
  document.body.innerHTML = popup.body.innerHTML;
  const context = vm.createContext({ chrome, document, URL, setInterval: jest.fn() });
  for (const source of scripts) vm.runInContext(source, context);
  await settle();
}

test('popup toggles exact page rules while total switch reflects global enabled', async () => {
  let rules = [{scope:'site',url:'https://example.org'}];
  const requests = [];
  await openPopup({
    tabs: {query: async () => [{id:7,url:'https://example.org/a?q=1#hash'}]},
    runtime: {sendMessage: (message, callback) => {
      const {path, body} = message.args;
      requests.push({path,body});
      if (path === 'exclusions') rules = [...rules,{scope:body.scope,url:'https://example.org/a?q=1'}];
      callback({ok:true,data:{enabled:false,globalEnabled:true,excludedPages:rules}});
    }},
  });
  expect(document.getElementById('enabled').getAttribute('aria-checked')).toBe('true');
  expect(document.getElementById('exclude-site').textContent).toBe('恢复此网站自动翻译');
  expect(document.getElementById('exclude-page').disabled).toBe(false);
  document.getElementById('exclude-page').click();
  await settle();
  expect(requests).toContainEqual({path:'exclusions',body:{action:'add',scope:'page'}});
  expect(document.getElementById('exclude-page').textContent).toBe('恢复此网页自动翻译');
  expect(document.getElementById('page-state').textContent).toContain('已排除');
});

test('listening stays reachable after a denial and targets the current tab on retry', async () => {
  const query = jest.fn().mockResolvedValue([{ id: 7, url: 'https://example.org/' }]);
  const speech = jest.fn()
    .mockResolvedValueOnce({ ok: false, error: '当前网页已排除' })
    .mockResolvedValueOnce({ ok: true, active: true })
    .mockResolvedValueOnce({ ok: true, active: false });
  await openPopup({
    tabs: { query },
    runtime: { sendMessage(message, callback) {
      if (message.action === 'CODEX_LOCAL') return callback({ ok: true, data: { enabled: true } });
      return speech(message);
    } },
  });
  const listen = async tabId => {
    query.mockResolvedValue([{ id: tabId, url: 'https://video.example.org/' }]);
    const button = [...document.querySelectorAll('button')].find(b =>
      (b.getAttribute('aria-label') || b.textContent).includes('听译'));
    expect(button).toBeDefined();
    expect(button.closest('[hidden], [inert], [aria-hidden="true"]')).toBeNull();
    for (let node = button; node; node = node.parentElement) {
      const style = getComputedStyle(node);
      expect(style.display).not.toBe('none');
      expect(style.visibility).not.toBe('hidden');
      expect(style.opacity).not.toBe('0');
      expect(style.pointerEvents).not.toBe('none');
    }
    button.focus();
    expect(document.activeElement).toBe(button);
    button.click();
    await settle();
    expect(query).toHaveBeenLastCalledWith(expect.objectContaining({ active: true, currentWindow: true }));
    expect(speech).toHaveBeenCalledTimes(1);
    expect(speech).toHaveBeenCalledWith(expect.objectContaining({
      action: 'CODEX_SPEECH', args: expect.objectContaining({ tabId }),
    }));
    speech.mockClear();
    return document.querySelector('[role="status"]').textContent;
  };
  expect(speech).not.toHaveBeenCalled();
  expect(await listen(12)).toContain('当前网页已排除');
  expect(await listen(35)).toContain('已开启');
  expect(await listen(35)).toContain('已停止');
});
