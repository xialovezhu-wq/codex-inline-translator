import { getExtensionApi } from '../../shared/extensionRuntime';

export function storageGet(key: string): Promise<unknown>;
export function storageGet(keys: string[]): Promise<Record<string, unknown>>;
export function storageGet(key: string | string[]): Promise<unknown> {
  const many = Array.isArray(key);
  const chromeApi = getExtensionApi();
  if (!chromeApi?.storage?.local?.get) {
    return Promise.resolve(many ? {} : undefined);
  }
  return new Promise((resolve, reject) => {
    chromeApi.storage?.local?.get?.(many ? key : [key], (items: Record<string, unknown>) => {
      const lastError = chromeApi.runtime?.lastError;
      if (lastError?.message) {
        reject(new Error(lastError.message));
        return;
      }
      resolve(many ? items : items[key]);
    });
  });
}

export function storageSet(key: string, value: unknown): Promise<void> {
  const chromeApi = getExtensionApi();
  if (!chromeApi?.storage?.local?.set) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    chromeApi.storage?.local?.set?.({ [key]: value }, () => {
      const lastError = chromeApi.runtime?.lastError;
      if (lastError?.message) {
        reject(new Error(lastError.message));
        return;
      }
      resolve();
    });
  });
}

export function storageRemove(keys: string | string[]): Promise<void> {
  const chromeApi = getExtensionApi();
  if (!chromeApi?.storage?.local?.remove) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    chromeApi.storage?.local?.remove?.(Array.isArray(keys) ? keys : [keys], () => {
      const lastError = chromeApi.runtime?.lastError;
      if (lastError?.message) {
        reject(new Error(lastError.message));
        return;
      }
      resolve();
    });
  });
}
