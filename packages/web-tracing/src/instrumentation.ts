import { context, propagation, trace, TraceFlags } from '@opentelemetry/api';
import type { Attributes, Span, Tracer, TracerOptions } from '@opentelemetry/api';
import { globalErrorHandler, isUrlIgnored, suppressTracing, W3CTraceContextPropagator } from '@opentelemetry/core';
import { registerInstrumentations } from '@opentelemetry/instrumentation';
import type { Instrumentation } from '@opentelemetry/instrumentation';
import { defaultResource, resourceFromAttributes } from '@opentelemetry/resources';
import {
  BatchSpanProcessor,
  type ReadableSpan,
  SamplingDecision,
  type SpanExporter,
  StackContextManager,
  WebTracerProvider,
} from '@opentelemetry/sdk-trace-web';
import {
  ATTR_SERVICE_NAME,
  ATTR_SERVICE_VERSION,
  ATTR_USER_AGENT_ORIGINAL,
  SEMRESATTRS_DEPLOYMENT_ENVIRONMENT,
} from '@opentelemetry/semantic-conventions';

import { BaseInstrumentation, captureMetas, isArray, VERSION } from '@grafana/faro-web-sdk';
import type { Transport } from '@grafana/faro-web-sdk';

import {
  resolveNetworkAttribution,
  resolvePageRouteAttribution,
  warnOnAttributionConflict,
} from './attributionResolver';
import { FaroMetaAttributesSpanProcessor } from './faroMetaAttributesSpanProcessor';
import { FaroPausablePropagator } from './faroPausablePropagator';
import { FaroTraceExporter } from './faroTraceExporter';
import { getDefaultOTELInstrumentations } from './getDefaultOTELInstrumentations';
import { RoutingTracerProvider } from './routingTracerProvider';
import { getSamplingDecision, hasSamplingAdapter, isSessionSampled } from './sampler';
import {
  ATTR_BROWSER_BRANDS,
  ATTR_BROWSER_LANGUAGE,
  ATTR_BROWSER_MOBILE,
  ATTR_BROWSER_PLATFORM,
  ATTR_DEPLOYMENT_ENVIRONMENT_NAME,
  ATTR_PROCESS_RUNTIME_NAME,
  ATTR_PROCESS_RUNTIME_VERSION,
  ATTR_SERVICE_NAMESPACE,
  ATTR_TELEMETRY_DISTRO_NAME,
  ATTR_TELEMETRY_DISTRO_VERSION,
} from './semconv';
import { TracingLifecycle, TracingLifecycleExporter, TracingLifecycleSpanProcessor } from './tracingLifecycle';
import { addPropagateTraceHeaderCorsUrls, claimTracingOwner, getTracingOwner } from './tracingOwner';
import { hasExternalGlobalTracerProvider } from './tracingProvider';
import {
  appendCollectorIgnoreUrls,
  getActiveTracingRegistrations,
  getTracingRegistry,
  markTracingRegistrationDraining,
  normalizeTracingDrainTimeoutMs,
  registerTracingRegistration,
  removeTracingRegistration,
  selectTracingMode,
  tracingRegistryProtocolMajor,
  useTracingOwnerPropagationUrls,
} from './tracingRegistry';
import type { TracingRegistry } from './tracingRegistry';
import type { TracingInstrumentationOptions } from './types';
import { normalizeUrlMatchers } from './urlMatcher';

const defaultCollectorPattern = /\/collect(?:\/[\w]*)?$/;

function isDefaultCollectorPattern(value: string | RegExp): boolean {
  return value instanceof RegExp && value.source === defaultCollectorPattern.source;
}

function areIgnorePatternsEqual(left: string | RegExp, right: string | RegExp): boolean {
  if (typeof left === 'string' || typeof right === 'string') {
    return left === right;
  }

  return left.source === right.source && left.flags === right.flags;
}

type PropagationUrlPattern = string | RegExp;
type InstrumentationPropagationConfigurationKey =
  'fetchPropagateTraceHeaderCorsUrls' | 'xhrPropagateTraceHeaderCorsUrls';

function getPropagationUrlPatterns(value: unknown): PropagationUrlPattern[] {
  if (Array.isArray(value)) {
    return value.filter(
      (pattern): pattern is PropagationUrlPattern =>
        typeof pattern === 'string' || Object.prototype.toString.call(pattern) === '[object RegExp]'
    );
  }

  return typeof value === 'string' || Object.prototype.toString.call(value) === '[object RegExp]'
    ? [value as PropagationUrlPattern]
    : [];
}

function getRoutingPropagationUrlPatterns(
  registry: TracingRegistry,
  nestedConfigurationKey: InstrumentationPropagationConfigurationKey
): PropagationUrlPattern[] {
  const retainedUrls = [...registry.propagateTraceHeaderCorsUrls];
  for (const routingUrl of registry.routingPropagationUrls ?? []) {
    const index = retainedUrls.findIndex((url) => areIgnorePatternsEqual(url, routingUrl));
    if (index >= 0) {
      retainedUrls.splice(index, 1);
    }
  }

  const registrationUrls = registry.registrations
    .filter((registration) => registration.state === 'active')
    .flatMap((registration) => {
      const configuration = registration.configuration;
      const nestedPatterns = configuration[nestedConfigurationKey];
      const patterns = nestedPatterns === undefined ? configuration['propagateTraceHeaderCorsUrls'] : nestedPatterns;
      return getPropagationUrlPatterns(patterns);
    });

  return [...retainedUrls, ...registrationUrls];
}

