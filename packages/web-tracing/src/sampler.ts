import { SamplingDecision } from '@opentelemetry/sdk-trace-web';

// eslint-disable-next-line no-restricted-imports -- Session sampling is shared through the private core coordination entry point.
import { getInternalMetas } from '@grafana/faro-core/internal';
import type { Metas, MetaSession } from '@grafana/faro-web-sdk';

export function isSessionSampled(sessionMeta: MetaSession = {}, metas?: Metas): boolean {
  return getSamplingDecision(sessionMeta, metas) === SamplingDecision.RECORD_AND_SAMPLED;
}

export function hasSamplingAdapter(metas: Metas): boolean {
  return !!getInternalMetas(metas).traceOwner;
}

export function getSamplingDecision(sessionMeta: MetaSession = {}, metas?: Metas): SamplingDecision {
  const internal = metas && getInternalMetas(metas);
  const id = sessionMeta.id;
  const view = id ? internal?.getSessionSamplingView?.(id) : undefined;
  if (view) {
    if (view.outcome === 'kept' || (view.outcome === 'pending' && view.traceSampled)) {
      return SamplingDecision.RECORD_AND_SAMPLED;
    }
    // A later trigger can still keep this span locally. Its request must
    // propagate an unsampled trace flag regardless of that later decision.
    return view.outcome === 'pending' || view.triggerable ? SamplingDecision.RECORD : SamplingDecision.NOT_RECORD;
  }

  const sampling = id ? internal?.getSessionSamplingState(id) : undefined;
  return sampling?.outcome === 'kept' || (sampling === undefined && sessionMeta.attributes?.['isSampled'] === 'true')
    ? SamplingDecision.RECORD_AND_SAMPLED
    : SamplingDecision.NOT_RECORD;
}
