import { getTransportBody, initializeFaro, LogLevel, TransportItemType } from '@grafana/faro-core';
import type { LogEvent, TransportItem } from '@grafana/faro-core';
import { mockConfig, mockInternalLogger } from '@grafana/faro-core/src/testUtils';

import {
  PersistentSessionsManager,
  STORAGE_KEY,
  VolatileSessionsManager,
} from '../../instrumentations/session/sessionManager';
import type { FaroUserSession } from '../../instrumentations/session/sessionManager';

import { FetchTransport } from './transport';
import type { FetchTransportOptions } from './types';

interface TestResponse {
  status: number;
  headers: { get: (name: string) => string | undefined };
  text: () => Promise<void>;
}

const fetchMock = jest.fn<Promise<TestResponse>, [string, RequestInit]>();
const runtimeGlobal = globalThis as typeof globalThis & { fetch: typeof fetch };
runtimeGlobal.fetch = fetchMock as unknown as typeof fetch;

const {
  ReadableStream: NodeReadableStream,
  WritableStream: NodeWritableStream,
  CompressionStream: NodeCompressionStream,
} = require('node:stream/web');
Object.assign(globalThis, {
  ReadableStream: globalThis.ReadableStream ?? NodeReadableStream,
  WritableStream: globalThis.WritableStream ?? NodeWritableStream,
  CompressionStream: globalThis.CompressionStream ?? NodeCompressionStream,
});

const item: TransportItem<LogEvent> = {
  type: TransportItemType.LOG,
  payload: {
    context: {},
    level: LogLevel.INFO,
    message: 'hello',
    timestamp: new Date(0).toISOString(),
  },
  meta: {},
};

const response = (status: number, retryAfter?: string): TestResponse => ({
  status,
  headers: { get: (name) => (name === 'Retry-After' ? retryAfter : undefined) },
  text: async () => undefined,
});

const logger = () => ({
  ...mockInternalLogger,
  debug: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
});

const createTransport = (options: Omit<FetchTransportOptions, 'url'> = {}) => {
  const transport = new FetchTransport({
    url: 'https://example.com/collect',
    requestTimeoutMs: 10000,
    getRandom: () => 0.5,
    ...options,
  });
  transport.metas.value = {};
  const internalLogger = logger();
  transport.internalLogger = internalLogger;
  return { transport, internalLogger };
};

const TRACE_SCHEMA_URL = 'https://opentelemetry.io/schemas/1.21.0';

function bodyBytes(body: string): number {
  return new TextEncoder().encode(body).byteLength;
}

function traceItem(name: string) {
  return {
    type: TransportItemType.TRACE,
    meta: {},
    payload: {
      resourceSpans: [
        {
          resource: {
            attributes: [{ key: 'service.name', value: { stringValue: 'review-service' } }],
            droppedAttributesCount: 0,
          },
          schemaUrl: TRACE_SCHEMA_URL,
          scopeSpans: [
            {
              spans: [
                {
                  traceId: 'd6bba34860089d3a4ee58df0811b2f5f',
                  spanId: '22c85dd7b7c674e8',
                  name,
                  kind: 1,
                  startTimeUnixNano: '1679329154423000000',
                  endTimeUnixNano: '1679329154449000000',
                  attributes: [],
                  droppedAttributesCount: 0,
                  events: [],
                  droppedEventsCount: 0,
                  links: [],
                  droppedLinksCount: 0,
                  status: { code: 0 },
                },
              ],
            },
          ],
        },
      ],
    },
  };
}

// The parent shapes each request with getTransportBody on the original items.
// Ordinary log and trace batches, split or not, have to send those same bytes.
function expectParentBytes(items: TransportItem[]): void {
  const meta = JSON.parse(JSON.stringify(getTransportBody(items).meta));
  const actual = fetchMock.mock.calls.map(([, init]) => init.body as string);
  let offset = 0;
  const expected = actual.map((body) => {
    const count = sentEntryCount(body, items[offset]?.type ?? items[0]!.type);
    const slice = items.slice(offset, offset + count);
    offset += count;
    return JSON.stringify({ ...getTransportBody(slice), meta });
  });
  if (offset !== items.length) {
    throw new Error(`sent ${offset} of ${items.length} items`);
  }
  expect(actual.map(bodyBytes)).toEqual(expected.map(bodyBytes));
  expect(actual).toEqual(expected);
}

function sentEntryCount(body: string, type: TransportItemType): number {
  const parsed = JSON.parse(body) as {
    traces?: { resourceSpans?: Array<{ scopeSpans?: unknown[] }> };
    logs?: unknown[];
    exceptions?: unknown[];
    measurements?: unknown[];
    events?: unknown[];
  };
  const entries =
    type === TransportItemType.TRACE
      ? parsed.traces?.resourceSpans?.[0]?.scopeSpans
      : type === TransportItemType.EXCEPTION
        ? parsed.exceptions
        : type === TransportItemType.MEASUREMENT
          ? parsed.measurements
          : type === TransportItemType.EVENT
            ? parsed.events
            : parsed.logs;
  if (!entries?.length) {
    throw new Error(`request has no ${type} entries`);
  }
  return entries.length;
}

