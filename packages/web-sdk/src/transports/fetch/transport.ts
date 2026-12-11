import {
  BaseExtension,
  BaseTransport,
  createPromiseBuffer,
  genShortID,
  getTransportBody,
  noop,
  VERSION,
} from '@grafana/faro-core';
import type { Config, Patterns, PromiseBuffer, PromiseProducer, TransportItem } from '@grafana/faro-core';

import { getSessionManagerByConfig } from '../../instrumentations/session/sessionManager';
import { getUserSessionUpdater } from '../../instrumentations/session/sessionManager/sessionManagerUtils';
import { parseHttpDate } from '../../utils/httpDate';

import { ReliableDeliveryQueue } from './deliveryQueue';
import type { AttemptOutcome, DeliveryFailure, DeliveryReservation } from './deliveryQueue';
import type { FetchTransportOptions } from './types';

const DEFAULT_BUFFER_SIZE = 30;
const DEFAULT_CONCURRENCY = 5;
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_INITIAL_BACKOFF_MS = 1000;
const DEFAULT_MAX_BACKOFF_MS = 30000;
const DEFAULT_BACKOFF_MULTIPLIER = 2;
const DEFAULT_REQUEST_TIMEOUT_MS = 10000;
const RETRYABLE_STATUS_CODES = new Set([408, 425, 429, 500, 502, 503, 504]);
const WAIT_INTERVAL_STATUS_CODES = new Set([429, 503]);
const BEACON_BODY_SIZE_LIMIT = 60000;
const MAX_KEEPALIVE_REQUESTS = 9;
const ACCEPTED = 202;
const REPLAY_LIMIT_HEADER = 'X-Faro-Replay-Status';
const REPLAY_LIMIT_VALUE = 'limited';
const replayLimitMonth = (date: Date): string => `${date.getUTCFullYear()}-${date.getUTCMonth() + 1}`;
const REPLAY_EVENT_NAME = 'faro.session_recording.event';

let pendingKeepaliveBodySize = 0;
let pendingKeepaliveRequests = 0;

interface KeepaliveReservation {
  keepalive: boolean;
  release: () => void;
}
class RequestTimeoutError extends Error {}

function getBodyByteSize(body: string): number {
  return typeof TextEncoder === 'undefined' ? body.length : new TextEncoder().encode(body).byteLength;
}

export class FetchTransport extends BaseTransport {
  readonly name = '@grafana/faro-web-sdk:transport-fetch';
  readonly version: string = VERSION;

  /** Compatibility access to the transport's bounded task queue. Tasks added directly are not retried. */
  promiseBuffer: PromiseBuffer<Response | void>;

  private readonly defaultPromiseBuffer: PromiseBuffer<Response | void>;
  private readonly defaultBufferAdd: PromiseBuffer<Response | void>['add'];
  private readonly customPromiseBuffer: PromiseBuffer<Response | void>;
  private pendingCustomSends = 0;
  private pendingReplayLimitSignals = 0;
  private readonly getNow: () => number;
  private readonly requestTimeoutMs: number;
  private readonly compressionEnabled: boolean;
  private readonly deliveryQueue: ReliableDeliveryQueue;
  private readonly replayLimitStateListeners = new Set<(limited: boolean) => void>();

