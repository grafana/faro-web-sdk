# @grafana/faro-web-sdk

Faro is a SDK that can instrument frontend JavaScript applications to collect telemetry and forward it to the
[Grafana Alloy][grafana-alloy-docs] (with app agent receiver integration enabled).

Grafana Alloy can then send this data to either [Loki][grafana-logs] or [Tempo][grafana-traces].

## Get started

See [quick start for web applications][quick-start].

Alternatively, you can use the CDN version of the library. See [use cdn library][use-cdn] for details on how to do so.

## Instrumentations

- console - captures messages logged to `console` global object. Only `warn`, `info` and `error` levels by default.
- errors - captures unhandled top level exceptions
- web-vitals - captures performance metrics reported by web vitals API
- session - sends session start event
- view - sends view changed event
- navigation - captures soft navigations and reports their URL changes and durations
- frustration - sends an event for each rage click, dead click and error click, but not for ordinary clicks

Frustration events include an `elementPath` made from tag names and sibling positions (for example,
`html > body > button:nth-of-type(2)`). The path is captured when the click occurs. It does not include element text,
IDs, classes, or attribute values. Each path segment inspects at most the first 100 child elements of its parent,
including shadow-root children. Targets within this prefix retain their exact same-tag ordinal when needed; at the
scan limit, an ordinal may also be included for a unique tag. Targets beyond the prefix use the tag name alone
(no `:nth-of-type`), so the path is descriptive rather than a guaranteed unique selector.
It keeps at most eight elements and 120 characters, with `... >` marking an omitted prefix.
Add `data-faro-user-action-name` to a control to include a stable, developer-defined `userActionName` as well.

Navigation instrumentation is enabled by default. To disable it, pass `trackNavigation: false` to
`getWebInstrumentations()` when supplying custom instrumentations, or provide a custom `instrumentations` array without
`NavigationInstrumentation`.

Frustration instrumentation thresholds can be changed with the `frustrationInstrumentation` option. Values that are
not set keep their defaults:

```ts
initializeFaro({
  // ...
  frustrationInstrumentation: {
    burstMaxGapMs: 1000, // max time between clicks of one burst, and the time window for a rage click
    burstMaxRadiusPx: 100, // max distance between clicks of one burst
    rageClickThreshold: 3, // clicks within burstMaxGapMs that make a rage click
    responseWindowMs: 100, // page activity later than this after a click does not count as a response
  },
});
```

Repeated clicks are not classified as rage when every click changes the same control's `aria-expanded` between
`true` and `false` within the response window. This includes clicks on nested elements. Only changes after click
capture and before the next click or response deadline are observed; earlier, late, or multiple changes are ambiguous
and do not qualify. Updates delivered to the observer after the deadline are also excluded, even if the change
occurred earlier. Errors still count as frustration.

## Metas

- browser - captures browser metadata: name, version, etc
- os - captures OS name and version parsed from the user agent
- page - captures current URL
- view - the web SDK enforces a `default` value for the view meta

## Transports

- console - logs events to global `console`
- fetch - sends events over HTTP to a backend

## Example

Basic set up, will automatically report errors and web vitals:

```ts
import { initializeFaro } from '@grafana/faro-web-sdk';

const faro = initializeFaro({
  url: 'https://agent.myapp/collect',
  apiKey: 'secret',
  app: {
    name: 'frontend',
    version: '1.0.0',
  },
});

// send a log message
faro.api.pushLog(['hello world']);

// will be captured
throw new Error('oh no');

// push error manually
faro.api.pushError(new Error('oh no'));
```

With OTel tracing and browser console capture:

```ts
import { ConsoleInstrumentation, getWebInstrumentations, initializeFaro } from '@grafana/faro-web-sdk';
import { TracingInstrumentation } from '@grafana/faro-web-tracing';

const faro = initializeFaro({
  url: 'https://agent.myapp/collect',
  apiKey: 'secret',
  instrumentations: [...getWebInstrumentations({ captureConsole: true }), new TracingInstrumentation()],
  app: {
    name: 'frontend',
    version: '1.0.0',
  },
});

// start a span
faro.api
  .getOTEL()
  ?.trace.getTracer('frontend')
  .startActiveSpan('hello world', (span) => {
    // send a log message
    faro.api.pushLog(['hello world']);
    span.end();
  });

// will be captured
throw new Error('oh no');
```

## Web workers

Dedicated web workers and shared workers (`SharedWorker`) are supported. Call
`initializeFaro` inside the worker. Worker globals are detected automatically;
no `window` or `document` shim is needed. The default instruments capture errors,
unhandled promise rejections, console messages, and session-start events.
Explicit events and measurements work through the normal Faro API.

Worker metadata includes SDK, browser, and OS information where available, but
does not include a page URL or viewport. DOM interactions, navigation, web vitals,
page performance, and session replay are not part of worker instrumentation.
`getWebInstrumentations()` selects the worker defaults when called in a worker;
do not explicitly add page-only instrumentations there.

For example, in a shared worker's module:

```ts
import { getWebInstrumentations, initializeFaro } from '@grafana/faro-web-sdk';
import { TracingInstrumentation } from '@grafana/faro-web-tracing';

const faro = initializeFaro({
  url: 'https://collector.example.com/collect',
  app: { name: 'background-processing' },
  instrumentations: [...getWebInstrumentations(), new TracingInstrumentation()],
});

self.addEventListener('connect', (event: MessageEvent) => {
  const port = event.ports[0];
  port?.addEventListener('message', () => {
    faro.api.pushEvent('worker-message');
  });
  port?.start();
});
```

Initialize once per worker, not once per connected port. Workers have no Web
Storage, so the session is kept in the worker's memory and is not shared with
tabs. Apart from that, it follows the same lifecycle as in a page: it rotates
after 15 minutes of inactivity or 4 hours in total, rotates when the collector
reports it as invalid, and keeps custom attributes on `api.resetSession()`.
Sampling uses the configured sampling rate or sampler. Because nothing is
stored, a session does not survive a worker restart, and
`sessionTracking.persistent` produces a warning.

With `sessionTracking.enabled: false`, no session or session-start event is created
automatically. For request tracing in this mode, provide caller-managed session
metadata with the sampling decision in `session.attributes.isSampled` (`'true'`
or `'false'`). Otherwise spans are not recorded.

Request tracing is optional and instruments available fetch and XMLHttpRequest
APIs. Configure `propagateTraceHeaderCorsUrls` for cross-origin trace propagation
as in a web page. Trace context is not automatically propagated through
`MessagePort` messages. Assign user identity explicitly: a shared worker may serve
several tabs, and the SDK does not infer which tab owns a request.

Workers have no pagehide or document visibility lifecycle. Telemetry uses normal
batch timers; abruptly terminating a worker can lose pending telemetry. Service
workers have not been tested in a browser and remain unsupported. Unit tests only
cover common code with simulated worker globals and missing DOM/XHR APIs; they do
not validate service-worker activation, suspension, or `waitUntil` delivery.

Worker lifetime is controlled by the browser. In the tested Playwright WebKit 26.5
build, a shared worker stopped responding after its creating tab closed despite
another tab remaining connected. This also reproduced without Faro; applications
that require continuity across tab closures should verify their target browsers.

[grafana-alloy-docs]: https://grafana.com/docs/alloy/latest/
[grafana-logs]: https://grafana.com/logs/
[grafana-traces]: https://grafana.com/traces/
[quick-start]: https://github.com/grafana/faro-web-sdk/blob/main/docs/sources/tutorials/quick-start-browser.md
[use-cdn]: https://github.com/grafana/faro-web-sdk/blob/main/docs/sources/tutorials/use-cdn-library.md
