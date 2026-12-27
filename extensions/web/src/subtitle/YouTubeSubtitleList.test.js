import { YouTubeSubtitleList } from "./YouTubeSubtitleList";
import { apiMicrosoftDict } from "../apis/index.js";
import { EVENT_FAVORITE_WORD_CHANGE, newI18n } from "../config";

jest.mock("../libs/storage.js", () => ({
  getSettingWithDefault: jest.fn(() => Promise.resolve({ darkMode: "light" })),
  getWordsWithDefault: jest.fn(),
  setWords: jest.fn(),
  debounceSyncMeta: jest.fn(),
}));

jest.mock("../apis/index.js", () => ({
  apiMicrosoftDict: jest.fn(),
}));

function createVideoElement({ playerHeight = 360 } = {}) {
  document.body.innerHTML = '<div id="secondary-inner"></div>';
  let currentPlayerHeight = playerHeight;
  const player = document.createElement("div");
  player.className = "html5-video-player";
  player.getBoundingClientRect = () => ({ height: currentPlayerHeight });
  const video = document.createElement("video");

  Object.defineProperty(video, "paused", {
    value: true,
    configurable: true,
  });
  Object.defineProperty(video, "currentTime", {
    value: 0,
    writable: true,
    configurable: true,
  });
  Object.defineProperty(video, "play", {
    value: jest.fn(() => Promise.resolve()),
    configurable: true,
  });
  Object.defineProperty(video, "__setPlayerHeight", {
    value: (height) => {
      currentPlayerHeight = height;
    },
  });

  player.appendChild(video);
  document.body.appendChild(player);
  return video;
}

const subtitle = {
  start: 0,
  end: 1000,
  text: "hello world",
  translation: "你好世界",
};

let favoriteWords = {};

function renderVisibleSubtitleItems(manager) {
  manager.subtitleListEl.getClientRects = () => [{ width: 320, height: 300 }];
  Object.defineProperty(manager.subtitleScrollContainer, "clientHeight", {
    value: 300,
    configurable: true,
  });
  manager._renderVirtualSubtitles(true);
}

function favoriteStates() {
  return Array.from(
    document.querySelectorAll(".kiss-favorite-word-button"),
    (b) => b.getAttribute("aria-pressed")
  );
}

