jest.mock('./bridge', () => ({ localRequest: jest.fn() }));
const { localRequest } = require('./bridge');
const settle = async () => { for (let i=0;i<8;i++) await Promise.resolve(); };
let speech;
beforeAll(() => {
  global.chrome = {
    tabs: { onRemoved: { addListener: jest.fn() }, onUpdated: { addListener: jest.fn() }, get: jest.fn(), sendMessage: jest.fn() },
    runtime: { sendMessage: jest.fn(), getContexts: jest.fn(), getURL: x => x },
    scripting: { executeScript: jest.fn() }, offscreen: { createDocument: jest.fn() },
    tabCapture: { getMediaStreamId: jest.fn() },
  };
  global.crypto = { randomUUID: () => 'speech-session' };
  speech = require('./speech');
});
beforeEach(() => {
  jest.useFakeTimers();
  localRequest.mockReset();
  chrome.tabs.get.mockResolvedValue({ url: 'https://video.example/' });
  chrome.tabs.sendMessage.mockResolvedValue({ ok: true });
  chrome.runtime.sendMessage.mockResolvedValue({ ok: true });
  chrome.runtime.getContexts.mockResolvedValue([]);
  chrome.tabCapture.getMediaStreamId.mockResolvedValue('stream');
});
afterEach(async () => { await speech.stopSpeech(); jest.clearAllMocks(); jest.useRealTimers(); });
afterAll(() => { delete global.chrome; });
test('master OFF never requests tab audio capture', async () => {
  localRequest.mockResolvedValue({ enabled: false });
  await expect(speech.toggleSpeech(1)).rejects.toThrow('总开关');
  expect(chrome.tabCapture.getMediaStreamId).not.toHaveBeenCalled();
});
test('active listening stops when the cheap state poll observes OFF', async () => {
  localRequest.mockResolvedValueOnce({ enabled: true }).mockResolvedValueOnce({ enabled: true }).mockResolvedValue({ enabled: false });
  await expect(speech.toggleSpeech(1)).resolves.toEqual({ ok: true, active: true });
  jest.advanceTimersByTime(1000);
  await settle();
  expect(chrome.runtime.sendMessage).toHaveBeenCalledWith({ target: 'codex-speech-offscreen', type: 'stop' });
  expect(chrome.tabs.sendMessage).toHaveBeenLastCalledWith(1, { action: 'CODEX_SPEECH_CAPTION', stop: true });
  expect(localRequest.mock.calls.every(call => call[0] === 'state?pageUrl=https%3A%2F%2Fvideo.example%2F')).toBe(true);
});

test('an excluded page cannot start listening with global switch ON', async () => {
  localRequest.mockResolvedValue({enabled:false,globalEnabled:true});
  await expect(speech.toggleSpeech(1)).rejects.toThrow('排除');
  expect(localRequest).toHaveBeenCalledWith('state?pageUrl=https%3A%2F%2Fvideo.example%2F',undefined,undefined);
  expect(chrome.tabCapture.getMediaStreamId).not.toHaveBeenCalled();
});
test('speech translation is attributed to the top tab URL', async () => {
  localRequest.mockResolvedValue({enabled:true});
  await speech.toggleSpeech(1);
  localRequest.mockImplementation(async route => route.startsWith('state') ? {enabled:true} : route === 'transcribe' ? {text:'hello'} : {translations:[{text:'你好'}]});
  await speech.speechSegment({session:'speech-session',audioBase64:'audio'});
  expect(localRequest).toHaveBeenCalledWith('translate',expect.objectContaining({pageUrl:'https://video.example/'}),expect.any(AbortSignal));
});
