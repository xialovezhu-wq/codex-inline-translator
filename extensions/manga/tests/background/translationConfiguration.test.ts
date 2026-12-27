import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createExtensionSettingsRepository,
} from '../../apps/extension/src/background/extensionControl/settingsRepository';
import {
  createTranslationConfigurationModule,
  TranslationConfigurationConflictError,
  TranslationConfigurationInvalidError,
} from '../../apps/extension/src/background/extensionControl/translationConfiguration';
import { localRequest } from '../../apps/extension/src/codex/bridge';
import { defaultExtensionSettings } from '../../apps/extension/src/shared/config';

vi.mock('../../apps/extension/src/codex/bridge', () => ({ localRequest: vi.fn() }));

function queueLocalState(model: string, readingDirection: 'rtl' | 'ltr', enabled = true) {
  vi.mocked(localRequest).mockImplementationOnce(async (path) => {
    expect(path).toBe('state');
    return { enabled, settings: { model, readingDirection } };
  });
}

afterEach(() => {
  vi.mocked(localRequest).mockReset();
});

function createHarness() {
  let settings = {
    ...defaultExtensionSettings,
    llmProfiles: {
      ...defaultExtensionSettings.llmProfiles,
      deepseek: {
        ...defaultExtensionSettings.llmProfiles.deepseek,
        apiKey: 'secret-key',
        modelPreset: 'deepseek-chat',
      },
    },
  };
  let revision = 7;
  const repository = createExtensionSettingsRepository({
    readState: async () => ({ settings, revision }),
    writeState: async (next) => {
      settings = next.settings;
      revision = next.revision;
    },
  });
  return {
    module: createTranslationConfigurationModule(repository),
  };
}

describe('TranslationConfigurationModule', () => {
  it('projects editable settings without exposing provider credentials', async () => {
    const { module } = createHarness();

    const projection = await module.read();

    expect(projection.revision).toBe(7);
    expect(projection.settings.llmProfiles.deepseek).toEqual({
      authMode: 'api_key',
      modelPreset: 'deepseek-chat',
      modelCustom: '',
      useCustomModel: false,
      customBaseUrl: '',
    });
    expect('apiKey' in projection.settings.llmProfiles.deepseek).toBe(false);
  });

  it('keeps an execution snapshot immutable when defaults change later', async () => {
    const { module } = createHarness();
    queueLocalState('model-a', 'rtl');
    const before = await module.prepareExecution();
    const projection = await module.read();

    await module.replace({
      ...projection.settings,
      targetLang: 'zh-CHT',
      showElapsedTime: true,
    }, projection.revision);

    queueLocalState('model-b', 'ltr');
    const after = await module.prepareExecution();
    expect(before).toMatchObject({
      revision: 7,
      pipelineConfig: { targetLang: 'zh-CHS', llmModel: 'model-a', readingDirection: 'rtl' },
      display: { showElapsedTime: false },
    });
    expect(after).toMatchObject({
      revision: 8,
      diagnosticSettings: { targetLang: 'zh-CHT' },
      pipelineConfig: { targetLang: 'zh-CHS', llmModel: 'model-b', readingDirection: 'ltr' },
      display: { showElapsedTime: true },
    });
  });

  it('uses the local pipeline even with saved Gemini whole-image settings', async () => {
    const { module } = createHarness();
    queueLocalState('local-model', 'rtl');
    const projection = await module.read();
    await module.replace({
      ...projection.settings,
      translator: 'llm',
      llmProvider: 'gemini',
      targetLang: 'zh-CHT',
      geminiAppModel: 'nano_banana_2',
      geminiAppPromptTemplate: 'translate to {targetLang}',
      geminiAppAuthMode: 'browser_session',
      llmProfiles: {
        ...projection.settings.llmProfiles,
        gemini: {
          ...projection.settings.llmProfiles.gemini,
          authMode: 'gemini_app',
        },
      },
    }, projection.revision);

    const snapshot = await module.prepareExecution();
    expect(snapshot).toMatchObject({
      kind: 'local-pipeline',
      diagnosticSettings: { llmProvider: 'gemini', llmAuthMode: 'gemini_app' },
      pipelineConfig: {
        sourceLang: 'auto',
        targetLang: 'zh-CHS',
        ocrEngine: 'native_auto',
        llmProvider: 'openai',
        llmAuthMode: 'openai_oauth',
        llmModel: 'local-model',
        readingDirection: 'rtl',
      },
    });
    expect(snapshot).not.toHaveProperty('wholeImage');
  });

  it('rejects preparation when local translation is disabled', async () => {
    const { module } = createHarness();
    queueLocalState('local-model', 'rtl', false);

    await expect(module.prepareExecution()).rejects.toBeInstanceOf(TranslationConfigurationInvalidError);
  });

  it('rejects a stale replacement instead of losing a concurrent update', async () => {
    const { module } = createHarness();
    const projection = await module.read();
    await module.replace({
      ...projection.settings,
      targetLang: 'zh-CHT',
    }, projection.revision);

    await expect(module.replace({
      ...projection.settings,
      processMode: 'erase',
    }, projection.revision)).rejects.toBeInstanceOf(
      TranslationConfigurationConflictError,
    );
  });
});