/**
 * OTel checks this list through `some()`. Keep that operation live so additions made directly to
 * the legacy tracing-owner array by an older Faro bundle are visible without rebuilding capture.
 */
function createRoutingPropagationUrlView(
  registry: TracingRegistry,
  nestedConfigurationKey: InstrumentationPropagationConfigurationKey
): Array<string | RegExp> {
  const urls = getRoutingPropagationUrlPatterns(registry, nestedConfigurationKey);
  Object.defineProperty(urls, 'some', {
    configurable: true,
    enumerable: false,
    value: (
      predicate: (value: string | RegExp, index: number, array: Array<string | RegExp>) => unknown,
      thisArg?: unknown
    ) => getRoutingPropagationUrlPatterns(registry, nestedConfigurationKey).some(predicate, thisArg),
  });
  return urls;
}

function normalizeIgnoreUrls(urls: Array<string | RegExp>): Array<string | RegExp> {
  return urls.flatMap<string | RegExp>((url) => {
    if (typeof url !== 'string') {
      return [url];
    }

    try {
      const normalizedUrl = new URL(url, typeof document === 'undefined' ? undefined : document.baseURI).href;
      return normalizedUrl === url ? [url] : [url, normalizedUrl];
    } catch {
      return [url];
    }
  });
}

function normalizeCaptureRequestUrl(input: unknown): string | undefined {
  const candidate = input && typeof input === 'object' && 'url' in input ? (input as { url?: unknown }).url : input;
  if (typeof candidate !== 'string' && !(typeof URL !== 'undefined' && candidate instanceof URL)) {
    return undefined;
  }

  try {
    const baseUrl =
      (typeof document !== 'undefined' && document.baseURI) ||
      (typeof location !== 'undefined' ? location.href : undefined);
    return new URL(String(candidate), baseUrl).href;
  } catch {
    return undefined;
  }
}

function installRoutingCaptureGates(
  registry: TracingRegistry,
  shouldBypass: (url: string, instrumentationScopeName: string) => boolean,
  warn?: (message: string) => void
): void {
  if (registry.captureGatesInstalled) {
    return;
  }

  const nativeFetch =
    typeof registry.captureNativeFetch === 'function'
      ? (registry.captureNativeFetch as typeof fetch)
      : globalThis.fetch;
  if (typeof nativeFetch === 'function' && typeof globalThis.fetch === 'function') {
    const routedFetch = globalThis.fetch;
    const gatedFetch = function (this: unknown, ...args: Parameters<typeof fetch>) {
      const url = normalizeCaptureRequestUrl(args[0]);
      if (url && shouldBypass(url, '@opentelemetry/instrumentation-fetch')) {
        return nativeFetch.apply(this, args);
      }
      return routedFetch.apply(this, args);
    } as typeof fetch;
    try {
      Object.defineProperty(globalThis, 'fetch', {
        configurable: true,
        writable: true,
        value: gatedFetch,
      });
    } catch {
      warn?.('Faro tracing could not install its fetch suppression gate because the global fetch is locked.');
    }
  }

  const xhrPrototype = typeof XMLHttpRequest !== 'undefined' ? XMLHttpRequest.prototype : undefined;
  if (xhrPrototype) {
    type XhrOpen = (this: XMLHttpRequest, ...args: unknown[]) => void;
    const nativeOpen =
      typeof registry.captureNativeXhrOpen === 'function'
        ? (registry.captureNativeXhrOpen as unknown as XhrOpen)
        : (xhrPrototype.open as unknown as XhrOpen);
    const routedOpen = xhrPrototype.open as unknown as XhrOpen;
    const routedXhrs = new WeakSet<XMLHttpRequest>();
    const clearXhrRequestState = (xhr: XMLHttpRequest): void => {
      for (const instrumentation of registry.captureInstrumentations ?? []) {
        const candidate = instrumentation as {
          clearRequestState?: (target: XMLHttpRequest) => void;
          _cleanPreviousSpanInformation?: (target: XMLHttpRequest) => void;
        };
        if (typeof candidate.clearRequestState === 'function') {
          candidate.clearRequestState(xhr);
        } else if (typeof candidate._cleanPreviousSpanInformation === 'function') {
          candidate._cleanPreviousSpanInformation(xhr);
        }
      }
    };
    const gatedOpen = function (this: XMLHttpRequest, ...args: unknown[]) {
      const url = normalizeCaptureRequestUrl(args[1]);
      if (url && shouldBypass(url, '@opentelemetry/instrumentation-xml-http-request')) {
        // Clear any upstream request state left from a prior routed open() without running the
        // span-creating wrapper on the suppressed URL.
        if (routedXhrs.has(this)) {
          routedXhrs.delete(this);
          clearXhrRequestState(this);
        }
        return nativeOpen.apply(this, args);
      }
      routedXhrs.add(this);
      return routedOpen.apply(this, args);
    } as unknown as typeof xhrPrototype.open;
    try {
      Object.defineProperty(xhrPrototype, 'open', {
        configurable: true,
        writable: true,
        value: gatedOpen,
      });
    } catch {
      warn?.('Faro tracing could not install its XHR suppression gate because XMLHttpRequest.open is locked.');
    }
  }

  registry.captureGatesInstalled = true;
}

