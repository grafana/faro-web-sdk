/** @jest-environment node */

import { EVENT_SESSION_EXTEND, EVENT_SESSION_START, globalObject, InternalLoggerLevel } from '@grafana/faro-core';
import type { EventEvent, ExceptionEvent, ExceptionEventExtended, Faro } from '@grafana/faro-core';
import { MockTransport } from '@grafana/faro-core/src/testUtils';

import { getWebInstrumentations, initializeFaro } from './index';
import { __resetConsoleMonitorForTests } from './instrumentations/_internal/monitors/consoleMonitor';
import { __resetOnunhandledrejectionForTests } from './instrumentations/errors/registerOnunhandledrejection';
import { SESSION_EXPIRATION_TIME, SESSION_INACTIVITY_TIME } from './instrumentations/session/sessionManager';
import { __resetWorkerMemoryStorageForTests } from './utils/webStorage';
import { isWorker } from './utils/worker';

const instances: Faro[] = [];
let target: EventTarget;

function initialize(options: Partial<Parameters<typeof initializeFaro>[0]> = {}) {
  const transport = new MockTransport();
  const faro = initializeFaro({
    app: { name: 'worker-test' },
    transports: [transport],
    batching: { enabled: false },
    isolate: true,
    ...options,
  });
  instances.push(faro);
  return { faro, transport };
}

beforeEach(() => {
  target = new EventTarget();
  Object.defineProperties(globalThis, {
    location: { configurable: true, value: { href: 'http://localhost/worker.js' } },
    self: { configurable: true, value: { [Symbol.toStringTag]: 'SharedWorkerGlobalScope' } },
    addEventListener: { configurable: true, value: target.addEventListener.bind(target) },
    removeEventListener: { configurable: true, value: target.removeEventListener.bind(target) },
  });
});

afterEach(() => {
  for (const faro of instances.splice(0)) {
    for (const instrumentation of faro.instrumentations.instrumentations) {
      instrumentation.destroy?.();
    }
  }
  __resetConsoleMonitorForTests();
  __resetOnunhandledrejectionForTests();
  __resetWorkerMemoryStorageForTests();
  delete (globalThis as Partial<typeof globalThis>).location;
  delete (globalThis as Partial<typeof globalThis>).onerror;
  delete (globalThis as Partial<typeof globalThis>).self;
  delete (globalThis as Partial<typeof globalThis>).addEventListener;
  delete (globalThis as Partial<typeof globalThis>).removeEventListener;
  jest.restoreAllMocks();
});

it.each(['DedicatedWorkerGlobalScope', 'SharedWorkerGlobalScope', 'ServiceWorkerGlobalScope'])(
  'initializes and delivers signals without browser globals in %s',
  (scope) => {
    Object.defineProperty(self, Symbol.toStringTag, { value: scope });
    expect(typeof window).toBe('undefined');
    expect(typeof document).toBe('undefined');
    expect(typeof XMLHttpRequest).toBe('undefined');
    const { faro, transport } = initialize();

    expect(faro.instrumentations.instrumentations.map(({ name }) => name)).toEqual([
      '@grafana/faro-web-sdk:instrumentation-session',
      '@grafana/faro-web-sdk:instrumentation-errors',
      '@grafana/faro-web-sdk:instrumentation-console',
    ]);
    expect(faro.api.getSession()?.attributes?.['isSampled']).toBe('true');
    expect(faro.metas.value.page).toBeUndefined();
    expect(faro.metas.value.browser?.viewportWidth).toBeUndefined();
    faro.api.pushEvent('worker-event');
    faro.api.pushMeasurement({ type: 'worker', values: { messages: 1 } });
    console.info('worker-log');
    expect(transport.items.map(({ type }) => type)).toEqual(['event', 'event', 'measurement', 'log']);
    expect(transport.items.every(({ meta }) => meta.session?.id === faro.api.getSession()?.id)).toBe(true);
  }
);

