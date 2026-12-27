import { act } from "react";
import { createRoot } from "react-dom/client";
import {
  DEFAULT_API_SETTING,
  DEFAULT_BATCH_PROMPT_SLUG,
  OPT_TRANS_CODEX,
  OPT_TRANS_MICROSOFT,
  OPT_TRANS_OPENAI,
} from "../config";
import { useApiList } from "./Api";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let mockSetting;
const mockUpdateSetting = jest.fn();

jest.mock("./Setting", () => ({
  useSetting: () => ({
    setting: mockSetting,
    updateSetting: mockUpdateSetting,
  }),
}));

function renderApiList() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const hookResult = {};

  function TestComponent() {
    Object.assign(hookResult, useApiList());
    return null;
  }

  act(() => {
    root.render(<TestComponent />);
  });

  return {
    hookResult,
    unmount: () => {
      act(() => root.unmount());
      container.remove();
    },
  };
}

describe("useApiList", () => {
  const savedApi = Object.freeze({
    apiSlug: "office",
    apiType: OPT_TRANS_MICROSOFT,
    url: "https://office.example/translate",
    modelListUrl: "",
  });
  const originalCrypto = Object.getOwnPropertyDescriptor(globalThis, "crypto");

  beforeEach(() => {
    mockUpdateSetting.mockReset();
    mockSetting = { transApis: [] };
    Object.defineProperty(globalThis, "crypto", {
      configurable: true,
      value: { randomUUID: jest.fn() },
    });
  });

  afterEach(() => {
    if (originalCrypto) {
      Object.defineProperty(globalThis, "crypto", originalCrypto);
    } else {
      delete globalThis.crypto;
    }
  });

  test("does not append missing default APIs on mount", () => {
    mockSetting = { transApis: [savedApi] };
    const host = renderApiList();

    expect(host.hookResult.transApis).toEqual([savedApi]);
    expect(mockUpdateSetting).not.toHaveBeenCalled();
    host.unmount();
  });

  test("normalizes missing legacy fields in memory without writing settings", () => {
    const legacyOpenAi = Object.freeze({
      apiSlug: "saved-openai",
      apiType: OPT_TRANS_OPENAI,
      model: "gpt-5.6-sol",
      thinkingMode: "enabled",
    });
    mockSetting = { transApis: [legacyOpenAi] };
    const host = renderApiList();

    expect(host.hookResult.transApis).toEqual([
      { ...legacyOpenAi, modelListUrl: "", thinkingEffort: null },
    ]);
    expect(mockUpdateSetting).not.toHaveBeenCalled();
    host.unmount();
  });

  function addNewApi(apiType) {
    globalThis.crypto.randomUUID
      .mockReturnValueOnce("12345678-1234-1234-1234-123456789abc")
      .mockReturnValueOnce("abcdefab-cdef-cdef-cdef-abcdefabcdef");
    mockSetting = { keep: true, transApis: [savedApi] };
    const host = renderApiList();

    expect(mockUpdateSetting).not.toHaveBeenCalled();
    act(() => host.hookResult.addApi(apiType));

    expect(mockUpdateSetting).toHaveBeenCalledTimes(1);
    const update = mockUpdateSetting.mock.calls[0][0];
    const next = update(mockSetting);
    expect(next).toEqual({
      keep: true,
      transApis: [
        savedApi,
        expect.objectContaining({
          apiSlug: `${apiType}_abcdefab-cdef-cdef-cdef-abcdefabcdef`,
          apiName: `${apiType}_12345678`,
          apiType,
        }),
      ],
    });
    host.unmount();
    return next.transApis[1];
  }

  test("adds the CodexPro preset only after user action", () => {
    expect(addNewApi(OPT_TRANS_CODEX)).toMatchObject({
      isDisabled: false,
      useBatchFetch: false,
      batchPromptSlug: DEFAULT_BATCH_PROMPT_SLUG,
    });
  });

  test("saves only the new OpenAI instance identity without a preset", () => {
    expect(addNewApi(OPT_TRANS_OPENAI)).toStrictEqual({
      apiSlug: "OpenAI_abcdefab-cdef-cdef-cdef-abcdefabcdef",
      apiName: "OpenAI_12345678",
      apiType: "OpenAI",
    });
  });

  test("deletes only the selected preset without creating deletion markers", () => {
    const copy = { ...DEFAULT_API_SETTING, apiSlug: "personal-codex" };
    mockSetting = {
      keep: true,
      transApis: [DEFAULT_API_SETTING, copy, savedApi],
    };
    const host = renderApiList();

    act(() => host.hookResult.deleteApis([OPT_TRANS_CODEX]));

    expect(mockUpdateSetting).toHaveBeenCalledTimes(1);
    const update = mockUpdateSetting.mock.calls[0][0];
    const next = update(mockSetting);
    expect(next).toEqual({ keep: true, transApis: [copy, savedApi] });
    expect(next).not.toHaveProperty("deletedTransApiSlugs");
    host.unmount();
  });
});