// OpenTelemetry's batch processor filters record-only spans. Hand those
// directly to Faro's local sampling adapter without changing trace flags.
class SessionBatchSpanProcessor extends BatchSpanProcessor {
  private closed = false;

  constructor(private readonly localExporter: SpanExporter) {
    super(localExporter, {
      scheduledDelayMillis: TracingInstrumentation.SCHEDULED_BATCH_DELAY_MS,
      maxExportBatchSize: 30,
    });
  }

  override onEnd(span: ReadableSpan): void {
    if (this.closed) {
      return;
    }
    if ((span.spanContext().traceFlags & TraceFlags.SAMPLED) === 0) {
      // Preserve the batch processor's suppression of exporter-generated spans.
      try {
        context.with(suppressTracing(context.active()), () => this.localExporter.export([span], () => {}));
      } catch (error) {
        globalErrorHandler(error instanceof Error ? error : String(error));
      }
      return;
    }
    super.onEnd(span);
  }

  override shutdown(): Promise<void> {
    this.closed = true;
    return super.shutdown();
  }
}

// the providing of app name here is not great
// should delay initialization and provide the full Faro config,
// taking app name from it

export class TracingInstrumentation extends BaseInstrumentation {
  name = '@grafana/faro-web-tracing';
  version: string = VERSION;

  private unsubscribeTransportChanges?: () => void;

  static SCHEDULED_BATCH_DELAY_MS = 1000;

  protected registrationId?: number;
  private routingProvider?: WebTracerProvider;
  private appTracerProvider?: WebTracerProvider;
  private tracingLifecycle?: TracingLifecycle;
  private routingInstrumentations?: Instrumentation[];

  constructor(private options: TracingInstrumentationOptions = {}) {
    super();
  }

  /**
   * Returns a tracer that routes manual spans using the current page route when this page is in
   * routing mode. In legacy mode it uses this Faro instance's provider when available.
   */
  getTracer(name: string, version?: string, options?: TracerOptions): Tracer {
    const registry = getTracingRegistry();
    if (registry?.mode === 'routing') {
      const captureProvider = registry.captureProvider as
        | {
            getPageRouteTracer?: (tracerName: string, tracerVersion?: string, tracerOptions?: TracerOptions) => Tracer;
          }
        | undefined;
      return captureProvider?.getPageRouteTracer
        ? captureProvider.getPageRouteTracer(name, version, options)
        : trace.getTracerProvider().getTracer(name, version, options);
    }

    return (
      this.appTracerProvider?.getTracer(name, version, options) ??
      trace.getTracerProvider().getTracer(name, version, options)
    );
  }

  initialize(): void {
    const options = this.options;
    const routingOptions = options.routing && typeof options.routing === 'object' ? options.routing : undefined;
    const requestedMode =
      typeof routingOptions?.enabled === 'boolean' ? (routingOptions.enabled ? 'routing' : 'legacy') : undefined;
    const modeSelection = selectTracingMode(requestedMode);

    if (options.routing !== undefined && (!routingOptions || typeof routingOptions.enabled !== 'boolean')) {
      this.logWarn(
        'Invalid routing configuration; routing.enabled must be a boolean and routing settings will be ignored.'
      );
    }

    if (modeSelection.incompatibleRegistry) {
      const observed = modeSelection.incompatibleRegistryDetails;
      this.logWarn(
        `Faro tracing found an incompatible global routing registry (supported protocol major ${tracingRegistryProtocolMajor}; observed kind ${String(
          observed?.kind ?? 'unknown'
        )}, major ${String(observed?.protocolMajor ?? 'unknown')}, minor ${String(
          observed?.protocolMinor ?? 'unknown'
        )}) and will not register a provider or instrument fetch/XHR.`
      );
      this.api.initOTEL(trace, context);
      return;
    }

    if (
      routingOptions?.fallbackForUnmatchedSpans !== undefined &&
      typeof routingOptions.fallbackForUnmatchedSpans !== 'boolean'
    ) {
      this.logWarn(
        'Invalid routing.fallbackForUnmatchedSpans option; only a boolean is supported and the value will be ignored.'
      );
    }

    if (modeSelection.conflictingRequestedMode) {
      this.logWarn(
        `Tracing mode "${modeSelection.conflictingRequestedMode}" conflicts with the page mode "${modeSelection.mode}"; the existing page mode will be kept.`
      );
    }

    if (modeSelection.mode === 'routing' && hasExternalGlobalTracerProvider()) {
      this.logWarn(
        'An external global OpenTelemetry tracer provider is already registered. Faro will not register a provider or instrument fetch/XHR.'
      );
      this.api.initOTEL(trace, context);
      return;
    }

    if (modeSelection.mode === 'routing' && getTracingOwner() && !modeSelection.registry?.captureProvider) {
      this.initializeLegacy(options, true);
      return;
    }

    if (
      modeSelection.mode === 'legacy' &&
      routingOptions &&
      Object.keys(routingOptions).some((key) => key !== 'enabled')
    ) {
      this.logWarn('Routing settings are only supported when routing.enabled is true and will be ignored.');
    }

    if (modeSelection.mode === 'routing') {
      this.initializeRouting(options);
      return;
    }

    this.initializeLegacy(options);
  }

