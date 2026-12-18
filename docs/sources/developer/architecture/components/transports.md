# Transports

Transports are the final data processors in the Faro architecture. They are responsible for doing something with the
data once it has been collected by the instrumentations and processed by the internal API.

The core library does not provide any transports out of the box. They are either provided by wrapper packages like
`web-sdk` or by the user.

## Fetch delivery and session identity

The default Fetch transport sends each request with an `X-Faro-Session-Id` header identifying
the session in its payload. Async header resolution, compression, queueing, and retries do not
replace that identity with the current session.

A collector `202` response with `X-Faro-Session-Status: invalid` renews the session only if the
request's session is still current in memory and storage. Delayed responses cannot renew a newer
session, including one another tab has established.

The transport retries transient network failures and HTTP 408, 425, 429, 500, 502, 503, and 504
responses. Defaults are three total attempts, a ten-second request timeout, and exponential
backoff starting at one second and capped at thirty seconds. Each batch retains its body and
`Idempotency-Key` across attempts. Collector CORS policies must allow `Idempotency-Key` before
this SDK version is deployed. The header alone does not guarantee server-side deduplication.

Package-root `FetchTransport` imports and constructor options remain supported. Advanced callers can
set `retry` and `requestTimeoutMs` when constructing a transport. The deprecated
`defaultRateLimitBackoffMs` option aliases `retry.initialBackoffMs`; an explicit
`retry.initialBackoffMs` takes precedence. It now controls retry backoff rather than a global
cooldown that drops intervening events.

Remove `experimental.fetchTransportV2` from configuration: reliable Fetch is now unconditional.
The former `fetch-v2` module paths have been removed. Import `FetchTransport` and its public option
types from `@grafana/faro-web-sdk` instead. This is a breaking change for callers using the flag or
removed deep imports; there is no legacy transport fallback.

The default `promiseBuffer.add()` shares admission and concurrency with delivery. Tasks submitted
directly through that API run once; transport requests use the retry policy. Custom buffer replacements
and decorators retain their own outer scheduling so waiting for delivery cannot deadlock their worker.

### Replay-critical retention during extended backoff

Batches containing session recording events (`faro.session_recording.*`) are classified internally as
replay-critical without altering their collector payload. While standalone ordinary logs, measurements,
traces, and non-replay events retain their existing best-effort behavior, replay-critical batches use
dedicated request (`maxRequests`, default `50`) and transmitted byte (`maxBytes`, default `5 MiB`)
buffer bounds plus a bounded retry horizon (`maxRetryDurationMs`, default `120000 ms`, `maxAttempts`,
default `15`).

During HTTP `429` rate limiting or a `Retry-After` window within the replay retry horizon, the rejected
replay batch and subsequent replay-critical batches are retained in memory until the backoff window
clears while ordinary telemetry continues unaffected. Short non-rate-limit retries remain compatible
with concurrent delivery. When a replay batch exceeds its buffer bounds, attempt limit, or retry
horizon, the transport releases its reservation and emits an explicit payload-free exhaustion outcome
(`ReplayDeliveryExhaustion`) through internal error logging and the optional
`replayRetention.onExhausted` callback.

## Transports SDK

The transports SDK is the internal handler for the transports component. It is responsible for keeping track of the
initialized transports as well as adding others, removing existing ones, pausing them etc.

Methods and properties:

- `add()` - adds a new transport
- `addBeforeSendHook()` - adds a hook that is called before a signal is sent to each transport
- `getBeforeSendHooks()` - returns the list of hooks that are called before a signal is sent to each transport
- `execute()` - sends a signal to each registered transport
- `isPaused()` - returns whether the transports are paused or not
- `pause()` - pauses the transports
- `remove()` - removes a specific transport
- `removeBeforeSendHooks()` - removes a specific hook
- `transports` - accesses the current list of registered transports
- `unpause()` - unpauses the transports
