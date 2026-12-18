import { deepEqual, stringifyExternalJson } from '@grafana/faro-core';
import type { InternalMetas, SessionSamplingView } from '@grafana/faro-core/internal';

import { type Owner, sameOwner, type SamplingPersistence, type SaveResult } from './samplingPersistence';
import { STORAGE_UPDATE_DELAY } from './sessionManager/sessionConstants';
import { isUserSessionValid } from './sessionManager/sessionManagerUtils';
import type { FaroUserSession } from './sessionManager/types';

// Keep the engine's serialized state opaque, but prevent passing its pending event queue
// to the shared session writer. Only an empty placeholder may travel between tabs.
type SharedState = string | number | boolean | null | { [key: string]: unknown; pending?: readonly [] };

export interface SamplingSnapshot {
  /** Compact session-wide state only. The adapter keeps pending observations with its tab's buffer. */
  sampling: SharedState;
  view: SessionSamplingView;
}

export type AdoptSampling = (
  observed: FaroUserSession,
  proposed?: SamplingSnapshot
) => SessionSamplingView | { retry: SamplingSnapshot } | undefined;

type WriteResult = SaveResult | 'adopted' | 'queued' | 'stale' | 'invalid';

export interface SamplingStorage {
  /** Inspect the current record before deciding. A read does not accept a new decision. */
  read: (owner: Owner) => FaroUserSession | null;
  /**
   * On a same-owner conflict, adopt resolves the write synchronously at commit time, including
   * delayed flushes. 'adopted' means the stored decision won. A retry reports its own save result.
   * Failed or unavailable writes retain the resolved view locally. Never resubmit a stale write.
   */
  update: (owner: Owner, snapshot: SamplingSnapshot) => WriteResult;
}

function detached<T>(sampling: T): T {
  return JSON.parse(stringifyExternalJson({ sampling })).sampling;
}

/** Never persist an adapter's tab-local event queue, even from an untyped caller. */
export function prepareSnapshot(snapshot: SamplingSnapshot): SamplingSnapshot | undefined {
  try {
    const sampling = detached(snapshot.sampling);
    if (sampling && typeof sampling === 'object' && sampling.pending?.length) {
      return undefined;
    }
    return { sampling, view: { ...snapshot.view } };
  } catch {
    return undefined;
  }
}

/** Older SDKs read this boolean on resume. It must never become an adaptive telemetry attribute. */
export function applySnapshot(session: FaroUserSession, snapshot: SamplingSnapshot): void {
  const previous = session.sampling as { kept?: unknown } | undefined;
  if (typeof previous?.kept === 'boolean' && session.isSampled === undefined) {
    session.isSampled = previous.kept;
  }
  session.sampling = snapshot.sampling;
  if (snapshot.view.outcome === 'kept') {
    session.isSampled = true;
  } else if (snapshot.view.outcome === 'dropped' && !snapshot.view.triggerable) {
    session.isSampled = false;
  }
  // An accepted legacy record may already carry its rollback bit. Never roll for a pending session.
  delete session.sessionMeta?.attributes?.['isSampled'];
}

export class SamplingStore implements SamplingStorage {
  private current?: Owner;
  private saved: unknown;
  private pending?: SamplingSnapshot;
  private timer?: ReturnType<typeof setTimeout>;
  private adopting = false;

  constructor(
    private readonly internal: InternalMetas,
    private readonly storage: SamplingPersistence,
    private readonly adopt: AdoptSampling,
    private readonly decline: () => void
  ) {}

  accept(session: FaroUserSession, view: SessionSamplingView): void {
    this.clear();
    this.current = { sessionId: session.sessionId, started: session.started };
    this.saved = detached(session.sampling);
    this.internal.setSessionSamplingView(session.sessionId, view);
  }

  matches(session: FaroUserSession): boolean {
    return sameOwner(this.current, session) && deepEqual(this.saved, session.sampling);
  }

  read = (owner: Owner): FaroUserSession | null => {
    if (!sameOwner(this.current, owner)) {
      return null;
    }
    const session = this.storage.fetchUserSession();
    return session && sameOwner(session, owner) && isUserSessionValid(session) ? session : null;
  };

  update = (owner: Owner, snapshot: SamplingSnapshot): WriteResult => {
    if (this.adopting || !sameOwner(this.current, owner)) {
      return 'stale';
    }
    const prepared = prepareSnapshot(snapshot);
    if (!prepared) {
      return 'invalid';
    }
    if (!deepEqual(this.internal.getSessionSamplingView(owner.sessionId), prepared.view)) {
      this.cancel();
      return this.commit(owner, prepared);
    }
    // A trigger miss can change durable state without changing the view.
    this.pending = prepared;
    this.timer ??= setTimeout(() => this.flush(), STORAGE_UPDATE_DELAY);
    return 'queued';
  };

  /** The only repair path, whether storage changed before or after its event reached this tab. */
  reconcile(
    observed: FaroUserSession,
    proposed: SamplingSnapshot | undefined = this.pending
  ): SaveResult | 'adopted' | 'stale' {
    this.cancel();
    // Keep an independent comparison value even if the adapter mutates its input.
    this.adopting = true;
    let result: ReturnType<AdoptSampling>;
    try {
      result = this.adopt(detached(observed), proposed);
    } finally {
      this.adopting = false;
    }
    if (result && 'retry' in result) {
      const prepared = prepareSnapshot(result.retry);
      const latest = this.storage.fetchUserSession();
      if (
        prepared &&
        latest &&
        sameOwner(latest, observed) &&
        isUserSessionValid(latest) &&
        latest.isSampled === observed.isSampled &&
        deepEqual(latest.sampling, observed.sampling)
      ) {
        return this.save(latest, prepared);
      }
      // A second race ends this attempt. Do not recursively adopt or schedule another retry.
    } else if (result) {
      this.accept(observed, result);
      return 'adopted';
    }
    this.decline();
    return 'stale';
  }

  flush(): void {
    const pending = this.pending;
    const owner = this.current;
    this.cancel();
    if (pending && owner) {
      this.commit(owner, pending);
    }
  }

  private commit(owner: Owner, snapshot: SamplingSnapshot): WriteResult {
    const session = this.read(owner);
    if (!session) {
      return 'stale';
    }
    return this.matches(session) ? this.save(session, snapshot) : this.reconcile(session, snapshot);
  }

  private save(session: FaroUserSession, snapshot: SamplingSnapshot): SaveResult {
    const next = { ...session };
    applySnapshot(next, snapshot);
    const result = this.storage.storeUserSession(next);
    this.accept(next, snapshot.view);
    return result;
  }

  private cancel(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.pending = undefined;
  }

  clear(): void {
    this.cancel();
    this.saved = undefined;
    this.current = undefined;
  }
}
