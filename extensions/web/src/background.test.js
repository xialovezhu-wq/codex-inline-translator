jest.mock("webextension-polyfill", () => ({
  action: {},
  runtime: {
    onInstalled: { addListener: jest.fn() },
    onStartup: { addListener: jest.fn() },
    onConnect: { addListener: jest.fn() },
    onMessage: { addListener: jest.fn() },
  },
}));
jest.mock("./codex/speech", () => ({}));
jest.mock("./libs/sync", () => ({}));
jest.mock("./libs/fetch", () => ({}));
jest.mock("./apis", () => ({}));
jest.mock("./libs/log", () => ({
  ...jest.requireActual("./libs/log"),
  kissLog: jest.fn(),
}));

const browser = require("webextension-polyfill");
const { MSG_UPDATE_ICON } = require("./config");
const { kissLog } = require("./libs/log");

test("icon messages consume native errors in the callback and report only unexpected failures", async () => {
  const originalChrome = global.chrome;
  const originalContext = global.__KISS_CONTEXT__;
  global.chrome = browser;
  try {
    require("./background");
    const [onMessage] = browser.runtime.onMessage.addListener.mock.calls[0];
    const tabId = 74;
    const setIcon = jest.fn();
    browser.action.setIcon = setIcon;
    const respond = async (message) => {
      const pending = onMessage(
        { action: MSG_UPDATE_ICON, args: true },
        { tab: { id: tabId } }
      );
      const [details, callback] = setIcon.mock.calls.at(-1);
      expect(details.tabId).toBe(tabId);
      expect(callback).toEqual(expect.any(Function));
      // Chrome exposes the error only for the duration of the callback.
      const readError = jest.fn(() => ({ message }));
      Object.defineProperty(browser.runtime, "lastError", {
        configurable: true,
        get: readError,
      });
      try {
        callback();
      } finally {
        delete browser.runtime.lastError;
      }
      await pending;
      expect(readError).toHaveBeenCalled();
    };
    await respond("No tab with id: 74.");
    expect(kissLog).not.toHaveBeenCalled();
    await respond("Icon image is invalid");
    expect(kissLog).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ message: "Icon image is invalid" })
    );
  } finally {
    global.chrome = originalChrome;
    global.__KISS_CONTEXT__ = originalContext;
  }
});
