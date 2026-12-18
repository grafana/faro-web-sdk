# @grafana/faro-web-tracing

This package provides tools for integrating [OpenTelemetry][opentelemetry-js] based tracing with the
[Faro for the web][faro-web-sdk-package].

See [quick start document][quick-start] for instructions how to set up and use.

## Build target

The fetch and XHR instrumentations this package registers extend OpenTelemetry classes, and both
packages publish ES2015 output for CommonJS and ESM. A build that downlevels the published code to
ES5 fails at runtime with `Class constructor XMLHttpRequestInstrumentation cannot be invoked without
'new'`. Target ES2015 or later, or exclude `@grafana/faro-*` and `@opentelemetry/*` from the
transpilation step.

## Multiple Faro instances on one page (micro-frontends)

Tracing is legacy-compatible by default. The first tracing-enabled instance selects the page mode;
omitting the `routing` section or setting `routing.enabled: false` selects `legacy`, while
`routing.enabled: true` opts the page into shared network routing. The mode is fixed for the page
lifetime, and later instances inherit it when their `routing` section is omitted. In routing mode, Faro yields
without installing its router when an external global OpenTelemetry provider is already registered;
legacy mode retains its existing behavior and instruments fetch/XHR against the global provider.

### Legacy mode (default)

The first tracing-enabled Faro instance owns the page-global provider and the single fetch/XHR
instrumentation. Its exporter, resource attributes, processors, and network-span callbacks apply to
captured spans; later instances do not receive independent spans, even when initialized with
`isolate: true`. Later instances' `propagateTraceHeaderCorsUrls` entries are merged into the owner's
live allowlist. Use routing mode when each app needs its own exporter and span pipeline.

### Routing mode

Routing mode interoperates with bundles that use the legacy `_faroTracingOwner` contract. If a
legacy Faro bundle already owns tracing before routing capture starts, routing falls back to legacy
non-owner behavior. Once routing capture is installed, it claims that owner key so later legacy
bundles do not install a second fetch/XHR wrapper.

Routing mode lets each app retain its own provider, resource (`service.name`), processors, exporter,
transport, credentials, and callbacks while one page-owned fetch/XHR capture wrapper resolves every
request. Mark the host app as the fallback; `isolate` controls Faro data isolation, not trace ownership:

```ts
new TracingInstrumentation({
  routing: { enabled: true, fallbackForUnmatchedSpans: true },
});
```

Configure routing on each routing-enabled instance:

```ts
new TracingInstrumentation({
  routing: {
    enabled: true,
    fallbackForUnmatchedSpans: true, // set on the host app, not each micro-frontend
    apiUrlMatchers: [{ pattern: 'https://api.example.test/orders', target: 'full-url' }],
    pageRouteMatchers: [{ pattern: '/orders', target: 'pathname' }],
    drainTimeoutMs: 30_000,
  },
});
```

Matchers are exact strings or regular expressions and explicitly target the full URL (including
query/hash) or pathname. A unique API claimant wins; otherwise a unique current page-route claimant
wins across all active apps. Ambiguous or unresolved requests use the active app marked
`routing.fallbackForUnmatchedSpans: true`. If multiple apps opt in, Faro warns and selects the earliest
registered; if none opt in, the earliest active registration is the fallback. Ownership is fixed at
fetch/span creation or XHR `open()` and is not reassigned by navigation or later registration.

The first routing app owns page-wide `clearTimingResources`, `ignoreNetworkEvents`, and
`measureRequestSize` instrumentation settings. Later apps inherit those values; conflicting explicit
values are warned about and ignored. Per-app callbacks and other registered tracing configuration
remain app-scoped.

Manual spans created through the page-global `faro.api.getOTEL()` continue to use the fallback app
because that API does not identify which micro-frontend called it. For page-route attribution, retain
a `TracingInstrumentation` instance and use its `getTracer()` method after Faro is initialized:

```ts
const tracing = new TracingInstrumentation({
  routing: {
    enabled: true,
    pageRouteMatchers: [{ pattern: '/checkout', target: 'pathname' }],
  },
});
initializeFaro({ instrumentations: [tracing] });

const tracer = tracing.getTracer('checkout');
const span = tracer.startSpan('checkout');
// ...work...
span.end();
```

In routing mode, `getTracer()` returns a shared page router. Ownership is resolved against the current
page route at each `startSpan()` call, so a cached tracer follows client-side navigation. A unique
page-route match owns the span; otherwise the active fallback is used. Parent context is preserved.

Call `destroy()` when an app unmounts. New requests stop selecting it, while already-started spans
finish through its original pipeline until the single bounded drain deadline (default 30 seconds,
maximum 5 minutes; `0` expires immediately). When no active app remains, capture stays patched but is
dormant and is re-enabled for a later registration. Only registrations in the shared routing registry
participate in fallback selection. A legacy non-owner can use the shared router while a routing
registration is active, but once the final registration drains there is no routing destination and its
spans are no longer exported. Keep a routing-aware Faro instance registered if legacy co-tenants need
continued tracing. Collector URLs reported by registered Faro transports are suppressed centrally,
including spans created by other instrumentation using the shared provider. Known collector exclusions
remain page-wide for the lifetime of the registry, since queued transport delivery and retries can
outlive an app's tracing drain; custom collector URLs from legacy bundles that do not join the registry
cannot be discovered. App-specific exclusions and pause suppress the span, Faro HTTP event, and Faro
headers without rerouting. Phase 1 does not infer ownership from JavaScript stacks. To roll back routing,
set `routing.enabled: false` on the next page load; the live global provider is not replaced in place.

[faro-web-sdk-package]: https://github.com/grafana/faro-web-sdk/tree/main/packages/web-sdk
[opentelemetry-js]: https://opentelemetry.io/docs/instrumentation/js/
[quick-start]: https://github.com/grafana/faro-web-sdk/blob/main/docs/sources/tutorials/quick-start-browser.md