it('does not mistake a non-browser runtime for a worker', () => {
  delete (globalThis as Partial<typeof globalThis>).self;
  expect(isWorker()).toBe(false);
});

it('respects explicit metadata and console opt-out', () => {
  const { faro } = initialize({
    metas: [{ user: { id: 'caller' } }],
    instrumentations: getWebInstrumentations({ captureConsole: false }),
  });
  expect(faro.metas.value.user?.id).toBe('caller');
  expect(faro.metas.value.browser).toBeUndefined();
  expect(faro.instrumentations.instrumentations).toHaveLength(2);
});

it('preserves worker error stacks, filtering, original errors, and the host handler', () => {
  const hostHandler = jest.fn();
  globalObject.onerror = hostHandler;
  let capturedOriginalError: unknown;
  const { transport } = initialize({
    preserveOriginalError: true,
    ignoreErrors: ['ignored'],
    beforeSend: (item) => {
      if (item.type === 'exception') {
        capturedOriginalError = (item.payload as ExceptionEventExtended).originalError;
      }
      return item;
    },
  });
  const error = new Error('worker error');
  error.stack =
    'Error: worker error\n    at inner (http://localhost/worker.js:10:2)\n    at outer (http://localhost/worker.js:20:4)';
  globalObject.onerror?.(error.message, 'worker.js', 10, 2, error);
  expect(capturedOriginalError).toBe(error);
  const exceptions = () => transport.items.filter(({ type }) => type === 'exception');
  expect(exceptions()).toHaveLength(1);
  expect(exceptions()[0]?.payload).toMatchObject({
    value: 'worker error',
    stacktrace: {
      frames: expect.arrayContaining([
        expect.objectContaining({ function: 'inner', lineno: 10 }),
        expect.objectContaining({ function: 'outer', lineno: 20 }),
      ]),
    },
  });
  globalObject.onerror?.('ignored', 'worker.js', 10, 2, new Error('ignored'));
  expect(exceptions()).toHaveLength(1);
  expect(hostHandler).toHaveBeenCalledTimes(2);
});

it.each([0, false, '', null, undefined, new Error('rejected')])('captures worker rejection reason %p', (reason) => {
  const { transport } = initialize();
  target.dispatchEvent(Object.assign(new Event('unhandledrejection'), { reason }));
  const errors = transport.items.filter(({ type }) => type === 'exception');
  expect(errors).toHaveLength(1);
  expect((errors[0]?.payload as ExceptionEvent).value).toContain(
    reason instanceof Error ? reason.message : String(reason)
  );
});

it('captures a primitive thrown in a worker using its event message and location', () => {
  const { transport } = initialize();
  globalObject.onerror?.('Uncaught missing', 'worker.js', 12, 4, 'missing' as unknown as Error);
  expect(transport.items.find(({ type }) => type === 'exception')?.payload).toMatchObject({
    value: 'missing',
    stacktrace: { frames: [expect.objectContaining({ filename: 'worker.js', lineno: 12, colno: 4 })] },
  });
});

it('shares one session between isolated instances in a worker, as frames in one tab do', () => {
  const first = initialize({ sessionTracking: { samplingRate: 0, generateSessionId: () => 'first' } });
  const sampler = jest.fn(() => 1);
  const second = initialize({ sessionTracking: { sampler, generateSessionId: () => 'second' } });
  first.faro.api.pushEvent('dropped');
  second.faro.api.pushEvent('dropped');
  expect(second.faro.api.getSession()?.id).toBe('first');
  expect(sampler).not.toHaveBeenCalled();
  expect(first.transport.items).toHaveLength(0);
  expect(second.transport.items).toHaveLength(0);
});

