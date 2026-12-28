import { faro, stringifyExternalJson } from '@grafana/faro-core';

import { getItem, removeItem, setItem, webStorageType } from '../../../utils/webStorage';

import { createSessionManager } from './createSessionManager';
import { STORAGE_KEY } from './sessionConstants';
import type { FaroUserSession, SessionContext } from './types';

export class VolatileSessionsManager {
  private static storageTypeSession = webStorageType.session;
  isAdopting: () => boolean;
  private updateUserSession: ReturnType<typeof createSessionManager>['updateSession'];
  recordActivity: (sessionId: string) => void;

  constructor(context: SessionContext = faro) {
    const manager = createSessionManager(VolatileSessionsManager, context);
    this.isAdopting = manager.isAdopting;
    this.updateUserSession = manager.updateSession;
    this.recordActivity = manager.recordActivity;
  }

  updateSession = ({ refreshActivity = true }: { refreshActivity?: boolean } = {}): void =>
    this.updateUserSession({ refreshActivity });

  static removeUserSession(): void {
    removeItem(STORAGE_KEY, VolatileSessionsManager.storageTypeSession);
  }

  static storeUserSession(session: FaroUserSession): void {
    setItem(STORAGE_KEY, stringifyExternalJson(session), VolatileSessionsManager.storageTypeSession);
  }

  static fetchUserSession(): FaroUserSession | null {
    const storedSession = getItem(STORAGE_KEY, VolatileSessionsManager.storageTypeSession);

    if (storedSession) {
      try {
        return JSON.parse(storedSession) as FaroUserSession;
      } catch {
        return null;
      }
    }

    return null;
  }
}
