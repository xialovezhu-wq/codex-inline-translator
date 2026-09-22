const fs = require('fs');
const path = require('path');
const source = fs.readFileSync(path.resolve(__dirname, '../../public/codex-speech-overlay.js'), 'utf8');
const runOverlay = () => window.eval(source);
afterEach(() => {
  delete global.chrome;
  delete global.__codexSpeechOverlayRuntime;
  document.getElementById('codex-live-caption')?.remove();
  jest.restoreAllMocks();
});
test('missing page-world runtime does not install a dead overlay or throw', () => {
  global.chrome = {};
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  expect(runOverlay).not.toThrow();
  expect(document.getElementById('codex-live-caption')).toBeNull();
});
test('a fresh isolated runtime replaces a stale overlay and binds one receiver', () => {
  const old = document.createElement('div');
  old.id = 'codex-live-caption';
  document.body.append(old);
  const addListener = jest.fn();
  global.chrome = { runtime: { onMessage: { addListener } } };
  runOverlay();
  expect(old.isConnected).toBe(false);
  expect(document.getElementById('codex-live-caption')).not.toBeNull();
  runOverlay();
  expect(addListener).toHaveBeenCalledTimes(1);
});
