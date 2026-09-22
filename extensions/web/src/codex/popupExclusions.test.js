const fs = require('fs');
const path = require('path');
const html = fs.readFileSync(path.resolve(__dirname, '../../public/codex-popup.html'), 'utf8');
const source = fs.readFileSync(path.resolve(__dirname, '../../public/codex-popup.js'), 'utf8');
const settle = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
test('popup toggles exact page rules while total switch reflects global enabled', async () => {
  document.body.innerHTML = html;
  let rules = [{scope:'site',url:'https://example.org'}];
  const requests = [];
  global.chrome = {
    tabs: {query: async () => [{id:7,url:'https://example.org/a?q=1#hash'}]},
    runtime: {sendMessage: (message, callback) => {
      const {path, body} = message.args;
      requests.push({path,body});
      if (path === 'exclusions') rules = [...rules,{scope:body.scope,url:'https://example.org/a?q=1'}];
      callback({ok:true,data:{enabled:false,globalEnabled:true,excludedPages:rules}});
    }},
  };
  const interval = jest.spyOn(global,'setInterval').mockImplementation(() => 1);
  try {
    new Function('chrome',source)(global.chrome);
    await settle();
    expect(document.getElementById('enabled').getAttribute('aria-checked')).toBe('true');
    expect(document.getElementById('exclude-site').textContent).toBe('恢复此网站自动翻译');
    expect(document.getElementById('exclude-page').disabled).toBe(false);
    document.getElementById('exclude-page').click();
    await settle();
    expect(requests).toContainEqual({path:'exclusions',body:{action:'add',scope:'page'}});
    expect(document.getElementById('exclude-page').textContent).toBe('恢复此网页自动翻译');
    expect(document.getElementById('page-state').textContent).toContain('已排除');
  } finally {interval.mockRestore();delete global.chrome;}
});
