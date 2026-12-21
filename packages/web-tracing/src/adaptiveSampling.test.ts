import { context, propagation, ROOT_CONTEXT, SpanKind, trace } from '@opentelemetry/api';

import { MockTransport } from '@grafana/faro-core/src/testUtils';
import { type Faro, initializeFaro, TransportItemType } from '@grafana/faro-web-sdk';

import { SessionInstrumentation } from '../../web-sdk/src/instrumentations/session/instrumentation';
import { setSamplingAdapter } from '../../web-sdk/src/instrumentations/session/samplingAdapter';

import { TracingInstrumentation } from './instrumentation';
import { resetTracingOwnerForTests } from './tracingOwner';

describe.each([false, true])('adaptive trace sampling, routed=%s', (routed) => {
  let faro: Faro;

  beforeEach(() => {
    jest.useFakeTimers();
    window.sessionStorage.clear();
  });

  afterEach(() => {
    faro?.pause();
    faro?.instrumentations.remove(...faro.instrumentations.instrumentations);
    resetTracingOwnerForTests();
    trace.disable();
    context.disable();
    propagation.disable();
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  it.each([
    ['pending', true, true, false, '01'],
    ['pending', false, true, false, '00'],
    ['pending', false, true, true, undefined],
    ['dropped', false, true, false, '00'],
    ['dropped', false, false, false, '00'],
  ] as const)(
    '%s session, base hit=%s, triggerable=%s, omit=%s',
    async (outcome, traceSampled, triggerable, omit, flags) => {
      const session = new SessionInstrumentation();
      const tracing = new TracingInstrumentation({
        ...(routed ? { routing: { enabled: true, drainTimeoutMs: 0 } } : { instrumentations: [] }),
        omitTraceContextForUnsampledSessions: omit,
      });
      const transport = new MockTransport();
      const held: Array<() => void> = [];
      let keep!: () => void;
      setSamplingAdapter(session, (store) => ({
        resume: () => 'accept',
        adopt: () => undefined,
        start(owner) {
          keep = () => {
            expect(
              store.update(owner, {
                sampling: 'kept',
                view: { outcome: 'kept', traceSampled: true, triggerable: false },
              })
            ).toBe('saved');
            held.splice(0).forEach((release) => release());
          };
          return { sampling: outcome, view: { outcome, traceSampled, triggerable } };
        },
        intercept(item, next) {
          held.push(() => next(item));
        },
        finish() {},
      }));
      faro = initializeFaro({
        app: { name: 'checkout' },
        isolate: true,
        preventGlobalExposure: true,
        batching: { enabled: false },
        sessionTracking: { enabled: true, session: { id: 'a' } },
        instrumentations: [session, tracing],
        transports: [transport],
      });
      const tracer = tracing.getTracer('test-http');
      const request = () => {
        const span = tracer.startSpan('request', { kind: SpanKind.CLIENT });
        const headers: Record<string, string> = {};
        propagation.inject(trace.setSpan(ROOT_CONTEXT, span), headers);
        const recording = span.isRecording();
        span.end();
        return { recording, flags: headers['traceparent']?.slice(-2) };
      };

      faro.pause();
      expect(request()).toEqual({ recording: false, flags: undefined });
      faro.unpause();
      expect(request()).toEqual({ recording: triggerable, flags });
      await jest.advanceTimersByTimeAsync(TracingInstrumentation.SCHEDULED_BATCH_DELAY_MS + 1);
      expect(transport.items).toHaveLength(0);
      if (!triggerable) {
        // The adapter saw only the session start.
        expect(held).toHaveLength(1);
        return;
      }

      keep();
      expect(transport.items.filter((item) => item.type === TransportItemType.TRACE)).toHaveLength(1);
      expect(
        transport.items.filter((item) => 'name' in item.payload && item.payload.name === 'faro.tracing.http')
      ).toHaveLength(1);
      expect(request()).toEqual({ recording: true, flags: '01' });
    }
  );
});
