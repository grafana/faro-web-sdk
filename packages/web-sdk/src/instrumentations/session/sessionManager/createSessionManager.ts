import type { Metas } from '@grafana/faro-core';

import type { SessionSampling } from '../samplingAdapter';

import { STORAGE_KEY, STORAGE_UPDATE_DELAY } from './sessionConstants';
import {
  getSessionMetaUpdateHandler,
  getUserSessionActivityRecorder,
  getUserSessionUpdater,
} from './sessionManagerUtils';
import type { SessionContext, SessionManager } from './types';

// Fetch has the sending instance's metas but no reference to its API.
const sessionExtensions = new WeakMap<Metas, () => void>();

export function getSessionExtension(metas: Metas): (() => void) | undefined {
  return sessionExtensions.get(metas);
}

interface Manager {
  isAdopting: () => boolean;
  updateSession: (options?: { refreshActivity?: boolean }) => void;
  recordActivity: (sessionId: string) => void;
  destroy: () => void;
}

/** Both storage mechanisms have the same lifecycle. Only persistent sessions listen to other tabs. */
export function createSessionManager(
  storage: SessionManager,
  context: SessionContext,
  sampling?: SessionSampling
): Manager {
  const persistence = sampling?.storage ?? storage;
  const options = {
    sampling,
    fetchUserSession: persistence.fetchUserSession,
    storeUserSession: persistence.storeUserSession,
    updateInterval: STORAGE_UPDATE_DELAY,
  };
  let adopting = false;
  const updateSession = getUserSessionUpdater(
    {
      ...options,
      adoptSession(meta) {
        adopting = true;
        try {
          context.api?.setSession(meta);
        } finally {
          adopting = false;
        }
      },
    },
    context
  );
  const recordActivity = getUserSessionActivityRecorder(options);
  const sync = getSessionMetaUpdateHandler(options, context);
  const onMeta: typeof sync = (meta) => {
    if (!sampling || (!adopting && !sampling.blocked())) {
      sync(meta);
    }
  };

  const onVisible = () => {
    if (document.visibilityState === 'visible') {
      updateSession({ refreshActivity: false, forceRead: !!sampling });
      const sessionId = context.api?.getSession()?.id;
      if (sessionId && !sampling) {
        recordActivity(sessionId);
      }
    }
  };
  const onStorage = (event: StorageEvent) => {
    if (event.key === STORAGE_KEY && (!event.storageArea || event.storageArea === window.localStorage)) {
      updateSession({ refreshActivity: false, forceRead: true, readOnly: true });
    }
  };

  document.addEventListener('visibilitychange', onVisible);
  context.metas.addListener(onMeta);
  if (sampling) {
    sessionExtensions.set(context.metas, () => {
      if (!sampling.blocked()) {
        updateSession({ forceSessionExtend: true });
      }
    });
  }
  if (sampling && context.config.sessionTracking?.persistent) {
    window.addEventListener('storage', onStorage);
  }
  return {
    isAdopting: () => adopting,
    updateSession,
    recordActivity,
    destroy() {
      if (sampling) {
        sessionExtensions.delete(context.metas);
      }
      context.metas.removeListener(onMeta);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('storage', onStorage);
    },
  };
}
