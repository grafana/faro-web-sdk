import { faro } from '@grafana/faro-core';

import { isWorker } from './worker';

export const webStorageType = {
  session: 'sessionStorage',
  local: 'localStorage',
} as const;

type StorageMechanism = (typeof webStorageType)[keyof typeof webStorageType];

// Workers have no Web Storage. Keeping items in memory lets session lifecycle code run unchanged.
const workerMemoryStorage: Record<StorageMechanism, Map<string, string>> = {
  sessionStorage: new Map(),
  localStorage: new Map(),
};

function getWorkerMemoryStorage(webStorageMechanism: StorageMechanism): Map<string, string> | undefined {
  return isWorker() ? workerMemoryStorage[webStorageMechanism] : undefined;
}

/**
 * Check if selected web storage mechanism is available.
 * @param type storage mechanism to test availability for.
 * @returns
 */
export function isWebStorageAvailable(type: StorageMechanism): boolean {
  if (typeof window === 'undefined') {
    return false;
  }

  try {
    let storage;
    storage = window[type];

    const testItem = '__faro_storage_test__';
    storage.setItem(testItem, testItem);
    storage.removeItem(testItem);
    return true;
  } catch (error) {
    // the above can throw
    faro.internalLogger?.info(`Web storage of type ${type} is not available. Reason: ${error}`);
    return false;
  }
}

/**
 * Get item from SessionStorage or LocalStorage.
 * @param key: the item key.
 * @param webStorageMechanism: wether the item shall be received form local storage or session storage. Defaults to local storage.
 */
export function getItem(key: string, webStorageMechanism: StorageMechanism): string | null {
  if (isWebStorageTypeAvailable(webStorageMechanism)) {
    return window[webStorageMechanism].getItem(key);
  }

  return getWorkerMemoryStorage(webStorageMechanism)?.get(key) ?? null;
}

/**
 * Store item in SessionStorage or LocalStorage.
 * @param key: the item key.
 * @param value: the item data.
 * @param webStorageMechanism: wether the item shall be received form local storage or session storage. Defaults to local storage.
 */
export function setItem(key: string, value: string, webStorageMechanism: StorageMechanism): void {
  if (isWebStorageTypeAvailable(webStorageMechanism)) {
    try {
      window[webStorageMechanism].setItem(key, value);
    } catch (_error) {
      // do nothing
    }
    return;
  }

  getWorkerMemoryStorage(webStorageMechanism)?.set(key, value);
}

/**
 * Remove item from SessionStorage or LocalStorage.
 * @param key: the item key.
 * @param webStorageMechanism: wether the item shall be received form local storage or session storage. Defaults to local storage.
 */
export function removeItem(key: string, webStorageMechanism: StorageMechanism): void {
  if (isWebStorageTypeAvailable(webStorageMechanism)) {
    window[webStorageMechanism].removeItem(key);
    return;
  }

  getWorkerMemoryStorage(webStorageMechanism)?.delete(key);
}

export const isLocalStorageAvailable: boolean = isWebStorageAvailable(webStorageType.local);
export const isSessionStorageAvailable: boolean = isWebStorageAvailable(webStorageType.session);

function isWebStorageTypeAvailable(webStorageMechanism: StorageMechanism) {
  if (webStorageMechanism === webStorageType.local) {
    return isLocalStorageAvailable;
  }

  if (webStorageMechanism === webStorageType.session) {
    return isSessionStorageAvailable;
  }

  return false;
}

/** Whether items of this storage type are kept, either in Web Storage or in worker memory. */
export function canStoreItems(webStorageMechanism: StorageMechanism): boolean {
  return isWebStorageTypeAvailable(webStorageMechanism) || getWorkerMemoryStorage(webStorageMechanism) !== undefined;
}

export function __resetWorkerMemoryStorageForTests(): void {
  workerMemoryStorage.sessionStorage.clear();
  workerMemoryStorage.localStorage.clear();
}
