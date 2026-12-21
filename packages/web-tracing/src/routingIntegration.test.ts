import { context, propagation, trace } from '@opentelemetry/api';
import type { FetchInstrumentation as FetchInstrumentationType } from '@opentelemetry/instrumentation-fetch';
import type { WebTracerProvider } from '@opentelemetry/sdk-trace-web';

import { initializeFaro, TransportItemType } from '@grafana/faro-core';
import { mockConfig, MockTransport } from '@grafana/faro-core/src/testUtils';
import type { API, Config, InternalLogger, Metas, Transports } from '@grafana/faro-web-sdk';

import type { TracingInstrumentation as TracingInstrumentationType } from './instrumentation';
import { addPropagateTraceHeaderCorsUrls, resetTracingOwnerForTests } from './tracingOwner';
import { getTracingRegistry } from './tracingRegistry';
import type { TracingInstrumentationOptions } from './types';

const hadPerformanceObserver = Boolean(globalThis.PerformanceObserver);
const originalRequest = globalThis.Request;
const originalHeaders = globalThis.Headers;
if (!hadPerformanceObserver) {
  Object.defineProperty(globalThis, 'PerformanceObserver', {
    configurable: true,
    value: class {
      observe(): void {}
      disconnect(): void {}
      takeRecords(): PerformanceEntryList {
        return [] as unknown as PerformanceEntryList;
      }
    },
  });
}
if (!originalRequest) {
  Object.defineProperty(globalThis, 'Request', { configurable: true, value: class {} });
}
if (!originalHeaders) {
  Object.defineProperty(globalThis, 'Headers', {
    configurable: true,
    value: class {
      private readonly values = new Map<string, string>();

      constructor(init?: Record<string, string>) {
        Object.entries(init ?? {}).forEach(([key, value]) => this.set(key, value));
      }

      set(key: string, value: string): void {
        this.values.set(key.toLowerCase(), value);
      }

      get(key: string): string | null {
        return this.values.get(key.toLowerCase()) ?? null;
      }
    },
  });
}

const { FetchInstrumentation } =
  require('@opentelemetry/instrumentation-fetch') as typeof import('@opentelemetry/instrumentation-fetch');
const { TracingInstrumentation } = require('./instrumentation') as typeof import('./instrumentation');

function setupApp(
  appName: string,
  pageRoute: string,
  api: API,
  ignoreUrls: Array<string | RegExp> = [],
  drainTimeoutMs = 0,
  apiUrl?: string,
  instrumentationOptions?: TracingInstrumentationOptions['instrumentationOptions']
): TracingInstrumentationType {
  const instrumentation = new TracingInstrumentation({
    instrumentationOptions,
    routing: {
      enabled: true,
      drainTimeoutMs,
      apiUrlMatchers: apiUrl ? [{ pattern: apiUrl, target: 'full-url' }] : undefined,
      pageRouteMatchers: [{ pattern: pageRoute, target: 'pathname' }],
    },
  });
  Object.assign(instrumentation, {
    api,
    internalLogger: {
      debug: jest.fn(),
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
    } as unknown as InternalLogger,
    config: {
      app: { name: appName },
      isolate: true,
      ignoreUrls,
    } as unknown as Config,
    metas: { value: { browser: {}, session: { attributes: { isSampled: 'true' } } } } as unknown as Metas,
    transports: { transports: [], isPaused: () => false } as unknown as Transports,
  });
  return instrumentation;
}

function api(): API {
  return {
    initOTEL: jest.fn(),
    getSession: jest.fn(() => ({ attributes: { isSampled: 'true' } })),
    pushTraces: jest.fn(),
    pushEvent: jest.fn(),
    getActiveUserAction: jest.fn(),
  } as unknown as API;
}

