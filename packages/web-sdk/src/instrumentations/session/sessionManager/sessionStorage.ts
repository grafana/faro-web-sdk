import { stringifyExternalJson } from '@grafana/faro-core';

import { getItem, removeItem, setItem, webStorageType } from '../../../utils/webStorage';

import { STORAGE_KEY } from './sessionConstants';
import type { FaroUserSession } from './types';

export interface SessionStorage {
  fetchUserSession(): FaroUserSession | null;
  storeUserSession(session: FaroUserSession): void;
  removeUserSession(): void;
}

export function normalizeStorageNamespace(storageNamespace?: string): string | undefined {
  return storageNamespace?.trim() || undefined;
}

export function createSessionStorage(persistent: boolean, storageNamespace?: string): SessionStorage {
  const namespace = normalizeStorageNamespace(storageNamespace);
  const type = persistent ? webStorageType.local : webStorageType.session;
  const key = namespace ? `${STORAGE_KEY}.${namespace}` : STORAGE_KEY;

  return {
    fetchUserSession(): FaroUserSession | null {
      const stored = getItem(key, type);
      return stored ? JSON.parse(stored) : null;
    },
    storeUserSession(session: FaroUserSession): void {
      setItem(key, stringifyExternalJson(session), type);
    },
    removeUserSession(): void {
      removeItem(key, type);
    },
  };
}
