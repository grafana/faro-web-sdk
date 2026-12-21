import type { MetaOverrides, Metas, MetaSession } from '../metas/types';
import { interceptActionItem } from '../transports/actionItems';
import type { TransportItem } from '../transports/types';

export type TransportInterceptor = (item: TransportItem, next: (item: TransportItem) => void) => void;
export type SamplingOutcome = 'pending' | 'kept' | 'dropped';
export interface SessionSamplingState {
  outcome: SamplingOutcome;
  replay?: SamplingOutcome;
}
/** Extra information for SDK consumers. Never serialize this in place of the engine state. */
export interface SessionSamplingView extends SessionSamplingState {
  triggerable: boolean;
  traceSampled: boolean;
}
export type SessionCreatedReason = 'start' | 'resume' | 'rotate' | 'explicit';
export interface CreatedSession {
  sessionId: string;
  started?: number;
  isSampled?: boolean;
  sampling?: unknown;
}
export type SessionCreatedEvent = { session: CreatedSession; reason: SessionCreatedReason };

/** An explicit session API write, before defaults or existing metadata are merged. */
export type SessionMetaUpdate =
  | { type: 'replace'; session?: MetaSession; overrides?: MetaOverrides }
  | { type: 'overrides'; overrides: MetaOverrides };

/** SDK coordination only; deliberately separate from the public Metas object. */
export interface InternalMetas {
  /** Installs the sole interceptor and returns a cleanup function for that interceptor. */
  setInterceptor: (interceptor: TransportInterceptor, options?: { interceptUserActions: boolean }) => () => void;
  /** Gate a buffered item on both action completion and the interceptor's decision. */
  captureActionItem?: (item: TransportItem, send: (item: TransportItem) => void) => (completed: TransportItem) => void;
  flushActionItems: () => void;
  intercept: (item: TransportItem, next: (item: TransportItem) => void) => void;
  addSessionCreatedListener: (listener: (event: SessionCreatedEvent) => void) => () => void;
  notifySessionCreated: (session: CreatedSession, reason: SessionCreatedReason) => void;
  traceOwner?: { claim: (item: TransportItem) => boolean };
  /** Returns the normalized sampling state for the current session, if it has one. */
  getSessionSamplingState: (sessionId: string) => SessionSamplingState | undefined;
  getSessionSamplingView: (sessionId: string) => SessionSamplingView | undefined;
  setSessionSamplingView: (sessionId: string, view: SessionSamplingView | undefined) => void;
  addSessionSamplingListener: (listener: () => void) => () => void;
  addSessionUpdateListener: (listener: (update: SessionMetaUpdate) => void) => void;
  removeSessionUpdateListener: (listener: (update: SessionMetaUpdate) => void) => void;
  notifySessionUpdate: (update: SessionMetaUpdate) => void;
  /** Filter signals before API deduplication and buffering, without blocking metadata updates. */
  shouldCapture: () => boolean;
  addCaptureFilter: (filter: () => boolean) => void;
  removeCaptureFilter: (filter: () => boolean) => void;
}

const instances = new WeakMap<Metas, InternalMetas>();
// Separate IIFE bundles each include their own copy of this module. The symbol
// lets those copies share coordination state on the same Metas instance.
const internalMetasKey = Symbol.for('@grafana/faro-core/internal/metas');