  constructor(private readonly options: FetchTransportOptions) {
    super();

    this.getNow = options.getNow ?? Date.now;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.compressionEnabled = (options.requestCompression ?? false) && typeof CompressionStream !== 'undefined';

    if (options.requestCompression && !this.compressionEnabled) {
      this.logWarn(
        'requestCompression is enabled but CompressionStream is not available. Falling back to uncompressed.'
      );
    }
    if (this.requestTimeoutMs > 0 && typeof AbortController === 'undefined') {
      this.logWarn('AbortController is unavailable. Requests will be sent without the configured timeout.');
    }

    this.deliveryQueue = new ReliableDeliveryQueue({
      bufferSize: options.bufferSize ?? DEFAULT_BUFFER_SIZE,
      concurrency: options.concurrency ?? DEFAULT_CONCURRENCY,
      retry: {
        maxAttempts: options.retry?.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
        initialBackoffMs:
          options.retry?.initialBackoffMs ?? options.defaultRateLimitBackoffMs ?? DEFAULT_INITIAL_BACKOFF_MS,
        maxBackoffMs: options.retry?.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS,
        backoffMultiplier: options.retry?.backoffMultiplier ?? DEFAULT_BACKOFF_MULTIPLIER,
      },
      getNow: this.getNow,
      getRandom: options.getRandom ?? Math.random,
      onRetry: (delayMs, nextAttempt) => {
        this.logDebug(`Retrying failed request after ${delayMs}ms. Attempt ${nextAttempt}.`);
      },
    });

    this.customPromiseBuffer = createPromiseBuffer({
      size: options.bufferSize ?? DEFAULT_BUFFER_SIZE,
      concurrency: options.concurrency ?? DEFAULT_CONCURRENCY,
    });
    this.defaultPromiseBuffer = {
      add: (producer) => {
        // A replacement may wrap or asynchronously forward a producer through
        // the original buffer. Keep that outer scheduling separate from the
        // delivery workers it awaits, so a one-worker buffer cannot deadlock.
        if (
          this.promiseBuffer !== this.defaultPromiseBuffer ||
          this.promiseBuffer.add !== this.defaultBufferAdd ||
          this.pendingCustomSends > 0
        ) {
          return this.customPromiseBuffer.add(producer);
        }
        const reservation = this.deliveryQueue.reserve();
        if (!reservation) {
          throw new Error('Task buffer full');
        }
        return this.runBufferedTask(reservation, producer);
      },
    };
    this.defaultBufferAdd = this.defaultPromiseBuffer.add;
    this.promiseBuffer = this.defaultPromiseBuffer;

    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', () => this.deliveryQueue.flush());
      window.addEventListener('pageshow', (event) => {
        if (event.persisted) {
          this.deliveryQueue.resume();
        }
      });
    }
  }

  async send(items: TransportItem[]): Promise<void> {
    const buffer = this.promiseBuffer;
    if (buffer === this.defaultPromiseBuffer && buffer.add === this.defaultBufferAdd) {
      const replayLimitedMonth = await this.deliver(items);
      this.finishReplayLimitSignal(replayLimitedMonth);
      return;
    }

    this.pendingCustomSends++;
    let customBufferSettled = false;
    const replayLimitedMonths: string[] = [];
    try {
      await buffer.add(async () => {
        const month = await this.deliver(items);
        if (month !== undefined) {
          if (customBufferSettled) {
            this.finishReplayLimitSignal(month);
          } else {
            replayLimitedMonths.push(month);
          }
        }
      });
    } catch (error) {
      this.logError('Permanent delivery failure', { error, attempts: 0, elapsedTimeMs: 0 });
    } finally {
      this.pendingCustomSends--;
      customBufferSettled = true;
      replayLimitedMonths.forEach((month) => this.finishReplayLimitSignal(month));
    }
  }

  private finishReplayLimitSignal(month: string | undefined): void {
    if (month === undefined) return;
    this.notifyReplayLimitListeners(month === replayLimitMonth(new Date(this.getNow())));
  }

  private clearPendingReplayLimitSignal(): void {
    if (this.pendingReplayLimitSignals > 0) this.pendingReplayLimitSignals--;
  }

  addReplayLimitListener(listener: () => void): () => void {
    return this.addReplayLimitStateListener((limited) => {
      if (limited) listener();
    });
  }

  addReplayLimitStateListener(listener: (limited: boolean) => void): () => void {
    this.replayLimitStateListeners.add(listener);
    return () => this.replayLimitStateListeners.delete(listener);
  }

  getReplayLimitScope(): string {
    return this.options.url;
  }

  isReplayLimitPending(): boolean {
    return this.pendingReplayLimitSignals > 0;
  }

  private async runBufferedTask(
    reservation: DeliveryReservation,
    producer: PromiseProducer<Response | void>
  ): Promise<Response | void> {
    let result: Response | void = undefined;
    try {
      await reservation.deliver(async () => {
        result = await producer();
        return { kind: 'success', attemptsMade: 1 };
      });
      return result;
    } finally {
      reservation.release();
    }
  }

  private async deliver(items: TransportItem[]): Promise<string | undefined> {
    const reservation = this.deliveryQueue.reserve();
    if (!reservation) {
      this.logError('Permanent delivery failure', {
        error: 'Reliable delivery queue is full',
        attempts: 0,
        elapsedTimeMs: 0,
      });
      return undefined;
    }

    let replayLimitedMonth: string | undefined;
    try {
      const prepared = await this.prepareRequest(items);
      const outcome = await reservation.deliver((attemptsRemaining, unloading) =>
        this.performAttempt(prepared, attemptsRemaining, unloading)
      );
      replayLimitedMonth = outcome.kind === 'success' ? outcome.replayLimitedMonth : undefined;
      if (outcome.kind === 'terminal') {
        this.logError(
          outcome.reason === 'retries-exhausted' ? 'Delivery retries exhausted' : 'Permanent delivery failure',
          {
            ...outcome.failure,
            reason: outcome.reason,
            attempts: outcome.attempts,
            elapsedTimeMs: outcome.elapsedTimeMs,
          }
        );
      }
    } catch (error) {
      this.logError('Permanent delivery failure', { error, attempts: 0, elapsedTimeMs: 0 });
    } finally {
      reservation.release();
    }
    return replayLimitedMonth;
  }

  override getIgnoreUrls(): Patterns {
    return ([this.options.url] as Patterns).concat(this.config.ignoreUrls ?? []);
  }

  override isBatched(): boolean {
    return true;
  }

  private async prepareRequest(
    items: TransportItem[]
  ): Promise<{ requestInit: RequestInit; bodySize: number; sessionId: string | undefined; hasReplay: boolean }> {
    // Async headers and compression can outlive a session. Bind both the header
    // and its response handling to the payload, not the current session.
    const transportBody = getTransportBody(items);
    const sessionId = transportBody.meta.session?.id;
    const jsonBody = JSON.stringify(transportBody);
    const hasReplay = transportBody.events?.some((event) => event.name === REPLAY_EVENT_NAME) ?? false;

    const { headers = {}, ...requestOptions } = this.options.requestOptions ?? {};
    const { keepalive: _keepalive, signal: _signal, ...requestOptionsWithoutManagedFields } = requestOptions;
    const resolvedHeaders: Record<string, string> = {};

    for (const [key, value] of Object.entries(headers)) {
      resolvedHeaders[key] = typeof value === 'function' ? await value() : value;
    }

    let body: string | Blob = jsonBody;
    let bodySize = getBodyByteSize(jsonBody);
    const compressionHeaders: Record<string, string> = {};
    if (this.compressionEnabled) {
      body = await this.compress(jsonBody);
      bodySize = body.size;
      compressionHeaders['Content-Encoding'] = 'gzip';
    }

    return {
      bodySize,
      sessionId,
      hasReplay,
      requestInit: {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...compressionHeaders,
          ...resolvedHeaders,
          ...(this.options.apiKey ? { 'x-api-key': this.options.apiKey } : {}),
          ...(sessionId ? { 'x-faro-session-id': sessionId } : {}),
          // Unlike dynamic headers, this key is generated once and must remain stable across attempts.
          'Idempotency-Key': genShortID(20),
        },
        body,
        ...requestOptionsWithoutManagedFields,
      },
    };
  }

  private async performAttempt(
    prepared: { requestInit: RequestInit; bodySize: number; sessionId: string | undefined; hasReplay: boolean },
    attemptsRemaining: number,
    unloading: boolean
  ): Promise<AttemptOutcome> {
    const callerSignal = this.options.requestOptions?.signal;
    if (callerSignal?.aborted) {
      return { kind: 'terminal', failure: { error: callerSignal.reason }, attemptsMade: 0 };
    }

    let attemptMonth: string | undefined;
    let attemptsMade = 0;
    try {
      const response = await this.fetchWithKeepaliveFallback(
        prepared.requestInit,
        prepared.bodySize,
        unloading ? true : this.options.requestOptions?.keepalive,
        attemptsRemaining,
        () => {
          attemptsMade++;
          attemptMonth = replayLimitMonth(new Date(this.getNow()));
        }
      );
      const replayLimited = this.handleResponse(
        response,
        prepared.sessionId,
        prepared.hasReplay && attemptMonth === replayLimitMonth(new Date(this.getNow()))
      );

      if (response.status >= 200 && response.status < 300) {
        return { kind: 'success', attemptsMade, replayLimitedMonth: replayLimited ? attemptMonth : undefined };
      }

      const failure = { status: response.status };
      if (!RETRYABLE_STATUS_CODES.has(response.status) || unloading) {
        return { kind: 'terminal', failure, attemptsMade };
      }

      return {
        kind: 'retry',
        failure,
        attemptsMade,
        retryAfterMs: WAIT_INTERVAL_STATUS_CODES.has(response.status) ? this.getRetryAfterDelayMs(response) : undefined,
      };
    } catch (error) {
      const failure: DeliveryFailure = { error };
      if (callerSignal?.aborted || !this.isFetchNetworkError(error) || unloading) {
        return { kind: 'terminal', failure, attemptsMade };
      }
      return { kind: 'retry', failure, attemptsMade };
    }
  }

  private async fetchWithKeepaliveFallback(
    requestInit: RequestInit,
    bodySize: number,
    configuredKeepalive: boolean | undefined,
    attemptsRemaining: number,
    onFetch: () => void
  ): Promise<Response> {
    const startedAt = this.getNow();
    const reservation = this.reserveKeepalive(bodySize, configuredKeepalive);
    try {
      return await this.fetchWithTimeout(
        { ...requestInit, keepalive: reservation.keepalive },
        this.requestTimeoutMs,
        onFetch
      );
    } catch (error) {
      if (
        reservation.keepalive &&
        attemptsRemaining > 1 &&
        this.isFetchNetworkError(error) &&
        !(error instanceof RequestTimeoutError) &&
        !this.options.requestOptions?.signal?.aborted
      ) {
        this.logDebug('Retrying failed keepalive request with keepalive disabled.');
        const remainingTimeoutMs = this.requestTimeoutMs - (this.getNow() - startedAt);
        return this.fetchWithTimeout({ ...requestInit, keepalive: false }, remainingTimeoutMs, onFetch);
      }
      throw error;
    } finally {
      reservation.release();
    }
  }

  private async fetchWithTimeout(requestInit: RequestInit, timeoutMs: number, onFetch: () => void): Promise<Response> {
    const callerSignal = this.options.requestOptions?.signal;
    if (this.requestTimeoutMs <= 0 || typeof AbortController === 'undefined') {
      onFetch();
      return fetch(this.options.url, { ...requestInit, signal: callerSignal });
    }
    if (timeoutMs <= 0) {
      throw new RequestTimeoutError('Request timed out');
    }

    const controller = new AbortController();
    const abortFromCaller = () => controller.abort(callerSignal?.reason);
    callerSignal?.addEventListener('abort', abortFromCaller, { once: true });
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    try {
      onFetch();
      return await fetch(this.options.url, { ...requestInit, signal: controller.signal });
    } catch (error) {
      if (timedOut && !callerSignal?.aborted) {
        throw new RequestTimeoutError('Request timed out');
      }
      throw error;
    } finally {
      clearTimeout(timeout);
      callerSignal?.removeEventListener('abort', abortFromCaller);
    }
  }

  private getRetryAfterDelayMs(response: Response): number | undefined {
    const value = response.headers.get('Retry-After');
    if (!value) {
      return undefined;
    }
    if (/^\d+$/.test(value)) {
      const delay = Number(value) * 1000;
      return Number.isFinite(delay) ? delay : Number.POSITIVE_INFINITY;
    }
    const now = this.getNow();
    const retryAt = parseHttpDate(value, now);
    return retryAt == null ? undefined : Math.max(0, retryAt - now);
  }

  private reserveKeepalive(bodySize: number, configuredKeepalive?: boolean): KeepaliveReservation {
    if (
      configuredKeepalive === false ||
      bodySize > BEACON_BODY_SIZE_LIMIT ||
      pendingKeepaliveBodySize + bodySize > BEACON_BODY_SIZE_LIMIT ||
      pendingKeepaliveRequests >= MAX_KEEPALIVE_REQUESTS
    ) {
      return { keepalive: false, release: noop };
    }

    pendingKeepaliveBodySize += bodySize;
    pendingKeepaliveRequests++;
    let released = false;
    return {
      keepalive: true,
      release: () => {
        if (!released) {
          released = true;
          pendingKeepaliveBodySize -= bodySize;
          pendingKeepaliveRequests--;
        }
      },
    };
  }

  private handleResponse(response: Response, requestSessionId: string | undefined, hasReplay: boolean): boolean {
    const replayLimited =
      hasReplay &&
      response.status >= 200 &&
      response.status < 300 &&
      response.headers.get(REPLAY_LIMIT_HEADER)?.replace(/^[\t ]+|[\t ]+$/g, '') === REPLAY_LIMIT_VALUE;
    if (replayLimited) this.pendingReplayLimitSignals++;
    if (response.status === ACCEPTED && response.headers.get('X-Faro-Session-Status') === 'invalid') {
      try {
        this.extendFaroSession(this.config, this.logDebug.bind(this), requestSessionId);
      } catch (error) {
        // Session callbacks are user code; a failure there must not turn an acknowledged
        // request into a delivery failure or strand a pending replay-limit signal.
        this.logWarn('Failed to update Faro session after an invalid-session response.', error);
      }
    }
    try {
      response.text().catch(noop);
    } catch {
      // Body draining is best-effort and must not turn any HTTP response into a retry.
    }
    return replayLimited;
  }

  private notifyReplayLimitListeners(limited = true): void {
    this.clearPendingReplayLimitSignal();
    this.replayLimitStateListeners.forEach((listener) => {
      try {
        listener(limited);
      } catch (error) {
        this.logWarn('Replay-limit listener failed after delivery.', error);
      }
    });
  }

  private isFetchNetworkError(error: unknown): boolean {
    return (
      error instanceof TypeError ||
      error instanceof RequestTimeoutError ||
      (error instanceof DOMException && error.name === 'AbortError')
    );
  }

  private async compress(body: string): Promise<Blob> {
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(body));
        controller.close();
      },
    }).pipeThrough(new CompressionStream('gzip'));
    const chunks: BlobPart[] = [];
    const reader = stream.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        return new Blob(chunks);
      }
      chunks.push(value);
    }
  }

  private extendFaroSession(
    config: Config,
    logDebug: BaseExtension['logDebug'],
    requestSessionId: string | undefined
  ): void {
    const sessionTrackingConfig = config.sessionTracking;
    if (!sessionTrackingConfig?.enabled) {
      logDebug('Session expired.');
      return;
    }

    const { fetchUserSession, storeUserSession } = getSessionManagerByConfig(sessionTrackingConfig);

    // A delayed response must not rotate a newer session, including one another
    // tab has already established in shared storage.
    const currentSessionId = this.metas.value.session?.id;
    const storedSessionId = fetchUserSession()?.sessionId;
    if (!requestSessionId || requestSessionId !== currentSessionId || requestSessionId !== storedSessionId) {
      logDebug('Ignoring stale or cross-tab session-invalid response; request session no longer current.');
      return;
    }

    getUserSessionUpdater({ fetchUserSession, storeUserSession })({ forceSessionExtend: true });
    logDebug('Session expired; created new session.');
  }
}