  private initializeRouting(options: TracingInstrumentationOptions): void {
    let registrationId: number | undefined;
    const routingOptions = options.routing;
    const drainTimeoutMs = normalizeTracingDrainTimeoutMs(routingOptions?.drainTimeoutMs, (message) =>
      this.logWarn(message)
    );
    const lifecycle = new TracingLifecycle(drainTimeoutMs, () => {
      if (registrationId !== undefined) {
        removeTracingRegistration(registrationId);
      }
      this.updateRoutingCaptureState();
    });
    const provider = this.createProvider(options, lifecycle);
    const pageRouteMatcherBaseUrl = typeof location !== 'undefined' ? location.href : undefined;
    const apiMatcherBaseUrl = typeof document !== 'undefined' ? document.baseURI : pageRouteMatcherBaseUrl;
    const shouldOmit = () =>
      options.omitTraceContextForUnsampledSessions === true && !isSessionSampled(this.api.getSession(), this.metas);
    const paused = () => this.transports.isPaused() || lifecycle.isExpired;
    this.routingProvider = provider;
    this.tracingLifecycle = lifecycle;
    const registration = registerTracingRegistration({
      appName: this.config.app.name,
      isolate: this.config.isolate,
      configuration: {
        apiUrlMatchers: normalizeUrlMatchers(
          routingOptions?.apiUrlMatchers,
          (message) => this.logWarn(message),
          apiMatcherBaseUrl
        ),
        pageRouteMatchers: normalizeUrlMatchers(
          routingOptions?.pageRouteMatchers,
          (message) => this.logWarn(message),
          pageRouteMatcherBaseUrl
        ),
        drainTimeoutMs,
        fallback: routingOptions?.fallbackForUnmatchedSpans === true,
        collectorIgnoreUrls: this.getCollectorIgnoreUrls(),
        appIgnoreUrls: normalizeIgnoreUrls(this.config.ignoreUrls ?? []),
        propagateTraceHeaderCorsUrls: options.instrumentationOptions?.propagateTraceHeaderCorsUrls ?? [],
        fetchPropagateTraceHeaderCorsUrls:
          options.instrumentationOptions?.fetchInstrumentationOptions?.propagateTraceHeaderCorsUrls,
        xhrPropagateTraceHeaderCorsUrls:
          options.instrumentationOptions?.xhrInstrumentationOptions?.propagateTraceHeaderCorsUrls,
        fetchRequestHook: options.instrumentationOptions?.fetchInstrumentationOptions?.requestHook,
        fetchApplyCustomAttributesOnSpan:
          options.instrumentationOptions?.fetchInstrumentationOptions?.applyCustomAttributesOnSpan,
        xhrApplyCustomAttributesOnSpan:
          options.instrumentationOptions?.xhrInstrumentationOptions?.applyCustomAttributesOnSpan,
        getActiveUserAction: () => this.api.getActiveUserAction(),
      },
      provider,
      isPaused: () => this.transports.isPaused(),
      shouldSuppressTraceContext: () => paused() || shouldOmit(),
      // An omitted request header must not prevent a later local trigger.
      shouldSuppressCapture: () => paused() || (shouldOmit() && !hasSamplingAdapter(this.metas)),
      shouldDropLateWork: () => lifecycle.isExpired,
      allowAuxiliarySpan: (parentSpan) => lifecycle.allowAuxiliarySpan(parentSpan),
      onSpanDropped: (span) => lifecycle.endSpan(span),
      warn: (message) => this.logWarn(message),
    });

    if (!registration) {
      this.logWarn('Faro tracing could not join the shared routing registry.');
      this.api.initOTEL(trace, context);
      return;
    }

    this.registrationId = registration.registrationId;
    registrationId = registration.registrationId;

    const rollbackRegistration = (): void => {
      removeTracingRegistration(registration.registrationId);
      this.registrationId = undefined;
      this.routingProvider = undefined;
      this.tracingLifecycle = undefined;
      this.unsubscribeTransportChanges?.();
      this.unsubscribeTransportChanges = undefined;
      void provider.shutdown().catch(() => {});
    };

    const registry = getTracingRegistry();
    if (!registry) {
      this.logWarn('Faro tracing lost the shared routing registry during initialization.');
      rollbackRegistration();
      this.api.initOTEL(trace, context);
      return;
    }

    this.unsubscribeTransportChanges?.();
    this.unsubscribeTransportChanges = this.transports.onChange?.(() => {
      appendCollectorIgnoreUrls(this.getCollectorIgnoreUrls());
    });

    if (Object.prototype.hasOwnProperty.call(options, 'instrumentations')) {
      this.logWarn(
        'Custom OTel instrumentations are unsupported in routing mode; Faro will use its default fetch/XHR instrumentations.'
      );
    }

    if (!registry.captureProvider) {
      const routingProvider = new RoutingTracerProvider(
        (spanOptions, instrumentationScopeName, routeManualSpansByPage) => {
          const isAutomaticNetworkSpan =
            instrumentationScopeName === '@opentelemetry/instrumentation-fetch' ||
            instrumentationScopeName === '@opentelemetry/instrumentation-xml-http-request';
          const requestUrlAttribute = spanOptions.attributes?.['url.full'] ?? spanOptions.attributes?.['http.url'];
          const requestUrl =
            isAutomaticNetworkSpan && typeof requestUrlAttribute === 'string' ? requestUrlAttribute : undefined;
          const pageUrl = typeof location !== 'undefined' ? location.href : undefined;
          const registry = getTracingRegistry();
          if (requestUrl && isUrlIgnored(requestUrl, registry?.collectorIgnoreUrls ?? [])) {
            return {
              suppressed: true,
              shouldSuppress: () => true,
              isSuppressed: () => true,
            };
          }
          const attribution =
            routeManualSpansByPage && !isAutomaticNetworkSpan
              ? resolvePageRouteAttribution(pageUrl)
              : resolveNetworkAttribution(requestUrl, pageUrl);

          if (!attribution) {
            return undefined;
          }

          warnOnAttributionConflict(attribution, (message) => {
            const warningRegistration = attribution.conflict?.registrations[0] ?? attribution.registration;
            warningRegistration?.warn?.(message);
          });

          const registration = attribution.registration;
          let suppressionLatched = false;
          const shouldSuppressCapture = () => {
            const suppressed =
              (registration?.shouldSuppressCapture ?? registration?.shouldSuppressTraceContext)?.() === true;
            suppressionLatched ||= suppressed;
            return suppressionLatched;
          };

          if (typeof requestUrl !== 'string') {
            return {
              registration,
              ...(routeManualSpansByPage ? { strategy: attribution.strategy, fallback: attribution.fallback } : {}),
              shouldSuppress: shouldSuppressCapture,
              isSuppressed: () => shouldSuppressCapture() || registration?.shouldDropLateWork?.() === true,
            };
          }

          const shouldSuppress = () => {
            const suppressed =
              shouldSuppressCapture() ||
              isUrlIgnored(requestUrl, [...(registration?.configuration.appIgnoreUrls ?? [])]);
            suppressionLatched ||= suppressed;
            return suppressionLatched;
          };

          return {
            registration,
            strategy: attribution.strategy,
            fallback: attribution.fallback,
            suppressed: shouldSuppress(),
            shouldSuppress,
            isSuppressed: () => shouldSuppress() || registration?.shouldDropLateWork?.() === true,
          };
        }
      );

      if (!this.registerRoutingProvider(routingProvider, options)) {
        rollbackRegistration();
        this.api.initOTEL(trace, context);
        return;
      }

      if (!claimTracingOwner(this.config.app.name)) {
        this.logWarn('Faro tracing could not claim page ownership after registering the routing provider.');
        rollbackRegistration();
        this.api.initOTEL(trace, context);
        return;
      }

      const tracingOwner = getTracingOwner();
      if (tracingOwner) {
        useTracingOwnerPropagationUrls(tracingOwner.propagateTraceHeaderCorsUrls);
      }

      registry.captureProvider = routingProvider;
      registry.captureOwnerRegistrationId = registration.registrationId;
      registry.captureGatesInstalled = false;
      if (registry.captureNativeFetch === undefined) {
        registry.captureNativeFetch = globalThis.fetch;
      }
      if (registry.captureNativeXhrOpen === undefined && typeof XMLHttpRequest !== 'undefined') {
        registry.captureNativeXhrOpen = XMLHttpRequest.prototype.open;
      }

      const fetchInstrumentationOptions = {
        ...options.instrumentationOptions?.fetchInstrumentationOptions,
        ignoreUrls: registry.collectorIgnoreUrls,
        propagateTraceHeaderCorsUrls: createRoutingPropagationUrlView(registry, 'fetchPropagateTraceHeaderCorsUrls'),
        requestHook: (span: Span, request: Request | RequestInit) => {
          const resolution = routingProvider.getResolution(span);
          if (!resolution?.registration || resolution.suppressed === true || resolution.shouldSuppress?.()) {
            return;
          }

          const callback = resolution.registration.configuration.fetchRequestHook;
          callback?.(span, request);
        },
        applyCustomAttributesOnSpan: (
          span: Span,
          request: Request | RequestInit,
          result: Response | { message: string; status?: number }
        ) => {
          const resolution = routingProvider.getResolution(span);
          if (!resolution?.registration || resolution.suppressed === true || resolution.isSuppressed?.()) {
            return;
          }

          const callback = resolution.registration.configuration.fetchApplyCustomAttributesOnSpan;
          callback?.(span, request, result);
        },
      };
      const xhrInstrumentationOptions = {
        ...options.instrumentationOptions?.xhrInstrumentationOptions,
        ignoreUrls: registry.collectorIgnoreUrls,
        propagateTraceHeaderCorsUrls: createRoutingPropagationUrlView(registry, 'xhrPropagateTraceHeaderCorsUrls'),
        applyCustomAttributesOnSpan: (span: Span, xhr: XMLHttpRequest) => {
          const resolution = routingProvider.getResolution(span);
          if (!resolution?.registration || resolution.suppressed === true || resolution.isSuppressed?.()) {
            return;
          }

          const callback = resolution.registration.configuration.xhrApplyCustomAttributesOnSpan;
          callback?.(span, xhr);
        },
      };

      this.routingInstrumentations = getDefaultOTELInstrumentations({
        ignoreUrls: registry.collectorIgnoreUrls,
        propagateTraceHeaderCorsUrls: registry.propagateTraceHeaderCorsUrls,
        shouldRunFaroDefaults: (span) => {
          const resolution = routingProvider.getResolution(span);
          return Boolean(
            resolution?.registration && resolution.suppressed !== true && resolution.isSuppressed?.() !== true
          );
        },
        resolveUserAction: (span) => {
          const resolution = routingProvider.getResolution(span);
          if (!resolution?.registration || resolution.suppressed === true || resolution.isSuppressed?.()) {
            return undefined;
          }

          const getActiveUserAction = resolution.registration.configuration.getActiveUserAction;
          return getActiveUserAction?.();
        },
        fetchInstrumentationOptions,
        xhrInstrumentationOptions,
      }) as Instrumentation[];
      registry.captureInstrumentations = this.routingInstrumentations;
      const registrationCleanup = registerInstrumentations({
        tracerProvider: routingProvider,
        instrumentations: this.routingInstrumentations,
      });
      registry.captureInstrumentationsRegistered = typeof registrationCleanup === 'function';
    } else {
      this.warnOnRoutingCaptureOptionConflicts(registry, options);
    }

    this.appTracerProvider = provider;
    this.updateRoutingCaptureState();
    const registryAfterCapture = getTracingRegistry();
    if (registryAfterCapture?.captureInstrumentationsRegistered && registryAfterCapture.captureProvider) {
      installRoutingCaptureGates(
        registryAfterCapture,
        (url, instrumentationScopeName) => {
          if (isUrlIgnored(url, registryAfterCapture.collectorIgnoreUrls)) {
            return true;
          }
          return (registryAfterCapture.captureProvider as RoutingTracerProvider).shouldBypassNetworkRequest(
            url,
            instrumentationScopeName
          );
        },
        (message) => this.logWarn(message)
      );
    }
    this.api.initOTEL(trace, context);
  }