it('preserves a caller session and sampling across same-id updates and manual replacement', () => {
  const onSessionChange = jest.fn();
  const { faro, transport } = initialize({
    sessionTracking: {
      session: {
        id: 'worker-1',
        attributes: { isSampled: 'true', worker_name: 'test' },
        overrides: { serviceName: 'worker' },
      },
      onSessionChange,
    },
  });
  expect(faro.api.getSession()?.overrides?.serviceName).toBe('worker');
  faro.api.setSession({ id: 'worker-1', attributes: { updated: 'true' } });
  expect(faro.api.getSession()?.attributes).toEqual({ isSampled: 'true', updated: 'true', worker_name: 'test' });
  expect(onSessionChange).not.toHaveBeenCalled();
  faro.api.setSession({ id: 'worker-2' });
  expect(faro.api.getSession()?.attributes?.['isSampled']).toBe('true');
  faro.api.resetSession();
  expect(faro.api.getSession()?.id).toBeTruthy();
  expect(faro.api.getSession()?.id).not.toBe('worker-2');
  // As in a page, onSessionChange reports SDK rotations, not manual replacements.
  expect(onSessionChange).not.toHaveBeenCalled();
  expect(transport.items.map(({ payload }) => (payload as EventEvent).name)).toEqual([
    EVENT_SESSION_START,
    EVENT_SESSION_EXTEND,
    EVENT_SESSION_EXTEND,
    EVENT_SESSION_START,
  ]);
});

it('does not create a session automatically when tracking is disabled', () => {
  const { faro, transport } = initialize({ sessionTracking: { enabled: false } });
  expect(faro.api.getSession()).toBeUndefined();
  expect(transport.items).toHaveLength(0);
  faro.api.setSession({ id: 'manual', attributes: { isSampled: 'true' } });
  faro.api.pushEvent('manual-event');
  expect(transport.items.map(({ payload }) => (payload as EventEvent).name)).toEqual([
    EVENT_SESSION_START,
    'manual-event',
  ]);
});

it('rotates a worker session after inactivity and keeps custom attributes', () => {
  const now = jest.spyOn(Date, 'now');
  now.mockReturnValue(1_000_000);
  const onSessionChange = jest.fn();
  const { faro } = initialize({
    sessionTracking: { session: { attributes: { worker_name: 'test' } }, onSessionChange },
  });
  const firstSessionId = faro.api.getSession()?.id;
  now.mockReturnValue(1_000_000 + SESSION_INACTIVITY_TIME + 1);
  faro.api.pushEvent('after-inactivity');
  expect(faro.api.getSession()?.id).not.toBe(firstSessionId);
  expect(faro.api.getSession()?.attributes).toMatchObject({ worker_name: 'test', previousSession: firstSessionId });
  expect(onSessionChange).toHaveBeenCalledTimes(1);
});

it('keeps the session of an active worker until the maximum session lifetime', () => {
  const start = 1_000_000;
  const now = jest.spyOn(Date, 'now').mockReturnValue(start);
  const { faro } = initialize();
  const firstSessionId = faro.api.getSession()?.id;
  const activityInterval = SESSION_INACTIVITY_TIME - 60_000;
  for (let elapsed = activityInterval; elapsed < SESSION_EXPIRATION_TIME; elapsed += activityInterval) {
    now.mockReturnValue(start + elapsed);
    faro.api.pushEvent(`active-${elapsed}`);
    expect(faro.api.getSession()?.id).toBe(firstSessionId);
  }
  now.mockReturnValue(start + SESSION_EXPIRATION_TIME);
  faro.api.pushEvent('after-maximum-lifetime');
  expect(faro.api.getSession()?.id).not.toBe(firstSessionId);
});

it('keeps custom session attributes when a worker session is reset', () => {
  const { faro } = initialize({ sessionTracking: { session: { attributes: { worker_name: 'test' } } } });
  const firstSessionId = faro.api.getSession()?.id;
  faro.api.resetSession();
  expect(faro.api.getSession()?.id).not.toBe(firstSessionId);
  expect(faro.api.getSession()?.attributes?.['worker_name']).toBe('test');
});

