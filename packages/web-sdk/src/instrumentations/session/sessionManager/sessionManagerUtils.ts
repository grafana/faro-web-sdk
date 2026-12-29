import { dateNow, deepEqual, EVENT_OVERRIDES_SERVICE_NAME, faro, genShortID, isEmpty } from '@grafana/faro-core';
import type { Meta, MetaOverrides } from '@grafana/faro-core';
import { getInternalMetas } from '@grafana/faro-core/internal';

import { isLocalStorageAvailable, isSessionStorageAvailable } from '../../../utils';

import { SESSION_EXPIRATION_TIME, SESSION_INACTIVITY_TIME } from './sessionConstants';
import type { SessionStorage } from './sessionStorage';
import type { FaroUserSession, SessionContext } from './types';

// Transports share metas with their owning instrumentation, but have no session API of their own.
export const sessionContexts: WeakMap<SessionContext['metas'], { owner: SessionContext; storage: SessionStorage }> =
  new WeakMap();

type CreateUserSessionObjectParams = {
  sessionId?: string;
  started?: number;
  lastActivity?: number;
  sampling?: unknown;
};

export function createUserSessionObject(
  { sessionId, started, lastActivity, sampling }: CreateUserSessionObjectParams = {},
  context: SessionContext = faro
): FaroUserSession {
  const now = dateNow();

  const generateSessionId = context.config?.sessionTracking?.generateSessionId;

  if (sessionId == null) {
    sessionId = typeof generateSessionId === 'function' ? generateSessionId() : genShortID();
  }

  return {
    sessionId,
    lastActivity: lastActivity ?? now,
    started: started ?? now,
    ...(sampling === undefined ? {} : { sampling }),
  };
}

export function isUserSessionValid(session: FaroUserSession | null): boolean {
  if (session == null) {
    return false;
  }

  const now = dateNow();
  const lifetimeValid = now - session.started < SESSION_EXPIRATION_TIME;

  if (!lifetimeValid) {
    return false;
  }

  const inactivityPeriodValid = now - session.lastActivity < SESSION_INACTIVITY_TIME;
  return inactivityPeriodValid;
}

type GetUserSessionUpdaterParams = {
  storeUserSession: (session: FaroUserSession) => void;
  fetchUserSession: () => FaroUserSession | null;
  // Silently adopt another tab's session into in-memory metas (cross-tab sync).
  // Optional: only the valid (non-force-extend) branch uses it.
  adoptSession?: (sessionMeta: NonNullable<FaroUserSession['sessionMeta']>) => void;
  updateInterval?: number;
};

type UpdateSessionParams = { forceSessionExtend?: boolean; refreshActivity?: boolean };

export function getUserSessionUpdater(
  { fetchUserSession, storeUserSession, adoptSession, updateInterval = 0 }: GetUserSessionUpdaterParams,
  context: SessionContext = faro
): (options?: UpdateSessionParams) => void {
  let nextUpdate = 0;
  return function updateSession({
    forceSessionExtend = false,
    refreshActivity = true,
  }: UpdateSessionParams = {}): void {
    if (!fetchUserSession || !storeUserSession) {
      return;
    }

    const now = dateNow();
    if (!forceSessionExtend && now < nextUpdate && nextUpdate - now <= updateInterval) {
      return;
    }

    const sessionTrackingConfig = context.config.sessionTracking;
    const isPersistentSessions = sessionTrackingConfig?.persistent;

    if ((isPersistentSessions && !isLocalStorageAvailable) || (!isPersistentSessions && !isSessionStorageAvailable)) {
      return;
    }

    const sessionFromStorage = fetchUserSession();
    // Bound checks by both expiry deadlines. A backward clock adjustment must
    // not turn the storage interval into a long suspension of reconciliation.
    nextUpdate = Math.min(
      now + updateInterval,
      (sessionFromStorage?.started ?? now) + SESSION_EXPIRATION_TIME,
      (sessionFromStorage?.lastActivity ?? now) + SESSION_INACTIVITY_TIME
    );

    if (forceSessionExtend === false && isUserSessionValid(sessionFromStorage)) {
      // Another tab rotated the shared session; adopt it so we stop emitting the stale id.
      const inMemorySessionId = context.metas.value.session?.id;
      if (
        adoptSession != null &&
        sessionFromStorage!.sessionMeta != null &&
        sessionFromStorage!.sessionId !== inMemorySessionId
      ) {
        getInternalMetas(context.metas).notifySessionCreated(sessionFromStorage!, 'resume');
        if (refreshActivity) {
          storeUserSession({ ...sessionFromStorage!, lastActivity: now });
        }
        adoptSession(sessionFromStorage!.sessionMeta);
      } else if (refreshActivity) {
        storeUserSession({ ...sessionFromStorage!, lastActivity: now });
      }
    } else {
      let newSession = addSessionMetadataToNextSession(
        createUserSessionObject({}, context),
        sessionFromStorage,
        context
      );
      nextUpdate = now + updateInterval;

      getInternalMetas(context.metas).notifySessionCreated(newSession, 'rotate');
      storeUserSession(newSession);

      context.api?.setSession(newSession.sessionMeta);
      sessionTrackingConfig?.onSessionChange?.(sessionFromStorage?.sessionMeta ?? null, newSession.sessionMeta!);
    }
  };
}

