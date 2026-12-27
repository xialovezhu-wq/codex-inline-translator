jest.mock("query-string", () => ({
  stringify: (obj) => new URLSearchParams(obj).toString(),
}));

jest.mock("../libs/fetch", () => ({ fetchData: jest.fn() }));
jest.mock("../libs/cache", () => ({
  getHttpCachePolyfill: jest.fn(),
  putHttpCachePolyfill: jest.fn(),
}));
jest.mock("../libs/batchQueue", () => ({ getBatchQueue: jest.fn() }));
jest.mock("./trans", () => ({ handleDict: jest.fn() }));

import { apiDict, apiSubtitle, apiTranslate } from "./index";
import { handleDict } from "./trans";
import { getBatchQueue } from "../libs/batchQueue";
import * as cacheDigest from "../libs/cacheDigest";
import { getHttpCachePolyfill, putHttpCachePolyfill } from "../libs/cache";
import { OPT_TRANS_OPENAI } from "../config";

describe("Codex translation dispatch", () => {
  const sendMessage = jest.fn();
  const originals = new Map();

  beforeEach(() => {
    sendMessage.mockClear();
    jest.useFakeTimers();
    let nextId = 0;
    const globals = {
      chrome: { runtime: { sendMessage } },
      crypto: { randomUUID: () => `request-${++nextId}` },
    };
    for (const [key, value] of Object.entries(globals)) {
      originals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
      Object.defineProperty(globalThis, key, { configurable: true, value });
    }
  });

  afterEach(() => {
    jest.useRealTimers();
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });

  test("batches HTML and matches out-of-order replies by item ID", async () => {
    const first = apiTranslate({ text: "<b>one</b>", textFormat: "html" });
    const second = apiTranslate({ text: "<i>two</i>", textFormat: "html" });
    jest.runOnlyPendingTimers();

    expect(sendMessage).toHaveBeenCalledTimes(1);
    const [[message, reply]] = sendMessage.mock.calls;
    expect(message).toMatchObject({
      action: "CODEX_LOCAL",
      args: {
        path: "translate",
        body: {
          format: "html",
          items: [
            { id: "0", text: "<b>one</b>" },
            { id: "1", text: "<i>two</i>" },
          ],
        },
      },
    });
    reply({
      ok: true,
      data: {
        translations: [
          { id: "1", text: "<i>二</i>" },
          { id: "0", text: "<b>一</b>" },
        ],
      },
    });
    await expect(first).resolves.toMatchObject({
      trText: "<b>一</b>",
      isSame: false,
    });
    await expect(second).resolves.toMatchObject({
      trText: "<i>二</i>",
      isSame: false,
    });
  });

  test("propagates a local failure to every plain-text caller", async () => {
    const first = apiTranslate({ text: "one" });
    const second = apiTranslate({ text: "two" });
    jest.runOnlyPendingTimers();

    expect(sendMessage).toHaveBeenCalledTimes(1);
    const [[message, reply]] = sendMessage.mock.calls;
    expect(message.args.body.format).toBe("text");
    reply({ ok: false, error: "Translation unavailable" });
    await expect(first).rejects.toThrow("Translation unavailable");
    await expect(second).rejects.toThrow("Translation unavailable");
  });

  test("cancels the matching request only when all callers abort", async () => {
    const a = new AbortController();
    const b = new AbortController();
    const first = apiTranslate({ text: "one", signal: a.signal });
    const second = apiTranslate({ text: "two", signal: b.signal });
    jest.runOnlyPendingTimers();

    const [[request]] = sendMessage.mock.calls;
    expect(request.args.path).toBe("translate");
    expect(request.args.body.id).toEqual(expect.any(String));
    a.abort();
    await expect(first).rejects.toMatchObject({ name: "AbortError" });
    expect(sendMessage).toHaveBeenCalledTimes(1);

    b.abort();
    await expect(second).rejects.toMatchObject({ name: "AbortError" });
    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(sendMessage.mock.calls[1][0]).toMatchObject({
      action: "CODEX_LOCAL",
      args: { path: "cancel", body: { id: request.args.body.id } },
    });
  });

  test("preserves timed cues and notifies the subtitle caller", async () => {
    const onSubtitleChunk = jest.fn();
    const request = apiSubtitle({
      events: [
        { start: 100, end: 350, text: "Go" },
        { start: 800, end: 990, text: "Stop" },
      ],
      onSubtitleChunk,
    });
    const [[message, reply]] = sendMessage.mock.calls;
    expect(message).toMatchObject({
      action: "CODEX_LOCAL",
      args: {
        path: "translate",
        body: {
          items: [
            { id: "0", text: "Go" },
            { id: "1", text: "Stop" },
          ],
          context: expect.stringMatching(/subtitles/i),
        },
      },
    });
    expect(onSubtitleChunk).not.toHaveBeenCalled();
    reply({
      ok: true,
      data: {
        translations: [
          { id: "0", text: "走" },
          { id: "1", text: "停" },
        ],
      },
    });
    await expect(request).resolves.toMatchObject([
      { start: 100, end: 350, text: "Go", translation: "走", trText: "走" },
      { start: 800, end: 990, text: "Stop", translation: "停", trText: "停" },
    ]);
    expect(onSubtitleChunk).toHaveBeenCalled();
  });

  test("drops subtitle callbacks on abort just after a reply", async () => {
    const controller = new AbortController();
    const onSubtitleChunk = jest.fn();
    const request = apiSubtitle({
      events: [{ start: 100, end: 350, text: "Go" }],
      signal: controller.signal,
      onSubtitleChunk,
    });
    const [[, reply]] = sendMessage.mock.calls;
    reply({ ok: true, data: { translations: [{ id: "0", text: "走" }] } });
    controller.abort();

    await expect(request).rejects.toMatchObject({ name: "AbortError" });
    expect(onSubtitleChunk).not.toHaveBeenCalled();
  });
});

