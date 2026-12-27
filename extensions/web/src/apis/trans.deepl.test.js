jest.mock("query-string", () => ({
  stringify: (obj) => new URLSearchParams(obj).toString(),
}));

jest.mock("@streamparser/json", () => ({
  JSONParser: jest.fn(),
}));

jest.mock("../libs/fetch", () => ({
  fetchData: jest.fn(),
  fetchStream: jest.fn(),
}));

jest.mock("../libs/docInfo", () => ({
  getDocInfo: () => ({}),
}));

import { handleTranslate } from "./trans";
import { makeApiSetting } from "./trans.fixtures";
import { OPT_TRANS_DEEPL, OPT_TRANS_DEEPLX } from "../config";
import { fetchData } from "../libs/fetch";

describe("DeepL request language variants", () => {
  afterEach(() => {
    jest.clearAllMocks();
  });

  test.each([
    {
      apiType: OPT_TRANS_DEEPL,
      text: ["hello"],
      authorization: "DeepL-Auth-Key test-key",
      response: {
        translations: [{ text: "繁體譯文", detected_source_language: "ZH" }],
      },
    },
    {
      apiType: OPT_TRANS_DEEPLX,
      text: "hello",
      authorization: "Bearer test-key",
      response: { data: "繁體譯文", source_lang: "ZH" },
    },
  ])(
    "sends $apiType's generic Chinese source and Traditional Chinese target",
    async ({ apiType, text, authorization, response }) => {
      fetchData.mockResolvedValueOnce(response);
      const results = [];
      for await (const item of handleTranslate(["hello"], {
        from: "ZH",
        to: "ZH-HANT",
        fromLang: "zh-TW",
        toLang: "zh-TW",
        langMap: new Map(),
        glossary: "",
        apiSetting: makeApiSetting(apiType),
        usePool: false,
      })) {
        results.push(item);
      }

      expect(fetchData).toHaveBeenCalledTimes(1);
      const [, init] = fetchData.mock.calls[0];
      expect(init.headers.Authorization).toBe(authorization);
      expect(JSON.parse(init.body)).toMatchObject({
        text,
        source_lang: "ZH",
        target_lang: "ZH-HANT",
      });
      expect(results).toEqual([{ id: 0, result: ["繁體譯文", "ZH"] }]);
    }
  );
});
