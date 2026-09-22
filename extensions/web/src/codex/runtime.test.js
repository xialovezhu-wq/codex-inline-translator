const { chromeCallback, ignoreMissingTab, isInvalidExtensionContext } = require('./runtime');
afterEach(() => { delete global.chrome; });
test('consumes callback lastError for a closed tab even when the API returns no Promise', async () => {
  let reads = 0;
  global.chrome = { runtime: { get lastError() { reads++; return { message: 'No tab with id: 16564021.' }; } } };
  const action = { setIcon: jest.fn((details, callback) => { callback(); return undefined; }) };
  await expect(ignoreMissingTab(() => chromeCallback(action, 'setIcon', { tabId: 16564021 }))).resolves.toBeUndefined();
  expect(reads).toBe(1);
  expect(action.setIcon).toHaveBeenCalledTimes(1);
});
test('does not hide unexpected Chrome API errors', async () => {
  global.chrome = { runtime: { lastError: { message: 'Icon image is invalid' } } };
  const action = { setIcon: (_details, callback) => callback() };
  await expect(ignoreMissingTab(() => chromeCallback(action, 'setIcon', {}))).rejects.toThrow('Icon image is invalid');
});
test('unavailable runtime and synchronous invalidation are controlled failures', async () => {
  const error = await chromeCallback({}, 'setIcon', {}).catch(error => error);
  expect(isInvalidExtensionContext(error)).toBe(true);
  global.chrome = { runtime: {} };
  const owner = { setIcon: () => { throw new Error('Extension context invalidated.'); } };
  await expect(chromeCallback(owner, 'setIcon', {})).rejects.toThrow('Extension context invalidated');
});
