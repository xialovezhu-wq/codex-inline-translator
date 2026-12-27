import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleLlmChatCompletions } from '../../apps/extension/src/background/providers/providerService';
import { createInProcessPipelineHostDependencies } from '../../apps/extension/src/background/localPipeline/inProcessPipelineHostDependencies';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function stubProviderApis(granted: boolean) {
  const fetchSpy = vi.fn();
  const runtimeSendMessage = vi.fn();
  const contains = vi.fn((_request: unknown, callback: (result: boolean) => void) => {
    callback(granted);
  });
  vi.stubGlobal('fetch', fetchSpy);
  vi.stubGlobal('chrome', {
    runtime: {
      sendMessage: runtimeSendMessage,
      getURL: (path: string) => `moz-extension://test/${path}`,
    },
    commands: {
      openShortcutSettings: async () => undefined,
    },
    storage: {
      local: {
        get(_keys: unknown, callback: (items: Record<string, unknown>) => void) {
          callback({});
        },
      },
    },
    permissions: { contains },
  });
  return { fetchSpy, runtimeSendMessage, contains };
}

describe('provider authentication consent gate', () => {
  it('does not start a provider network request after permission denial or revocation', async () => {
    const { fetchSpy, runtimeSendMessage, contains } = stubProviderApis(false);

    await expect(handleLlmChatCompletions({
      type: 'mt:llm-chat-completions',
      body: {
        model: 'deepseek-chat',
        messages: [{ role: 'user', content: 'test' }],
      },
    })).rejects.toMatchObject({
      code: 'EXTENSION_PERMISSION_DENIED',
      request: { data_collection: ['authenticationInfo'] },
    });
    expect(contains).toHaveBeenCalledWith({ data_collection: ['authenticationInfo'] }, expect.any(Function));
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(runtimeSendMessage).not.toHaveBeenCalled();
  });

  it.each([false, true])('rejects external in-process translation with permission granted = %s', async (granted) => {
    const { fetchSpy, runtimeSendMessage } = stubProviderApis(granted);
    const dependencies = createInProcessPipelineHostDependencies();

    await expect(dependencies.translationTransport?.requestChatCompletion({
      body: {
        model: 'deepseek-chat',
        messages: [{ role: 'user', content: 'test' }],
      },
      proxyConfig: {
        provider: 'deepseek',
        authMode: 'api_key',
        baseUrl: 'https://api.deepseek.com/',
      },
      diagnosticRunId: 'run-external-provider',
    })).rejects.toThrow(/^本地版本仅允许 Codex 订阅翻译$/);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(runtimeSendMessage).not.toHaveBeenCalled();
  });
});