  private warnOnRoutingCaptureOptionConflicts(registry: TracingRegistry, options: TracingInstrumentationOptions): void {
    const captureInstrumentations = registry.captureInstrumentations;
    if (!captureInstrumentations || captureInstrumentations.length < 2) {
      return;
    }

    const requestedOptions = [
      options.instrumentationOptions?.fetchInstrumentationOptions,
      options.instrumentationOptions?.xhrInstrumentationOptions,
    ];
    const instrumentationNames = ['fetch', 'xhr'];
    const optionNames = ['clearTimingResources', 'ignoreNetworkEvents', 'measureRequestSize'] as const;
    const conflicts: string[] = [];

    captureInstrumentations.slice(0, 2).forEach((instrumentation, index) => {
      const captureOptions = instrumentation.getConfig();
      const effectiveOptions =
        captureOptions && typeof captureOptions === 'object' ? (captureOptions as Record<string, unknown>) : {};
      const requested = requestedOptions[index] as Record<string, unknown> | undefined;

      for (const optionName of optionNames) {
        const requestedValue = requested?.[optionName];
        if (requestedValue === undefined) {
          continue;
        }

        const defaultValue = optionName === 'ignoreNetworkEvents' ? true : false;
        const captureValue = effectiveOptions[optionName] ?? defaultValue;
        if (requestedValue !== captureValue) {
          conflicts.push(`${instrumentationNames[index]}.${optionName}`);
        }
      }
    });

    if (conflicts.length === 0) {
      return;
    }

    const captureOwner = registry.registrations.find(
      (registration) => registration.registrationId === registry.captureOwnerRegistrationId
    );
    this.logWarn(
      `Routing instrumentation options [${conflicts.join(', ')}] differ from the page capture owner${
        captureOwner?.appName ? ` "${captureOwner.appName}"` : ''
      }; the first routing instance's values apply page-wide and later values are ignored.`
    );
  }

