import { dateNow, deepEqual, EVENT_OVERRIDES_SERVICE_NAME, faro, genShortID, isEmpty } from '@grafana/faro-core';
import type { Meta, MetaOverrides } from '@grafana/faro-core';
import { getInternalMetas, type SessionCreatedReason } from '@grafana/faro-core/internal';

import { isLocalStorageAvailable, isSessionStorageAvailable } from '../../../utils';
import type { SessionSampling } from '../samplingAdapter';

import { SESSION_EXPIRATION_TIME, SESSION_INACTIVITY_TIME } from './sessionConstants';
import type { FaroUserSession, SessionContext } from './types';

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

/** A session owner must accept the initial state before it can be stored or used. */
export function notifySessionCreated(
  context: SessionContext,
  session: FaroUserSession,
  reason: SessionCreatedReason,
  sampling?: SessionSampling
): boolean {
  getInternalMetas(context.metas).notifySessionCreated(session, reason);
  return !sampling?.blocked();
}

type GetUserSessionUpdaterParams = {
  storeUserSession: (session: FaroUserSession) => void;
  fetchUserSession: () => FaroUserSession | null;
  sampling?: SessionSampling;
  // Silently adopt another tab's session into in-memory metas (cross-tab sync).
  // Optional: only the valid (non-force-extend) branch uses it.
  adoptSession?: (sessionMeta: NonNullable<FaroUserSession['sessionMeta']>) => void;
  updateInterval?: number;
};

type UpdateSessionParams = {
  forceSessionExtend?: boolean;
  refreshActivity?: boolean;
  forceRead?: boolean;
  readOnly?: boolean;
};

export function getUserSessionUpdater(
  { fetchUserSession, storeUserSession, adoptSession, sampling, updateInterval = 0 }: GetUserSessionUpdaterParams,
  context: SessionContext = faro
): (options?: UpdateSessionParams) => void {
  let nextUpdate = 0;
  return function updateSession({
    forceSessionExtend = false,
    forceRead = false,
    readOnly = false,
    refreshActivity = true,
  }: UpdateSessionParams = {}): void {
    if (!fetchUserSession || !storeUserSession) {
      return;
    }

    const now = dateNow();
    if (!forceRead && !forceSessionExtend && now < nextUpdate && nextUpdate - now <= updateInterval) {
      return;
    }

    const sessionTrackingConfig = context.config.sessionTracking;
    const isPersistentSessions = sessionTrackingConfig?.persistent;

    if (
      !sampling &&
      ((isPersistentSessions && !isLocalStorageAvailable) || (!isPersistentSessions && !isSessionStorageAvailable))
    ) {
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
      if (sampling && !sampling.reconcile(sessionFromStorage!)) {
        return;
      }
      // Another tab rotated the shared session; adopt it so we stop emitting the stale id.
      const inMemorySessionId = context.metas.value.session?.id;
      if (
        adoptSession != null &&
        sessionFromStorage!.sessionMeta != null &&
        (sessionFromStorage!.sessionId !== inMemorySessionId ||
          (sampling && !sampling.isCurrent(sessionFromStorage!.sessionId, sessionFromStorage!.started)))
      ) {
        sampling?.beforeReplace();
        if (!notifySessionCreated(context, sessionFromStorage!, 'resume', sampling)) {
          return;
        }
        if (refreshActivity) {
          recordActivity(sessionFromStorage!, now, storeUserSession, sampling);
        }
        adoptSession(sessionFromStorage!.sessionMeta);
      } else if (refreshActivity) {
        recordActivity(sessionFromStorage!, now, storeUserSession, sampling);
      }
    } else {
      if (readOnly) {
        return;
      }
      sampling?.beforeReplace();
      let newSession = addSessionMetadataToNextSession(
        createUserSessionObject({}, context),
        sessionFromStorage,
        context
      );
      nextUpdate = now + updateInterval;

      if (!notifySessionCreated(context, newSession, 'rotate', sampling)) {
        return;
      }
      storeUserSession(newSession);

      context.api?.setSession(newSession.sessionMeta);
      sessionTrackingConfig?.onSessionChange?.(sessionFromStorage?.sessionMeta ?? null, newSession.sessionMeta!);
    }
  };
}

function recordActivity(
  session: FaroUserSession,
  now: number,
  store: GetUserSessionUpdaterParams['storeUserSession'],
  sampling?: SessionSampling
): void {
  const update = { ...session, lastActivity: now };
  if (sampling) {
    sampling.storage.refresh(update, 'lastActivity');
  } else {
    store(update);
  }
}

export function getUserSessionActivityRecorder({
  sampling,
  fetchUserSession,
  storeUserSession,
  updateInterval = 0,
}: Pick<GetUserSessionUpdaterParams, 'fetchUserSession' | 'storeUserSession' | 'updateInterval' | 'sampling'>): (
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
    if (
      session?.sessionId !== sessionId ||
      !isUserSessionValid(session) ||
      (sampling && !sampling.isCurrent(sessionId, session.started))
    ) {
      return;
    }
    recordActivity(session, now, storeUserSession, sampling);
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
  sampling?: SessionSampling;
  storeUserSession: (session: FaroUserSession) => void;
  fetchUserSession: () => FaroUserSession | null;
};

export function getSessionMetaUpdateHandler(
  { fetchUserSession, storeUserSession, sampling }: GetUserSessionMetaUpdateHandlerParams,
  context: SessionContext = faro
) {
  let isSyncing = false;

  return function syncSessionIfChangedExternally(meta: Meta): void {
    if (isSyncing) {
      return;
    }
    const session = meta.session;
    const sessionFromSessionStorage = fetchUserSession();

    const sessionId = session?.id;
    // Unrelated metadata changes can arrive before another tab's storage event.
    // Only an explicit replacement may supersede a different stored owner.
    if (
      sessionId &&
      sampling?.isCurrent(sessionId) &&
      (sessionId !== sessionFromSessionStorage?.sessionId ||
        !sampling.isCurrent(sessionId, sessionFromSessionStorage.started))
    ) {
      return;
    }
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

      if (!sampling && isCurrentSession && typeof userSession.isSampled === 'boolean') {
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

      if (!isCurrentSession && !notifySessionCreated(context, userSession, 'explicit', sampling)) {
        return;
      }
      if (sampling && isCurrentSession) {
        sampling.storage.refresh(userSession, 'sessionMeta');
      } else {
        storeUserSession(userSession);
      }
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
