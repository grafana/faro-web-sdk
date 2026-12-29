import { faro } from '@grafana/faro-core';
import type { MetaSession } from '@grafana/faro-core';

import { STORAGE_UPDATE_DELAY } from './sessionConstants';
import {
  getSessionMetaUpdateHandler,
  getUserSessionActivityRecorder,
  getUserSessionUpdater,
} from './sessionManagerUtils';
import { createSessionStorage, type SessionStorage } from './sessionStorage';
import type { FaroUserSession, SessionContext } from './types';

const defaultStorage = createSessionStorage(true);

export class PersistentSessionsManager {
  readonly storage: SessionStorage;
  recordActivity: (sessionId: string) => void;
  private updateUserSession: ReturnType<typeof getUserSessionUpdater>;

  // Set only for the synchronous span of an adopting setSession(); the session
  // instrumentation reads isAdopting() to suppress its lifecycle event.
  private adopting = false;

  isAdopting = (): boolean => this.adopting;

  private adoptSession = (sessionMeta: MetaSession): void => {
    this.adopting = true;
    try {
      this.context.api?.setSession(sessionMeta);
    } finally {
      this.adopting = false;
    }
  };

  constructor(private readonly context: SessionContext = faro) {
    this.storage = createSessionStorage(true, context.config?.sessionTracking?.storageNamespace);
    this.recordActivity = getUserSessionActivityRecorder({ ...this.storage, updateInterval: STORAGE_UPDATE_DELAY });
    this.updateUserSession = getUserSessionUpdater(
      {
        ...this.storage,
        adoptSession: this.adoptSession,
        updateInterval: STORAGE_UPDATE_DELAY,
      },
      context
    );

    this.init();
  }

  static removeUserSession(): void {
    defaultStorage.removeUserSession();
  }

  static storeUserSession(session: FaroUserSession): void {
    defaultStorage.storeUserSession(session);
  }

  static fetchUserSession(): FaroUserSession | null {
    return defaultStorage.fetchUserSession();
  }

  updateSession = ({ refreshActivity = true }: { refreshActivity?: boolean } = {}): void =>
    this.updateUserSession({ refreshActivity });

  private init(): void {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        this.updateSession({ refreshActivity: false });
        const sessionId = this.context.api?.getSession()?.id;
        if (sessionId) {
          this.recordActivity(sessionId);
        }
      }
    });

    // Users can call the setSession() method, so we need to sync this with the local storage session
    this.context.metas.addListener(getSessionMetaUpdateHandler(this.storage, this.context));
  }
}
