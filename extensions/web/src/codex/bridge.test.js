const { callCodex } = require('./bridge');
beforeEach(() => { global.crypto = { randomUUID: () => 'request-id' }; });
afterEach(() => { delete global.chrome; });
test('rejects cleanly when the extension messaging runtime is unavailable', async () => {
  global.chrome = {};
  await expect(callCodex('state')).rejects.toMatchObject({ code: 'EXTENSION_CONTEXT_UNAVAILABLE' });
});
test('aborted state GET rejects locally and consumes a late reply without sending cancel', async () => {
  const sendMessage = jest.fn();
  const lastError = jest.fn(() => ({ message: 'Message port closed' }));
  global.chrome = { runtime: { sendMessage, get lastError() { return lastError(); } } };
  const controller = new AbortController();
  const request = callCodex('state', undefined, controller.signal);
  controller.abort();
  await expect(request).rejects.toMatchObject({ name: 'AbortError' });
  expect(sendMessage).toHaveBeenCalledTimes(1);
  const [message, reply] = sendMessage.mock.calls[0];
  expect(message.args).toMatchObject({path:'state', body:undefined});
  reply();
  expect(lastError).toHaveBeenCalledTimes(1);
});
test.each([
  ['translate', {id:'translation-1'}, 'translation-1'],
  ['state', {id:'explicit-id'}, 'explicit-id'],
  ['status', undefined, 'request-id'],
])('still forwards cancellation for %s outside state GET', async (path, body, id) => {
  const sendMessage = jest.fn();
  global.chrome = { runtime: { sendMessage } };
  const controller = new AbortController();
  const request = callCodex(path, body, controller.signal);
  controller.abort();
  await expect(request).rejects.toMatchObject({ name: 'AbortError' });
  expect(sendMessage.mock.calls.map(([message]) => message.args.path)).toEqual([path, 'cancel']);
  expect(sendMessage.mock.calls[1][0].args.body).toEqual({id});
});
test('aborting after runtime invalidation rejects without an uncaught event-listener error', async () => {
  const runtime = { sendMessage: jest.fn() };
  global.chrome = { runtime };
  const controller = new AbortController();
  const request = callCodex('translate', { items: [] }, controller.signal);
  runtime.sendMessage.mockImplementation(() => { throw new Error('Extension context invalidated.'); });
  delete global.chrome.runtime;
  controller.abort();
  await expect(request).rejects.toMatchObject({ name: 'AbortError' });
});
test('consumes runtime.lastError in responses and preserves unexpected errors', async () => {
  let reads = 0;
  global.chrome = { runtime: {
    get lastError() { reads++; return { message: 'Unexpected native bridge failure' }; },
    sendMessage: (_message, callback) => callback(),
  } };
  await expect(callCodex('state')).rejects.toThrow('Unexpected native bridge failure');
  expect(reads).toBe(1);
});

describe('top-level page exclusion routing', () => {
  let handleCodexMessage;
  beforeEach(() => {
    jest.resetModules();
    ({handleCodexMessage} = require('./bridge'));
    global.chrome = {
      runtime: {sendNativeMessage: (_name, _body, cb) => cb({origin:'http://127.0.0.1:1234',token:'test'})},
      tabs: {
        get: jest.fn(async () => ({id:7,url:'https://example.org/current?q=1#section'})),
        query: jest.fn(async () => [{id:7,url:'https://example.org/current?q=1#section'}]),
        sendMessage: jest.fn(async () => {}),
      },
    };
    global.fetch = jest.fn(async () => ({ok:true,json:async () => ({enabled:false,globalEnabled:true,excludedPages:[]})}));
  });
  afterEach(() => { delete global.fetch; });
  test('iframe cannot supply another page URL for translation or state', async () => {
    const sender = {tab:{id:7,url:'https://old.example/'},url:'https://iframe.example/'};
    await handleCodexMessage({path:'translate',body:{items:[],pageUrl:'https://forged.example/'}},sender);
    expect(JSON.parse(fetch.mock.calls[0][1].body).pageUrl).toBe('https://example.org/current?q=1#section');
    await handleCodexMessage({path:'state'},sender);
    expect(fetch.mock.calls[1][0]).toBe('http://127.0.0.1:1234/v1/state?pageUrl=https%3A%2F%2Fexample.org%2Fcurrent%3Fq%3D1%23section');
  });
  test('automatic state keeps the legacy GET and sends the projection for the current tab', async () => {
    const sender = {tab:{id:7},url:'https://iframe.example/'};
    chrome.runtime.sendMessage = jest.fn((message, reply) => {
      handleCodexMessage(message.args, sender).then(reply);
    });
    const poll = () => callCodex('state', undefined, undefined, {enabledOnly:true});
    await expect(poll()).resolves.toMatchObject({enabled:false});
    const [message] = chrome.runtime.sendMessage.mock.calls[0];
    expect(message.args.path).toBe('state');
    expect(message.args.body).toBeUndefined();
    expect(fetch.mock.calls[0][1].method).toBe('GET');
    const url = new URL(fetch.mock.calls[0][0]);
    expect(url.searchParams.get('pageUrl')).toBe('https://example.org/current?q=1#section');
    expect(url.searchParams.get('fields')).toBe('enabled');
    chrome.tabs.get.mockResolvedValueOnce({id:7});
    await poll();
    expect(fetch.mock.calls[1][0]).toBe('http://127.0.0.1:1234/v1/state?fields=enabled');
  });
  test('automatic polling preserves the full GET for long encoded tab URLs', async () => {
    const url = 'https://example.org/?q=' + '%20'.repeat(2000);
    chrome.tabs.get.mockResolvedValueOnce({id:7, url});
    const result = await handleCodexMessage({path:'state', enabledOnly:true}, {tab:{id:7}});
    expect(result.ok).toBe(true);
    const [request, options] = fetch.mock.calls[0];
    expect(options.method).toBe('GET');
    expect(new URL(request).searchParams.get('fields')).toBeNull();
    expect(new URL(request).searchParams.get('pageUrl')).toBe(url);
  });
  test('popup exclusions use the active tab and broadcast invalidation only', async () => {
    expect((await handleCodexMessage({path:'exclusions',body:{action:'add',scope:'page',url:'https://forged.example/'}})).ok).toBe(true);
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toMatchObject({action:'add',scope:'page',url:'https://example.org/current?q=1#section'});
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(7,{action:'CODEX_STATE_REFRESH'});
  });
  test('global enable never pushes global state as effective tab state', async () => {
    await handleCodexMessage({path:'enabled',body:{enabled:true}});
    expect(chrome.tabs.sendMessage).toHaveBeenCalledWith(7,{action:'CODEX_STATE_REFRESH'});
  });
});

