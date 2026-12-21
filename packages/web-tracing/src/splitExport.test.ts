import { context, propagation, SpanKind, trace } from '@opentelemetry/api';

import {
  FetchTransport,
  initializeFaro,
  SessionInstrumentation,
  type TransportBody,
  TransportItemType,
} from '@grafana/faro-web-sdk';

import { TracingInstrumentation } from './instrumentation';
import { resetTracingOwnerForTests } from './tracingOwner';

const original = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = original;
  resetTracingOwnerForTests();
  trace.disable();
  context.disable();
  propagation.disable();
  window.sessionStorage.clear();
  jest.clearAllTimers();
  jest.useRealTimers();
  jest.restoreAllMocks();
});

it.each<[number, number, number, number, boolean]>([
  [2, 4, 4, 0, true],
  [1, 30, 30, 1, false],
  [2, 4, 4, 2, true],
  [2, 4, 1, 0, true],
  [30, 4, 4, 0, true],
  [30, 30, 30, 0, true],
  [1, 30, 30, 0, true],
  [30, 4, 4, 27, true],
  [30, 4, 4, 30, true],
  [30, 4, 1, 27, true],
])(
  'delivers span and event in the original view (capacity %i, %i spans, %i views, %i occupied, batching %s)',
  async (bufferSize, count, nViews, occupied, batching) => {
    jest.useFakeTimers();
    const bodies: TransportBody[] = [];
    globalThis.fetch = jest.fn(async (_url, init) => {
      const body: TransportBody = JSON.parse(String(init!.body));
      bodies.push(body);
      if (body.events?.some((e) => e.name.startsWith('backlog-'))) {
        await blocked;
      }
      return {
        status: 202,
        headers: { get: () => null },
        text: async () => '',
      } as unknown as Response;
    });
    const session = new SessionInstrumentation();
    const tracing = new TracingInstrumentation({ instrumentations: [] });
    const destination = new FetchTransport({
      url: 'https://example.test/collect',
      ...(bufferSize === 30 ? {} : { bufferSize }),
    });
    const faro = initializeFaro({
      app: { name: 'review' },
      instrumentations: [session, tracing],
      isolate: true,
      preventGlobalExposure: true,
      sessionTracking: { enabled: true, samplingRate: 1 },
      transports: [destination],
      batching: { enabled: batching },
      // A replacement hook must not erase the private split-export marker.
      beforeSend: (item) => ({ ...item }),
    });
    const failures = jest.spyOn(destination.internalLogger, 'error').mockImplementation(() => {});
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });

    try {
      await jest.advanceTimersByTimeAsync(500);
      bodies.length = 0;
      // Build pressure using ordinary public events in different views. Only fetch is stubbed.
      for (let i = 0; i < occupied; i++) {
        faro.api.setView({ name: 'backlog-' + i });
        faro.api.pushEvent('backlog-' + i);
      }
      await jest.advanceTimersByTimeAsync(300);
      expect(failures).not.toHaveBeenCalled();
      const tracer = tracing.getTracer('test-http');
      for (let i = 0; i < count; i++) {
        faro.api.setView({ name: 'view-' + (i % nViews) });
        tracer
          .startSpan('request-' + i, {
            kind: SpanKind.CLIENT,
            attributes: { 'http.url': 'https://example.test/api/' + i },
          })
          .end();
      }
      await jest.advanceTimersByTimeAsync(2500);
      release();

      await jest.advanceTimersByTimeAsync(2500);
      expect(bodies.flatMap((b) => b.events?.filter((e) => e.name.startsWith('backlog-')) ?? [])).toHaveLength(
        occupied
      );
      const spans = bodies.flatMap(
        (b) =>
          b.traces?.resourceSpans?.flatMap((r) => r.scopeSpans.flatMap((g) => (g.spans ?? []).map((s) => s.name))) ?? []
      );
      const http = bodies.flatMap((b) => b.events?.filter((e) => e.name === 'faro.tracing.http') ?? []);
      expect(failures).not.toHaveBeenCalled();
      expect(spans.sort()).toEqual(Array.from({ length: count }, (_, i) => 'request-' + i).sort());
      expect(http).toHaveLength(count);
      const urls = http.map((event) => event.attributes?.['http.url']);
      expect(new Set(urls).size).toBe(count);
      for (const body of bodies) {
        const expected = (n: number) => 'view-' + (n % nViews);
        for (const resource of body.traces?.resourceSpans ?? []) {
          for (const scope of resource.scopeSpans) {
            for (const span of scope.spans ?? []) {
              expect(body.meta.view?.name).toBe(expected(Number(span.name?.split('-')[1])));
            }
          }
        }
        for (const event of body.events ?? []) {
          if (event.name === 'faro.tracing.http') {
            expect(body.meta.view?.name).toBe(expected(Number(event.attributes?.['http.url']?.split('/').pop())));
          }
        }
      }
    } finally {
      release();
      tracing.destroy();
      session.destroy();
      faro.pause();
    }
  }
);

it('a beforeSend change to the trace view should not rewrite a separate event', async () => {
  jest.useFakeTimers();
  const bodies: TransportBody[] = [];
  globalThis.fetch = jest.fn(async (_url, init) => {
    bodies.push(JSON.parse(String(init!.body)));
    return {
      status: 202,
      headers: { get: () => null },
      text: async () => '',
    } as unknown as Response;
  });
  const session = new SessionInstrumentation();
  const tracing = new TracingInstrumentation({ instrumentations: [] });
  const faro = initializeFaro({
    app: { name: 'checkout' },
    isolate: true,
    preventGlobalExposure: true,
    batching: { enabled: false },
    instrumentations: [session, tracing],
    beforeSend(item) {
      if (item.type === TransportItemType.TRACE && item.meta.view) {
        item.meta.view.name = 'trace-only';
      }
      return item;
    },
    transports: [new FetchTransport({ url: 'https://example.test/collect' })],
    sessionTracking: { enabled: true, samplingRate: 1 },
  });
  try {
    faro.api.setView({ name: 'initial' });
    tracing
      .getTracer('test-http')
      .startSpan('request', {
        kind: SpanKind.CLIENT,
        attributes: { 'http.url': 'https://example.test/api/' },
      })
      .end();
    await jest.advanceTimersByTimeAsync(1600);
    const http = bodies.find((b) => b.events?.some((e) => e.name === 'faro.tracing.http'));
    expect(faro.metas.value.view?.name).toBe('initial');
    expect(http?.meta.view?.name).toBe('initial');
  } finally {
    tracing.destroy();
    session.destroy();
    faro.pause();
  }
});
