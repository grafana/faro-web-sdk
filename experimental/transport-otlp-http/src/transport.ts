import { BaseTransport, createPromiseBuffer, noop, VERSION } from '@grafana/faro-core';
import type { Patterns, PromiseBuffer, TransportItem } from '@grafana/faro-core';
import { RequestOrder } from '@grafana/faro-core/internal';

import { OtelPayload } from './payload';
import type { OtelTransportPayload } from './payload';
import type { OtlpHttpTransportOptions } from './types';

const DEFAULT_BUFFER_SIZE = 30;
const DEFAULT_CONCURRENCY = 5; // chrome supports 10 total, firefox 17
const DEFAULT_RATE_LIMIT_BACKOFF_MS = 5000;

const BEACON_BODY_SIZE_LIMIT = 60000;
const TOO_MANY_REQUESTS = 429;

export class OtlpHttpTransport extends BaseTransport {
  readonly name = '@grafana/faro-web-sdk:transport-otlp-http';
  readonly version: string = VERSION;

  private readonly promiseBuffer: PromiseBuffer<void>;
  private readonly requestOrder = new RequestOrder();
  private readonly rateLimitBackoffMs: number;

  private readonly disabledUntil = { resourceLogs: new Date(), resourceSpans: new Date() };

  constructor(private options: OtlpHttpTransportOptions) {
    super();
    this.rateLimitBackoffMs = options.defaultRateLimitBackoffMs ?? DEFAULT_RATE_LIMIT_BACKOFF_MS;

    this.promiseBuffer = createPromiseBuffer({
      size: options?.bufferSize ?? DEFAULT_BUFFER_SIZE,
      concurrency: options?.concurrency ?? DEFAULT_CONCURRENCY,
    });
  }

  override getIgnoreUrls(): Patterns {
    const { tracesURL = '', logsURL = '' } = this.options;
    return ([tracesURL, logsURL].filter(Boolean) as Patterns).concat(this.config.ignoreUrls ?? []);
  }

  override isBatched(): boolean {
    return true;
  }

  waitForCapacity(): Promise<void> | undefined {
    return this.promiseBuffer.waitForCapacity?.();
  }

  async send(items: TransportItem[], batch?: object): Promise<void> {
    const otelPayload = new OtelPayload({
      internalLogger: this.internalLogger,
      customOtlpTransform: this.options.otlpTransform,
    });

    items.forEach((item) => otelPayload.addResourceItem(item));
    try {
      await this.sendPayload(otelPayload.getPayload(), batch);
    } catch (error) {
      this.logError(error);
    }
  }

  private sendPayload(payload: OtelTransportPayload, batch?: object): PromiseLike<void> | undefined {
    const urls = { resourceLogs: this.options.logsURL, resourceSpans: this.options.tracesURL };
    // A queued transform can still reference caller-owned spans. Freeze the wire body at dispatch.
    const signals = (['resourceLogs', 'resourceSpans'] as const)
      .filter((key) => urls[key]?.trim() && payload[key].length > 0 && !this.isInBackoff(key))
      .map((key) => ({ key, body: JSON.stringify({ [key]: payload[key] }) }));
    if (!signals.length) {
      return;
    }

    // A group can have logs and spans. Keep its slot until both requests finish.
    return this.promiseBuffer.add(async () => {
      for (const { key, body } of signals) {
        // Another request may have received a 429 while this group waited.
        if (this.isInBackoff(key)) {
          continue;
        }

        const { requestOptions, apiKey } = this.options;
        const { headers = {}, ...restOfRequestOptions } = requestOptions ?? {};

        const resolvedHeaders = Object.values(headers).some((value) => typeof value === 'function')
          ? await this.requestOrder.waitForTurn(batch, resolveHeaders(headers))
          : headers;

        await fetch(urls[key]!, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...resolvedHeaders,
            ...(apiKey ? { 'x-api-key': apiKey } : {}),
          },
          body,
          keepalive: body.length <= BEACON_BODY_SIZE_LIMIT,
          ...(restOfRequestOptions ?? {}),
        })
          .then((response) => {
            if (response.status === TOO_MANY_REQUESTS) {
              this.disabledUntil[key] = this.getRetryAfterDate(response);
              this.logWarn(`Too many requests, backing off until ${this.disabledUntil[key]}`);
            }

            // read the body so the connection can be closed
            response.text().catch(noop);
            return response;
          })
          .catch((error) => {
            this.logError('Failed sending payload to the receiver\n', JSON.parse(body), error);
          });
      }
    });
  }

  private isInBackoff(key: keyof OtelTransportPayload): boolean {
    const disabledUntil = this.disabledUntil[key];
    if (disabledUntil.getTime() > Date.now()) {
      this.logWarn(`Dropping transport item due to too many requests. Backoff until ${disabledUntil}`);
      return true;
    }
    return false;
  }

  private getRetryAfterDate(response: Response): Date {
    const now = Date.now();
    const retryAfterHeader = response.headers.get('Retry-After');

    if (retryAfterHeader) {
      const delay = Number(retryAfterHeader);

      if (!isNaN(delay)) {
        return new Date(delay * 1000 + now);
      }

      const date = Date.parse(retryAfterHeader);

      if (!isNaN(date)) {
        return new Date(date);
      }
    }

    return new Date(now + this.rateLimitBackoffMs);
  }
}

async function resolveHeaders(headers: Record<string, string | (() => string | Promise<string>)>) {
  const resolved: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    resolved[key] = typeof value === 'function' ? await value() : value;
  }
  return resolved;
}