/** Share private coordination state between SDK packages without extending faro.metas. */
export function getInternalMetas(metas: Metas): InternalMetas {
  let internal =
    (Object.getOwnPropertyDescriptor(metas, internalMetasKey)?.value as InternalMetas | undefined) ??
    instances.get(metas);
  if (!internal) {
    let sessionUpdateListeners: Array<(update: SessionMetaUpdate) => void> = [];
    let captureFilters: Array<() => boolean> = [];
    let interceptor: TransportInterceptor | undefined;
    let captureActionItem: InternalMetas['captureActionItem'];
    const sessionCreatedListeners = new Set<(event: SessionCreatedEvent) => void>();
    let currentSession: CreatedSession | undefined;
    let view: SessionSamplingView | undefined;
    const samplingListeners = new Set<() => void>();
    const pendingActions = new Set<() => void>();

    internal = {
      get captureActionItem() {
        return captureActionItem;
      },
      flushActionItems: () => {
        for (const flush of [...pendingActions]) {
          flush();
        }
      },
      setInterceptor: (nextInterceptor, options) => {
        if (interceptor) {
          throw new Error('A transport interceptor is already installed');
        }
        interceptor = nextInterceptor;
        if (options?.interceptUserActions) {
          captureActionItem = (item, send) => interceptActionItem(item, send, nextInterceptor, pendingActions);
        }
        return () => {
          if (interceptor === nextInterceptor) {
            interceptor = undefined;
            captureActionItem = undefined;
            pendingActions.clear();
          }
        };
      },
      intercept: (item, next) => {
        if (interceptor) {
          interceptor(item, next);
        } else {
          next(item);
        }
      },
      addSessionCreatedListener: (listener) => {
        sessionCreatedListeners.add(listener);
        return () => sessionCreatedListeners.delete(listener);
      },
      notifySessionCreated: (session, reason) => {
        currentSession = session;
        view = undefined;
        for (const listener of sessionCreatedListeners) {
          listener({ session, reason });
        }
      },
      getSessionSamplingView: (sessionId) => (currentSession?.sessionId === sessionId ? view : undefined),
      setSessionSamplingView: (sessionId, next) => {
        if (
          currentSession?.sessionId !== sessionId ||
          (view?.outcome === next?.outcome &&
            view?.replay === next?.replay &&
            view?.traceSampled === next?.traceSampled &&
            view?.triggerable === next?.triggerable)
        ) {
          return;
        }
        view = next && Object.freeze({ ...next });
        for (const listener of samplingListeners) {
          listener();
        }
      },
      addSessionSamplingListener: (listener) => {
        samplingListeners.add(listener);
        return () => samplingListeners.delete(listener);
      },
      getSessionSamplingState: (sessionId) => {
        if (currentSession?.sessionId === sessionId && view) {
          return view.replay ? { outcome: view.outcome, replay: view.replay } : { outcome: view.outcome };
        }
        const sampling = currentSession?.sessionId === sessionId ? currentSession.sampling : undefined;
        if (!sampling || typeof sampling !== 'object') {
          return undefined;
        }

        const { outcome, replay, kept } = sampling as Partial<SessionSamplingState> & { kept?: unknown };
        if (outcome === 'pending' || outcome === 'kept' || outcome === 'dropped') {
          // Legacy owners retain unfamiliar storage for future adapters. An opaque
          // Replay keep must never bypass the local rate or a legacy session drop.
          if (typeof currentSession?.isSampled === 'boolean' && replay === 'kept') {
            return { outcome: currentSession.isSampled ? outcome : 'dropped' };
          }
          return replay === 'pending' || replay === 'kept' || replay === 'dropped' ? { outcome, replay } : { outcome };
        }
        if (typeof kept === 'boolean') {
          return { outcome: kept ? 'kept' : 'dropped' };
        }
        return undefined;
      },
      addSessionUpdateListener: (listener) => {
        sessionUpdateListeners.push(listener);
      },
      removeSessionUpdateListener: (listener) => {
        sessionUpdateListeners = sessionUpdateListeners.filter((current) => current !== listener);
      },
      notifySessionUpdate: (update) => {
        sessionUpdateListeners.forEach((listener) => listener(update));
      },
      shouldCapture: () => captureFilters.every((filter) => filter()),
      addCaptureFilter: (filter) => {
        captureFilters.push(filter);
      },
      removeCaptureFilter: (filter) => {
        captureFilters = captureFilters.filter((current) => current !== filter);
      },
    };
    instances.set(metas, internal);
    if (Object.isExtensible(metas)) {
      Object.defineProperty(metas, internalMetasKey, { value: internal });
    }
  }
  return internal;
}
