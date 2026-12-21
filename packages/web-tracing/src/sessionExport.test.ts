import { context, propagation, SpanKind, trace } from '@opentelemetry/api';
import { BatchSpanProcessor, WebTracerProvider } from '@opentelemetry/sdk-trace-web';

import { MockTransport } from '@grafana/faro-core/src/testUtils';
import {
  initializeFaro,
  SessionInstrumentation,
  type TraceEvent,
  TransportItemType,
  type UserActionInternalInterface,
} from '@grafana/faro-web-sdk';

import { FaroMetaAttributesSpanProcessor } from './faroMetaAttributesSpanProcessor';
import { FaroTraceExporter } from './faroTraceExporter';
import { TracingInstrumentation } from './instrumentation';
import { resetTracingOwnerForTests } from './tracingOwner';

it('reconciles an expired session in a standalone OpenTelemetry provider', async () => {
  jest.useFakeTimers();
  const transport = new MockTransport();
  const session = new SessionInstrumentation();
  const faro = initializeFaro({
    app: { name: 'standalone' },
    isolate: true,
    preventGlobalExposure: true,
    transports: [transport],
    instrumentations: [session],
    batching: { enabled: false },
    sessionTracking: { enabled: true, samplingRate: 1 },
  });
  const provider = new WebTracerProvider({
    spanProcessors: [
      new FaroMetaAttributesSpanProcessor(new BatchSpanProcessor(new FaroTraceExporter({ api: faro.api })), faro.metas),
    ],
  });
  try {
    const original = faro.api.getSession()?.id;
    expect(original).toBeDefined();
    jest.setSystemTime(Date.now() + 16 * 60 * 1000);
    const span = provider.getTracer('test-http').startSpan('request', { kind: SpanKind.CLIENT });
    const rotated = faro.api.getSession()?.id;
    span.end();
    await provider.forceFlush();
    expect(rotated).toBeDefined();
    expect(rotated).not.toBe(original);
    const sent = transport.items.filter(
      (item) =>
        item.type === TransportItemType.TRACE || (item.payload as { name?: string }).name === 'faro.tracing.http'
    );
    expect(sent.map((item) => item.meta.session?.id)).toEqual([rotated, rotated]);
  } finally {
    await provider.shutdown();
    session.destroy();
    faro.pause();
    window.sessionStorage.clear();
    jest.clearAllTimers();
    jest.useRealTimers();
  }
});