describe('reliable FetchTransport', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(response(202));
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('retries transient failures with the exact body and idempotency key', async () => {
    fetchMock.mockResolvedValueOnce(response(503)).mockResolvedValueOnce(response(202));
    const { transport, internalLogger } = createTransport();

    const sending = transport.send([item]);
    await jest.advanceTimersByTimeAsync(1100);
    await sending;

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const first = fetchMock.mock.calls[0]![1];
    const second = fetchMock.mock.calls[1]![1];
    expect(second.body).toBe(first.body);
    expect((second.headers as Record<string, string>)['Idempotency-Key']).toBe(
      (first.headers as Record<string, string>)['Idempotency-Key']
    );
    expect(internalLogger.error).not.toHaveBeenCalled();
  });

  it('uses different idempotency keys for distinct batches', async () => {
    const { transport } = createTransport();
    await Promise.all([transport.send([item]), transport.send([item])]);

    const keys = fetchMock.mock.calls.map(([, init]) => (init.headers as Record<string, string>)['Idempotency-Key']);
    expect(keys[0]).not.toBe(keys[1]);
  });

  it('does not retry a permanent response and logs payload-free terminal loss', async () => {
    fetchMock.mockResolvedValueOnce(response(400));
    const { transport, internalLogger } = createTransport();
    await transport.send([item]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(internalLogger.error).toHaveBeenCalledWith(
      expect.any(String),
      'Permanent delivery failure',
      expect.objectContaining({ status: 400, attempts: 1 })
    );
    expect(JSON.stringify(internalLogger.error.mock.calls)).not.toContain(item.payload.message);
  });

  it('releases admission when request preparation fails', async () => {
    const header = jest.fn().mockRejectedValueOnce(new Error('header failed')).mockReturnValue('ready');
    const { transport } = createTransport({
      bufferSize: 1,
      requestOptions: { headers: { Authorization: header } },
    });

    await transport.send([item]);
    await transport.send([item]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(header).toHaveBeenCalledTimes(2);
  });

  it('keeps processing when Promise.prototype.finally is unavailable', async () => {
    const finallyDescriptor = Object.getOwnPropertyDescriptor(Promise.prototype, 'finally');
    Object.defineProperty(Promise.prototype, 'finally', { configurable: true, value: undefined });

    try {
      const { transport } = createTransport({ concurrency: 1 });
      const firstSending = transport.send([item]);
      await jest.advanceTimersByTimeAsync(0);
      await firstSending;

      const secondSending = transport.send([item]);
      await jest.advanceTimersByTimeAsync(0);

      expect(fetchMock).toHaveBeenCalledTimes(2);
      await secondSending;
    } finally {
      if (finallyDescriptor) {
        Object.defineProperty(Promise.prototype, 'finally', finallyDescriptor);
      } else {
        delete (Promise.prototype as Partial<Promise<unknown>>).finally;
      }
    }
  });

  it('uses the configured bounded exponential retry schedule', async () => {
    fetchMock.mockResolvedValue(response(503));
    const { transport, internalLogger } = createTransport({
      retry: { maxAttempts: 2, initialBackoffMs: 20, maxBackoffMs: 100, backoffMultiplier: 3 },
      getRandom: () => 0,
    });

    const sending = transport.send([item]);
    await jest.advanceTimersByTimeAsync(19);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    await sending;

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(internalLogger.error).toHaveBeenCalledWith(
      expect.any(String),
      'Delivery retries exhausted',
      expect.objectContaining({ attempts: 2, status: 503 })
    );
  });

  it('honours and jitters a valid Retry-After interval', async () => {
    fetchMock.mockResolvedValueOnce(response(429, '1')).mockResolvedValueOnce(response(202));
    const { transport } = createTransport();

    const sending = transport.send([item]);
    await jest.advanceTimersByTimeAsync(1099);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    await sending;
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('drops a retry whose Retry-After exceeds the configured ceiling', async () => {
    fetchMock.mockResolvedValueOnce(response(429, '31'));
    const { transport, internalLogger } = createTransport({ retry: { maxBackoffMs: 30000 } });
    await transport.send([item]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(internalLogger.error).toHaveBeenCalledWith(
      expect.any(String),
      'Permanent delivery failure',
      expect.objectContaining({ attempts: 1, status: 429 })
    );
  });

  it('drops a retry whose numeric Retry-After overflows', async () => {
    fetchMock.mockResolvedValueOnce(response(429, '9'.repeat(400))).mockResolvedValueOnce(response(202));
    const { transport } = createTransport();

    const sending = transport.send([item]);
    await jest.advanceTimersByTimeAsync(1100);
    await sending;

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('uses fallback backoff for a Retry-After value that is not an HTTP date', async () => {
    fetchMock.mockResolvedValueOnce(response(503, '2026-08-30')).mockResolvedValueOnce(response(202));
    const { transport } = createTransport({ getNow: () => Date.parse('2026-08-26T00:00:00Z') });

    const sending = transport.send([item]);
    await jest.advanceTimersByTimeAsync(1099);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    await sending;

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('interprets an asctime Retry-After date as GMT', async () => {
    const previousTimeZone = process.env['TZ'];
    process.env['TZ'] = 'Europe/Warsaw';

    try {
      fetchMock.mockResolvedValueOnce(response(503, 'Sun Aug 30 12:00:01 2026')).mockResolvedValueOnce(response(202));
      const { transport } = createTransport({ getNow: () => Date.parse('2026-08-30T12:00:00Z') });

      const sending = transport.send([item]);
      await jest.advanceTimersByTimeAsync(1099);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(1);
      await sending;

      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      if (previousTimeZone == null) {
        delete process.env['TZ'];
      } else {
        process.env['TZ'] = previousTimeZone;
      }
    }
  });

  it('uses fallback backoff for an impossible Retry-After date', async () => {
    fetchMock
      .mockResolvedValueOnce(response(503, 'Tue, 31 Feb 2026 00:00:01 GMT'))
      .mockResolvedValueOnce(response(202));
    const { transport } = createTransport({ getNow: () => Date.parse('2026-02-28T00:00:00Z') });

    const sending = transport.send([item]);
    await jest.advanceTimersByTimeAsync(1099);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    await sending;

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('keeps unrelated delivery moving while one batch is waiting', async () => {
    fetchMock
      .mockResolvedValueOnce(response(429, '1'))
      .mockResolvedValueOnce(response(202))
      .mockResolvedValueOnce(response(202));
    const { transport } = createTransport();

    const waiting = transport.send([item]);
    await jest.advanceTimersByTimeAsync(0);
    await transport.send([item]);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await jest.advanceTimersByTimeAsync(1100);
    await waiting;
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('retries each batch when its own backoff expires', async () => {
    fetchMock
      .mockResolvedValueOnce(response(429, '30'))
      .mockResolvedValueOnce(response(429, '1'))
      .mockResolvedValue(response(202));
    const { transport } = createTransport({
      concurrency: 2,
      getRandom: () => 0,
      retry: { maxBackoffMs: 60000 },
    });

    const first = transport.send([item]);
    const second = transport.send([item]);
    await jest.advanceTimersByTimeAsync(0);
    const firstKey = (fetchMock.mock.calls[0]![1].headers as Record<string, string>)['Idempotency-Key'];
    const secondKey = (fetchMock.mock.calls[1]![1].headers as Record<string, string>)['Idempotency-Key'];

    await jest.advanceTimersByTimeAsync(1000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect((fetchMock.mock.calls[2]![1].headers as Record<string, string>)['Idempotency-Key']).toBe(secondKey);

    await jest.advanceTimersByTimeAsync(29000);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect((fetchMock.mock.calls[3]![1].headers as Record<string, string>)['Idempotency-Key']).toBe(firstKey);
    await Promise.all([first, second]);
  });

  it('keeps admission reserved while a batch waits for redelivery', async () => {
    fetchMock.mockResolvedValueOnce(response(503)).mockResolvedValue(response(202));
    const { transport, internalLogger } = createTransport({ bufferSize: 1 });

    const waiting = transport.send([item]);
    await jest.advanceTimersByTimeAsync(0);
    await transport.send([item]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(internalLogger.error).toHaveBeenCalledWith(
      expect.any(String),
      'Permanent delivery failure',
      expect.objectContaining({ attempts: 0 })
    );

    await jest.advanceTimersByTimeAsync(1100);
    await waiting;
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('throttles batches that share one retry deadline into separate ticks', async () => {
    fetchMock
      .mockResolvedValueOnce(response(429, '1'))
      .mockResolvedValueOnce(response(429, '1'))
      .mockResolvedValue(response(202));
    const { transport } = createTransport();

    const first = transport.send([item]);
    const second = transport.send([item]);
    await jest.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await jest.advanceTimersByTimeAsync(1100);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await jest.advanceTimersByTimeAsync(1);
    await Promise.all([first, second]);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('spaces redeliveries that queue behind saturated concurrency', async () => {
    let resolveFirstBlocker!: (value: TestResponse) => void;
    let resolveSecondBlocker!: (value: TestResponse) => void;
    fetchMock
      .mockResolvedValueOnce(response(429, '1'))
      .mockResolvedValueOnce(response(429, '1'))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirstBlocker = resolve;
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecondBlocker = resolve;
          })
      )
      .mockResolvedValue(response(202));
    const { transport } = createTransport({ concurrency: 2, getRandom: () => 0 });

    const firstWaiting = transport.send([item]);
    const secondWaiting = transport.send([item]);
    await jest.advanceTimersByTimeAsync(0);
    const firstBlocker = transport.send([item]);
    const secondBlocker = transport.send([item]);
    await jest.advanceTimersByTimeAsync(1001);

    resolveFirstBlocker(response(202));
    resolveSecondBlocker(response(202));
    await jest.advanceTimersByTimeAsync(0);

    expect(fetchMock).toHaveBeenCalledTimes(5);
    await jest.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(6);
    await Promise.all([firstWaiting, secondWaiting, firstBlocker, secondBlocker]);
  });

  it('does not share retry throttling between transport instances', async () => {
    fetchMock
      .mockResolvedValueOnce(response(429, '1'))
      .mockResolvedValueOnce(response(429, '1'))
      .mockResolvedValue(response(202));
    const firstTransport = createTransport().transport;
    const secondTransport = createTransport().transport;

    const first = firstTransport.send([item]);
    const second = secondTransport.send([item]);
    await jest.advanceTimersByTimeAsync(1100);
    await Promise.all([first, second]);

    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('declines synchronously reserved overflow before compression', async () => {
    const compression = jest.spyOn(globalThis, 'CompressionStream');
    const { transport, internalLogger } = createTransport({ bufferSize: 1, requestCompression: true });

    const first = transport.send([item]);
    const second = transport.send([item]);
    await Promise.all([first, second]);

    expect(compression).toHaveBeenCalledTimes(1);
    expect(internalLogger.error).toHaveBeenCalledWith(
      expect.any(String),
      'Permanent delivery failure',
      expect.objectContaining({ attempts: 0 })
    );
  });

  it('counts the non-keepalive fallback toward the configured attempt limit', async () => {
    fetchMock
      .mockRejectedValueOnce(new TypeError('keepalive network failure'))
      .mockRejectedValueOnce(new TypeError('fallback network failure'))
      .mockResolvedValueOnce(response(202));
    const { transport, internalLogger } = createTransport({ retry: { maxAttempts: 2 } });
    const sending = transport.send([item]);
    await jest.advanceTimersByTimeAsync(1100);
    await sending;

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]![1].keepalive).toBe(true);
    expect(fetchMock.mock.calls[1]![1].keepalive).toBe(false);
    expect((fetchMock.mock.calls[0]![1].headers as Record<string, string>)['Idempotency-Key']).toBe(
      (fetchMock.mock.calls[1]![1].headers as Record<string, string>)['Idempotency-Key']
    );
    expect(internalLogger.error).toHaveBeenCalledWith(
      expect.any(String),
      'Delivery retries exhausted',
      expect.objectContaining({ attempts: 2 })
    );
  });

  it('flushes a waiting batch once on page hide without scheduling another retry', async () => {
    fetchMock.mockResolvedValueOnce(response(503)).mockResolvedValueOnce(response(503));
    const { transport, internalLogger } = createTransport();
    const sending = transport.send([item]);
    await jest.advanceTimersByTimeAsync(0);

    window.dispatchEvent(new Event('pagehide'));
    await jest.advanceTimersByTimeAsync(0);
    await sending;

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1]![1].keepalive).toBe(true);
    await jest.advanceTimersByTimeAsync(60000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(internalLogger.error).toHaveBeenCalledTimes(1);
  });

  it('does not schedule a retry when page hide occurs during an active request', async () => {
    let resolvePending!: (response: TestResponse) => void;
    const pending = new Promise<TestResponse>((resolve) => {
      resolvePending = resolve;
    });
    fetchMock.mockImplementationOnce(() => pending);
    const { transport, internalLogger } = createTransport();
    const sending = transport.send([item]);
    await jest.advanceTimersByTimeAsync(0);

    window.dispatchEvent(new Event('pagehide'));
    resolvePending(response(503));
    await sending;
    await jest.advanceTimersByTimeAsync(60000);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(internalLogger.error).toHaveBeenCalledWith(
      expect.any(String),
      'Permanent delivery failure',
      expect.objectContaining({ attempts: 1, status: 503 })
    );
  });

  describe('over-budget batches on page hide', () => {
    const largeItem = { ...item, payload: { ...item.payload, message: 'a'.repeat(14_000) } };
    const oversizedItem = { ...item, payload: { ...item.payload, message: 'b'.repeat(70_000) } };
    let finishAll: (firstStatus?: number) => void;
    let maxInFlight: number;

    beforeEach(() => {
      const pending: Array<(value: TestResponse) => void> = [];
      maxInFlight = 0;
      fetchMock.mockImplementation(
        () =>
          new Promise((resolve) => {
            pending.push(resolve);
            maxInFlight = Math.max(maxInFlight, pending.length);
          })
      );
      finishAll = (firstStatus = 202) =>
        pending.splice(0).forEach((resolve, index) => resolve(response(index === 0 ? firstStatus : 202)));
    });

    const sentRequests = () =>
      fetchMock.mock.calls.map(([, init]) => ({
        keepalive: init.keepalive,
        logs: JSON.parse(init.body as string).logs.length,
      }));

    it.each(['retryable response', 'lost response'])(
      'keeps the original body and key on unload after a %s',
      async (failure) => {
        if (failure === 'retryable response') {
          fetchMock.mockResolvedValueOnce(response(503));
        } else {
          fetchMock.mockRejectedValueOnce(new TypeError('response lost'));
        }
        const authorization = jest.fn().mockReturnValue('token');
        const { transport, internalLogger } = createTransport({
          requestOptions: { headers: { Authorization: authorization } },
        });
        const sending = transport.send([largeItem, largeItem, largeItem, largeItem, largeItem]);
        await jest.advanceTimersByTimeAsync(0);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        const original = fetchMock.mock.calls[0]![1];

        window.dispatchEvent(new Event('pagehide'));
        await jest.advanceTimersByTimeAsync(0);
        finishAll();
        await sending;

        expect(sentRequests()).toEqual([
          { keepalive: false, logs: 5 },
          { keepalive: false, logs: 5 },
        ]);
        expect(fetchMock.mock.calls[1]![1].body).toBe(original.body);
        expect(fetchMock.mock.calls[1]![1].headers).toBe(original.headers);
        expect(authorization).toHaveBeenCalledTimes(1);
        expect(internalLogger.warn).toHaveBeenCalledTimes(1);
        expect(internalLogger.warn).toHaveBeenCalledWith(
          expect.any(String),
          expect.stringContaining('without keepalive during page unload'),
          expect.objectContaining({ bodySize: new TextEncoder().encode(original.body as string).byteLength })
        );
        expect(internalLogger.error).not.toHaveBeenCalled();
        await jest.advanceTimersByTimeAsync(60000);
        expect(fetchMock).toHaveBeenCalledTimes(2);
      }
    );

    it('preserves a redelivery queued behind an active request when the page unloads', async () => {
      fetchMock.mockResolvedValueOnce(response(503));
      const { transport } = createTransport({ concurrency: 1, getRandom: () => 0 });
      const sending = transport.send([largeItem, largeItem, largeItem, largeItem, largeItem]);
      await jest.advanceTimersByTimeAsync(0);
      const original = fetchMock.mock.calls[0]![1];
      const active = transport.send([item]);
      await jest.advanceTimersByTimeAsync(1000);
      expect(fetchMock).toHaveBeenCalledTimes(2);

      window.dispatchEvent(new Event('pagehide'));
      finishAll();
      await jest.advanceTimersByTimeAsync(0);
      finishAll();
      await Promise.all([sending, active]);

      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(fetchMock.mock.calls[2]![1].body).toBe(original.body);
      expect(fetchMock.mock.calls[2]![1].headers).toBe(original.headers);
      expect(fetchMock.mock.calls[2]![1].keepalive).toBe(false);
    });

    it('plans the ninth keepalive request around in-flight requests and warns for later chunks', async () => {
      const { transport, internalLogger } = createTransport({ concurrency: 11 });
      const active = Array.from({ length: 8 }, () => transport.send([item]));
      await jest.advanceTimersByTimeAsync(0);
      expect(fetchMock.mock.calls.every(([, init]) => init.keepalive)).toBe(true);

      window.dispatchEvent(new Event('pagehide'));
      const sending = transport.send([item, oversizedItem, item]);
      await jest.advanceTimersByTimeAsync(0);
      const afterLimit = transport.send([item]);
      await jest.advanceTimersByTimeAsync(0);
      finishAll();
      await Promise.all([...active, sending, afterLimit]);

      expect(sentRequests().slice(8)).toEqual([
        { keepalive: true, logs: 1 },
        { keepalive: false, logs: 2 },
        { keepalive: false, logs: 1 },
      ]);
      expect(fetchMock.mock.calls.filter(([, init]) => init.keepalive)).toHaveLength(9);
      expect(internalLogger.warn).toHaveBeenCalledTimes(2);
      for (const call of internalLogger.warn.mock.calls) {
        expect(call).toEqual([
          expect.any(String),
          expect.stringContaining('without keepalive during page unload'),
          expect.objectContaining({ pendingKeepaliveRequests: 9, pendingKeepaliveBodySize: expect.any(Number) }),
        ]);
        expect(call[2].pendingKeepaliveBodySize).toBeLessThan(60000);
      }
      expect(internalLogger.error).not.toHaveBeenCalled();
    });

    it.each([
      { position: 'first', items: [oversizedItem, item, item], keepalive: [false, true], logs: [1, 2] },
      { position: 'middle', items: [item, oversizedItem, item], keepalive: [true, false, true], logs: [1, 1, 1] },
      { position: 'last', items: [item, item, oversizedItem], keepalive: [true, false], logs: [2, 1] },
      { position: 'only', items: [oversizedItem], keepalive: [false], logs: [1] },
    ])('only downgrades the oversized item when it is $position', async ({ items, keepalive, logs }) => {
      const { transport, internalLogger } = createTransport();
      window.dispatchEvent(new Event('pagehide'));

      const sending = transport.send(items);
      await jest.advanceTimersByTimeAsync(0);

      expect(sentRequests()).toEqual(keepalive.map((value, index) => ({ keepalive: value, logs: logs[index] })));
      const messages = fetchMock.mock.calls.flatMap(([, init]) =>
        JSON.parse(init.body as string).logs.map((log: LogEvent) => log.message)
      );
      expect(messages).toEqual(items.map((entry) => entry.payload.message));
      expect(internalLogger.warn).toHaveBeenCalledTimes(1);

      finishAll();
      await sending;
      expect(internalLogger.error).not.toHaveBeenCalled();
    });

    it('splits the batch into requests that fit the keepalive budget', async () => {
      const { transport, internalLogger } = createTransport();
      window.dispatchEvent(new Event('pagehide'));

      const sending = transport.send([largeItem, largeItem, largeItem, largeItem, largeItem]);
      await jest.advanceTimersByTimeAsync(0);

      expect(sentRequests()).toEqual([
        { keepalive: true, logs: 3 },
        { keepalive: true, logs: 1 },
        { keepalive: false, logs: 1 },
      ]);
      expect(internalLogger.warn).toHaveBeenCalledTimes(1);
      expect(internalLogger.warn).toHaveBeenCalledWith(
        expect.any(String),
        expect.stringContaining('without keepalive during page unload'),
        expect.objectContaining({ pendingKeepaliveRequests: 2 })
      );

      finishAll();
      await sending;
      expect(internalLogger.error).not.toHaveBeenCalled();
    });

    it('sends the rest of the batch in one request once the keepalive budget runs out', async () => {
      const { transport } = createTransport();
      window.dispatchEvent(new Event('pagehide'));

      const sending = transport.send(Array(6).fill(largeItem));
      await jest.advanceTimersByTimeAsync(0);

      expect(sentRequests()).toEqual([
        { keepalive: true, logs: 3 },
        { keepalive: true, logs: 1 },
        { keepalive: false, logs: 2 },
      ]);

      finishAll();
      await sending;
    });

    it('sends only the item that misses the remaining budget without keepalive', async () => {
      // About 29 KB is already reserved. The 39 KB item does not fit in what is left, and it is under the
      // 60 KB limit. The 1 KB item still fits on its own, so it stays on keepalive.
      const reserveItem = { ...item, payload: { ...item.payload, message: 'r'.repeat(28_898) } };
      const wideItem = { ...item, payload: { ...item.payload, message: 'w'.repeat(38_898) } };
      const smallItem = { ...item, payload: { ...item.payload, message: 's'.repeat(898) } };
      const { transport, internalLogger } = createTransport();
      const reserved = transport.send([reserveItem]);
      await jest.advanceTimersByTimeAsync(0);
      expect(new TextEncoder().encode(fetchMock.mock.calls[0]![1].body as string).byteLength).toBe(29_000);

      window.dispatchEvent(new Event('pagehide'));
      const sending = transport.send([wideItem, smallItem]);
      await jest.advanceTimersByTimeAsync(0);

      expect(sentRequests()).toEqual([
        { keepalive: true, logs: 1 },
        { keepalive: false, logs: 1 },
        { keepalive: true, logs: 1 },
      ]);
      const unloadBodies = fetchMock.mock.calls.slice(1).map(([, init]) => init.body as string);
      expect(unloadBodies.map((body) => new TextEncoder().encode(body).byteLength)).toEqual([39_000, 1_000]);
      expect(unloadBodies.flatMap((body) => JSON.parse(body).logs.map((log: LogEvent) => log.message))).toEqual([
        wideItem.payload.message,
        smallItem.payload.message,
      ]);
      expect(internalLogger.warn).toHaveBeenCalledTimes(1);

      finishAll();
      await Promise.all([reserved, sending]);
      expect(internalLogger.error).not.toHaveBeenCalled();
    });

    it('splits an unload batch from the payload captured before a header callback mutates it', async () => {
      const kept = 'kept'.padEnd(14_000, 'k');
      const payload = { ...item.payload, message: kept };
      const batch = Array.from({ length: 5 }, () => ({ ...item, payload }));
      const authorization = jest.fn(() => {
        payload.message = 'mutated';
        return 'token';
      });
      const { transport } = createTransport({
        requestOptions: { headers: { Authorization: authorization } },
      });
      window.dispatchEvent(new Event('pagehide'));

      const sending = transport.send(batch);
      await jest.advanceTimersByTimeAsync(0);

      expect(authorization).toHaveBeenCalledTimes(1);
      expect(payload.message).toBe('mutated');
      expect(fetchMock.mock.calls.length).toBeGreaterThan(1);
      const messages = fetchMock.mock.calls.flatMap(([, init]) =>
        JSON.parse(init.body as string).logs.map((log: LogEvent) => log.message)
      );
      expect(messages).toEqual(Array(5).fill(kept));

      finishAll();
      await sending;
    });

    it('starts every request of a split batch before any of them finishes', async () => {
      const { transport, internalLogger } = createTransport();
      window.dispatchEvent(new Event('pagehide'));
      const items = [...Array(6).fill(oversizedItem), item];

      const sending = transport.send(items);
      await jest.advanceTimersByTimeAsync(0);

      expect(maxInFlight).toBe(5);
      expect(sentRequests().map(({ logs }) => logs)).toEqual([1, 1, 1, 1, 3]);
      const messages = fetchMock.mock.calls.flatMap(([, init]) =>
        JSON.parse(init.body as string).logs.map((log: LogEvent) => log.message)
      );
      expect(messages).toEqual(items.map((entry) => entry.payload.message));

      finishAll();
      await sending;
      expect(internalLogger.error).not.toHaveBeenCalled();
    });

    it.each([1, 2])('sends each batch whole when no slot is free within a concurrency of %i', async (concurrency) => {
      const { transport, internalLogger } = createTransport({ concurrency });
      window.dispatchEvent(new Event('pagehide'));
      const batches = [0, 1].map((batch) =>
        Array.from({ length: 5 }, (_, index) => ({
          ...item,
          payload: { ...item.payload, message: `${batch}-${index}`.padEnd(14_000, 'a') },
        }))
      );

      let settled = false;
      void Promise.all(batches.map((batch) => transport.send(batch))).then(() => (settled = true));
      while (!settled) {
        await jest.advanceTimersByTimeAsync(0);
        finishAll();
      }

      expect(maxInFlight).toBe(concurrency);
      expect(sentRequests()).toEqual([
        { keepalive: false, logs: 5 },
        { keepalive: false, logs: 5 },
      ]);
      const sent = fetchMock.mock.calls.flatMap(([, init]) =>
        JSON.parse(init.body as string).logs.map((log: LogEvent) => log.message)
      );
      expect(new Set(sent)).toEqual(new Set(batches.flat().map((entry) => entry.payload.message)));
      expect(internalLogger.error).not.toHaveBeenCalled();
    });

    it('counts every request of a split batch and does not retry it after the page is restored', async () => {
      fetchMock.mockRejectedValueOnce(new TypeError('keepalive request lost')).mockResolvedValueOnce(response(202));
      const { transport, internalLogger } = createTransport();
      window.dispatchEvent(new Event('pagehide'));

      const sending = transport.send([largeItem, largeItem, largeItem, largeItem, largeItem]);
      await jest.advanceTimersByTimeAsync(0);
      const pageShowEvent = new Event('pageshow');
      Object.defineProperty(pageShowEvent, 'persisted', { value: true });
      window.dispatchEvent(pageShowEvent);
      finishAll(503);
      await sending;

      expect(sentRequests()).toEqual([
        { keepalive: true, logs: 3 },
        { keepalive: true, logs: 1 },
        { keepalive: false, logs: 1 },
        { keepalive: false, logs: 3 },
      ]);
      expect(internalLogger.error).toHaveBeenCalledWith(
        expect.any(String),
        'Permanent delivery failure',
        expect.objectContaining({ attempts: 4, status: 503 })
      );
      await jest.advanceTimersByTimeAsync(60000);
      expect(fetchMock).toHaveBeenCalledTimes(4);
    });

    it('sends the same bytes as the parent for a split log batch', async () => {
      const batch = Array.from({ length: 5 }, () => largeItem);
      const { transport } = createTransport();
      window.dispatchEvent(new Event('pagehide'));

      const sending = transport.send(batch);
      await jest.advanceTimersByTimeAsync(0);

      expect(sentRequests()).toEqual([
        { keepalive: true, logs: 3 },
        { keepalive: true, logs: 1 },
        { keepalive: false, logs: 1 },
      ]);
      expectParentBytes(batch);

      finishAll();
      await sending;
    });

    it.each([
      ['log', [item, item]],
      ['trace', [traceItem('one'), traceItem('two')]],
    ])('sends the same bytes as the parent for an unsplit unload %s batch', async (_label, batch) => {
      const { transport } = createTransport();
      window.dispatchEvent(new Event('pagehide'));

      const sending = transport.send(batch);
      await jest.advanceTimersByTimeAsync(0);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0]![1].keepalive).toBe(true);
      expectParentBytes(batch);

      finishAll();
      await sending;
    });

    it('keeps captured resource fields on every split trace request', async () => {
      const spanName = 's'.repeat(14_000);
      const batch = Array.from({ length: 5 }, () => traceItem(spanName));
      const { transport } = createTransport();
      window.dispatchEvent(new Event('pagehide'));

      const sending = transport.send(batch);
      await jest.advanceTimersByTimeAsync(0);

      const bodies = fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body as string));
      expect(fetchMock.mock.calls.map(([, init]) => init.keepalive)).toEqual([true, true, false]);
      expect(bodies.map((body) => body.traces.resourceSpans[0].scopeSpans.length)).toEqual([3, 1, 1]);
      for (const body of bodies) {
        expect(body.traces.resourceSpans[0].resource.attributes).toEqual([
          { key: 'service.name', value: { stringValue: 'review-service' } },
        ]);
        expect(body.traces.resourceSpans[0].schemaUrl).toBe(TRACE_SCHEMA_URL);
      }
      expectParentBytes(batch);

      finishAll();
      await sending;
    });

    it.each([false, true])(
      'preserves per-item trace resources on split requests (mutating headers: %s)',
      async (mutate) => {
        const batch = Array.from({ length: 5 }, (_, index) => {
          const trace = traceItem('s'.repeat(14_000));
          const first = trace.payload.resourceSpans[0]!;
          first.resource.attributes[0]!.value.stringValue = `service-${index}`;
          first.schemaUrl = `${TRACE_SCHEMA_URL}/${index}`;
          trace.payload.resourceSpans.push(traceItem(`extra-${index}`).payload.resourceSpans[0]!);
          return trace;
        });
        const expectedBodies = [batch.slice(0, 3), batch.slice(3, 4), batch.slice(4)].map((items) =>
          JSON.stringify(getTransportBody(items))
        );
        const header = jest.fn(() => {
          if (mutate) {
            for (const trace of batch) {
              const [first, extra] = trace.payload.resourceSpans;
              first!.resource.attributes[0]!.value.stringValue = 'mutated';
              first!.schemaUrl = 'mutated';
              extra!.scopeSpans[0]!.spans[0]!.name = 'mutated';
            }
          }
          return 'header-value';
        });
        const { transport } = createTransport({ requestOptions: { headers: { 'x-test': header } } });
        window.dispatchEvent(new Event('pagehide'));

        const sending = transport.send(batch);
        await jest.advanceTimersByTimeAsync(0);

        finishAll();
        await sending;

        expect(header).toHaveBeenCalledTimes(1);
        expect(fetchMock.mock.calls.map(([, init]) => init.keepalive)).toEqual([true, true, false]);
        expect(fetchMock.mock.calls.map(([, init]) => init.body)).toEqual(expectedBodies);
      }
    );

    it('uses the prepared body when a split would need to capture a custom trace serializer', async () => {
      const batch = Array.from({ length: 5 }, () => traceItem('s'.repeat(14_000)));
      const toJSON = jest.fn(() => {
        throw new Error('discarded resource must not be serialized');
      });
      const extraResource = { ...traceItem('extra').payload.resourceSpans[0]!, toJSON };
      batch[3]!.payload.resourceSpans.push(extraResource);
      const expectedBody = JSON.stringify(getTransportBody(batch));
      const { transport, internalLogger } = createTransport();
      window.dispatchEvent(new Event('pagehide'));

      const sending = transport.send(batch);
      await jest.advanceTimersByTimeAsync(0);
      finishAll();
      await sending;

      expect(toJSON).not.toHaveBeenCalled();
      expect(internalLogger.error).not.toHaveBeenCalled();
      expect(fetchMock.mock.calls.map(([, init]) => init.keepalive)).toEqual([false]);
      expect(fetchMock.mock.calls.map(([, init]) => init.body)).toEqual([expectedBody]);
    });

    it('keeps a captured null log when a header callback changes the live payload', async () => {
      let changed = false;
      const live = {
        ...item.payload,
        message: 'original',
        toJSON() {
          return changed ? { ...item.payload, message: 'mutated' } : null;
        },
      };
      const filler = { ...item, payload: { ...item.payload, message: 'f'.repeat(14_000) } };
      const batch = [filler, { ...item, payload: live }, filler, filler, filler, filler];
      const authorization = jest.fn(() => {
        changed = true;
        return 'token';
      });
      const { transport } = createTransport({
        requestOptions: { headers: { Authorization: authorization } },
      });
      window.dispatchEvent(new Event('pagehide'));

      const sending = transport.send(batch);
      await jest.advanceTimersByTimeAsync(0);

      expect(authorization).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls.length).toBeGreaterThan(1);
      const logs = fetchMock.mock.calls.flatMap(([, init]) => JSON.parse(init.body as string).logs);
      expect(logs).toHaveLength(6);
      expect(logs[1]).toBeNull();
      expect(JSON.stringify(logs)).not.toContain('mutated');

      finishAll();
      await sending;
    });

    it.each([
      [
        'exception',
        TransportItemType.EXCEPTION,
        { type: 'Error', value: 'original', timestamp: item.payload.timestamp },
        { type: 'Error', value: 'e'.repeat(14_000), timestamp: item.payload.timestamp },
      ],
      [
        'measurement',
        TransportItemType.MEASUREMENT,
        { type: 'web-vital', values: { lcp: 1 }, timestamp: item.payload.timestamp },
        { type: 'm'.repeat(14_000), values: { lcp: 1 }, timestamp: item.payload.timestamp },
      ],
      [
        'event',
        TransportItemType.EVENT,
        { name: 'click', timestamp: item.payload.timestamp },
        { name: 'e'.repeat(14_000), timestamp: item.payload.timestamp },
      ],
    ])(
      'keeps a captured null %s payload when a header callback changes the live payload',
      async (_label, type, base, fillerPayload) => {
        let changed = false;
        const live = {
          ...base,
          toJSON() {
            return changed ? { ...base, marker: 'mutated' } : null;
          },
        };
        const filler = { type, meta: {}, payload: fillerPayload };
        const batch = [filler, { type, meta: {}, payload: live }, filler, filler, filler, filler];
        const authorization = jest.fn(() => {
          changed = true;
          return 'token';
        });
        const { transport } = createTransport({
          requestOptions: { headers: { Authorization: authorization } },
        });
        window.dispatchEvent(new Event('pagehide'));

        const sending = transport.send(batch);
        await jest.advanceTimersByTimeAsync(0);

        expect(authorization).toHaveBeenCalledTimes(1);
        expect(fetchMock.mock.calls.length).toBeGreaterThan(1);
        const key =
          type === TransportItemType.EXCEPTION
            ? 'exceptions'
            : type === TransportItemType.MEASUREMENT
              ? 'measurements'
              : 'events';
        const entries = fetchMock.mock.calls.flatMap(([, init]) => JSON.parse(init.body as string)[key]);
        expect(entries).toHaveLength(6);
        expect(entries[1]).toBeNull();
        expect(JSON.stringify(entries)).not.toContain('mutated');

        finishAll();
        await sending;
      }
    );
  });

  it('resumes retries after restoration from the back-forward cache', async () => {
    fetchMock.mockResolvedValueOnce(response(503)).mockResolvedValueOnce(response(202));
    const { transport } = createTransport();

    const pageShowEvent = new Event('pageshow');
    Object.defineProperty(pageShowEvent, 'persisted', { value: true });
    window.dispatchEvent(new Event('pagehide'));
    window.dispatchEvent(pageShowEvent);

    const sending = transport.send([item]);
    await jest.advanceTimersByTimeAsync(1100);
    await sending;

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('reports zero attempts when the caller already cancelled the request', async () => {
    const controller = new AbortController();
    controller.abort();
    const { transport, internalLogger } = createTransport({ requestOptions: { signal: controller.signal } });

    await transport.send([item]);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(internalLogger.error).toHaveBeenCalledWith(
      expect.any(String),
      'Permanent delivery failure',
      expect.objectContaining({ attempts: 0 })
    );
  });

  it('times out a hung attempt and retries it', async () => {
    fetchMock
      .mockImplementationOnce(
        (_url, init) =>
          new Promise((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
          })
      )
      .mockResolvedValueOnce(response(202));
    const { transport } = createTransport({ requestTimeoutMs: 10, retry: { initialBackoffMs: 5 }, getRandom: () => 0 });

    const sending = transport.send([item]);
    await jest.advanceTimersByTimeAsync(15);
    await sending;
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('sends the expected serialized request', async () => {
    const { transport } = createTransport();
    await transport.send([item]);

    expect(fetchMock.mock.calls[0]![1]).toEqual(
      expect.objectContaining({ body: JSON.stringify(getTransportBody([item])), method: 'POST' })
    );
  });

  it.each([
    ['log', () => [item, { ...item, payload: { ...item.payload, message: 'second' } }]],
    ['trace', () => [traceItem('one'), traceItem('two')]],
  ])('sends the same bytes as the parent for an unsplit visible %s batch', async (_label, build) => {
    const batch = build();
    const { transport } = createTransport();

    await transport.send(batch);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expectParentBytes(batch);
  });

  it('preserves the toJSON key used by a visible unsplit request', async () => {
    const outgoing = {
      ...item,
      payload: {
        ...item.payload,
        toJSON(key: string) {
          return { ...item.payload, message: key };
        },
      },
    };
    const { transport } = createTransport();

    await transport.send([outgoing]);

    expect(JSON.parse(fetchMock.mock.calls[0]![1].body as string).logs[0].message).toBe('0');
  });

  it('does not serialize a discarded second trace resource', async () => {
    const first = {
      type: TransportItemType.TRACE,
      meta: {},
      payload: { resourceSpans: [{ scopeSpans: [] }] },
    };
    const unused = {
      scopeSpans: [],
      toJSON() {
        throw new Error('unused resource should never be serialized');
      },
    };
    const second = {
      type: TransportItemType.TRACE,
      meta: {},
      payload: { resourceSpans: [{ scopeSpans: [] }, unused] },
    };
    const { transport, internalLogger } = createTransport();

    await transport.send([first, second]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(internalLogger.error).not.toHaveBeenCalled();
  });

  it('preserves trace shaping before serialization', async () => {
    const payload = {
      resourceSpans: [{ scopeSpans: [] }],
      toJSON() {
        return {};
      },
    };
    const { transport } = createTransport();

    await transport.send([{ type: TransportItemType.TRACE, meta: {}, payload }]);

    expect(JSON.parse(fetchMock.mock.calls[0]![1].body as string).traces).toEqual({
      resourceSpans: [{ scopeSpans: [] }],
    });
  });

  describe('session identity and invalidation handling', () => {
    let mockStorage: Record<string, string> = {};

    beforeEach(() => {
      mockStorage = {};
      jest.spyOn(global.Storage.prototype, 'setItem').mockImplementation((key, value) => {
        mockStorage[key] = value;
      });
      jest.spyOn(global.Storage.prototype, 'getItem').mockImplementation((key) => mockStorage[key] ?? null);
    });

    const itemWithSession = (sessionId: string): TransportItem<LogEvent> => ({
      ...item,
      meta: { session: { id: sessionId } },
    });

    const sessionInvalidResponse = (): TestResponse => ({
      status: 202,
      headers: { get: (name) => (name === 'X-Faro-Session-Status' ? 'invalid' : undefined) },
      text: async () => undefined,
    });

    const storedSession = (sessionId: string): FaroUserSession => ({
      sessionId,
      started: Date.now(),
      lastActivity: Date.now(),
      sampling: { kept: true },
    });

    // Wires the transport into a real, isolated Faro instance so the invalidation guard's
    // "current in-memory session" and the session updater's global lookups agree.
    const setupFaroBackedTransport = (persistent = false, options: Omit<FetchTransportOptions, 'url'> = {}) => {
      const faro = initializeFaro(mockConfig({ sessionTracking: { enabled: true, persistent } }));
      const { transport, internalLogger } = createTransport(options);
      transport.config = faro.config;
      transport.metas = faro.metas;
      return { faro, transport, internalLogger };
    };

    it('derives the header session id from the same payload snapshot as the body, unaffected by async header rotation', async () => {
      const { transport } = createTransport({
        requestOptions: {
          headers: {
            Authorization: async () => {
              // A session rotation that happens while an async header resolves must not leak
              // into a request whose identity was already captured.
              transport.metas.value = { session: { id: 'rotated-during-header' } };
              return 'token';
            },
          },
        },
      });

      await transport.send([itemWithSession('A')]);

      const [, init] = fetchMock.mock.calls[0]!;
      const headers = init.headers as Record<string, string>;
      expect(headers['x-faro-session-id']).toBe('A');
      expect(JSON.parse(init.body as string).meta.session.id).toBe('A');
    });

    it('keeps body and header aligned with the queued snapshot when the current session has already moved on', async () => {
      const { transport } = createTransport();
      transport.metas.value = { session: { id: 'B' } };

      await transport.send([itemWithSession('A')]);

      const [, init] = fetchMock.mock.calls[0]!;
      const headers = init.headers as Record<string, string>;
      expect(headers['x-faro-session-id']).toBe('A');
      expect(JSON.parse(init.body as string).meta.session.id).toBe('A');
    });

    it('captures the session id before payload serialization can mutate metadata', async () => {
      const { transport } = createTransport();
      const outgoing = itemWithSession('A');
      const payload = {
        ...outgoing.payload,
        toJSON: () => {
          outgoing.meta.session!.id = 'B';
          return item.payload;
        },
      };
      outgoing.payload = payload;

      await transport.send([outgoing]);

      const [, init] = fetchMock.mock.calls[0]!;
      expect(JSON.parse(init.body as string).meta.session.id).toBe('A');
      expect((init.headers as Record<string, string>)['x-faro-session-id']).toBe('A');
    });

    it('preserves the same body and x-faro-session-id header across retries even if the session rotates mid-flight', async () => {
      fetchMock.mockResolvedValueOnce(response(503)).mockResolvedValueOnce(response(202));
      const { transport } = createTransport({ retry: { initialBackoffMs: 1000 } });

      const sending = transport.send([itemWithSession('A')]);
      await jest.advanceTimersByTimeAsync(0);
      transport.metas.value = { session: { id: 'B' } };
      await jest.advanceTimersByTimeAsync(1100);
      await sending;

      expect(fetchMock).toHaveBeenCalledTimes(2);
      const [first, second] = fetchMock.mock.calls.map(([, init]) => init);
      expect(second!.body).toBe(first!.body);
      expect((second!.headers as Record<string, string>)['x-faro-session-id']).toBe(
        (first!.headers as Record<string, string>)['x-faro-session-id']
      );
      expect((first!.headers as Record<string, string>)['x-faro-session-id']).toBe('A');
    });

    it('keeps the original metadata and session on every chunk of a split batch', async () => {
      fetchMock
        .mockResolvedValueOnce(response(202))
        .mockResolvedValueOnce(response(202))
        .mockResolvedValueOnce(sessionInvalidResponse());
      const message = 'a'.repeat(14_000);
      const batch = ['A', 'B', 'B', 'B', 'B'].map((id) => ({
        ...itemWithSession(id),
        payload: { ...item.payload, message },
      }));
      const { faro, transport } = setupFaroBackedTransport(false, {
        requestOptions: {
          headers: {
            Authorization: async () => {
              batch[0]!.meta.session!.id = 'changed';
              return 'token';
            },
          },
        },
      });
      faro.metas.add({ session: { id: 'A' } });
      VolatileSessionsManager.storeUserSession(storedSession('A'));

      window.dispatchEvent(new Event('pagehide'));
      await transport.send(batch);

      const sent = fetchMock.mock.calls.map(([, init]) => [
        JSON.parse(init.body as string).meta,
        (init.headers as Record<string, string>)['x-faro-session-id'],
      ]);
      expect(sent).toEqual(Array(3).fill([{ session: { id: 'A' } }, 'A']));
      expect(JSON.parse(mockStorage[STORAGE_KEY]!).sessionId).not.toBe('A');
    });

    it('rotates the session when an invalid response matches the current session in memory and storage', async () => {
      fetchMock.mockResolvedValueOnce(sessionInvalidResponse());
      const { faro, transport } = setupFaroBackedTransport();
      faro.metas.add({ session: { id: 'A' } });
      VolatileSessionsManager.storeUserSession(storedSession('A'));

      await transport.send([itemWithSession('A')]);

      const stored = JSON.parse(mockStorage[STORAGE_KEY]!);
      expect(stored.sessionId).not.toBe('A');
    });

    it('ignores an invalid response whose session has already rotated in memory and storage', async () => {
      const { faro, transport } = setupFaroBackedTransport();
      faro.metas.add({ session: { id: 'A' } });
      VolatileSessionsManager.storeUserSession(storedSession('A'));

      let resolveFetch!: (value: TestResponse) => void;
      fetchMock.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFetch = resolve;
          })
      );

      const sending = transport.send([itemWithSession('A')]);
      await jest.advanceTimersByTimeAsync(0);

      // Another update rotates both the in-memory and persisted session before the response arrives.
      faro.metas.add({ session: { id: 'B' } });
      VolatileSessionsManager.storeUserSession(storedSession('B'));

      resolveFetch(sessionInvalidResponse());
      await sending;

      const stored = JSON.parse(mockStorage[STORAGE_KEY]!);
      expect(stored.sessionId).toBe('B');
    });

    it('rotates only once for concurrent invalid responses belonging to the same session', async () => {
      const { faro, transport } = setupFaroBackedTransport();
      faro.api.setSession({ id: 'A' });
      VolatileSessionsManager.storeUserSession(storedSession('A'));
      const responses: Array<(value: TestResponse) => void> = [];
      fetchMock.mockImplementation(() => new Promise((resolve) => responses.push(resolve)));
      const first = transport.send([itemWithSession('A')]);
      const second = transport.send([itemWithSession('A')]);
      await jest.advanceTimersByTimeAsync(0);

      responses[0]!(sessionInvalidResponse());
      await first;
      const renewed = faro.api.getSession()?.id;
      expect(renewed).not.toBe('A');
      responses[1]!(sessionInvalidResponse());
      await second;
      expect(faro.api.getSession()?.id).toBe(renewed);
      expect(JSON.parse(mockStorage[STORAGE_KEY]!).sessionId).toBe(renewed);
    });

    it('ignores an invalid response when another tab has rotated the persisted session', async () => {
      const { faro, transport } = setupFaroBackedTransport(true);
      faro.metas.add({ session: { id: 'A' } });
      PersistentSessionsManager.storeUserSession(storedSession('A'));

      let resolveFetch!: (value: TestResponse) => void;
      fetchMock.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFetch = resolve;
          })
      );

      const sending = transport.send([itemWithSession('A')]);
      await jest.advanceTimersByTimeAsync(0);

      // Another tab rotates the shared, persisted session while this tab's in-memory session stays A.
      PersistentSessionsManager.storeUserSession(storedSession('B'));

      resolveFetch(sessionInvalidResponse());
      await sending;

      const stored = JSON.parse(mockStorage[STORAGE_KEY]!);
      expect(stored.sessionId).toBe('B');
    });
  });
});
