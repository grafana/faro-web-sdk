import type { MetaSession, UserActionInternalInterface } from '@grafana/faro-core';
import {
  getInternalMetas,
  type SessionCreatedReason,
  type SessionMetaUpdate,
  type TransportInterceptor,
} from '@grafana/faro-core/internal';

import type { SessionInstrumentation } from './instrumentation';
import { type Owner, SamplingPersistence } from './samplingPersistence';
import {
  type AdoptSampling,
  applySnapshot,
  prepareSnapshot,
  type SamplingSnapshot,
  type SamplingStorage,
  SamplingStore,
} from './samplingStore';
import type { FaroUserSession, SessionManager } from './sessionManager/types';

interface SamplingAdapter {
  resume: (session: FaroUserSession) => 'accept' | 'restart' | 'decline';
  start: (session: FaroUserSession, reason: SessionCreatedReason) => SamplingSnapshot;
  intercept: TransportInterceptor;
  finish: (session: MetaSession, reason: 'replace' | 'pagehide') => void;
  /**
   * Resolve a changed record for this owner, including any displaced local proposal.
   * Return the view of the stored state to accept it without writing, or { retry } to
   * revalidate and save a merged snapshot once. Do not call update from this callback.
   * Returning undefined suppresses this tab's telemetry and Replay even after a keep.
   * It does not persist a drop. A later compatible record can resume the tab.
   */
  adopt: AdoptSampling;
  destroy?: () => void;
}

type Factory = (storage: SamplingStorage) => SamplingAdapter;
const factories = new WeakMap<SessionInstrumentation, Factory>();

/** Internal wiring, selected before initialization. With no adapter, only legacy sampling runs. */
export function setSamplingAdapter(instrumentation: SessionInstrumentation, create: Factory): void {
  factories.set(instrumentation, create);
}

export interface SessionSampling {
  storage: SamplingPersistence;
  resume: SamplingAdapter['resume'];
  reconcile: (session: FaroUserSession) => boolean;
  beforeReplace: () => void;
  blocked: () => boolean;
  isCurrent: (id: string, started?: number) => boolean;
  destroy: () => void;
}

export function registerSamplingAdapter(
  context: SessionInstrumentation,
  manager: SessionManager,
  recordActivity: (sessionId: string) => void
): SessionSampling | undefined {
  const create = factories.get(context);
  if (!create) {
    return undefined;
  }

  const internal = getInternalMetas(context.metas);
  const storage = new SamplingPersistence(manager.fetchUserSession, !!context.config.sessionTracking?.persistent, () =>
    context.logWarn('Could not persist sampling state. Keeping the session in memory.')
  );
  const store = new SamplingStore(internal, storage, (observed, proposed) => adapter.adopt(observed, proposed), block);
  const adapter: SamplingAdapter = create({ read: store.read, update: store.update });
  let current: Owner | undefined;
  const isCurrent = (id: string, started?: number) =>
    current?.sessionId === id && (started === undefined || started === current.started);
  let blocked = false;
  let destroyed = false;
  let warnedInvalid = false;
  const removeInterceptor = internal.setInterceptor(
    (item, next) => {
      const id = item.meta.session?.id;
      if (blocked || !id || !isCurrent(id)) {
        context.logDebug('Discarding telemetry without an active sampling owner');
        return;
      }
      recordActivity(id);
      // Invalidate deferred work on teardown without changing Core's general next() contract.
      let released = false;
      adapter.intercept(item, (approved) => {
        if (!released && !destroyed && !blocked && !context.transports.isPaused()) {
          released = true;
          next(approved);
        }
      });
    },
    { interceptUserActions: true }
  );

  function block(): false {
    blocked = true;
    store.clear();
    if (current) {
      internal.setSessionSamplingView(current.sessionId, {
        outcome: 'dropped',
        traceSampled: false,
        triggerable: false,
      });
    }
    return false;
  }

  const removeCreated = internal.addSessionCreatedListener(({ session, reason }) => {
    const user = session as FaroUserSession;
    current = { sessionId: user.sessionId, started: user.started };
    blocked = false;
    const snapshot = prepareSnapshot(adapter.start(user, reason));
    if (!snapshot) {
      if (!warnedInvalid) {
        context.logWarn('Invalid shared sampling state. Pending observations must stay in the tab.');
        warnedInvalid = true;
      }
      block();
      return;
    }
    warnedInvalid = false;
    applySnapshot(user, snapshot);
    store.accept(user, snapshot.view);
  });

  function finish(reason: 'replace' | 'pagehide') {
    const session = context.api.getSession();
    if (!session || !current || session.id !== current.sessionId) {
      return;
    }
    if (reason === 'replace') {
      // The action's summary would otherwise be captured under the next session.
      // Keep the buffered signals but do not claim the interrupted action completed.
      const action = context.api.getActiveUserAction() as UserActionInternalInterface | undefined;
      action?.cancel();
    }
    if (!blocked && reason === 'pagehide') {
      // The other tab's storage event may not arrive before the document goes away.
      const observed = store.read(current);
      if (observed && !store.matches(observed)) {
        store.reconcile(observed);
      }
    }
    internal.flushActionItems();
    if (!blocked) {
      adapter.finish(session, reason);
      store.flush();
    }
    if (reason === 'replace') {
      current = undefined;
      store.clear();
    }
  }

  const beforeReplace = () => finish('replace');
  const beforeUpdate = (update: SessionMetaUpdate) => {
    if (update.type === 'replace' && update.session?.id !== current?.sessionId) {
      beforeReplace();
    }
  };
  const pagehide = () => finish('pagehide');
  internal.addSessionUpdateListener(beforeUpdate);
  window.addEventListener('pagehide', pagehide, true);

  return {
    storage,
    resume(session) {
      const result = adapter.resume(session);
      blocked = result === 'decline';
      return result;
    },
    blocked: () => blocked,
    isCurrent,
    beforeReplace,
    reconcile(session) {
      if (!blocked && store.matches(session)) {
        return true;
      }
      if (!isCurrent(session.sessionId, session.started)) {
        return adapter.resume(session) === 'accept' || block();
      }
      blocked = store.reconcile(session) === 'stale';
      return !blocked;
    },
    destroy() {
      destroyed = true;
      window.removeEventListener('pagehide', pagehide, true);
      internal.removeSessionUpdateListener(beforeUpdate);
      removeCreated();
      removeInterceptor();
      store.flush();
      store.clear();
      adapter.destroy?.();
      if (current) {
        internal.setSessionSamplingView(current.sessionId, undefined);
      }
    },
  };
}
