import { clampSamplingRate, faro } from '@grafana/faro-core';
import { getInternalMetas } from '@grafana/faro-core/internal';

import { getSessionManagerByConfig } from './sessionManager/getSessionManagerByConfig';
import type { FaroUserSession, SessionContext } from './sessionManager/types';

type LegacyVerdict = { kept: boolean; probability?: number; decisionId?: string; propagated?: string[] };
const drawRange = 2 ** 32;

export function isSampled(context: SessionContext = faro): boolean {
  return sampleSession(context).kept;
}

function sampleSession(context: SessionContext): LegacyVerdict {
  const tracking = context.config.sessionTracking;
  const rawRate = tracking?.sampler?.({ metas: context.metas.value }) ?? tracking?.samplingRate ?? 1;
  const rate = typeof rawRate === 'number' ? clampSamplingRate(rawRate) : 0;
  const kept = samplingDecision.isSampled(rate);
  // The strict comparison keeps exactly ceil(rate * 2^32) integer draws, including zero.
  const probability = Math.ceil(rate * drawRange) / drawRange;
  return kept && probability < 1 ? { kept, probability } : { kept };
}

function roll(rate: number): boolean {
  if (!(rate > 0)) {
    return false;
  }
  if (rate >= 1) {
    return true;
  }

  try {
    const crypto = typeof window !== 'undefined' ? window.crypto : undefined;
    if (typeof crypto?.getRandomValues === 'function') {
      const random = new Uint32Array(1);
      crypto.getRandomValues(random);
      return random[0]! / drawRange < rate;
    }
  } catch {
    // Fall back when Web Crypto is unavailable.
  }

  return Math.floor(Math.random() * drawRange) / drawRange < rate;
}

/** Indirection keeps the legacy roll replaceable in tests. */
export const samplingDecision: { isSampled: typeof roll } = { isSampled: roll };

// Session IDs can be reused, even with the same rate. Only a resume carries
// the previous decision and its propagated trace/span pairs across page loads.
function trackSampledSpans(context: SessionContext, sessionId: string, verdict: LegacyVerdict) {
  const storage = getSessionManagerByConfig(context.config.sessionTracking);
  if (typeof verdict.decisionId !== 'string' || !verdict.decisionId) {
    verdict.decisionId = globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36);
  }
  const local = new Set<string>();
  const propagated = new Set<string>(Array.isArray(verdict.propagated) ? verdict.propagated : []);

  function readDecision() {
    try {
      const session = storage.fetchUserSession();
      const sampling = session?.sampling as LegacyVerdict | undefined;
      if (session?.sessionId === sessionId && sampling && sampling.decisionId === verdict.decisionId) {
        return { session, sampling };
      }
    } catch {
      // Unreadable storage must not interrupt an outgoing request.
    }
    return undefined;
  }

  return {
    add: (id: string) => local.add(id),
    has(id: string) {
      if (local.has(id) || propagated.has(id)) {
        return true;
      }
      // Another tab or frame may have propagated a span since this page resumed.
      const ids = readDecision()?.sampling.propagated;
      return Array.isArray(ids) && ids.includes(id);
    },
    persist(id: string) {
      // An injection can also forward an upstream context or repeat an earlier injection.
      if (!local.has(id)) {
        return;
      }
      const current = readDecision();
      if (!current) {
        return;
      }
      // Merge into the latest stored session without refreshing activity or changing a replacement.
      const { session, sampling } = current;
      if (!Array.isArray(sampling.propagated)) {
        sampling.propagated = [];
      }
      sampling.propagated.push(id);
      storage.storeUserSession(session);
      local.delete(id);
      propagated.add(id);
    },
  };
}

/** Keep the existing samplingRate and sampler contract until the rules adapter is installed. */
export function registerLegacySampling(context: SessionContext): () => void {
  const internal = getInternalMetas(context.metas);
  // Reserve ownership before registering a listener. A conflicting adapter must
  // not leave behind a legacy listener that changes its sampling decisions.
  const removeInterceptor = internal.setInterceptor((item, next) => next(item));
  const removeListener = internal.addSessionCreatedListener(({ session, reason }) => {
    const userSession = session as FaroUserSession;
    const stored = userSession.sampling as LegacyVerdict | undefined;
    const legacyStored = (userSession as FaroUserSession & { isSampled?: boolean }).isSampled;
    const verdict: LegacyVerdict =
      reason === 'resume' && typeof stored?.kept === 'boolean'
        ? stored
        : reason === 'resume' && typeof legacyStored === 'boolean'
          ? { kept: legacyStored }
          : sampleSession(context);

    // Keep an unfamiliar stored format intact so a later adapter can read it.
    if (userSession.sampling === undefined || typeof stored?.kept === 'boolean') {
      userSession.sampling = verdict;
    }
    internal.sampledSpans = internal.getSessionSamplingState(session.sessionId)?.probability
      ? trackSampledSpans(context, session.sessionId, verdict)
      : undefined;
    userSession.isSampled = verdict.kept;
    userSession.sessionMeta ??= { id: userSession.sessionId };
    userSession.sessionMeta.attributes ??= {};
    userSession.sessionMeta.attributes['isSampled'] = String(verdict.kept);
  });

  return () => {
    internal.sampledSpans = undefined;
    removeListener();
    removeInterceptor();
  };
}
