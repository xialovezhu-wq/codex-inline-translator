import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getSettingsState,
  setSettingsState,
} from '../../apps/extension/src/background/settings/settingsStore';
import {
  extensionControlStateStorageKey,
  extensionInterfacePreferencesStorageKey,
  extensionProviderCredentialsStorageKey,
  extensionTranslationDefaultsStorageKey,
} from '../../apps/extension/src/shared/config';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('settings store atomic commit', () => {
  it('reads the head and sections together and retries same-revision generation changes', async () => {
    vi.resetModules();
    const { getSettingsState: read } = await import('../../apps/extension/src/background/settings/settingsStore');
    const head = extensionControlStateStorageKey;
    const sections = (generation: string) => [
      extensionTranslationDefaultsStorageKey,
      extensionInterfacePreferencesStorageKey,
      extensionProviderCredentialsStorageKey,
    ].map(key => key + '.' + generation);
    const section = (value: unknown) => ({ schemaVersion: 1, value });
    function committed(generation: string) {
      const [translation, preferences, credentials] = sections(generation);
      return {
        [head]: { schemaVersion: 1, revision: 7, generation },
        [translation]: section({ targetLang: generation === 'A' ? 'zh-CHS' : 'zh-CHT' }),
        [preferences]: section({ showElapsedTime: generation !== 'A' }),
        [credentials]: section({ deepseek: 'fixture-' + generation }),
      };
    }
    let storage: Record<string, unknown> = committed('A');
    let commitOnRead = false;
    const get = vi.fn((keys: string[], callback: (items: Record<string, unknown>) => void) => {
      const entries = Object.entries(storage).filter(([key]) => keys.includes(key));
      if (commitOnRead) {
        storage = committed('B'); // Another writer removes all of A after we read its head.
        commitOnRead = false;
      }
      callback(Object.fromEntries(entries));
    });
    vi.stubGlobal('chrome', { runtime: {}, storage: { local: { get } } });
    expect((await read()).settings.targetLang).toBe('zh-CHS');

    get.mockClear();
    commitOnRead = true;
    await expect(read()).resolves.toMatchObject({
      revision: 7,
      settings: { targetLang: 'zh-CHT', showElapsedTime: true, llmProfiles: { deepseek: { apiKey: 'fixture-B' } } },
    });
    expect(get.mock.calls.map(([keys]) => [...keys].sort())).toEqual([
      [head], [...sections('A'), head].sort(), [...sections('B'), head].sort(),
    ]);
  });

  it('keeps the previous generation visible when a section write fails', async () => {
    const storage: Record<string, unknown> = {};
    const runtime: { lastError?: { message: string } } = {};
    let failPreferenceWrite = false;
    vi.stubGlobal('chrome', {
      runtime,
      storage: {
        local: {
          get(keys: string[], callback: (items: Record<string, unknown>) => void) {
            callback(Object.fromEntries(keys.filter(key => key in storage).map(key => [key, storage[key]])));
          },
          set(items: Record<string, unknown>, callback: () => void) {
            const key = Object.keys(items)[0]!;
            if (failPreferenceWrite && key.startsWith(`${extensionInterfacePreferencesStorageKey}.`)) {
              runtime.lastError = { message: 'preference write failed' };
              callback();
              delete runtime.lastError;
              return;
            }
            Object.assign(storage, items);
            callback();
          },
          remove(keys: string[], callback: () => void) {
            for (const key of keys) delete storage[key];
            callback();
          },
        },
      },
    });

    const initial = await getSettingsState();
    const initialHead = storage[extensionControlStateStorageKey];
    failPreferenceWrite = true;

    await expect(setSettingsState({
      settings: { ...initial.settings, targetLang: 'zh-CHT' },
      revision: initial.revision + 1,
    })).rejects.toThrow('preference write failed');

    expect(storage[extensionControlStateStorageKey]).toEqual(initialHead);
    await expect(getSettingsState()).resolves.toMatchObject({
      revision: initial.revision,
      settings: { targetLang: initial.settings.targetLang },
    });
  });
});