async function flushPromises() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe("YouTubeSubtitleList", () => {
  beforeEach(() => {
    apiMicrosoftDict.mockReset();
    const storage = require("../libs/storage.js");
    favoriteWords = {};
    storage.getWordsWithDefault.mockImplementation(() =>
      Promise.resolve(favoriteWords)
    );
    storage.setWords.mockImplementation((words) => {
      favoriteWords = words;
      return Promise.resolve();
    });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  test("renders panel controls with i18n text", async () => {
    const videoEl = createVideoElement();
    const i18n = jest.fn(
      (key) =>
        ({
          bilingual_subtitles: "Bilingual subtitles",
          vocabulary_book: "Vocabulary",
          download_subtitles_vtt: "Download subtitles (VTT)",
          download_raw_subtitle_events_json: "Download source data (JSON)",
          close: "Close panel",
        })[key] || ""
    );
    const manager = new YouTubeSubtitleList(videoEl, i18n);

    manager.initialize([subtitle], [], 75);

    const buttons = Array.from(document.querySelectorAll("button"));
    expect(buttons.map((button) => button.textContent)).toEqual(
      expect.arrayContaining([
        "Bilingual subtitles [75%]",
        "Vocabulary",
        "Download subtitles (VTT)",
        "Download source data (JSON)",
      ])
    );
    expect(buttons.find((button) => button.textContent === "×").title).toBe(
      "Close panel"
    );

    await flushPromises();
    manager.destroy();
  });

  test("matches the subtitle panel height to the YouTube player", async () => {
    const videoEl = createVideoElement({ playerHeight: 420 });
    const manager = new YouTubeSubtitleList(videoEl);

    manager.initialize([subtitle], [], 100);

    const container = document.getElementById(
      "kiss-youtube-subtitle-list-container"
    );
    expect(container.style.height).toBe("420px");
    expect(container.style.maxHeight).toBe("420px");

    videoEl.__setPlayerHeight(360);
    window.dispatchEvent(new Event("resize"));

    expect(container.style.height).toBe("360px");
    expect(container.style.maxHeight).toBe("360px");

    await flushPromises();
    manager.destroy();
  });

  test("adds hover lookup spans to original text when enabled", async () => {
    const videoEl = createVideoElement();
    const manager = new YouTubeSubtitleList(videoEl, () => "", {
      enableHoverLookup: true,
    });

    manager.initialize([subtitle], [], 100);
    renderVisibleSubtitleItems(manager);

    expect(
      Array.from(
        document.querySelectorAll(".kiss-youtube-original .kiss-subtitle-word")
      ).map((node) => node.textContent)
    ).toEqual(["hello", "world"]);

    await flushPromises();
    manager.destroy();
  });

  test("looks up hovered list words and records the subtitle start timestamp", async () => {
    jest.useFakeTimers();
    apiMicrosoftDict.mockResolvedValue({
      aus: [{ key: "美", phonetic: "/redi/" }],
      trs: [{ pos: "adj.", def: "准备好的" }],
      sentences: [{ eng: "ready to go", chs: "准备出发" }],
    });
    const videoEl = createVideoElement();
    const manager = new YouTubeSubtitleList(videoEl, () => "", {
      enableHoverLookup: true,
    });
    const addWordHandler = jest.fn();
    document.addEventListener("kiss-add-word", addWordHandler);

    manager.initialize(
      [{ ...subtitle, start: 33000, text: "ready to go" }],
      [],
      100
    );
    renderVisibleSubtitleItems(manager);
    document
      .querySelector(".kiss-subtitle-word")
      .dispatchEvent(new Event("pointerenter"));
    jest.advanceTimersByTime(300);
    await apiMicrosoftDict.mock.results[0].value;
    await flushPromises();
    await Promise.resolve();

    expect(apiMicrosoftDict).toHaveBeenCalledWith("ready");
    expect(addWordHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        detail: expect.objectContaining({
          word: "ready",
          timestamp: 33000,
          definition: "adj. 准备好的",
        }),
      })
    );

    const storage = require("../libs/storage.js");
    const favoriteButton = document.querySelector(".kiss-favorite-word-button");
    expect(storage.setWords).not.toHaveBeenCalled();
    expect(favoriteButton.getAttribute("aria-pressed")).toBe("false");

    favoriteButton.click();
    await flushPromises();

    expect(storage.setWords).toHaveBeenCalledWith({
      ready: expect.objectContaining({
        phonetic: "/redi/",
        definition: "adj. 准备好的",
      }),
    });
    expect(storage.setWords.mock.calls[0][0].ready.timestamp).toBeUndefined();

    document.removeEventListener("kiss-add-word", addWordHandler);
    manager.destroy();
    jest.useRealTimers();
  });

  test("automatically favorites successful hovered word lookups when enabled", async () => {
    jest.useFakeTimers();
    apiMicrosoftDict.mockResolvedValue({
      aus: [{ key: "美", phonetic: "/redi/" }],
      trs: [{ pos: "adj.", def: "准备好的" }],
      sentences: [{ eng: "ready to go", chs: "准备出发" }],
    });
    const storage = require("../libs/storage.js");
    const videoEl = createVideoElement();
    const manager = new YouTubeSubtitleList(videoEl, () => "", {
      enableHoverLookup: true,
      autoFavWord: true,
    });

    manager.initialize(
      [{ ...subtitle, start: 33000, text: "ready to go" }],
      [],
      100
    );
    renderVisibleSubtitleItems(manager);
    document
      .querySelector(".kiss-subtitle-word")
      .dispatchEvent(new Event("pointerenter"));
    jest.advanceTimersByTime(300);
    await apiMicrosoftDict.mock.results[0].value;
    await flushPromises();

    expect(storage.setWords).toHaveBeenCalledWith({
      ready: expect.objectContaining({
        phonetic: "/redi/",
        definition: "adj. 准备好的",
        examples: [{ eng: "ready to go", chs: "准备出发" }],
      }),
    });
    expect(storage.setWords.mock.calls[0][0].ready.timestamp).toBeUndefined();

    manager.destroy();
    jest.useRealTimers();
  });

  test("toggles a vocabulary item's global favorite state", async () => {
    const storage = require("../libs/storage.js");
    const handleFavoriteChange = jest.fn();
    document.addEventListener(EVENT_FAVORITE_WORD_CHANGE, handleFavoriteChange);
    const videoEl = createVideoElement();
    const manager = new YouTubeSubtitleList(videoEl);
    const item = {
      word: "ready",
      timestamp: 33000,
      phonetic: "/redi/",
      definition: "adj. 准备好的",
      examples: [{ eng: "ready to go", chs: "准备出发" }],
    };

    manager.initialize([subtitle], [], 100);
    manager.addWord(
      item.word,
      item.phonetic,
      item.definition,
      item.examples,
      item.timestamp
    );
    manager._renderVocabulary();
    const button = document.querySelector(".kiss-favorite-word-button");

    await flushPromises();
    expect(button.style.marginLeft).toBe("auto");
    expect(button.getAttribute("aria-pressed")).toBe("false");

    button.click();
    await flushPromises();

    expect(storage.setWords).toHaveBeenCalledWith({
      ready: expect.objectContaining({
        phonetic: "/redi/",
        definition: "adj. 准备好的",
        examples: item.examples,
      }),
    });
    expect(storage.setWords.mock.calls[0][0].ready.timestamp).toBeUndefined();
    expect(button.getAttribute("aria-pressed")).toBe("true");
    expect(handleFavoriteChange).toHaveBeenCalledWith(
      expect.objectContaining({
        detail: { word: "ready", isFavorite: true },
      })
    );

    manager.destroy();
    document.removeEventListener(
      EVENT_FAVORITE_WORD_CHANGE,
      handleFavoriteChange
    );
  });

  test("reads favorites once per visible vocabulary render and skips hidden lists", async () => {
    const { getWordsWithDefault } = require("../libs/storage.js");
    const manager = new YouTubeSubtitleList(createVideoElement(), (key) => key);
    manager.initialize([]);
    favoriteWords = { ready: true, later: false };
    manager.addWord("ready");
    manager.setBilingualSubtitles([subtitle]);
    manager.addWord("later");
    manager.addWord("missing");
    expect(getWordsWithDefault).not.toHaveBeenCalled();

    Array.from(manager.container.querySelectorAll("button"))
      .find((b) => b.textContent === "vocabulary_book")
      .click();
    expect(favoriteStates()).toHaveLength(3);
    await flushPromises();
    expect(getWordsWithDefault).toHaveBeenCalledTimes(1);
    expect(favoriteStates()).toEqual(["true", "false", "false"]);

    favoriteWords = { later: true };
    manager.addWord("later", "/later/");
    await flushPromises();
    expect(getWordsWithDefault).toHaveBeenCalledTimes(2);
    expect(favoriteStates()).toEqual(["false", "true", "false"]);
    manager.destroy();
  });

  test("a click uses current storage even when the initial read finishes last", async () => {
    const storage = require("../libs/storage.js");
    const manager = new YouTubeSubtitleList(createVideoElement());
    manager.initialize([subtitle]);
    expect(storage.getWordsWithDefault).not.toHaveBeenCalled();
    manager.addWord("ready");
    let finishRead;
    const initial = new Promise((resolve) => {
      finishRead = resolve;
    });
    storage.getWordsWithDefault.mockReturnValueOnce(initial);
    manager._renderVocabulary();
    const button = document.querySelector(".kiss-favorite-word-button");
    favoriteWords = { other: true };
    button.click();
    expect(button.disabled).toBe(true);
    await flushPromises();
    finishRead({});
    await flushPromises();

    expect(storage.setWords).toHaveBeenCalledTimes(1);
    expect(favoriteWords).toEqual({ other: true, ready: expect.any(Object) });
    expect(button.getAttribute("aria-pressed")).toBe("true");
    expect(button.disabled).toBe(false);
    manager.destroy();
  });

  test("a failed initial read does not retry per card or poison the next render", async () => {
    const storage = require("../libs/storage.js");
    const manager = new YouTubeSubtitleList(createVideoElement());
    manager.initialize([subtitle]);
    manager.addWord("ready");
    manager.addWord("later");
    storage.getWordsWithDefault.mockRejectedValueOnce(new Error("offline"));
    manager._renderVocabulary();
    await flushPromises();
    expect(favoriteStates()).toEqual([null, null]);
    expect(storage.getWordsWithDefault).toHaveBeenCalledTimes(1);
    expect(storage.setWords).not.toHaveBeenCalled();

    favoriteWords = { ready: true };
    manager._renderVocabulary();
    await flushPromises();
    expect(favoriteStates()).toEqual(["true", "false"]);
    manager.destroy();
  });

  test("retrying an unknown favorite never toggles a saved word", async () => {
    const storage = require("../libs/storage.js");
    const i18n = newI18n("zh");
    const manager = new YouTubeSubtitleList(createVideoElement(), i18n);
    manager.initialize([subtitle]);
    manager.addWord("ready");
    favoriteWords = { ready: { definition: "已保存" } };
    storage.getWordsWithDefault.mockRejectedValueOnce(new Error("offline"));
    Array.from(manager.container.querySelectorAll("button"))
      .find((b) => b.textContent === i18n("vocabulary_book"))
      .click();
    await flushPromises();
    const button = document.querySelector(".kiss-favorite-word-button");
    button.focus();
    expect(document.activeElement).toBe(button);
    expect(button.tabIndex).toBe(0);
    expect(button.getAttribute("aria-label")).toMatch(/未知.*重试/);
    expect(button.hasAttribute("aria-pressed")).toBe(false);
    storage.getWordsWithDefault.mockRejectedValueOnce(new Error("still offline"));
    button.click();
    await flushPromises();
    expect(button.hasAttribute("aria-pressed")).toBe(false);
    expect(button.disabled).toBe(false);
    button.click();
    expect(button.disabled).toBe(true);
    await flushPromises();

    expect(storage.setWords).not.toHaveBeenCalled();
    expect(storage.debounceSyncMeta).not.toHaveBeenCalled();
    expect(storage.getWordsWithDefault).toHaveBeenCalledTimes(3);
    expect(favoriteWords.ready.definition).toBe("已保存");
    expect(button.disabled).toBe(false);
    expect(button.getAttribute("aria-pressed")).toBe("true");
    expect(button.getAttribute("aria-label")).toBe("收藏");
    manager.destroy();
  });

  test("clears word tooltip when the subtitle list scrolls away from the hovered word", async () => {
    jest.useFakeTimers();
    apiMicrosoftDict.mockResolvedValue({
      trs: [{ pos: "adj.", def: "准备好的" }],
    });
    const videoEl = createVideoElement();
    const manager = new YouTubeSubtitleList(videoEl, () => "", {
      enableHoverLookup: true,
    });

    manager.initialize([{ ...subtitle, text: "ready to go" }], [], 100);
    renderVisibleSubtitleItems(manager);
    const word = document.querySelector(".kiss-subtitle-word");

    word.dispatchEvent(new Event("pointerenter"));
    jest.advanceTimersByTime(300);
    await apiMicrosoftDict.mock.results[0].value;
    await Promise.resolve();
    await Promise.resolve();

    expect(document.querySelector(".kiss-word-tooltip")).not.toBeNull();
    expect(word.classList.contains("kiss-word-hover")).toBe(true);

    manager.subtitleScrollContainer.dispatchEvent(new Event("scroll"));

    expect(document.querySelector(".kiss-word-tooltip")).toBeNull();
    expect(word.classList.contains("kiss-word-hover")).toBe(false);

    manager.destroy();
  });

  test("jumps only when clicking the time label", async () => {
    const videoEl = createVideoElement();
    const manager = new YouTubeSubtitleList(videoEl);

    manager.initialize([{ ...subtitle, start: 33000 }], [], 100);
    renderVisibleSubtitleItems(manager);

    document.querySelector(".kiss-youtube-original").click();
    expect(videoEl.currentTime).toBe(0);

    document.querySelector(".kiss-youtube-item span").click();
    expect(videoEl.currentTime).toBe(33);

    await Promise.resolve();
    await Promise.resolve();
    manager.destroy();
  });
});
