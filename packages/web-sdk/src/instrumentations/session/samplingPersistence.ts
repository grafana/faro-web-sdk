import { deepEqual, stringifyExternalJson } from '@grafana/faro-core';

import { isLocalStorageAvailable, isSessionStorageAvailable, trySetItem, webStorageType } from '../../utils/webStorage';

import { STORAGE_KEY } from './sessionManager/sessionConstants';
import { isUserSessionValid } from './sessionManager/sessionManagerUtils';
import type { FaroUserSession } from './sessionManager/types';

export type Owner = Pick<FaroUserSession, 'sessionId' | 'started'>;
export type SaveResult = 'saved' | 'unavailable' | 'failed';

export function sameOwner(a: Owner | undefined, b: Owner): boolean {
  return a?.sessionId === b.sessionId && a.started === b.started;
}

function sameRecord(a: FaroUserSession | null, b: FaroUserSession | null): boolean {
  return a && b ? sameOwner(a, b) && a.isSampled === b.isSampled && deepEqual(a.sampling, b.sampling) : a === b;
}

/** Adaptive sessions only. All writers, including activity and metadata, see the same local fallback. */
export class SamplingPersistence {
  private readonly available: boolean;
  private readonly storageType: 'localStorage' | 'sessionStorage';
  private previous: FaroUserSession | null = null;
  private local?: FaroUserSession;
  private readFailed = false;
  private warned = false;

  constructor(
    private readonly fetchStored: () => FaroUserSession | null,
    persistent: boolean,
    private readonly warn: () => void
  ) {
    this.available = persistent ? isLocalStorageAvailable : isSessionStorageAvailable;
    this.storageType = persistent ? webStorageType.local : webStorageType.session;
  }

  private report(): void {
    if (!this.warned) {
      this.warned = true;
      this.warn();
    }
  }

  fetchUserSession = (): FaroUserSession | null => {
    if (this.available) {
      try {
        const stored = this.fetchStored();
        this.readFailed = false;
        // A failed write must not mask another owner's session or a different shared verdict.
        if (this.local && !sameRecord(stored, this.previous)) {
          this.local = undefined;
        } else if (this.local && stored && sameOwner(stored, this.local)) {
          // Keep the unsaved decision but respect independent activity and metadata changes.
          this.local = {
            ...stored,
            sampling: this.local.sampling,
            isSampled: this.local.isSampled,
            lastActivity: Math.max(stored.lastActivity, this.local.lastActivity),
            sessionMeta: deepEqual(stored.sessionMeta, this.previous?.sessionMeta)
              ? this.local.sessionMeta
              : stored.sessionMeta,
          };
        }
        this.previous = stored;
      } catch {
        this.readFailed = true;
        this.report();
      }
    }
    const session = this.local ?? this.previous;
    // A resumed session is mutable during its creation notification.
    return session && (this.local || this.readFailed) ? { ...session } : session;
  };

  storeUserSession = (session: FaroUserSession): SaveResult => {
    const value = stringifyExternalJson(session);
    const saved = this.available && !this.readFailed && trySetItem(STORAGE_KEY, value, this.storageType);
    if (saved) {
      this.previous = JSON.parse(value);
      this.local = undefined;
      this.warned = false;
      return 'saved';
    }
    this.local = JSON.parse(value);
    this.report();
    return this.available && !this.readFailed ? 'failed' : 'unavailable';
  };

  /** Merge only the field this writer owns. A storage event can still race the final write. */
  refresh = (session: FaroUserSession, field: 'lastActivity' | 'sessionMeta'): void => {
    const latest = this.fetchUserSession();
    if (!latest || !sameOwner(latest, session) || !isUserSessionValid(latest)) {
      return;
    }
    if (field === 'lastActivity') {
      this.storeUserSession({ ...latest, lastActivity: Math.max(latest.lastActivity, session.lastActivity) });
    } else {
      this.storeUserSession({ ...latest, sessionMeta: session.sessionMeta });
    }
  };
}