describe.each([false, true])('delayed span export with routing=%s', (enabled) => {
  function setup(sessionTracking = false) {
    jest.useFakeTimers();
    const transport = new MockTransport();
    const session = new SessionInstrumentation();
    const tracing = new TracingInstrumentation(
      enabled ? { routing: { enabled, drainTimeoutMs: 0 } } : { instrumentations: [] }
    );
    const faro = initializeFaro({
      app: { name: 'example' },
      isolate: true,
      preventGlobalExposure: true,
      batching: { enabled: false },
      transports: [transport],
      instrumentations: [session, tracing],
      sessionTracking: { enabled: sessionTracking, samplingRate: 1 },
    });

    const tracer = tracing.getTracer('test-http');

    return {
      faro,
      transport,
      tracer,
      cleanup() {
        tracing.destroy();
        session.destroy();
        faro.pause();
        resetTracingOwnerForTests();
        trace.disable();
        context.disable();
        propagation.disable();
        jest.clearAllTimers();
        jest.useRealTimers();
      },
    };
  }
  afterEach(() => {
    window.sessionStorage.clear();
  });

  it('retains the original user and nested attributes when the caller updates its object', async () => {
    const { faro, transport, tracer, cleanup } = setup();
    try {
      const user = { id: 'initial', attributes: { tier: 'initial' } };
      faro.api.setSession({ id: 'A', attributes: { isSampled: 'true' } });
      faro.api.setUser(user);
      const span = tracer.startSpan('request', { kind: SpanKind.CLIENT });
      user.id = 'later';
      user.attributes.tier = 'later';
      span.end();
      await jest.advanceTimersByTimeAsync(TracingInstrumentation.SCHEDULED_BATCH_DELAY_MS + 1);
      const sent = transport.items.filter(
        (item) =>
          item.type === TransportItemType.TRACE || (item.payload as { name?: string }).name === 'faro.tracing.http'
      );
      expect(sent.map((item) => [item.meta.user?.id, item.meta.user?.attributes?.['tier']])).toEqual([
        ['initial', 'initial'],
        ['initial', 'initial'],
      ]);
    } finally {
      cleanup();
    }
  });

  it('reconciles an expired session at span start and keeps each user and view in the next session', async () => {
    const { faro, transport, tracer, cleanup } = setup(true);
    try {
      const expired = faro.api.getSession()?.id;

      const start = (id: string) => {
        faro.api.setUser({ id });
        faro.api.setView({ name: id });
        if (id === 'one') {
          jest.setSystemTime(Date.now() + 16 * 60 * 1000);
          expect(faro.api.getSession()?.id).toBe(expired);
        }
        tracer.startSpan(id, { kind: SpanKind.CLIENT }).end();
      };
      start('one');
      const current = faro.api.getSession()?.id;
      expect(current).toBeDefined();
      expect(current).not.toBe(expired);
      start('two');
      await jest.advanceTimersByTimeAsync(TracingInstrumentation.SCHEDULED_BATCH_DELAY_MS + 1);
      for (const type of [TransportItemType.TRACE, TransportItemType.EVENT]) {
        const items = transport.items.filter(
          (item) =>
            item.type === type &&
            (type === TransportItemType.TRACE || (item.payload as { name: string }).name === 'faro.tracing.http')
        );
        expect(items.map(({ meta }) => [meta.session?.id, meta.user?.id, meta.view?.name])).toEqual([
          [current, 'one', 'one'],
          [current, 'two', 'two'],
        ]);
      }
    } finally {
      cleanup();
    }
  });

  it.each([true, false])('buffers delayed HTTP events only for the current session, rotate=%s', async (rotate) => {
    const { faro, transport, tracer, cleanup } = setup();
    try {
      faro.api.setSession({ id: 'A', attributes: { isSampled: 'true' } });
      tracer.startSpan('request', { kind: SpanKind.CLIENT }).end();
      if (rotate) {
        faro.api.setSession({ id: 'B', attributes: { isSampled: 'true' } });
      }
      faro.api.startUserAction('checkout');
      await jest.advanceTimersByTimeAsync(TracingInstrumentation.SCHEDULED_BATCH_DELAY_MS + 1);
      expect(faro.api.getActiveUserAction()).toBeDefined();
      const http = expect.objectContaining({
        meta: expect.objectContaining({ session: expect.objectContaining({ id: 'A' }) }),
        payload: expect.objectContaining({ name: 'faro.tracing.http' }),
      });
      if (!rotate) {
        expect(transport.items).not.toContainEqual(http);
        (faro.api.getActiveUserAction() as UserActionInternalInterface).end();
      }
      expect(transport.items).toContainEqual(http);
    } finally {
      cleanup();
    }
  });

  it.each([
    [true, true],
    [true, false],
    [false, true],
  ])('retains the starting session with A sampled=%s and B sampled=%s', async (a, b) => {
    const { faro, transport, tracer, cleanup } = setup();
    try {
      const start = (id: string, sampled: boolean) => {
        faro.api.setSession({ id, attributes: { isSampled: String(sampled) } });
        capture.mockClear();
        return tracer.startSpan(id, { kind: SpanKind.CLIENT });
      };
      const capture = jest.fn();
      faro.metas.addCaptureListener?.(capture);
      const withoutSession = tracer.startSpan('without session', { kind: SpanKind.CLIENT });
      expect(withoutSession.isRecording()).toBe(false);
      const first = start('A', a);
      expect(capture).toHaveBeenCalledTimes(1);
      const second = start('B', b);
      withoutSession.end();
      first.end();
      second.end();
      await jest.advanceTimersByTimeAsync(TracingInstrumentation.SCHEDULED_BATCH_DELAY_MS + 1);
      const expected = [...(a ? ['A'] : []), ...(b ? ['B'] : [])];
      const traces = transport.items.filter((item) => item.type === TransportItemType.TRACE);
      expect(traces.map((item) => item.meta.session?.id)).toEqual(expected);
      for (const item of traces) {
        const spans = (item.payload as TraceEvent).resourceSpans?.[0]?.scopeSpans[0]?.spans;
        expect(spans?.map((span) => span.name)).toEqual([item.meta.session?.id]);
      }
      const events = transport.items.filter(
        (item) =>
          item.type === TransportItemType.EVENT && (item.payload as { name: string }).name === 'faro.tracing.http'
      );
      expect(events.map((item) => item.meta.session?.id)).toEqual(expected);
    } finally {
      cleanup();
    }
  });
});