export function getUserSessionActivityRecorder({
  fetchUserSession,
  storeUserSession,
  updateInterval = 0,
}: Pick<GetUserSessionUpdaterParams, 'fetchUserSession' | 'storeUserSession' | 'updateInterval'>): (
  sessionId: string
) => void {
  let lastSessionId: string | undefined;
  let nextUpdate = 0;

  return (sessionId) => {
    const now = dateNow();
    if (sessionId === lastSessionId && now < nextUpdate && nextUpdate - now <= updateInterval) {
      return;
    }
    lastSessionId = sessionId;
    nextUpdate = now + updateInterval;
    const session = fetchUserSession();
    // Accepted old batches must not refresh a replacement session or resurrect
    // an expired one. This path records activity only; it never rotates.
    if (session?.sessionId !== sessionId || !isUserSessionValid(session)) {
      return;
    }
    storeUserSession({ ...session, lastActivity: now });
  };
}

export function addSessionMetadataToNextSession(
  newSession: FaroUserSession,
  previousSession: FaroUserSession | null,
  context: SessionContext = faro
): FaroUserSession & { sessionMeta: NonNullable<FaroUserSession['sessionMeta']> } {
  const sessionWithMeta: FaroUserSession & { sessionMeta: NonNullable<FaroUserSession['sessionMeta']> } = {
    ...newSession,
    sessionMeta: {
      id: newSession.sessionId,
      attributes: removeUndefinedValues({
        ...context.config.sessionTracking?.session?.attributes,
        ...(context.metas.value.session?.attributes ?? {}),
      }),
    },
  };
  if (Object.keys(sessionWithMeta.sessionMeta.attributes ?? {}).length === 0) {
    delete sessionWithMeta.sessionMeta.attributes;
  }

  const overrides = context.metas.value.session?.overrides ?? previousSession?.sessionMeta?.overrides;
  if (!isEmpty(overrides)) {
    sessionWithMeta.sessionMeta.overrides = overrides;
  }

  const previousSessionId = previousSession?.sessionId;
  if (previousSessionId != null) {
    sessionWithMeta.sessionMeta.attributes ??= {};
    sessionWithMeta.sessionMeta.attributes['previousSession'] = previousSessionId;
  }

  return sessionWithMeta;
}

type GetUserSessionMetaUpdateHandlerParams = {
  storeUserSession: (session: FaroUserSession) => void;
  fetchUserSession: () => FaroUserSession | null;
};

export function getSessionMetaUpdateHandler(
  { fetchUserSession, storeUserSession }: GetUserSessionMetaUpdateHandlerParams,
  context: SessionContext = faro
) {
  let isSyncing = false;

  return function syncSessionIfChangedExternally(meta: Meta): void {
    if (isSyncing) {
      return;
    }
    const session = meta.session;
    const sessionFromSessionStorage = fetchUserSession();

    let sessionId = session?.id;
    const sessionAttributes = session?.attributes;
    const sessionOverrides = session?.overrides;

    const storedSessionMeta = sessionFromSessionStorage?.sessionMeta;
    const storedSessionMetaOverrides = storedSessionMeta?.overrides;

    const hasSessionOverridesChanged = !!sessionOverrides && !deepEqual(sessionOverrides, storedSessionMetaOverrides);
    const hasAttributesChanged = !!sessionAttributes && !deepEqual(sessionAttributes, storedSessionMeta?.attributes);
    const hasSessionIdChanged = !!session && sessionId !== sessionFromSessionStorage?.sessionId;

    if (hasSessionIdChanged || hasAttributesChanged || hasSessionOverridesChanged) {
      const isCurrentSession = sessionFromSessionStorage != null && sessionId === sessionFromSessionStorage.sessionId;
      const userSession = isCurrentSession
        ? addSessionMetadataToNextSession(sessionFromSessionStorage, sessionFromSessionStorage, context)
        : addSessionMetadataToNextSession(
            createUserSessionObject({ sessionId }, context),
            sessionFromSessionStorage,
            context
          );

      if (isCurrentSession && typeof userSession.isSampled === 'boolean') {
        userSession.sessionMeta.attributes ??= {};
        userSession.sessionMeta.attributes['isSampled'] = String(userSession.isSampled);
      }

      const storedPreviousSession = sessionFromSessionStorage?.sessionMeta?.attributes?.['previousSession'];
      if (isCurrentSession && storedPreviousSession != null && storedPreviousSession !== userSession.sessionId) {
        userSession.sessionMeta.attributes!['previousSession'] = storedPreviousSession;
      }
      if (userSession.sessionMeta.attributes?.['previousSession'] === userSession.sessionId) {
        delete userSession.sessionMeta.attributes['previousSession'];
      }

      if (!isCurrentSession) {
        getInternalMetas(context.metas).notifySessionCreated(userSession, 'explicit');
      }
      storeUserSession(userSession);
      sendOverrideEvent(context, hasSessionOverridesChanged, sessionOverrides, storedSessionMetaOverrides);

      isSyncing = true;
      try {
        context.api.setSession(userSession.sessionMeta);
      } finally {
        isSyncing = false;
      }
    }
  };
}

function removeUndefinedValues(obj: Record<string, string | undefined>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const key of Object.keys(obj)) {
    const value = obj[key];
    if (value !== undefined) {
      result[key] = value;
    }
  }
  return result;
}

function sendOverrideEvent(
  context: SessionContext,
  hasSessionOverridesChanged: boolean,
  sessionOverrides: MetaOverrides = {},
  storedSessionOverrides: MetaOverrides = {}
) {
  if (!hasSessionOverridesChanged) {
    return;
  }

  const serviceName = sessionOverrides.serviceName;
  const previousServiceName = storedSessionOverrides.serviceName ?? context.metas.value.app?.name ?? '';

  if (serviceName && serviceName !== previousServiceName) {
    context.api.pushEvent(EVENT_OVERRIDES_SERVICE_NAME, {
      serviceName,
      previousServiceName,
    });
  }
}