describe('paragraph batching', () => {
  const {translateParagraph} = require('./bridge');
  let calls, onSend;

  beforeEach(() => {
    jest.useFakeTimers();
    calls = [];
    let id = 0;
    global.crypto.randomUUID = () => String(++id);
    onSend = respond;
    global.chrome = {runtime: {sendMessage({args}, reply) {
      const call = {...args, reply};
      calls.push(call);
      onSend(call);
    }}};
  });
  afterEach(() => jest.useRealTimers());

  function respond({body, reply}) {
    const translations = body.items.map(({id, text}) => ({id, text: 'T' + text})).reverse();
    reply({ok: true, data: {translations}});
  }

  test('accepts exactly 28000 UTF-16 code units and splits larger groups without changing format or order', async () => {
    const texts = Array(16).fill('😀'.repeat(875));
    const pending = texts.map(text => translateParagraph({text}));
    jest.advanceTimersByTime(279);
    expect(calls).toHaveLength(0);
    jest.advanceTimersByTime(1);
    expect(calls[0].body.items).toHaveLength(16);
    await Promise.all(pending);

    const longer = texts.map((text, i) => String.fromCharCode(65 + i) + text);
    const results = longer.map((text, i) => translateParagraph({text, textFormat: i === 15 ? 'html' : 'text'}));
    jest.advanceTimersByTime(280);
    expect(calls).toHaveLength(2);
    const rows = await Promise.all(results);
    expect(calls[1].body.items).toHaveLength(15);
    expect(calls[1].body.format).toBe('html');
    expect(calls[2].body.id).not.toBe(calls[1].body.id);
    expect(calls[2].body).toMatchObject({items: [{id: '0', text: longer[15]}], format: 'html'});
    expect(rows.map(row => row.trText)).toEqual(longer.map(text => 'T' + text));
  });

  test.each([0, 1, 2])('isolates one oversized paragraph at index %i and preserves bridge errors', async index => {
    onSend = call => {
      if (call.body.items.some(item => item.text.length > 28000)) {
        call.reply({ok: false, error: 'bridge rejected this paragraph'});
      } else respond(call);
    };
    const texts = ['a', 'b', 'c'];
    texts[index] = 'x'.repeat(28001);
    const results = texts.map(text => translateParagraph({text}));
    jest.advanceTimersByTime(280);
    const settled = await Promise.allSettled(results);
    expect(settled[index].reason.message).toBe('bridge rejected this paragraph');
    expect(settled.filter(row => row.status === 'fulfilled').map(row => row.value.trText))
      .toEqual(texts.filter((_, i) => i !== index).map(text => 'T' + text));
  });

  test('a cancellation before the flush does not pull the next group forward', async () => {
    const controller = new AbortController();
    const requests = Array.from({length: 18}, (_, i) =>
      translateParagraph({text: String(i), signal: i === 7 ? controller.signal : undefined}));
    const results = Promise.allSettled(requests);
    controller.abort();
    jest.advanceTimersByTime(280);
    expect(calls[0].body.items).toHaveLength(15);
    const settled = await results;
    expect(calls[1].body.items.map(item => item.text)).toEqual(['16', '17']);
    expect(settled[7].reason.name).toBe('AbortError');
  });

  test('skips cancelled queued paragraphs and cancels only a fully aborted in-flight batch', async () => {
    onSend = call => {
      if (call.path === 'translate' && calls.length > 1) respond(call);
    };
    const controls = Array.from({length: 4}, () => new AbortController());
    const requests = ['a'.repeat(14000), 'b'.repeat(14000), 'c', 'd'].map((text, i) =>
      translateParagraph({text, signal: controls[i].signal}));
    const results = Promise.allSettled(requests);
    jest.advanceTimersByTime(280);
    controls[2].abort();
    controls[0].abort();
    expect(calls).toHaveLength(1);
    controls[1].abort();
    expect(calls[1]).toMatchObject({path: 'cancel', body: {id: calls[0].body.id}});
    const settled = await results;
    expect(calls).toHaveLength(3);
    expect(calls[2].body.items).toEqual([{id: '0', text: 'd'}]);
    expect(settled.slice(0, 3).map(row => row.reason.name)).toEqual(Array(3).fill('AbortError'));
    expect(settled[3].value.trText).toBe('Td');
  });
});
