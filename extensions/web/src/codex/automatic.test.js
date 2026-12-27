jest.mock('./bridge', () => ({ callCodex: jest.fn() }));
const { callCodex } = require('./bridge');
const { startAutomaticTranslation } = require('./automatic');
const settle = async () => { await Promise.resolve(); await Promise.resolve(); };

describe('automatic master state', () => {
  let stop, listener, manager, subtitles;
  beforeEach(() => {
    jest.useFakeTimers();
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    global.chrome = { runtime: { onMessage: { addListener: jest.fn(fn => { listener = fn; }), removeListener: jest.fn() } } };
    manager = { setAutomaticEnabled: jest.fn() };
    subtitles = jest.fn();
    callCodex.mockReset().mockResolvedValue({ enabled: true });
  });
  afterEach(() => { stop?.(); jest.useRealTimers(); delete global.chrome; });
  test('loads state and follows OFF immediately without accepting a stale ON response', async () => {
    let resolve;
    callCodex.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    stop = startAutomaticTranslation({ manager, setSubtitleEnabled: subtitles });
    listener({ action: 'CODEX_STATE', state: { enabled: false } });
    resolve({ enabled: true });
    await settle();
    expect(manager.setAutomaticEnabled).toHaveBeenLastCalledWith(false);
    jest.advanceTimersByTime(1000);
    await settle();
    expect(manager.setAutomaticEnabled).toHaveBeenLastCalledWith(true);
    listener({ action: 'CODEX_STATE', state: { enabled: false } });
    expect(manager.setAutomaticEnabled).toHaveBeenLastCalledWith(false);
    expect(subtitles).toHaveBeenLastCalledWith(false);
  });
  test('exclusion refresh immediately restores originals and rejects stale state', async () => {
    stop = startAutomaticTranslation({ manager, setSubtitleEnabled: subtitles });
    await settle();
    expect(manager.setAutomaticEnabled).toHaveBeenLastCalledWith(true);
    callCodex.mockResolvedValue({ enabled: false, globalEnabled: true });
    listener({ action: 'CODEX_STATE_REFRESH' });
    expect(manager.setAutomaticEnabled).toHaveBeenLastCalledWith(false);
    expect(subtitles).toHaveBeenLastCalledWith(false);
    await settle();
    expect(manager.setAutomaticEnabled).toHaveBeenLastCalledWith(false);
    callCodex.mockResolvedValue({ enabled: true, globalEnabled: true });
    listener({ action: 'CODEX_STATE_REFRESH' });
    await settle();
    expect(manager.setAutomaticEnabled).toHaveBeenLastCalledWith(true);
  });
  test('suspends hidden tabs and refreshes state before reactivation', async () => {
    stop = startAutomaticTranslation({ manager });
    await settle();
    expect(callCodex).toHaveBeenCalledWith('state', undefined, expect.any(AbortSignal), { enabledOnly: true });
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(manager.setAutomaticEnabled).toHaveBeenLastCalledWith(false);
    const count = callCodex.mock.calls.length;
    jest.advanceTimersByTime(10000);
    expect(callCodex).toHaveBeenCalledTimes(count);
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
    await settle();
    expect(manager.setAutomaticEnabled).toHaveBeenLastCalledWith(true);
  });
  test('fails closed and backs off when local state is unavailable', async () => {
    stop = startAutomaticTranslation({ manager });
    await settle();
    callCodex.mockRejectedValue(new Error('offline'));
    jest.advanceTimersByTime(1000);
    await settle();
    expect(manager.setAutomaticEnabled).toHaveBeenLastCalledWith(false);
    const count = callCodex.mock.calls.length;
    jest.advanceTimersByTime(1999);
    expect(callCodex).toHaveBeenCalledTimes(count);
    jest.advanceTimersByTime(1);
    expect(callCodex).toHaveBeenCalledTimes(count + 1);
  });
});

describe('automatic runtime lifecycle', () => {
  let warn;
  beforeEach(() => { jest.useFakeTimers(); callCodex.mockReset(); warn = jest.spyOn(console, 'warn').mockImplementation(() => {}); });
  afterEach(() => { jest.useRealTimers(); warn.mockRestore(); delete global.chrome; });
  test('unavailable main-world runtime fails closed without touching onMessage or polling', () => {
    global.chrome = {};
    const manager = { setAutomaticEnabled: jest.fn() };
    const stop = startAutomaticTranslation({ manager });
    expect(manager.setAutomaticEnabled).toHaveBeenCalledWith(false);
    expect(callCodex).not.toHaveBeenCalled();
    expect(stop).not.toThrow();
  });
  test('cleanup uses the captured event after chrome.runtime disappears', async () => {
    const event = { addListener: jest.fn(), removeListener: jest.fn() };
    global.chrome = { runtime: { onMessage: event } };
    callCodex.mockResolvedValue({ enabled: true });
    const manager = { setAutomaticEnabled: jest.fn() };
    const stop = startAutomaticTranslation({ manager });
    await settle();
    delete global.chrome.runtime;
    expect(stop).not.toThrow();
    expect(event.removeListener).toHaveBeenCalledWith(event.addListener.mock.calls[0][0]);
    expect(manager.setAutomaticEnabled).toHaveBeenLastCalledWith(false);
  });
  test('extension invalidation stops polling once; a fresh context still translates', async () => {
    global.chrome = { runtime: { onMessage: { addListener: jest.fn(), removeListener: jest.fn() } } };
    callCodex.mockRejectedValue(new Error('Extension context invalidated.'));
    const manager = { setAutomaticEnabled: jest.fn() };
    const stop = startAutomaticTranslation({ manager });
    await settle();
    jest.advanceTimersByTime(30000);
    expect(callCodex).toHaveBeenCalledTimes(1);
    stop();
    callCodex.mockResolvedValue({ enabled: true });
    const freshStop = startAutomaticTranslation({ manager });
    await settle();
    expect(manager.setAutomaticEnabled).toHaveBeenLastCalledWith(true);
    freshStop();
  });
});
