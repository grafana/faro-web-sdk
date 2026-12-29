import { context, createTraceState, propagation, ROOT_CONTEXT, trace } from '@opentelemetry/api';
import type { Span } from '@opentelemetry/api';

import { MockTransport } from '@grafana/faro-core/src/testUtils';
import { getTransportBody, initializeFaro, SessionInstrumentation, STORAGE_KEY } from '@grafana/faro-web-sdk';
import type { Faro } from '@grafana/faro-web-sdk';

import { TracingInstrumentation } from './instrumentation';
import { resetTracingOwnerForTests } from './tracingOwner';

describe('session sampling probability', () => {
  let faro: Faro;
  let session: SessionInstrumentation;
  let transport: MockTransport;

  beforeEach(() => {
    jest.useFakeTimers();
    // The session roll reads a fresh, zero-filled Uint32Array. Keep every nonzero rate.
    jest.spyOn(window.crypto, 'getRandomValues').mockImplementation((array) => array);
  });

  function stop() {
    faro?.pause();
    session.destroy();
    resetTracingOwnerForTests();
    trace.disable();
    context.disable();
    propagation.disable();
  }

  afterEach(() => {
    stop();
    jest.restoreAllMocks();
    jest.useRealTimers();
    window.sessionStorage.clear();
    window.localStorage.clear();
  });

  function start(samplingRate: number, sampler?: () => number, persistent = false, routing = false) {
    session = new SessionInstrumentation();
    transport = new MockTransport();
    faro = initializeFaro({
      app: { name: 'sampling-test' },
      isolate: true,
      preventGlobalExposure: true,
      batching: { enabled: false },
      transports: [transport],
      instrumentations: [
        session,
        new TracingInstrumentation(routing ? { routing: { enabled: true } } : { instrumentations: [] }),
      ],
      sessionTracking: { persistent, samplingRate, sampler },
    });
    return trace.getTracer('sampling-test');
  }

  function extract(tracestate: string, random = 'e0000000000000', flags = '01') {
    return propagation.extract(ROOT_CONTEXT, {
      traceparent: `00-0af7651916cd43dd84${random}-b7ad6b7169203331-${flags}`,
      tracestate,
    });
  }

  function inject(span: Span) {
    const headers: Record<string, string> = {};
    propagation.inject(trace.setSpan(ROOT_CONTEXT, span), headers);
    return headers;
  }

  async function checkExport(span: Span, expected: string) {
    const headers = inject(span);
    span.end();
    await jest.advanceTimersByTimeAsync(TracingInstrumentation.SCHEDULED_BATCH_DELAY_MS + 1);
    expect(headers['tracestate']).toBe(expected);
    const body = JSON.parse(JSON.stringify(getTransportBody(transport.items)));
    expect(body.traces.resourceSpans[0].scopeSpans[0].spans[0].traceState).toBe(expected);
  }

  it('reports the effective probability when only a zero draw keeps the session', () => {
    const span = start(2 ** -40).startSpan('rare');
    expect(JSON.parse(window.sessionStorage.getItem(STORAGE_KEY)!).sampling.probability).toBe(2 ** -32);
    expect(inject(span)['tracestate']).toMatch(/^ot=th:ffffffff;rv:[0-9a-f]{14}$/);
    span.end();
  });

  it.each([
    ['03', 'c0000000000000', 'th:8', 'ot=th:c,vendor=a'],
    ['01', 'd0000000000000', 'th:8', 'ot=th:c,vendor=a'],
    ['01', 'bfffffffffffff', 'th:8', 'vendor=a'],
    ['01', '70000000000000', 'th:8;k1:keep', 'ot=k1:keep,vendor=a'],
    ['01', 'f0000000000000', 'th:8;rv:bfffffffffffff', 'ot=rv:bfffffffffffff,vendor=a'],
    ['00', 'f0000000000000', 'th:8;rv:d0000000000000', 'ot=rv:d0000000000000,vendor=a'],
  ])('keeps parent randomness for flags %s, trace suffix %s and %s', async (flags, random, ot, expected) => {
    const tracer = start(0.5);
    const parent = tracer.startSpan('parent', {}, extract('vendor=a,ot=' + ot, random, flags));
    const child = tracer.startSpan('child', {}, trace.setSpan(ROOT_CONTEXT, parent));
    expect(inject(parent)['tracestate']).toBe(expected);
    await checkExport(child, expected);
    parent.end();
  });

  it.each(['vendor update', 'local copy', 'header round trip'])('applies the session rate once after a %s', (kind) => {
    const tracer = start(0.5);
    const parent = tracer.startSpan('parent', {}, extract('vendor=a,ot=th:8;rv:e0000000000000'));
    const pc = parent.spanContext();
    const state = pc.traceState!;
    const copied =
      kind === 'header round trip'
        ? propagation.extract(ROOT_CONTEXT, inject(parent))
        : trace.setSpanContext(ROOT_CONTEXT, {
            ...pc,
            traceState: kind === 'vendor update' ? state.set('vendor', 'b') : createTraceState(state.serialize()),
          });
    parent.end();
    const child = tracer.startSpan('child', {}, copied);
    const grandchild = tracer.startSpan('grandchild', {}, trace.setSpan(ROOT_CONTEXT, child));
    expect(state.get('ot')).toBe('th:c;rv:e0000000000000');
    expect(child.spanContext().traceState?.get('ot')).toBe(state.get('ot'));
    expect(grandchild.spanContext().traceState?.get('ot')).toBe(state.get('ot'));
    expect(grandchild.spanContext().traceState?.get('vendor')).toBe(kind === 'vendor update' ? 'b' : 'a');
    grandchild.end();
    child.end();
  });

  it.each([
    [false, false],
    [true, false],
    [false, true],
  ])('recognizes propagated parents after a reload with persistent=%s and routing=%s', (persistent, routing) => {
    const tracer = start(0.5, undefined, persistent, routing);
    const parent = tracer.startSpan('parent', {}, extract('vendor=a,ot=th:8;rv:ffffffffffffff'));
    const headers = inject(parent);
    parent.end();
    const other = tracer.startSpan('other');
    const otherHeaders: Record<string, string> = {};
    propagation.inject(trace.setSpanContext(ROOT_CONTEXT, { ...other.spanContext() }), otherHeaders);
    other.end();
    const storage = persistent ? window.localStorage : window.sessionStorage;
    const saved = storage.getItem(STORAGE_KEY)!;
    stop();

    storage.setItem(STORAGE_KEY, saved);
    const sampler = jest.fn(() => 0.25);
    const resumed = start(1, sampler, persistent, routing);
    expect(sampler).not.toHaveBeenCalled();
    expect(JSON.parse(storage.getItem(STORAGE_KEY)!).sampling).toEqual(JSON.parse(saved).sampling);
    const child = resumed.startSpan('child', {}, propagation.extract(ROOT_CONTEXT, headers));
    const sibling = resumed.startSpan('sibling', {}, propagation.extract(ROOT_CONTEXT, otherHeaders));
    const unrelated = resumed.startSpan('unrelated', {}, extract(headers['tracestate']!));
    expect(inject(child)['tracestate']).toBe('ot=th:c;rv:ffffffffffffff,vendor=a');
    expect(inject(sibling)['tracestate']).toBe(otherHeaders['tracestate']);
    expect(inject(unrelated)['tracestate']).toBe('ot=th:e;rv:ffffffffffffff,vendor=a');
    child.end();
    sibling.end();
    unrelated.end();
  });

  it('only saves local spans on the first injection and leaves session activity unchanged', () => {
    const tracer = start(0.5);
    const saved = () => JSON.parse(window.sessionStorage.getItem(STORAGE_KEY)!);
    const before = saved();
    jest.advanceTimersByTime(2000);
    const parent = tracer.startSpan('parent', {}, extract('ot=th:8'));
    const child = tracer.startSpan('child', {}, trace.setSpan(ROOT_CONTEXT, parent));
    propagation.inject(extract('ot=th:8'), {});
    expect(saved()).toEqual(before);
    const headers = inject(child);
    inject(child);
    const { traceId, spanId } = child.spanContext();
    expect(saved()).toEqual({
      ...before,
      sampling: { ...before.sampling, propagated: [traceId + spanId] },
    });
    expect(JSON.stringify(headers)).not.toContain(before.sampling.decisionId);
    expect(faro.api.getSession()).not.toHaveProperty('sampling');
    child.end();
    parent.end();
  });

  it('keeps local inheritance if storage becomes unreadable during injection', () => {
    const tracer = start(0.5);
    const parent = tracer.startSpan('parent', {}, extract('ot=th:8'));
    const read = jest.spyOn(Storage.prototype, 'getItem').mockImplementationOnce(() => {
      throw new Error('Storage unavailable');
    });
    const headers = inject(parent);
    read.mockRestore();
    const child = tracer.startSpan('child', {}, propagation.extract(ROOT_CONTEXT, headers));
    expect(inject(child)['tracestate']).toBe('ot=th:c');
    child.end();
    parent.end();
  });

  it('recognizes a parent propagated by another page and leaves a newer decision untouched', () => {
    const tracer = start(0.5, undefined, true);
    const saved = JSON.parse(window.localStorage.getItem(STORAGE_KEY)!);
    const remote = extract('ot=th:c;rv:ffffffffffffff');
    const { traceId, spanId } = trace.getSpanContext(remote)!;
    saved.sampling.propagated = [traceId + spanId];
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(saved));
    const child = tracer.startSpan('child', {}, remote);
    expect(child.spanContext().traceState?.get('ot')).toBe('th:c;rv:ffffffffffffff');

    saved.sampling = { ...saved.sampling, decisionId: 'replacement', propagated: [] };
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(saved));
    inject(child);
    expect(JSON.parse(window.localStorage.getItem(STORAGE_KEY)!)).toEqual(saved);
    child.end();
  });

  it.each([
    ['th:f;rv:e0000000000000;k:ok', 'ot=rv:e0000000000000;k:ok,vendor=b'],
    ['th:c;th:8;rv:e0000000000000;k:ok', 'ot=rv:e0000000000000;k:ok,vendor=b'],
    ['th:c;rv:e0000000000000;k:abc;k:def', 'ot=rv:e0000000000000,vendor=b'],
    ['th:c;rv:e0000000000000;xx', 'ot=rv:e0000000000000,vendor=b'],
    ['th:c;rv:e0000000000000', 'vendor=b,ot=th:c;rv:e0000000000000'],
  ])('validates %s even on a recognized parent', async (ot, expected) => {
    const tracer = start(0.5);
    const parent = tracer.startSpan('parent', {}, extract('vendor=a,ot=th:8;rv:e0000000000000'));
    const copied = propagation.extract(ROOT_CONTEXT, { ...inject(parent), tracestate: 'vendor=b,ot=' + ot });
    await checkExport(tracer.startSpan('child', {}, copied), expected);
    parent.end();
  });

  it.each([
    [0.25, 'f'],
    [0.5, 'e'],
  ] as const)('applies a new decision at rate %s when the original session ID is reused', (rate, threshold) => {
    const sampler = jest.fn().mockReturnValueOnce(0.5).mockReturnValue(rate);
    const tracer = start(1, sampler);
    const id = faro.api.getSession()!.id;
    const parent = tracer.startSpan('parent', {}, extract('ot=th:8;rv:ffffffffffffff'));
    const headers = inject(parent);
    const first = JSON.parse(window.sessionStorage.getItem(STORAGE_KEY)!).sampling;
    faro.api.setSession({ id: 'other' });
    faro.api.setSession({ id });
    expect(sampler).toHaveBeenCalledTimes(3);
    const next = JSON.parse(window.sessionStorage.getItem(STORAGE_KEY)!).sampling;
    expect(next.decisionId).not.toBe(first.decisionId);
    expect(next).not.toHaveProperty('propagated');
    const child = tracer.startSpan('child', {}, propagation.extract(ROOT_CONTEXT, headers));
    expect(inject(child)['tracestate']).toBe('ot=th:' + threshold + ';rv:ffffffffffffff');
    child.end();
    parent.end();
  });

  it('applies the replacement session decision once to a continuing trace', () => {
    const sampler = jest.fn().mockReturnValueOnce(0.5).mockReturnValue(0.25);
    const tracer = start(1, sampler);
    const parent = tracer.startSpan('parent', {}, extract('ot=th:8;rv:ffffffffffffff'));
    faro.api.setSession({ id: 'replacement' });
    const child = tracer.startSpan('child', {}, trace.setSpan(ROOT_CONTEXT, parent));
    const grandchild = tracer.startSpan('grandchild', {}, trace.setSpan(ROOT_CONTEXT, child));
    expect(parent.spanContext().traceState?.get('ot')).toBe('th:c;rv:ffffffffffffff');
    expect(child.spanContext().traceState?.get('ot')).toBe('th:f;rv:ffffffffffffff');
    expect(grandchild.spanContext().traceState).toBe(child.spanContext().traceState);
    expect(sampler).toHaveBeenCalledTimes(2);
    grandchild.end();
    child.end();
    parent.end();
  });

  it('distinguishes a different upstream span with the same trace ID and threshold', () => {
    const tracer = start(0.5);
    const first = tracer.startSpan('first', {}, extract('ot=th:8'));
    const second = tracer.startSpan(
      'second',
      {},
      propagation.extract(ROOT_CONTEXT, {
        traceparent: '00-0af7651916cd43dd84e0000000000000-b7ad6b7169203332-01',
        tracestate: 'ot=th:c',
      })
    );
    expect(first.spanContext().traceState?.get('ot')).toBe('th:c');
    expect(second.spanContext().traceState?.get('ot')).toBe('th:e');
    first.end();
    second.end();
  });

  it.each([
    [31, '', 'ot=th:8,'],
    [32, '', ''],
    [31, 'ot=th:8,', 'ot=th:c,'],
  ] as const)('respects the 32-member limit with %i vendors and "%s"', async (count, ot, prefix) => {
    const tracer = start(0.5);
    const vendors = Array.from({ length: count }, (_, i) => `v${i}=x`).join(',');
    const span = tracer.startSpan('request', {}, extract(ot + vendors));
    expect(inject(span)['tracestate']!.split(',')).toHaveLength(32);
    await checkExport(span, prefix + vendors);
  });

  it.each([256, 512])('clears a stale threshold when the %i character limit prevents replacement', async (limit) => {
    const tracer = start(0.1);
    const fields = 'rv:ffffffffffffff;k1:' + 'a'.repeat(limit === 512 ? 226 : 230);
    const vendor = limit === 512 ? ',v=' + 'b'.repeat(254) : '';
    const header = 'ot=th:8;' + fields + vendor;
    expect(limit === 512 ? header.length : header.slice(3).length).toBe(limit);
    const span = tracer.startSpan('request', {}, extract(header));
    await checkExport(span, 'ot=' + fields + vendor);
  });

  it('propagates the 10% threshold in request headers', () => {
    const span = start(0.1).startSpan('request');
    const headers = inject(span);
    span.end();

    expect(headers['traceparent']).toMatch(/-01$/);
    expect(headers['tracestate']).toMatch(/^ot=th:e666;rv:[0-9a-f]{14}$/);
    expect(parseInt(headers['tracestate']!.slice(-14), 16)).toBeGreaterThanOrEqual(0xe6660000000000);
  });

  it('exports the 10% threshold in the Faro trace payload', async () => {
    const span = start(0.1).startSpan('request');
    const headers = inject(span);
    span.end();
    await jest.advanceTimersByTimeAsync(TracingInstrumentation.SCHEDULED_BATCH_DELAY_MS + 1);

    const body = JSON.parse(JSON.stringify(getTransportBody(transport.items)));
    expect(body.traces).toMatchObject({
      resourceSpans: [{ scopeSpans: [{ spans: [{ name: 'request', traceState: headers['tracestate'] }] }] }],
    });
    expect(headers['tracestate']).toContain('ot=th:e666');
  });

  it.each([0, 1])('adds no trace state at rate %s', (rate) => {
    const span = start(rate).startSpan('request');
    expect(span.isRecording()).toBe(rate === 1);
    expect(span.spanContext().traceState).toBeUndefined();
    span.end();
  });

  it('keeps the custom probability on nested spans exported after a session change', async () => {
    const sampler = jest.fn().mockReturnValueOnce(0.25).mockReturnValue(0.5);
    const tracer = start(0.1, sampler);
    const parent = tracer.startSpan('parent');
    const child = tracer.startSpan('child', {}, trace.setSpan(ROOT_CONTEXT, parent));
    const state = parent.spanContext().traceState;
    expect(state?.get('ot')).toMatch(/^th:c;rv:/);
    expect(child.spanContext().traceState).toBe(state);
    expect(sampler).toHaveBeenCalledTimes(1);

    faro.api.setSession({ id: 'replacement' });
    const next = tracer.startSpan('next');
    expect(next.spanContext().traceState?.get('ot')).toMatch(/^th:8;rv:/);
    expect(sampler).toHaveBeenCalledTimes(2);
    child.end();
    parent.end();
    next.end();
    await jest.advanceTimersByTimeAsync(TracingInstrumentation.SCHEDULED_BATCH_DELAY_MS + 1);

    const spans = getTransportBody(transport.items).traces?.resourceSpans?.[0]?.scopeSpans[0]?.spans;
    expect(spans).toMatchObject([
      { name: 'child', traceState: state?.serialize() },
      { name: 'parent', traceState: state?.serialize() },
      { name: 'next', traceState: next.spanContext().traceState?.serialize() },
    ]);
  });

  it.each([0.01, undefined])('resumes the stored probability %s without rerunning the sampler', (probability) => {
    window.sessionStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        sessionId: 'resumed',
        started: Date.now(),
        lastActivity: Date.now(),
        sampling: { kept: true, probability },
      })
    );
    const sampler = jest.fn(() => 0.5);
    const span = start(0.1, sampler).startSpan('resumed');
    expect(sampler).not.toHaveBeenCalled();
    expect(span.isRecording()).toBe(true);
    expect(span.spanContext().traceState?.get('ot')).toEqual(
      probability ? expect.stringMatching(/^th:fd70a;rv:/) : undefined
    );
    span.end();
  });

  it('multiplies a remote probability once and preserves vendor entries, randomness and unknown fields', () => {
    const tracer = start(0.5);
    const remote = propagation.extract(ROOT_CONTEXT, {
      traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
      tracestate: 'vendor=abc,ot=th:8;rv:d0123456789abc;k1:keep',
    });
    const span = tracer.startSpan('parent', {}, remote);
    const child = tracer.startSpan('child', {}, trace.setSpan(ROOT_CONTEXT, span));
    const headers = inject(child);
    expect(headers['tracestate']).toBe('ot=th:c;rv:d0123456789abc;k1:keep,vendor=abc');
    expect(trace.getSpanContext(remote)?.traceState?.get('ot')).toBe('th:8;rv:d0123456789abc;k1:keep');
    child.end();
    span.end();
  });
});
