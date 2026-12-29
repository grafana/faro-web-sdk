import { createTraceState, TraceFlags } from '@opentelemetry/api';

import { getSamplingTraceState } from './samplingTraceState';

describe('sampling trace state', () => {
  const traceId = '0af7651916cd43dd84c0000000000000';

  function remote(ot: string) {
    return {
      traceId,
      spanId: 'b7ad6b7169203331',
      traceFlags: TraceFlags.SAMPLED,
      isRemote: true,
      traceState: createTraceState('vendor=abc,ot=' + ot),
    };
  }

  it.each([
    [0.5, '8'],
    [1 / 3, 'aaab'],
    [0.1, 'e666'],
    [0.01, 'fd70a'],
    [0.000001, 'ffffef39'],
    [2 ** -32, 'ffffffff'],
  ] as const)('maps the entire random range into the kept interval at rate %s', (rate, threshold) => {
    const low = traceId.slice(0, 18) + '00000000000000';
    const high = traceId.slice(0, 18) + 'ffffffffffffff';
    expect(getSamplingTraceState(low, undefined, rate)?.get('ot')).toBe(
      `th:${threshold};rv:${threshold.padEnd(14, '0')}`
    );
    expect(getSamplingTraceState(high, undefined, rate)?.get('ot')).toBe(`th:${threshold};rv:ffffffffffffff`);
  });

  it('leaves the trace ID as the source of randomness at the exact combined threshold', () => {
    const state = getSamplingTraceState(traceId, remote('th:8000'), 0.5);
    expect(state?.serialize()).toBe('ot=th:c,vendor=abc');
  });

  it('never rounds below the full upstream threshold for near-one rates', () => {
    const parent = remote('th:80000000000001;rv:ffffffffffffff');
    const state = getSamplingTraceState(traceId, parent, 1 - Number.EPSILON);
    expect(state?.get('ot')).toBe('th:80000000000001;rv:ffffffffffffff');
  });

  it('omits an inconsistent threshold without changing explicit randomness', () => {
    const parent = remote('th:8;rv:90000000000000;k1:keep');
    const state = getSamplingTraceState(traceId, parent, 0.5);
    expect(state?.serialize()).toBe('ot=rv:90000000000000;k1:keep,vendor=abc');
  });

  it('handles the smallest representable probability and omits smaller products', () => {
    const parent = remote('th:fffffffffffffe;rv:ffffffffffffff');
    const state = getSamplingTraceState(traceId, parent, 0.5);
    expect(state?.get('ot')).toBe('th:ffffffffffffff;rv:ffffffffffffff');
    expect(getSamplingTraceState(traceId, parent, 0.25)?.get('ot')).toBe('rv:ffffffffffffff');
  });

  it.each([
    'th:badvalue',
    'rv:abc',
    'th:8;th:c',
    'rv:1234567890abcd;rv:1234567890abcd',
    'k1:abc;k1:def',
    'xx',
    'K:v',
    '1k:v',
    'k1:x:y',
    'k1:x y',
    ';',
  ])('does not propagate invalid ot members (%s)', (ot) => {
    const state = getSamplingTraceState(traceId, remote(ot), 0.5);
    expect(state?.serialize()).toBe('vendor=abc');
  });

  it('keeps valid unknown fields including opaque and empty values', () => {
    const fields = 'k1:a-Z_0.;k2:';
    const state = getSamplingTraceState(traceId, remote(fields), 0.5);
    expect(state?.get('ot')).toBe('th:8;' + fields);
  });

  it('leaves a full ot value intact when there is no stale threshold to clear', () => {
    const parent = remote('k1:' + 'a'.repeat(253));
    expect(getSamplingTraceState(traceId, parent, 0.5)).toBe(parent.traceState);
  });

  it('preserves unambiguous randomness and unrelated fields when rejecting a malformed list', () => {
    const parent = remote('rv:ffffffffffffff;xx;th:8;k1:a;k1:b;k2:keep');
    const state = getSamplingTraceState(traceId, parent, 0.5);
    expect(state?.serialize()).toBe('ot=rv:ffffffffffffff;k2:keep,vendor=abc');
  });
});