describe("apiDict", () => {
  const lookup = {
    text: "library",
    fromLang: "en",
    toLang: "zh-CN",
    context: "The library is open.",
    docInfo: { title: "Reading", description: "Books", summary: "Hours" },
    apiSetting: {
      apiType: OPT_TRANS_OPENAI,
      apiSlug: "dictionary-test",
      dictPrompt: "Explain {{text}} in {{context}}.",
      dictUserPrompt: "Define {{text}}.",
    },
  };

  afterEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  const readCacheKeys = () => {
    expect(getHttpCachePolyfill).toHaveBeenCalledTimes(2);
    return getHttpCachePolyfill.mock.calls.map(([key]) => {
      const params = new URL(key).searchParams;
      const promptSig = params.get("promptSig");
      const contextSig = params.get("contextSig");
      expect(params.get("apiSlug")).toBe("dictionary-test");
      expect(promptSig).toMatch(/^[0-9a-f]{16}$/);
      expect(contextSig).toMatch(/^[0-9a-f]{16}$/);
      return { key, promptSig, contextSig };
    });
  };

  test("maps languages and isolates lookups by context", async () => {
    const digest = jest.spyOn(cacheDigest, "getCacheDigest");
    handleDict.mockResolvedValue("## dictionary");
    await expect(apiDict(lookup)).resolves.toBe("## dictionary");
    expect(handleDict).toHaveBeenCalledWith(
      expect.objectContaining({
        ...lookup,
        from: "English",
        to: "Simplified Chinese",
      })
    );
    expect(digest).toHaveBeenCalledWith(
      expect.stringContaining("The library is open."),
      "prompt-cache"
    );
    await apiDict({ ...lookup, context: "Install the library." });
    const [first, second] = readCacheKeys();
    expect(second.contextSig).not.toBe(first.contextSig);
    expect(second.promptSig).toBe(first.promptSig);
    expect(getBatchQueue).not.toHaveBeenCalled();
  });

  test("returns cached markdown without fetching or rewriting", async () => {
    getHttpCachePolyfill.mockResolvedValueOnce({ markdown: "cached markdown" });
    await expect(apiDict(lookup)).resolves.toBe("cached markdown");
    expect(handleDict).not.toHaveBeenCalled();
    expect(putHttpCachePolyfill).not.toHaveBeenCalled();
  });

  test.each(["dictPrompt", "dictUserPrompt"])(
    "writes fresh markdown under a different prompt signature when %s changes",
    async (field) => {
      handleDict.mockResolvedValue("fresh markdown");
      await apiDict(lookup);
      await apiDict({
        ...lookup,
        apiSetting: { ...lookup.apiSetting, [field]: "New instructions" },
      });

      expect(putHttpCachePolyfill).toHaveBeenCalledTimes(2);
      const [first, second] = readCacheKeys();
      for (const { key } of [first, second]) {
        expect(putHttpCachePolyfill).toHaveBeenCalledWith(key, null, {
          markdown: "fresh markdown",
        });
      }
      expect(second.promptSig).not.toBe(first.promptSig);
      expect(second.contextSig).toBe(first.contextSig);
    }
  );
});