  private registerRoutingProvider(
    routingProvider: RoutingTracerProvider,
    options: TracingInstrumentationOptions
  ): boolean {
    if (!trace.setGlobalTracerProvider(routingProvider)) {
      this.logWarn(
        'Faro tracing could not register the shared routing provider because another provider was registered first.'
      );
      return false;
    }

    propagation.setGlobalPropagator(
      new FaroPausablePropagator(options.propagator ?? new W3CTraceContextPropagator(), (injectionContext) =>
        routingProvider.shouldSuppressContext(injectionContext)
      )
    );

    if (options.contextManager !== null) {
      const contextManager = options.contextManager ?? new StackContextManager();
      contextManager.enable();
      context.setGlobalContextManager(contextManager);
    }

    return true;
  }

  private initializeLegacy(options: TracingInstrumentationOptions, routingFallback = false): void {
    // OpenTelemetry allows only a single global tracer provider and patches global fetch/XHR once
    // per browsing context. When multiple Faro instances run on the same page (micro-frontends),
    // only the first to initialize owns tracing; later instances would otherwise re-register the
    // provider (throwing "duplicate registration" errors) and re-patch fetch/XHR with their own
    // config, leaving spans attributed to the first app but shaped by the last app's config.
    if (!claimTracingOwner(this.config.app.name)) {
      const owner = getTracingOwner();

      // Contribute this instance's cross-origin propagation allowlist so the owning instance keeps
      // injecting trace headers for URLs this instance configured. This preserves the previous
      // behavior where header propagation was the union of every instance's config.
      addPropagateTraceHeaderCorsUrls(this.options.instrumentationOptions?.propagateTraceHeaderCorsUrls);

      this.logWarn(
        routingFallback
          ? `Routing is unavailable because tracing is already owned by another Faro instance${
              owner?.appName ? ` ("${owner.appName}")` : ''
            }. This instance will use legacy non-owner behavior.`
          : `Tracing is already owned by another Faro instance${
              owner?.appName ? ` ("${owner.appName}")` : ''
            }. This instance will not register a tracer provider or instrument fetch/XHR. ` +
              'Only one Faro instance can own tracing per page.'
      );

      // Still expose the global OTEL trace/context so manual tracing keeps working against the
      // shared provider owned by the first instance.
      this.api.initOTEL(trace, context);

      return;
    }

    const provider = this.createProvider(options);
    this.appTracerProvider = provider;
    const omitForUnsampledSessions = options.omitTraceContextForUnsampledSessions === true;

    provider.register({
      // wrapped so that pausing Faro, or running an unsampled session, also stops trace context
      // from being injected into requests
      propagator: new FaroPausablePropagator(
        options.propagator ?? new W3CTraceContextPropagator(),
        () =>
          this.transports.isPaused() ||
          (omitForUnsampledSessions && !isSessionSampled(this.api.getSession(), this.metas))
      ),
      contextManager: options.contextManager,
    });

    const { fetchInstrumentationOptions, xhrInstrumentationOptions } = options.instrumentationOptions ?? {};

    // Seed the shared allowlist with this (owning) instance's config and register with the shared
    // array. Later instances append to it, and OpenTelemetry reads it live on each request, so the
    // owner honors every instance's cross-origin propagation config.
    const propagateTraceHeaderCorsUrls = addPropagateTraceHeaderCorsUrls(
      this.options.instrumentationOptions?.propagateTraceHeaderCorsUrls
    );

    this.unsubscribeTransportChanges?.();
    const defaultInstrumentations = options.instrumentations
      ? undefined
      : getDefaultOTELInstrumentations({
          ignoreUrls: this.getIgnoreUrls(),
          propagateTraceHeaderCorsUrls,
          fetchInstrumentationOptions,
          xhrInstrumentationOptions,
        });

    registerInstrumentations({
      instrumentations: options.instrumentations ?? defaultInstrumentations,
    });

    if (defaultInstrumentations) {
      // Keep caller-supplied instrumentations under the caller's control.
      this.unsubscribeTransportChanges = this.transports.onChange?.(() => {
        const ignoreUrls = this.getIgnoreUrls();
        for (const instrumentation of defaultInstrumentations.flat()) {
          const config = { ...instrumentation.getConfig(), ignoreUrls };
          instrumentation.setConfig(config);
        }
      });
    }

    this.api.initOTEL(trace, context);
  }

