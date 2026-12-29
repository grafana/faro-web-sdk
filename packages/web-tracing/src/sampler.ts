import { trace } from '@opentelemetry/api';
import type { SpanContext, TraceState } from '@opentelemetry/api';
import { NoopSpanProcessor, SamplingDecision } from '@opentelemetry/sdk-trace-web';
import type { Span } from '@opentelemetry/sdk-trace-web';

// eslint-disable-next-line no-restricted-imports -- Session sampling is shared through the private core coordination entry point.
import { getInternalMetas } from '@grafana/faro-core/internal';
import type { Metas, MetaSession } from '@grafana/faro-web-sdk';

import { getSamplingTraceState } from './samplingTraceState';

export function getSessionSampling(
  sessionMeta: MetaSession = {},
  metas?: Metas
): { decision: SamplingDecision; probability?: number } {
  const sampling =
    sessionMeta.id && metas ? getInternalMetas(metas).getSessionSamplingState(sessionMeta.id) : undefined;
  const kept = sampling ? sampling.outcome === 'kept' : sessionMeta.attributes?.['isSampled'] === 'true';
  return kept
    ? { decision: SamplingDecision.RECORD_AND_SAMPLED, probability: sampling?.probability }
    : { decision: SamplingDecision.NOT_RECORD };
}

export function isSessionSampled(sessionMeta: MetaSession = {}, metas?: Metas): boolean {
  return getSamplingDecision(sessionMeta, metas) === SamplingDecision.RECORD_AND_SAMPLED;
}

export function getSamplingDecision(sessionMeta: MetaSession = {}, metas?: Metas): SamplingDecision {
  return getSessionSampling(sessionMeta, metas).decision;
}

export function spanKey({ traceId, spanId }: SpanContext): string {
  return traceId + spanId;
}

export function rememberPropagatedSpan(metas: Metas, key: string): void {
  getInternalMetas(metas).sampledSpans?.persist(key);
}

// The sampler only receives the trace ID. Capture the new span ID in onStart.
export class SessionSamplingProcessor extends NoopSpanProcessor {
  constructor(private readonly metas: Metas) {
    super();
  }

  override onStart(span: Span): void {
    getInternalMetas(this.metas).sampledSpans?.add(spanKey(span.spanContext()));
  }

  getTraceState(traceId: string, parent: SpanContext | undefined, probability?: number): TraceState | undefined {
    if (!probability) {
      return undefined;
    }
    const validParent = parent && trace.isSpanContextValid(parent) ? parent : undefined;
    const applied = validParent && getInternalMetas(this.metas).sampledSpans?.has(spanKey(validParent));
    return getSamplingTraceState(traceId, validParent, probability, applied);
  }
}
