import { clampSamplingRate, faro } from '@grafana/faro-core';
import { getInternalMetas } from '@grafana/faro-core/internal';

import type { FaroUserSession, SessionContext } from './sessionManager/types';

type LegacyVerdict = { kept: boolean };

export function isSampled(context: SessionContext = faro): boolean {
  const tracking = context.config.sessionTracking;
  const rawRate = tracking?.sampler?.({ metas: context.metas.value }) ?? tracking?.samplingRate ?? 1;
  const rate = typeof rawRate === 'number' ? clampSamplingRate(rawRate) : 0;

  if (!(rate > 0)) {
    return false;
  }
  if (rate >= 1) {
    return true;
  }

  try {
    const crypto = typeof globalThis !== 'undefined' ? globalThis.crypto : undefined;
    if (typeof crypto?.getRandomValues === 'function') {
      const random = new Uint32Array(1);
      crypto.getRandomValues(random);
      return random[0]! / 2 ** 32 < rate;
    }
  } catch {
    // Fall back when Web Crypto is unavailable.
  }

  return Math.random() < rate;
}

/** Indirection keeps the legacy roll replaceable in tests. */
export const samplingDecision: { isSampled: typeof isSampled } = { isSampled };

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
          : { kept: samplingDecision.isSampled(context) };

    // Keep an unfamiliar stored format intact so a later adapter can read it.
    if (userSession.sampling === undefined || typeof stored?.kept === 'boolean') {
      userSession.sampling = verdict;
    }
    userSession.isSampled = verdict.kept;
    userSession.sessionMeta ??= { id: userSession.sessionId };
    userSession.sessionMeta.attributes ??= {};
    userSession.sessionMeta.attributes['isSampled'] = String(verdict.kept);
  });

  return () => {
    removeListener();
    removeInterceptor();
  };
}