  private createProvider(options: TracingInstrumentationOptions, lifecycle?: TracingLifecycle): WebTracerProvider {
    const attributes: Attributes = {};

    if (this.config.app.name) {
      attributes[ATTR_SERVICE_NAME] = this.config.app.name;
    }

    if (this.config.app.namespace) {
      attributes[ATTR_SERVICE_NAMESPACE] = this.config.app.namespace;
    }

    if (this.config.app.version) {
      attributes[ATTR_SERVICE_VERSION] = this.config.app.version;
    }

    if (this.config.app.environment) {
      attributes[ATTR_DEPLOYMENT_ENVIRONMENT_NAME] = this.config.app.environment;

      /**
       * @deprecated will be removed in the future and has been replaced by ATTR_DEPLOYMENT_ENVIRONMENT_NAME (deployment.environment.name)
       * We need to keep this for compatibility with some internal services for now.
       */
      attributes[SEMRESATTRS_DEPLOYMENT_ENVIRONMENT] = this.config.app.environment;
    }

    const browserMeta = this.metas.value.browser;

    if (isArray(browserMeta?.brands)) {
      attributes[ATTR_BROWSER_BRANDS] = browserMeta.brands.map((entry) => entry.brand);
    }

    if (browserMeta?.language) {
      attributes[ATTR_BROWSER_LANGUAGE] = browserMeta.language;
    }

    if (typeof browserMeta?.mobile === 'boolean') {
      attributes[ATTR_BROWSER_MOBILE] = Boolean(browserMeta.mobile);
    }

    if (browserMeta?.os) {
      attributes[ATTR_BROWSER_PLATFORM] = browserMeta.os;
    }

    if (browserMeta?.userAgent) {
      attributes[ATTR_USER_AGENT_ORIGINAL] = browserMeta.userAgent;
    }

    attributes[ATTR_PROCESS_RUNTIME_NAME] = 'browser';
    attributes[ATTR_PROCESS_RUNTIME_VERSION] = this.metas.value.browser?.userAgent;

    attributes[ATTR_TELEMETRY_DISTRO_NAME] = 'faro-web-sdk';
    attributes[ATTR_TELEMETRY_DISTRO_VERSION] = VERSION;

    Object.assign(attributes, options.resourceAttributes);

    const resource = defaultResource().merge(resourceFromAttributes(attributes));

    const spanProcessor = options.spanProcessor ?? this.createDefaultSpanProcessor(lifecycle);
    const managedSpanProcessor = lifecycle
      ? new TracingLifecycleSpanProcessor(spanProcessor, lifecycle)
      : spanProcessor;

    return new WebTracerProvider({
      resource,
      sampler: {
        shouldSample: () => {
          if (this.transports.isPaused() && hasSamplingAdapter(this.metas)) {
            return { decision: SamplingDecision.NOT_RECORD };
          }
          // Drop speculative spans before OpenTelemetry can queue them for export after activation.
          if (
            this.config.sessionTracking?.enabled &&
            (document as Document & { prerendering?: boolean }).prerendering
          ) {
            return { decision: SamplingDecision.NOT_RECORD };
          }
          // An earlier activation listener can start a span before the session is initialized.
          // Reconcile it before sampling, since nonrecording spans never reach metadata capture.
          return {
            decision: getSamplingDecision(captureMetas(this.metas).session, this.metas),
          };
        },
      },
      spanProcessors: [managedSpanProcessor],
    });
  }

