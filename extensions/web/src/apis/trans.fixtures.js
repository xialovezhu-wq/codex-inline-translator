import { OPT_TRANS_GEMINI } from "../config";

// Protocol tests represent configured providers, independent of fresh installs.
export const makeApiSetting = (apiType) => ({
  apiType,
  apiSlug: `test-${apiType}`,
  url:
    apiType === OPT_TRANS_GEMINI
      ? "https://gemini.invalid/v1/interactions"
      : `https://provider.invalid/${apiType}/translate`,
  key: "test-key",
  model: "test-model",
  maxTokens: 4096,
  thinkingMode: "auto",
  thinkingEffort: "_default",
  fetchInterval: 0,
  fetchLimit: 1,
  httpTimeout: 1000,
});
