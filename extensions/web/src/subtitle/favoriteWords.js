import { EVENT_FAVORITE_WORD_CHANGE, KV_WORDS_KEY } from "../config";
import {
  debounceSyncMeta,
  getWordsWithDefault,
  setWords,
} from "../libs/storage";

function createWordData({ phonetic, definition, examples }) {
  const wordData = {
    createdAt: Date.now(),
    phonetic,
    definition,
    examples,
  };

  Object.keys(wordData).forEach((key) => {
    if (
      wordData[key] === null ||
      wordData[key] === undefined ||
      (Array.isArray(wordData[key]) && wordData[key].length === 0) ||
      (typeof wordData[key] === "string" && wordData[key].length === 0)
    ) {
      delete wordData[key];
    }
  });

  return wordData;
}

async function saveWords(words) {
  await setWords(words);
  debounceSyncMeta(KV_WORDS_KEY);
}

function notifyFavoriteWordChange(word, isFavorite) {
  document.dispatchEvent(
    new CustomEvent(EVENT_FAVORITE_WORD_CHANGE, {
      detail: { word, isFavorite },
    })
  );
}

export async function isFavoriteWord(
  word,
  wordsPromise = getWordsWithDefault()
) {
  const words = await wordsPromise;
  return Boolean(words[word]);
}

export async function saveFavoriteWordIfMissing(word, data = {}) {
  const words = await getWordsWithDefault();
  if (words[word]) return false;

  await saveWords({ ...words, [word]: createWordData(data) });
  notifyFavoriteWordChange(word, true);
  return true;
}

export async function toggleFavoriteWord(word, data = {}) {
  const words = await getWordsWithDefault();
  if (words[word]) {
    const nextWords = { ...words };
    delete nextWords[word];
    await saveWords(nextWords);
    notifyFavoriteWordChange(word, false);
    return false;
  }

  await saveWords({ ...words, [word]: createWordData(data) });
  notifyFavoriteWordChange(word, true);
  return true;
}

export function createFavoriteButton({
  word,
  data,
  i18n = () => "",
  initialFavorite = isFavoriteWord(word),
}) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "kiss-favorite-word-button";
  button.style.cssText = `background: none; border: none; color: inherit; cursor: pointer; font-size: 18px; line-height: 1; padding: 2px 4px;`;

  const label = i18n("collect") || "Favorite";
  let needsRetry = false;
  const render = (isFavorite) => {
    needsRetry = isFavorite === null;
    const action = needsRetry
      ? i18n("favorite_word_retry") || "Favorite status unknown. Retry"
      : label;
    if (needsRetry) {
      button.textContent = "↻";
      button.removeAttribute("aria-pressed");
    } else {
      button.textContent = String.fromCodePoint(isFavorite ? 0x2665 : 0x2661);
      button.setAttribute("aria-pressed", String(isFavorite));
    }
    button.setAttribute("aria-label", action);
    button.title = action;
  };

  let hasUserAction = false;
  const renderInitial = (state) => {
    if (!hasUserAction) render(state);
  };
  initialFavorite.then(renderInitial, () => renderInitial(null));

  button.addEventListener("click", async (event) => {
    event.preventDefault();
    event.stopPropagation();
    hasUserAction = true;
    button.disabled = true;
    try {
      // A failed read cannot tell us whether a toggle would remove a saved word.
      if (needsRetry) render(await isFavoriteWord(word).catch(() => null));
      else render(await toggleFavoriteWord(word, data));
    } finally {
      button.disabled = false;
    }
  });

  return button;
}