  private createDefaultSpanProcessor(lifecycle?: TracingLifecycle) {
    return new FaroMetaAttributesSpanProcessor(
      new SessionBatchSpanProcessor(
        lifecycle
          ? new TracingLifecycleExporter(new FaroTraceExporter({ api: this.api }), lifecycle)
          : new FaroTraceExporter({ api: this.api })
      ),
      this.metas
    );
  }

  destroy(): void {
    this.unsubscribeTransportChanges?.();
    this.unsubscribeTransportChanges = undefined;

    if (this.registrationId !== undefined) {
      const registration = markTracingRegistrationDraining(this.registrationId);
      if (registration && this.tracingLifecycle && this.routingProvider) {
        this.tracingLifecycle.beginDrain(this.routingProvider);
      }
    }
  }

  private updateRoutingCaptureState(): void {
    const instrumentations = getTracingRegistry()?.captureInstrumentations ?? this.routingInstrumentations;
    if (!instrumentations) {
      return;
    }

    if (getActiveTracingRegistrations().length === 0) {
      // OTel's XHR instrumentation clears its request tracking map on disable(). Keep the shared
      // wrappers enabled until every draining registration has completed or expired.
      const hasDrainingRegistrations =
        getTracingRegistry()?.registrations.some((registration) => registration.state === 'draining') ?? false;
      if (!hasDrainingRegistrations) {
        instrumentations.forEach((instrumentation) => instrumentation.disable());
      }
      return;
    }

    instrumentations.forEach((instrumentation) => instrumentation.enable());
  }

  private getIgnoreUrls(): Array<string | RegExp> {
    const patterns = [
      ...(this.config.ignoreUrls ?? []),
      ...this.transports.transports.flatMap((transport: Transport) => transport.getIgnoreUrls()),
    ];
    return normalizeIgnoreUrls(patterns);
  }

  private getCollectorIgnoreUrls(): Array<string | RegExp> {
    const appIgnoreUrls = this.config.ignoreUrls ?? [];
    const transportIgnoreUrls = this.transports.transports.flatMap((transport: Transport) => transport.getIgnoreUrls());
    const transportCollectorUrls = this.transports.transports.flatMap((transport: Transport) => {
      const ignoreUrls = transport.getIgnoreUrls();
      return ignoreUrls.length > 0 ? [ignoreUrls[0]] : [];
    });

    const collectorUrls = [...transportIgnoreUrls, ...appIgnoreUrls].filter(
      (url) =>
        isDefaultCollectorPattern(url) ||
        transportCollectorUrls.some(
          (collectorUrl) => collectorUrl !== undefined && areIgnorePatternsEqual(collectorUrl, url)
        ) ||
        !appIgnoreUrls.some(
          (configuredUrl) => configuredUrl !== undefined && areIgnorePatternsEqual(configuredUrl, url)
        )
    );

    return normalizeIgnoreUrls(collectorUrls);
  }
}
