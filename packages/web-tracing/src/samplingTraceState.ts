import { createTraceState, TraceFlags } from '@opentelemetry/api';
import type { SpanContext, TraceState } from '@opentelemetry/api';

// Work in counts of accepted values out of 2^56. Splitting off the high nibble avoids
// rounding thresholds near ffffffffffffff up to 2^56 in JavaScript.
const suffixRange = 2 ** 52;

function distanceFromLimit(value: string): number {
  return (16 - parseInt(value[0]!, 16)) * suffixRange - parseInt(value.slice(1).padEnd(13, '0'), 16);
}

function encodeDistance(count: number): string {
  const high = Math.ceil(count / suffixRange);
  return (16 - high).toString(16) + (high * suffixRange - count).toString(16).padStart(13, '0');
}

// Validate the whole ot list. Keep unambiguous fields, including unknown sub-keys,
// but never augment a malformed list with a sampling threshold.
function parseFields(value: string | undefined) {
  if (value === undefined) {
    return { valid: true, th: undefined, rv: undefined, others: [] as string[] };
  }
  const fields = new Map<string, string>();
  const seen = new Set<string>();
  let valid = value.length <= 256;
  for (const field of value.split(';')) {
    const match = /^([a-z][a-z0-9]*):([a-zA-Z0-9._-]*)$/.exec(field);
    if (!match) {
      valid = false;
      continue;
    }
    const key = match[1]!;
    const data = match[2]!;
    if (
      seen.has(key) ||
      (key === 'th' && !/^[0-9a-f]{1,14}$/.test(data)) ||
      (key === 'rv' && !/^[0-9a-f]{14}$/.test(data))
    ) {
      valid = false;
      fields.delete(key);
    } else {
      fields.set(key, data);
    }
    seen.add(key);
  }
  const th = fields.get('th')?.padEnd(14, '0');
  fields.delete('th');
  return { valid, th, rv: fields.get('rv'), others: Array.from(fields, ([key, data]) => key + ':' + data) };
}

export function getSamplingTraceState(
  traceId: string,
  parent: SpanContext | undefined,
  probability: number,
  alreadyApplied = false
): TraceState | undefined {
  const incoming = parent?.traceState;
  const ot = incoming?.get('ot');
  // Some W3C propagators enforce the member limit only when parsing, not on set().
  if (incoming && ot === undefined && incoming.serialize().split(',').length >= 32) {
    return incoming;
  }

  const { valid, th, rv, others } = parseFields(ot);
  const randomness = rv ?? traceId.slice(-14);
  const state = incoming ?? createTraceState();

  function withoutThreshold() {
    if (valid && !th) {
      return incoming;
    }
    return others.length ? state.set('ot', others.join(';')) : state.unset('ot');
  }

  if (!valid || (parent && !(parent.traceFlags & TraceFlags.SAMPLED)) || (th && randomness < th)) {
    return withoutThreshold();
  }
  // The IDs can survive a header round trip even when another propagator changed ot.
  if (alreadyApplied) {
    return incoming;
  }
  const count = (th ? distanceFromLimit(th) : 2 ** 56) * probability;
  if (count < 1) {
    return withoutThreshold();
  }

  // OpenTelemetry recommends four significant hexadecimal digits, plus any leading f's.
  const unit = 16 ** Math.max(0, Math.ceil(Math.log2(count) / 4) - 4);
  const accepted = Math.round(count / unit) * unit;
  const encoded = encodeDistance(accepted);
  // A full 56-bit threshold may lose low bits in the numeric conversion.
  const threshold = th && th > encoded ? th : encoded;
  if (!parent) {
    // A new root can map its random bits into the kept interval without another roll.
    const position = distanceFromLimit(randomness) / 2 ** 56;
    others.push('rv:' + encodeDistance(Math.ceil(position * accepted)));
  } else if (randomness < threshold) {
    // An existing trace must keep its original common source of randomness.
    return withoutThreshold();
  }

  const value = ['th:' + (threshold.replace(/0+$/, '') || '0'), ...others].join(';');
  if (value.length <= 256) {
    const updated = state.set('ot', value);
    if (updated.get('ot') === value) {
      return updated;
    }
  }
  // The entire header may be full even if the ot member fits.
  return withoutThreshold();
}
