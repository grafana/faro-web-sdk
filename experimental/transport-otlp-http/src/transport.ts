import { BaseTransport, createPromiseBuffer, isArray, noop, VERSION } from '@grafana/faro-core';
import type { FlushFailureDetail, FlushOptions, Patterns, PromiseBuffer, TransportItem } from '@grafana/faro-core';
import { createFlushDeliveryError, raceWithFlushTimeout, validateFlushTimeout } from '@grafana/faro-core/internal';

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

  private readonly promiseBuffer: PromiseBuffer<Response | void>;
  private readonly rateLimitBackoffMs: number;
  private readonly activeDeliveries = new Set<Promise<FlushFailureDetail[]>>();

  private sendingTracesDisabledUntil: Date = new Date();
  private sendingLogsDisabledUntil: Date = new Date();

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

  async send(items: TransportItem[]): Promise<void> {
    const delivery = this.runSend(items);
    this.activeDeliveries.add(delivery);
    void delivery.then(() => {
      this.activeDeliveries.delete(delivery);
    });
    await delivery;
  }

  async flush(options?: FlushOptions): Promise<void> {
    const timeoutMs = validateFlushTimeout(options?.timeoutMs);
    const covered = Array.from(this.activeDeliveries);
    if (covered.length === 0) {
      return;
    }

    const drain = Promise.all(covered).then((failureLists) => {
      const failures: FlushFailureDetail[] = [];
      for (const list of failureLists) {
        failures.push(...list);
      }
      if (failures.length > 0) {
        throw createFlushDeliveryError(failures);
      }
    });

    await raceWithFlushTimeout(drain, timeoutMs);
  }

  private async runSend(items: TransportItem[]): Promise<FlushFailureDetail[]> {
    const otelPayload = new OtelPayload({
      internalLogger: this.internalLogger,
      customOtlpTransform: this.options.otlpTransform,
    });

    items.forEach((item) => otelPayload.addResourceItem(item));
    return this.sendPayload(otelPayload.getPayload());
  }

  private async sendPayload(payload: OtelTransportPayload): Promise<FlushFailureDetail[]> {
    const failures: FlushFailureDetail[] = [];
    try {
      const { tracesURL = '', logsURL = '' } = this.options;

      for (const [key, value] of Object.entries(payload)) {
        if (!(isArray(value) && value.length > 0)) {
          continue;
        }

        let disabledUntil: Date | undefined;
        let updateDisabledUntil = (_: Date) => {};
        let url = '';

        switch (key) {
          case 'resourceSpans':
            url = tracesURL;
            disabledUntil = this.sendingTracesDisabledUntil;
            updateDisabledUntil = (retryAfterDate: Date) => {
              this.sendingTracesDisabledUntil = retryAfterDate;
            };
            break;
          case 'resourceLogs':
            url = logsURL;
            disabledUntil = this.sendingLogsDisabledUntil;
            updateDisabledUntil = (retryAfterDate: Date) => {
              this.sendingLogsDisabledUntil = retryAfterDate;
            };
            break;
        }

        if (!url) {
          continue;
        }

        if (disabledUntil && disabledUntil > new Date(Date.now())) {
          this.logWarn(`Dropping transport item due to too many requests. Backoff until ${disabledUntil}`);
          failures.push({
            transport: this.name,
            reason: 'rate-limited',
          });
          return failures;
        }

        const body = JSON.stringify({ [key]: value });

        const { requestOptions, apiKey } = this.options;
        const { headers = {}, ...restOfRequestOptions } = requestOptions ?? {};

        await this.promiseBuffer.add(async () => {
          const resolvedHeaders: Record<string, string> = {};
          for (const [key, value] of Object.entries(headers)) {
            resolvedHeaders[key] = typeof value === 'function' ? await Promise.resolve(value()) : value;
          }

          return fetch(url, {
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
                updateDisabledUntil(this.getRetryAfterDate(response));
                this.logWarn(`Too many requests, backing off until ${disabledUntil}`);
              }

              if (response.status < 200 || response.status >= 300) {
                failures.push({
                  transport: this.name,
                  reason: 'permanent-failure',
                  status: response.status,
                });
              }

              // read the body so the connection can be closed
              if (typeof response.text === 'function') {
                response.text().catch(noop);
              }
              return response;
            })
            .catch((error) => {
              this.logError('Failed sending payload to the receiver\n', JSON.parse(body), error);
              failures.push({
                transport: this.name,
                reason: 'permanent-failure',
                error,
              });
            });
        });
      }
    } catch (error) {
      this.logError(error);
      failures.push({
        transport: this.name,
        reason: 'permanent-failure',
        error,
      });
    }
    return failures;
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