describe('routing network integration', () => {
  const originalFetch = globalThis.fetch;

  afterAll(() => {
    if (!hadPerformanceObserver) {
      delete (globalThis as { PerformanceObserver?: typeof PerformanceObserver }).PerformanceObserver;
    }
    if (originalRequest) {
      Object.defineProperty(globalThis, 'Request', { configurable: true, value: originalRequest });
    } else {
      delete (globalThis as { Request?: typeof Request }).Request;
    }
    if (originalHeaders) {
      Object.defineProperty(globalThis, 'Headers', { configurable: true, value: originalHeaders });
    } else {
      delete (globalThis as { Headers?: typeof Headers }).Headers;
    }
  });

  afterEach(() => {
    trace.disable();
    context.disable();
    propagation.disable();
    resetTracingOwnerForTests();
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: originalFetch,
    });
    jest.useRealTimers();
  });

  it('keeps routed Fetch traces and events with the selected app and original session across rotation', async () => {
    jest.useFakeTimers();
    const url = 'https://api.example.test/b/orders';
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: jest.fn(() => Promise.resolve({ status: 200, url } as Response)),
    });
    const first = api();
    const firstTracing = setupApp('app-a', '/a', first);
    const transport = new MockTransport();
    const second = initializeFaro(mockConfig({ transports: [transport] }));
    const secondTracing = setupApp('app-b', '/b', second.api, [], 0, url);
    Object.assign(secondTracing, { metas: second.metas });
    const previousUrl = window.location.href;
    const previousState = window.history.state;
    window.history.replaceState({}, '', '/a');
    try {
      firstTracing.initialize();
      secondTracing.initialize();
      second.api.setSession({ id: 'original', attributes: { isSampled: 'true' } });
      const request = fetch(url);
      second.api.setSession({ id: 'later', attributes: { isSampled: 'false' } });
      await request;
      await jest.advanceTimersByTimeAsync(300);
      await Promise.all(
        getTracingRegistry()!.registrations.map((entry) => (entry.provider as WebTracerProvider).forceFlush())
      );
      expect(first.pushTraces).not.toHaveBeenCalled();
      expect(first.pushEvent).not.toHaveBeenCalled();
      expect(transport.items.map((item) => [item.type, item.meta.session?.id])).toEqual([
        [TransportItemType.TRACE, 'original'],
        [TransportItemType.EVENT, 'original'],
      ]);
    } finally {
      window.history.replaceState(previousState, '', previousUrl);
      firstTracing.destroy();
      secondTracing.destroy();
      second.pause();
      jest.runOnlyPendingTimers();
    }
  });

  it('opens a reused routed XHR only once and clears upstream state when the next URL is suppressed', () => {
    const ignoredUrl = 'https://api.example.test/private';
    const instrumentation = setupApp('app-a', '/a', api(), [ignoredUrl]);
    const originalXhr = globalThis.XMLHttpRequest;
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: jest.fn(() => Promise.resolve({ status: 200, url: 'https://api.example.test/first' } as Response)),
    });
    class TestXMLHttpRequest {
      open(_method: string, _url: string): void {}
      send(_body?: unknown): void {}
      addEventListener(_type: string, _listener: EventListenerOrEventListenerObject): void {}
      removeEventListener(_type: string, _listener: EventListenerOrEventListenerObject): void {}
      setRequestHeader(_name: string, _value: string): void {}
    }
    const nativeOpen = jest.spyOn(TestXMLHttpRequest.prototype, 'open');
    const nativeSend = jest.spyOn(TestXMLHttpRequest.prototype, 'send');
    const addEventListener = jest.spyOn(TestXMLHttpRequest.prototype, 'addEventListener');
    const setRequestHeader = jest.spyOn(TestXMLHttpRequest.prototype, 'setRequestHeader');
    Object.defineProperty(globalThis, 'XMLHttpRequest', {
      configurable: true,
      writable: true,
      value: TestXMLHttpRequest as unknown as typeof XMLHttpRequest,
    });
    window.history.pushState({}, '', '/a');

    try {
      instrumentation.initialize();
      const xhrInstrumentation = getTracingRegistry()!.captureInstrumentations![1] as unknown as {
        _xhrMem: WeakMap<XMLHttpRequest, unknown>;
        _tasksCount: number;
      };
      const xhr = new TestXMLHttpRequest();
      xhr.open('GET', 'https://api.example.test/first');
      expect(xhrInstrumentation._xhrMem.get(xhr as unknown as XMLHttpRequest)).toBeDefined();

      xhr.open('GET', ignoredUrl);
      expect(xhrInstrumentation._xhrMem.get(xhr as unknown as XMLHttpRequest)).toBeUndefined();

      xhr.send();

      expect(nativeOpen).toHaveBeenCalledTimes(2);
      expect(nativeOpen).toHaveBeenLastCalledWith('GET', ignoredUrl);
      expect(nativeSend).toHaveBeenCalledTimes(1);
      expect(addEventListener).not.toHaveBeenCalled();
      expect(setRequestHeader).not.toHaveBeenCalled();
      expect(xhrInstrumentation._tasksCount).toBe(0);
    } finally {
      instrumentation.destroy();
      nativeOpen.mockRestore();
      nativeSend.mockRestore();
      addEventListener.mockRestore();
      setRequestHeader.mockRestore();
      Object.defineProperty(globalThis, 'XMLHttpRequest', {
        configurable: true,
        writable: true,
        value: originalXhr,
      });
    }
  });

  it('bypasses upstream capture for a resolved app exclusion', async () => {
    const app = api();
    const instrumentation = setupApp('app-b', '/b', app, ['https://api.example.test/private']);
    const response = { status: 200, url: 'https://api.example.test/private' } as unknown as Response;
    const nativeFetch = jest.fn(() => Promise.resolve(response));
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: nativeFetch,
    });
    window.history.pushState({}, '', '/b');

    try {
      instrumentation.initialize();
      await fetch(response.url);
      const registration = getTracingRegistry()!.registrations[0];
      await (registration!.provider as WebTracerProvider).forceFlush();

      expect(nativeFetch).toHaveBeenCalledTimes(1);
      expect(app.pushTraces).not.toHaveBeenCalled();
    } finally {
      instrumentation.destroy();
    }
  });

  it('suppresses an XHR when its app pauses after send but before completion', async () => {
    jest.useFakeTimers();
    let paused = false;
    const app = api();
    const requestUrl = 'https://api.example.test/orders';
    const instrumentation = setupApp('app-a', '/a', app);
    Object.assign(instrumentation, {
      transports: { transports: [], isPaused: () => paused } as unknown as Transports,
    });
    const nativeSend = jest.spyOn(XMLHttpRequest.prototype, 'send').mockImplementation(() => {});
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: jest.fn(() => Promise.resolve({ status: 200, url: requestUrl } as Response)),
    });
    window.history.pushState({}, '', '/a');

    try {
      instrumentation.initialize();
      const xhr = new XMLHttpRequest();
      xhr.open('GET', requestUrl);
      xhr.send();
      paused = true;
      xhr.dispatchEvent(new Event('load'));
      await jest.advanceTimersByTimeAsync(300);

      const registration = getTracingRegistry()!.registrations[0]!;
      await (registration.provider as WebTracerProvider).forceFlush();

      expect(nativeSend).toHaveBeenCalledTimes(1);
      expect(app.pushTraces).not.toHaveBeenCalled();
      expect(app.pushEvent).not.toHaveBeenCalled();
    } finally {
      instrumentation.destroy();
      nativeSend.mockRestore();
      jest.runOnlyPendingTimers();
    }
  });

  it('resolves relative fetch URLs against document.baseURI before capture suppression', async () => {
    jest.useFakeTimers();
    const app = api();
    const requestUrl = `${window.location.origin}/api/orders`;
    const instrumentation = setupApp('app-b', '/b', app, [requestUrl]);
    const nativeFetch = jest.fn(() => Promise.resolve({ status: 200, url: requestUrl } as Response));
    window.history.pushState({}, '', '/b');
    const base = document.createElement('base');
    base.href = `${window.location.origin}/api/`;
    document.head.appendChild(base);
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: nativeFetch,
    });

    try {
      instrumentation.initialize();
      const registry = getTracingRegistry()!;
      const captureProvider = registry.captureProvider as unknown as {
        shouldBypassNetworkRequest: (url: string, scope: string) => boolean;
      };
      const shouldBypass = jest.spyOn(captureProvider, 'shouldBypassNetworkRequest');

      await fetch('orders');

      expect(shouldBypass).toHaveBeenCalledWith(requestUrl, '@opentelemetry/instrumentation-fetch');
      // Suppressed requests reach native fetch with their original relative input, without entering OTel.
      expect(nativeFetch).toHaveBeenCalledWith('orders');
      expect((registry.captureInstrumentations![0] as unknown as { _tasksCount: number })._tasksCount).toBe(0);
      expect(app.pushTraces).not.toHaveBeenCalled();
    } finally {
      instrumentation.destroy();
      base.remove();
      jest.runOnlyPendingTimers();
    }
  });

  it('suppresses collector spans from another instrumentation using the shared provider', async () => {
    jest.useFakeTimers();
    const app = api();
    const collectorUrl = `${window.location.origin}/collect/collector-id`;
    const instrumentation = setupApp('app-a', '/a', app);
    Object.assign(instrumentation, {
      transports: {
        transports: [{ getIgnoreUrls: () => [collectorUrl] }],
        isPaused: () => false,
      } as unknown as Transports,
    });
    const response = {
      status: 200,
      url: collectorUrl,
      clone: () => ({ body: null }),
    } as unknown as Response;
    const nativeFetch = jest.fn(() => Promise.resolve(response));
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: nativeFetch,
    });
    window.history.pushState({}, '', '/a');
    let legacyInstrumentation: FetchInstrumentationType | undefined;

    try {
      instrumentation.initialize();
      const registry = getTracingRegistry()!;
      expect(registry.collectorIgnoreUrls).toContain(collectorUrl);

      const oldSemconvSpan = registry
        .captureProvider!.getTracer('@opentelemetry/instrumentation-fetch')
        .startSpan('POST', { attributes: { 'http.url': collectorUrl } });
      expect(oldSemconvSpan.isRecording()).toBe(false);
      oldSemconvSpan.end();

      // This instrumentation is registered after Faro's wrappers and has no Faro-specific ignoreUrls.
      legacyInstrumentation = new FetchInstrumentation();
      legacyInstrumentation.enable();
      await fetch(collectorUrl, { method: 'POST' });
      jest.runOnlyPendingTimers();

      const registration = getTracingRegistry()!.registrations[0]!;
      await (registration.provider as WebTracerProvider).forceFlush();

      expect(nativeFetch).toHaveBeenCalledTimes(1);
      expect(app.pushTraces).not.toHaveBeenCalled();
      expect(app.pushEvent).not.toHaveBeenCalled();
    } finally {
      legacyInstrumentation?.disable();
      instrumentation.destroy();
      jest.runOnlyPendingTimers();
    }
  });

  it('continues bypassing a removed app collector URL while another routing app is active', async () => {
    jest.useFakeTimers();
    const appA = api();
    const appB = api();
    const collectorUrl = `${window.location.origin}/ingest`;
    const first = setupApp('app-a', '/a', appA);
    const second = setupApp('app-b', '/b', appB);
    Object.assign(first, {
      transports: {
        transports: [{ getIgnoreUrls: () => [collectorUrl] }],
        isPaused: () => false,
      } as unknown as Transports,
    });
    const nativeFetch = jest.fn(() =>
      Promise.resolve({ status: 202, url: collectorUrl, clone: () => ({ body: null }) } as unknown as Response)
    );
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: nativeFetch,
    });
    window.history.pushState({}, '', '/b');

    try {
      first.initialize();
      second.initialize();
      first.destroy();

      expect(getTracingRegistry()?.registrations.map(({ appName }) => appName)).toEqual(['app-b']);
      expect(getTracingRegistry()?.collectorIgnoreUrls).toContain(collectorUrl);

      await fetch(collectorUrl, { method: 'POST' });
      jest.runOnlyPendingTimers();
      const registration = getTracingRegistry()!.registrations[0]!;
      await (registration.provider as WebTracerProvider).forceFlush();

      expect(nativeFetch).toHaveBeenCalledTimes(1);
      expect(appB.pushTraces).not.toHaveBeenCalled();
      expect(appB.pushEvent).not.toHaveBeenCalled();
    } finally {
      first.destroy();
      second.destroy();
      jest.runOnlyPendingTimers();
    }
  });

  it("keeps a draining app's XHR tracked until its load event completes", async () => {
    jest.useFakeTimers();
    const appA = api();
    const appB = api();
    const requestA = 'https://api.example.test/app-a';
    const requestB = 'https://api.example.test/app-b';
    const first = setupApp('app-a', '/a', appA, [], 30_000, requestA);
    const second = setupApp('app-b', '/b', appB, [], 30_000, requestB);
    const nativeSend = jest.spyOn(XMLHttpRequest.prototype, 'send').mockImplementation(() => {});
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: jest.fn(() => Promise.resolve({ status: 200, url: requestA } as Response)),
    });
    window.history.pushState({}, '', '/b');

    try {
      first.initialize();
      second.initialize();

      const xhrA = new XMLHttpRequest();
      xhrA.open('GET', requestA);
      xhrA.send();
      const xhrB = new XMLHttpRequest();
      xhrB.open('GET', requestB);
      xhrB.send();

      const xhrInstrumentation = getTracingRegistry()!.captureInstrumentations![1] as unknown as {
        _xhrMem: WeakMap<XMLHttpRequest, unknown>;
      };
      expect(xhrInstrumentation._xhrMem.get(xhrB)).toBeDefined();

      first.destroy();
      second.destroy();

      xhrA.dispatchEvent(new Event('load'));
      await jest.advanceTimersByTimeAsync(300);

      // Completing app A's drain must not disable the shared XHR instrumentation while app B's
      // request is still draining; upstream disable() clears this private tracking map.
      expect(xhrInstrumentation._xhrMem.get(xhrB)).toBeDefined();
      expect(getTracingRegistry()?.registrations.map(({ state }) => state)).toEqual(['draining']);

      xhrB.dispatchEvent(new Event('load'));
      await jest.advanceTimersByTimeAsync(300);

      expect(appA.pushTraces).toHaveBeenCalledTimes(1);
      expect(appB.pushTraces).toHaveBeenCalledTimes(1);
      expect(getTracingRegistry()?.registrations).toHaveLength(0);
    } finally {
      first.destroy();
      second.destroy();
      const xhrInstrumentation = getTracingRegistry()?.captureInstrumentations?.[1] as
        { disable: () => void } | undefined;
      xhrInstrumentation?.disable();
      nativeSend.mockRestore();
    }
  });

  it('routes getTracer spans by the current page route at each startSpan call', async () => {
    jest.useFakeTimers();
    const appA = api();
    const appB = api();
    const first = setupApp('app-a', '/a', appA);
    const second = setupApp('app-b', '/b', appB);
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: jest.fn(() => Promise.resolve({ status: 200, url: 'https://api.example.test/orders' } as Response)),
    });
    window.history.pushState({}, '', '/b');

    try {
      first.initialize();
      second.initialize();

      const tracer = second.getTracer('manual-navigation');
      const parent = tracer.startSpan('parent-on-b');
      window.history.pushState({}, '', '/a');
      const child = context.with(trace.setSpan(context.active(), parent), () => tracer.startSpan('child-on-a'));
      child.end();
      parent.end();

      const registrations = getTracingRegistry()!.registrations;
      const providerA = registrations.find(({ appName }) => appName === 'app-a')!.provider as WebTracerProvider;
      const providerB = registrations.find(({ appName }) => appName === 'app-b')!.provider as WebTracerProvider;
      await Promise.all([providerA.forceFlush(), providerB.forceFlush()]);

      const readSpans = (faro: API) =>
        (faro.pushTraces as jest.Mock).mock.calls.flatMap(([batch]) =>
          batch.resourceSpans.flatMap(
            (resourceSpan: { scopeSpans: Array<{ spans: Array<Record<string, unknown>> }> }) =>
              resourceSpan.scopeSpans.flatMap((scopeSpan: { spans: Array<Record<string, unknown>> }) => scopeSpan.spans)
          )
        ) as Array<{ name: string; traceId: string; attributes: Array<{ key: string; value: unknown }> }>;
      const aSpans = readSpans(appA);
      const bSpans = readSpans(appB);
      const parentSpan = bSpans.find(({ name }) => name === 'parent-on-b');
      const childSpan = aSpans.find(({ name }) => name === 'child-on-a');

      expect(parentSpan).toBeDefined();
      expect(childSpan).toBeDefined();
      expect(aSpans.some(({ name }) => name === 'parent-on-b')).toBe(false);
      expect(bSpans.some(({ name }) => name === 'child-on-a')).toBe(false);
      expect(childSpan!.traceId).toBe(parentSpan!.traceId);
      expect(parentSpan!.attributes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ key: 'faro.attribution.strategy', value: { stringValue: 'page-route' } }),
          expect.objectContaining({ key: 'faro.attribution.fallback', value: { boolValue: false } }),
        ])
      );
      expect(childSpan!.attributes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ key: 'faro.attribution.strategy', value: { stringValue: 'page-route' } }),
          expect.objectContaining({ key: 'faro.attribution.fallback', value: { boolValue: false } }),
        ])
      );
    } finally {
      first.destroy();
      second.destroy();
      jest.runOnlyPendingTimers();
    }
  });

  it('keeps an XHR CORS preflight with its request owner when it starts during drain', async () => {
    jest.useFakeTimers();
    const appA = api();
    const appB = api();
    const requestUrl = 'https://api.example.test/app-b';
    const first = setupApp('app-a', '/a', appA);
    const second = setupApp('app-b', '/b', appB, [], 30_000, requestUrl);
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: jest.fn(() => Promise.resolve({ status: 200, url: requestUrl } as Response)),
    });
    window.history.pushState({}, '', '/b');

    try {
      first.initialize();
      second.initialize();

      const requestTracer = trace.getTracer('@opentelemetry/instrumentation-xml-http-request');
      const requestSpan = requestTracer.startSpan('GET', { attributes: { 'url.full': requestUrl } });
      second.destroy();

      const corsSpan = context.with(trace.setSpan(context.active(), requestSpan), () =>
        requestTracer.startSpan('CORS Preflight')
      );
      corsSpan.end();
      requestSpan.end();

      const registrations = getTracingRegistry()!.registrations;
      const providerA = registrations.find(({ appName }) => appName === 'app-a')!.provider as WebTracerProvider;
      const providerB = registrations.find(({ appName }) => appName === 'app-b')!.provider as WebTracerProvider;
      await Promise.all([providerA.forceFlush(), providerB.forceFlush()]);

      const bSpans = (appB.pushTraces as jest.Mock).mock.calls.flatMap(([batch]) =>
        batch.resourceSpans.flatMap((resourceSpan: { scopeSpans: Array<{ spans: Array<{ name: string }> }> }) =>
          resourceSpan.scopeSpans.flatMap((scopeSpan: { spans: Array<{ name: string }> }) => scopeSpan.spans)
        )
      ) as Array<{ name: string }>;

      expect(bSpans.map(({ name }) => name)).toEqual(expect.arrayContaining(['GET', 'CORS Preflight']));
      expect(appA.pushTraces).not.toHaveBeenCalled();
    } finally {
      first.destroy();
      second.destroy();
      jest.runOnlyPendingTimers();
    }
  });

  it('creates one routed span for the page-route owner and preserves the parent trace', async () => {
    jest.useFakeTimers();
    const appA = api();
    const appB = api();
    const first = setupApp('app-a', '/a', appA);
    const second = setupApp('app-b', '/b', appB);
    const response = {
      status: 200,
      url: 'https://api.example.test/orders',
      clone: () => ({ body: null }),
    } as unknown as Response;
    const nativeFetch = jest.fn(() => Promise.resolve(response));
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: nativeFetch,
    });
    window.history.pushState({}, '', '/b');

    try {
      first.initialize();
      second.initialize();
      const parent = trace.getTracer('integration').startSpan('parent');
      await context.with(trace.setSpan(context.active(), parent), () => fetch(response.url));
      const manual = trace.getTracer('manual').startSpan('manual', {
        attributes: { 'url.full': response.url },
      });
      manual.end();
      parent.end();
      jest.runOnlyPendingTimers();

      const registrations = getTracingRegistry()!.registrations;
      await Promise.all(registrations.map((registration) => (registration.provider as WebTracerProvider).forceFlush()));

      expect(nativeFetch).toHaveBeenCalledTimes(1);
      expect(appA.pushTraces).toHaveBeenCalledTimes(1);
      expect(appB.pushTraces).toHaveBeenCalledTimes(1);

      const aTrace = (appA.pushTraces as jest.Mock).mock.calls[0][0];
      const bTrace = (appB.pushTraces as jest.Mock).mock.calls[0][0];
      const aSpans = aTrace.resourceSpans.flatMap((resourceSpan: { scopeSpans: Array<{ spans: unknown[] }> }) =>
        resourceSpan.scopeSpans.flatMap((scopeSpan) => scopeSpan.spans)
      ) as Array<{ name: string; traceId: string; attributes: Array<{ key: string }> }>;
      const bSpans = bTrace.resourceSpans.flatMap((resourceSpan: { scopeSpans: Array<{ spans: unknown[] }> }) =>
        resourceSpan.scopeSpans.flatMap((scopeSpan) => scopeSpan.spans)
      ) as Array<{ name: string; traceId: string; attributes: Array<{ key: string }> }>;
      const bSpan = bSpans.find((span) =>
        span.attributes.some((attribute) => attribute.key === 'faro.attribution.strategy')
      );
      const aSpan = aSpans.find((span: { name: string }) => span.name === 'parent');
      const manualSpan = aSpans.find((span: { name: string }) => span.name === 'manual');
      expect(bSpan).toBeDefined();
      expect(aSpan).toBeDefined();
      expect(manualSpan).toBeDefined();

      expect(aTrace.resourceSpans[0].resource.attributes).toEqual(
        expect.arrayContaining([expect.objectContaining({ key: 'service.name', value: { stringValue: 'app-a' } })])
      );
      expect(bTrace.resourceSpans[0].resource.attributes).toEqual(
        expect.arrayContaining([expect.objectContaining({ key: 'service.name', value: { stringValue: 'app-b' } })])
      );
      expect(bSpan!.traceId).toBe(aSpan!.traceId);
      expect(manualSpan!.attributes).not.toEqual(
        expect.arrayContaining([expect.objectContaining({ key: 'faro.attribution.strategy' })])
      );
      expect(bSpan!.attributes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ key: 'faro.attribution.strategy', value: { stringValue: 'page-route' } }),
          expect.objectContaining({ key: 'faro.attribution.fallback', value: { boolValue: false } }),
        ])
      );
    } finally {
      first.destroy();
      second.destroy();
    }
  });

  it('normalizes relative app ignoreUrls before routing capture suppression', async () => {
    jest.useFakeTimers();
    const app = api();
    const nativeFetch = jest.fn(() =>
      Promise.resolve({ status: 200, url: `${window.location.origin}/private` } as Response)
    );
    const nativeSend = jest.spyOn(XMLHttpRequest.prototype, 'send').mockImplementation(() => {});
    const base = document.createElement('base');
    base.href = `${window.location.origin}/api/`;
    document.head.appendChild(base);
    const instrumentation = setupApp('app-b', '/b', app, ['/private', 'secret']);
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: nativeFetch,
    });
    window.history.pushState({}, '', '/b');

    try {
      instrumentation.initialize();
      const registry = getTracingRegistry()!;
      const fetchInstrumentation = registry.captureInstrumentations![0] as unknown as { _tasksCount: number };
      const xhrInstrumentation = registry.captureInstrumentations![1] as unknown as {
        _xhrMem: WeakMap<XMLHttpRequest, unknown>;
      };

      await fetch('/private');
      await fetch('secret');
      const xhr = new XMLHttpRequest();
      xhr.open('GET', '/private');
      xhr.send();

      const registration = registry.registrations[0]!;
      await (registration.provider as WebTracerProvider).forceFlush();

      expect(nativeFetch).toHaveBeenCalledTimes(2);
      expect(nativeFetch).toHaveBeenNthCalledWith(1, '/private');
      expect(nativeFetch).toHaveBeenNthCalledWith(2, 'secret');
      expect(nativeSend).toHaveBeenCalledTimes(1);
      expect(fetchInstrumentation._tasksCount).toBe(0);
      expect(xhrInstrumentation._xhrMem.get(xhr)).toBeUndefined();
      expect(app.pushTraces).not.toHaveBeenCalled();
    } finally {
      instrumentation.destroy();
      base.remove();
      nativeSend.mockRestore();
      jest.runOnlyPendingTimers();
    }
  });

  it('propagates trace headers using live routing and owner allowlists across fetch and XHR', async () => {
    jest.useFakeTimers();
    const appA = api();
    const appB = api();
    const appAUrl = 'https://app-a.example.test/orders';
    const fetchBUrl = 'https://fetch-b.example.test/orders';
    const xhrBUrl = 'https://xhr-b.example.test/orders';
    const legacyOwnerUrl = 'https://legacy-owner.example.test/orders';
    const first = setupApp('app-a', '/a', appA, [], 0, undefined, {
      propagateTraceHeaderCorsUrls: [appAUrl],
    });
    const second = setupApp('app-b', '/b', appB, [], 0, undefined, {
      fetchInstrumentationOptions: { propagateTraceHeaderCorsUrls: [fetchBUrl] },
      xhrInstrumentationOptions: { propagateTraceHeaderCorsUrls: [xhrBUrl] },
    });
    const nativeFetch = jest.fn((input: RequestInfo | URL) =>
      Promise.resolve({
        status: 200,
        url: String(input),
        clone: () => ({ body: null }),
      } as unknown as Response)
    );
    const nativeSend = jest.spyOn(XMLHttpRequest.prototype, 'send').mockImplementation(() => {});
    const setRequestHeader = jest.spyOn(XMLHttpRequest.prototype, 'setRequestHeader').mockImplementation(() => {});
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: nativeFetch,
    });
    window.history.pushState({}, '', '/b');

    try {
      first.initialize();
      second.initialize();
      addPropagateTraceHeaderCorsUrls([legacyOwnerUrl]);

      const fetchBOptions: RequestInit = {};
      await fetch(fetchBUrl, fetchBOptions);
      expect((fetchBOptions.headers as Headers).get('traceparent')).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);

      const legacyFetchOptions: RequestInit = {};
      await fetch(legacyOwnerUrl, legacyFetchOptions);
      expect((legacyFetchOptions.headers as Headers).get('traceparent')).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);

      const xhrOnlyFetchOptions: RequestInit = {};
      await fetch(xhrBUrl, xhrOnlyFetchOptions);
      expect(xhrOnlyFetchOptions.headers).toBeUndefined();

      const xhrB = new XMLHttpRequest();
      xhrB.open('GET', xhrBUrl);
      xhrB.send();
      expect(setRequestHeader).toHaveBeenCalledWith(
        'traceparent',
        expect.stringMatching(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/)
      );

      setRequestHeader.mockClear();
      const legacyXhr = new XMLHttpRequest();
      legacyXhr.open('GET', legacyOwnerUrl);
      legacyXhr.send();
      expect(setRequestHeader).toHaveBeenCalledWith(
        'traceparent',
        expect.stringMatching(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/)
      );

      setRequestHeader.mockClear();
      const fetchOnlyXhr = new XMLHttpRequest();
      fetchOnlyXhr.open('GET', fetchBUrl);
      fetchOnlyXhr.send();
      expect(setRequestHeader).not.toHaveBeenCalled();

      // Destroying app A removes its allowlist from live resolution even though app A's URL was in
      // the initial array snapshot passed to OTel.
      first.destroy();
      setRequestHeader.mockClear();

      const destroyedAppFetchOptions: RequestInit = {};
      await fetch(appAUrl, destroyedAppFetchOptions);
      expect(destroyedAppFetchOptions.headers).toBeUndefined();

      const destroyedAppXhr = new XMLHttpRequest();
      destroyedAppXhr.open('GET', appAUrl);
      destroyedAppXhr.send();
      expect(setRequestHeader).not.toHaveBeenCalled();

      jest.runOnlyPendingTimers();
    } finally {
      first.destroy();
      second.destroy();
      nativeSend.mockRestore();
      setRequestHeader.mockRestore();
      jest.runOnlyPendingTimers();
    }
  });

  it('reactivates dormant fetch and XHR capture without duplicate spans and keeps suppression gates intact', async () => {
    jest.useFakeTimers();
    const appA = api();
    const appB = api();
    const fetchUrl = 'https://api.example.test/b/orders';
    const xhrUrl = 'https://api.example.test/b/items';
    const ignoredUrl = 'https://api.example.test/b/ignored';
    const nativeFetch = jest.fn((input: RequestInfo | URL) =>
      Promise.resolve({ status: 200, url: String(input) } as Response)
    );
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: nativeFetch,
    });
    const nativeSend = jest.spyOn(XMLHttpRequest.prototype, 'send').mockImplementation(() => {});
    const first = setupApp('app-a', '/a', appA, [], 0, 'https://api.example.test/a');
    const second = setupApp('app-b', '/b', appB, [ignoredUrl], 0, 'https://api.example.test/b');
    window.history.pushState({}, '', '/b');

    try {
      first.initialize();
      first.destroy();
      jest.runOnlyPendingTimers();

      expect(getTracingRegistry()?.registrations).toHaveLength(0);

      second.initialize();

      const xhrInstrumentation = getTracingRegistry()!.captureInstrumentations![1] as unknown as {
        _xhrMem: WeakMap<XMLHttpRequest, unknown>;
      };

      await fetch(fetchUrl);
      await fetch(ignoredUrl);

      const routedXhr = new XMLHttpRequest();
      routedXhr.open('GET', xhrUrl);
      routedXhr.send();
      routedXhr.dispatchEvent(new Event('load'));

      const suppressedXhr = new XMLHttpRequest();
      suppressedXhr.open('GET', ignoredUrl);
      suppressedXhr.send();
      expect(xhrInstrumentation._xhrMem.get(suppressedXhr)).toBeUndefined();

      await jest.advanceTimersByTimeAsync(300);
      const providerB = getTracingRegistry()!.registrations[0]!.provider as WebTracerProvider;
      await providerB.forceFlush();

      const readSpans = (faro: API) =>
        (faro.pushTraces as jest.Mock).mock.calls.flatMap(([batch]) =>
          batch.resourceSpans.flatMap(
            (resourceSpan: { scopeSpans: Array<{ spans: Array<Record<string, unknown>> }> }) =>
              resourceSpan.scopeSpans.flatMap((scopeSpan: { spans: Array<Record<string, unknown>> }) => scopeSpan.spans)
          )
        ) as Array<{ name: string; attributes: Array<{ key: string; value: { stringValue?: string } }> }>;
      const urls = readSpans(appB).map(
        (span) => span.attributes.find(({ key }) => key === 'url.full' || key === 'http.url')?.value.stringValue
      );

      expect(urls.filter((url) => url === fetchUrl)).toHaveLength(1);
      expect(urls.filter((url) => url === xhrUrl)).toHaveLength(1);
      expect(urls).not.toContain(ignoredUrl);
    } finally {
      first.destroy();
      second.destroy();
      const xhrInstrumentation = getTracingRegistry()?.captureInstrumentations?.[1] as
        { disable: () => void } | undefined;
      xhrInstrumentation?.disable();
      nativeSend.mockRestore();
      jest.runOnlyPendingTimers();
    }
  });
});