it('resets and replaces a worker session that was configured through metas', () => {
  const { faro } = initialize({ metas: [{ session: { id: 'from-meta' } }] });
  expect(() => faro.api.resetSession()).not.toThrow();
  const resetSessionId = faro.api.getSession()?.id;
  expect(() => faro.api.setSession({ id: 'replaced' })).not.toThrow();
  expect(resetSessionId).not.toBe('from-meta');
  expect(faro.api.getSession()?.id).toBe('replaced');
});

it('rotates a worker session when the collector reports it as invalid', async () => {
  const fetchMock = jest
    .spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(new Response(null, { status: 202, headers: { 'X-Faro-Session-Status': 'invalid' } }))
    .mockImplementation(async () => new Response(null, { status: 202 }));
  const faro = initializeFaro({
    app: { name: 'worker-test' },
    url: 'http://localhost/collect',
    batching: { enabled: false },
  });
  instances.push(faro);
  const firstSessionId = faro.api.getSession()?.id;
  faro.api.pushEvent('worker-event');
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(fetchMock).toHaveBeenCalled();
  expect(faro.api.getSession()?.id).not.toBe(firstSessionId);
});

it('removes worker session hooks on teardown', () => {
  const onSessionChange = jest.fn();
  const { faro, transport } = initialize({ sessionTracking: { onSessionChange } });
  const session = faro.instrumentations.instrumentations.find(({ name }) => name.endsWith(':instrumentation-session'))!;
  const hookCount = faro.transports.getBeforeSendHooks().length;
  faro.instrumentations.remove(session);
  expect(faro.transports.getBeforeSendHooks()).toHaveLength(hookCount - 1);
  faro.api.setSession({ id: 'after-removal' });
  expect(onSessionChange).not.toHaveBeenCalled();
  expect(transport.items).toHaveLength(1);
});

it.each(['DedicatedWorkerGlobalScope', 'SharedWorkerGlobalScope', 'ServiceWorkerGlobalScope'])(
  'warns only for unsupported service workers in %s',
  (scope) => {
    Object.defineProperty(self, Symbol.toStringTag, { value: scope });
    const warn = jest.fn();
    initialize({
      preventGlobalExposure: true,
      internalLoggerLevel: InternalLoggerLevel.WARN,
      unpatchedConsole: { ...console, warn },
    });
    if (scope === 'ServiceWorkerGlobalScope') {
      expect(warn).toHaveBeenCalledWith(
        expect.any(String),
        'Service workers are not supported. Session lifecycle and telemetry delivery are untested.'
      );
    } else {
      expect(warn).not.toHaveBeenCalled();
    }
  }
);

it.each(['DedicatedWorkerGlobalScope', 'SharedWorkerGlobalScope'])(
  'captures console Error objects and errors with empty sources in %s',
  (scope) => {
    Object.defineProperty(self, Symbol.toStringTag, { value: scope });
    const { transport } = initialize();
    console.error(new Error('worker-console-error-object'));
    globalObject.onerror?.('worker-empty-source', '', 12, 4);
    const exceptions = transport.items.filter(({ type }) => type === 'exception');
    expect(exceptions).toHaveLength(2);
    expect(exceptions[0]?.payload).toMatchObject({ value: 'console.error: worker-console-error-object' });
    expect(exceptions[1]?.payload).toMatchObject({
      value: 'worker-empty-source',
      stacktrace: { frames: [expect.objectContaining({ filename: location.href, lineno: 12, colno: 4 })] },
    });
  }
);

it('uses Web Crypto for the sampling roll in a worker', () => {
  const getRandomValues = jest.spyOn(globalThis.crypto, 'getRandomValues');
  const random = jest.spyOn(Math, 'random');
  initialize({ sessionTracking: { samplingRate: 0.5 } });
  expect(getRandomValues).toHaveBeenCalled();
  expect(random).not.toHaveBeenCalled();
});
