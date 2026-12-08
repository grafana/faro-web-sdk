import { FlushError, initializeFaro, LogLevel } from '@grafana/faro-core';
import type { Config } from '@grafana/faro-core';
import { mockConfig } from '@grafana/faro-core/src/testUtils';

import { ConsoleTransport } from '../console';

import { FetchTransport } from './transport';
import type { FetchTransportOptions } from './types';

interface TestResponse {
  status: number;
  headers: { get: (name: string) => string | undefined };
  text: () => Promise<void>;
}

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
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

const response = (status: number, retryAfter?: string): TestResponse => ({
  status,
  headers: { get: (name) => (name === 'Retry-After' ? retryAfter : undefined) },
  text: async () => undefined,
});

const silentConsole: Console = {
  ...console,
  debug: jest.fn(),
  info: jest.fn(),
  log: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
};

function createFaroWithFetch(
  transportOptions: Omit<FetchTransportOptions, 'url'> = {},
  batching: Config['batching'] = { enabled: true, sendTimeout: 60_000, itemLimit: 50 }
) {
  const transport = new FetchTransport({
    url: 'https://collector.example.test/collect',
    requestTimeoutMs: 10_000,
    getRandom: () => 0,
    ...transportOptions,
  });

  const faro = initializeFaro(
    mockConfig({
      isolate: true,
      transports: [transport],
      batching,
      unpatchedConsole: silentConsole,
    })
  );

  return { faro, transport };
}

describe('FetchTransport & faro.api.flush', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(response(202));
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('dispatches buffered telemetry and resolves only after collector acknowledgement', async () => {
    const firstRequest = createDeferred<TestResponse>();
    fetchMock.mockImplementationOnce(() => firstRequest.promise);

    const { faro } = createFaroWithFetch();
    faro.api.pushLog(['buffered event'], { level: LogLevel.INFO });
    expect(fetchMock).not.toHaveBeenCalled();

    let settled = false;
    const flushing = faro.api.flush({ timeoutMs: 5_000 }).then((result) => {
      settled = true;
      return result;
    });

    await jest.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(settled).toBe(false);

    firstRequest.resolve(response(202));
    const result = await flushing;
    expect(settled).toBe(true);
    expect(result).toEqual({
      transports: [{ name: '@grafana/faro-web-sdk:transport-fetch', status: 'confirmed' }],
    });
  });

  it('waits across async request preparation (dynamic headers and gzip compression)', async () => {
    jest.useRealTimers();
    const headerGate = createDeferred<string>();
    const fetchStarted = createDeferred<void>();
    const requestGate = createDeferred<TestResponse>();
    fetchMock.mockImplementationOnce(() => {
      fetchStarted.resolve();
      return requestGate.promise;
    });

    const { faro } = createFaroWithFetch({
      requestCompression: true,
      requestOptions: {
        headers: {
          Authorization: () => headerGate.promise,
        },
      },
    });

    faro.api.pushLog(['needs prep']);
    let resolved = false;
    const flushing = faro.api.flush({ timeoutMs: 5_000 }).then(() => {
      resolved = true;
    });

    await Promise.resolve();
    // Still resolving async Authorization header — fetch not called yet.
    expect(fetchMock).not.toHaveBeenCalled();
    expect(resolved).toBe(false);

    headerGate.resolve('Bearer token-123');
    await fetchStarted.promise;
    // Compression + fetch now in flight, still not acknowledged.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((fetchMock.mock.calls[0]![1].headers as Record<string, string>)['Content-Encoding']).toBe('gzip');
    expect((fetchMock.mock.calls[0]![1].headers as Record<string, string>)['Authorization']).toBe('Bearer token-123');
    expect(resolved).toBe(false);

    requestGate.resolve(response(202));
    await flushing;
    expect(resolved).toBe(true);
  });

  it('waits for queued attempts behind saturated concurrency', async () => {
    const first = createDeferred<TestResponse>();
    const second = createDeferred<TestResponse>();
    fetchMock.mockImplementationOnce(() => first.promise).mockImplementationOnce(() => second.promise);

    const { faro } = createFaroWithFetch({ concurrency: 1, bufferSize: 5 });

    faro.api.setPage({ url: 'https://example.test/page-1' });
    faro.api.pushEvent('batch-1');
    faro.api.setPage({ url: 'https://example.test/page-2' });
    faro.api.pushEvent('batch-2');

    let resolved = false;
    const flushing = faro.api.flush({ timeoutMs: 5_000 }).then(() => {
      resolved = true;
    });

    await jest.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(resolved).toBe(false);

    first.resolve(response(202));
    await jest.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(resolved).toBe(false);

    second.resolve(response(202));
    await flushing;
    expect(resolved).toBe(true);
  });

  it('stays pending through retries and backoff, preserving Idempotency-Key and body', async () => {
    fetchMock
      .mockResolvedValueOnce(response(503))
      .mockResolvedValueOnce(response(429, '1'))
      .mockResolvedValueOnce(response(202));

    const { faro } = createFaroWithFetch({
      retry: { maxAttempts: 3, initialBackoffMs: 100, maxBackoffMs: 5_000, backoffMultiplier: 2 },
    });

    faro.api.pushLog(['retried log']);
    let resolved = false;
    const flushing = faro.api.flush({ timeoutMs: 5_000 }).then(() => {
      resolved = true;
    });

    await jest.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(resolved).toBe(false);

    await jest.advanceTimersByTimeAsync(100);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(resolved).toBe(false);

    await jest.advanceTimersByTimeAsync(1_000);
    await flushing;
    expect(resolved).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    const keys = fetchMock.mock.calls.map(([, init]) => (init.headers as Record<string, string>)['Idempotency-Key']);
    expect(keys[0]).toBeTruthy();
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).toBe(keys[0]);
    expect(fetchMock.mock.calls[2]![1].body).toBe(fetchMock.mock.calls[0]![1].body);
  });

  it('rejects on permanent HTTP failure without altering normal send() behavior', async () => {
    fetchMock.mockResolvedValueOnce(response(400));

    const { faro, transport } = createFaroWithFetch();
    faro.api.pushLog(['bad payload']);

    await expect(faro.api.flush({ timeoutMs: 5_000 })).rejects.toMatchObject({
      name: 'FlushError',
      code: 'delivery-failed',
      failures: [
        expect.objectContaining({
          transport: '@grafana/faro-web-sdk:transport-fetch',
          reason: 'permanent-failure',
          status: 400,
          attempts: 1,
        }),
      ],
    });

    // Normal send() without flush still resolves cleanly on permanent failure.
    fetchMock.mockResolvedValueOnce(response(400));
    await expect(transport.send([])).resolves.toBeUndefined();
  });

  it('rejects on retry exhaustion with attempts and status details', async () => {
    fetchMock.mockResolvedValue(response(503));

    const { faro } = createFaroWithFetch({
      retry: { maxAttempts: 2, initialBackoffMs: 50, maxBackoffMs: 1_000, backoffMultiplier: 2 },
    });

    faro.api.pushLog(['exhausted']);
    const flushing = faro.api.flush({ timeoutMs: 5_000 }).catch((error) => error);

    await jest.advanceTimersByTimeAsync(50);
    const error = await flushing;

    expect(error).toBeInstanceOf(FlushError);
    expect(error).toMatchObject({
      code: 'delivery-failed',
      failures: [
        expect.objectContaining({
          transport: '@grafana/faro-web-sdk:transport-fetch',
          reason: 'retries-exhausted',
          status: 503,
          attempts: 2,
        }),
      ],
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('rejects when Retry-After exceeds maxBackoffMs', async () => {
    fetchMock.mockResolvedValueOnce(response(429, '60'));

    const { faro } = createFaroWithFetch({
      retry: { maxAttempts: 3, initialBackoffMs: 50, maxBackoffMs: 5_000 },
    });

    faro.api.pushLog(['long retry-after']);
    await expect(faro.api.flush({ timeoutMs: 5_000 })).rejects.toMatchObject({
      name: 'FlushError',
      code: 'delivery-failed',
      failures: [
        expect.objectContaining({
          transport: '@grafana/faro-web-sdk:transport-fetch',
          reason: 'retry-after-too-long',
          status: 429,
          attempts: 1,
        }),
      ],
    });
  });

  it('rejects when a buffered batch is declined synchronously because the delivery queue is full', async () => {
    const inFlight = createDeferred<TestResponse>();
    fetchMock.mockImplementationOnce(() => inFlight.promise);

    const { faro } = createFaroWithFetch(
      { bufferSize: 1, concurrency: 1 },
      { enabled: true, sendTimeout: 100, itemLimit: 50 }
    );

    // First batch occupies the single admission slot.
    faro.api.pushLog(['occupies slot']);
    jest.advanceTimersByTime(100);
    await jest.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Second batch sits in BatchExecutor until flush dispatches it and overflows the delivery queue.
    faro.api.pushLog(['overflow batch']);
    const flushing = faro.api.flush({ timeoutMs: 5_000 }).catch((error) => error);

    inFlight.resolve(response(202));
    const error = await flushing;

    expect(error).toBeInstanceOf(FlushError);
    expect(error).toMatchObject({
      code: 'delivery-failed',
      failures: [
        expect.objectContaining({
          transport: '@grafana/faro-web-sdk:transport-fetch',
          reason: 'queue-full',
          attempts: 0,
        }),
      ],
    });
  });

  it('rejects when request preparation throws', async () => {
    const headerError = new Error('auth header unavailable');
    const { faro } = createFaroWithFetch({
      requestOptions: {
        headers: {
          Authorization: async () => {
            throw headerError;
          },
        },
      },
    });

    faro.api.pushLog(['prep failure']);
    await expect(faro.api.flush({ timeoutMs: 5_000 })).rejects.toMatchObject({
      name: 'FlushError',
      code: 'delivery-failed',
      failures: [expect.objectContaining({ error: headerError, attempts: 0 })],
    });
  });

  it('does not let past failures before flush() poison a later flush()', async () => {
    fetchMock.mockResolvedValueOnce(response(400)).mockResolvedValueOnce(response(202));

    const { faro } = createFaroWithFetch({}, { enabled: false });

    faro.api.pushLog(['old failed batch']);
    await jest.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    faro.api.pushLog(['new healthy batch']);
    await expect(faro.api.flush({ timeoutMs: 5_000 })).resolves.toEqual({
      transports: [{ name: '@grafana/faro-web-sdk:transport-fetch', status: 'confirmed' }],
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('rejects on timeout without discarding queued payloads so retries still complete', async () => {
    fetchMock.mockResolvedValueOnce(response(503)).mockResolvedValueOnce(response(202));

    const { faro } = createFaroWithFetch({
      retry: { maxAttempts: 3, initialBackoffMs: 1_000, maxBackoffMs: 5_000 },
    });

    faro.api.pushLog(['survives timeout']);
    const firstFlush = faro.api.flush({ timeoutMs: 200 }).catch((error) => error);

    await jest.advanceTimersByTimeAsync(200);
    const timeoutError = await firstFlush;
    expect(timeoutError).toBeInstanceOf(FlushError);
    expect(timeoutError).toMatchObject({ code: 'timeout', timeoutMs: 200 });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Payload is still queued for retry; a follow-up flush waits for it and succeeds.
    const secondFlush = faro.api.flush({ timeoutMs: 5_000 });
    await jest.advanceTimersByTimeAsync(800);
    await expect(secondFlush).resolves.toEqual({
      transports: [{ name: '@grafana/faro-web-sdk:transport-fetch', status: 'confirmed' }],
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect((fetchMock.mock.calls[1]![1].headers as Record<string, string>)['Idempotency-Key']).toBe(
      (fetchMock.mock.calls[0]![1].headers as Record<string, string>)['Idempotency-Key']
    );
  });

  it('does not delay earlier flush for telemetry captured after the boundary', async () => {
    const covered = createDeferred<TestResponse>();
    const postBoundary = createDeferred<TestResponse>();
    fetchMock.mockImplementationOnce(() => covered.promise).mockImplementationOnce(() => postBoundary.promise);

    const { faro } = createFaroWithFetch({}, { enabled: false });

    faro.api.pushLog(['covered']);
    const firstFlush = faro.api.flush({ timeoutMs: 5_000 });

    faro.api.pushLog(['post-boundary']);
    let secondDone = false;
    const secondFlush = faro.api.flush({ timeoutMs: 5_000 }).then(() => {
      secondDone = true;
    });

    await jest.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    covered.resolve(response(202));
    await expect(firstFlush).resolves.toEqual({
      transports: [{ name: '@grafana/faro-web-sdk:transport-fetch', status: 'confirmed' }],
    });
    expect(secondDone).toBe(false);

    postBoundary.resolve(response(202));
    await secondFlush;
    expect(secondDone).toBe(true);
  });

  it('handles overlapping concurrent flush calls without duplicating sends or resetting retry budgets', async () => {
    fetchMock.mockResolvedValueOnce(response(503)).mockResolvedValueOnce(response(202));

    const { faro } = createFaroWithFetch({
      retry: { maxAttempts: 2, initialBackoffMs: 500, maxBackoffMs: 5_000 },
    });

    faro.api.pushLog(['shared batch']);
    const flush1 = faro.api.flush({ timeoutMs: 2_000 });
    await jest.advanceTimersByTimeAsync(100);
    const flush2 = faro.api.flush({ timeoutMs: 2_000 });

    // Still waiting for the original 500ms backoff; no extra request was sent.
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(400);
    await Promise.all([flush1, flush2]);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect((fetchMock.mock.calls[1]![1].headers as Record<string, string>)['Idempotency-Key']).toBe(
      (fetchMock.mock.calls[0]![1].headers as Record<string, string>)['Idempotency-Key']
    );
  });

  it('waits for both metadata-split batches when incremental arrives before checkpoint', async () => {
    const checkpointAttempt = createDeferred<TestResponse>();
    const incrementalAttempt = createDeferred<TestResponse>();
    fetchMock
      .mockImplementationOnce(() => checkpointAttempt.promise)
      .mockImplementationOnce(() => incrementalAttempt.promise);

    const { faro } = createFaroWithFetch();

    faro.api.setPage({ url: 'https://example.test/step-1' });
    faro.api.pushEvent('faro.session_recording.event', { kind: 'checkpoint' });
    faro.api.setPage({ url: 'https://example.test/step-2' });
    faro.api.pushEvent('faro.session_recording.event', { kind: 'incremental' });

    let resolved = false;
    const flushing = faro.api.flush({ timeoutMs: 5_000 }).then(() => {
      resolved = true;
    });

    await jest.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Incremental finishes first — flush must remain pending until checkpoint is also acknowledged.
    incrementalAttempt.resolve(response(202));
    await jest.advanceTimersByTimeAsync(0);
    expect(resolved).toBe(false);

    checkpointAttempt.resolve(response(202));
    await flushing;
    expect(resolved).toBe(true);
  });

  it('tracks deliveries through a custom or decorated promiseBuffer', async () => {
    const gate = createDeferred<void>();
    const { faro, transport } = createFaroWithFetch();
    const original = transport.promiseBuffer;

    transport.promiseBuffer = {
      add: async (producer) => {
        await gate.promise;
        return original.add(() => producer());
      },
    };

    faro.api.pushLog(['decorated buffer']);
    let resolved = false;
    const flushing = faro.api.flush({ timeoutMs: 5_000 }).then(() => {
      resolved = true;
    });

    await jest.advanceTimersByTimeAsync(0);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(resolved).toBe(false);

    gate.resolve();
    await flushing;
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(resolved).toBe(true);

    // Custom promiseBuffer throwing surfaces as a terminal delivery failure.
    const bufferError = new Error('custom buffer full');
    transport.promiseBuffer = {
      add: () => {
        throw bufferError;
      },
    };

    faro.api.pushLog(['rejected by custom buffer']);
    await expect(faro.api.flush({ timeoutMs: 5_000 })).rejects.toMatchObject({
      name: 'FlushError',
      code: 'delivery-failed',
      failures: [expect.objectContaining({ error: bufferError })],
    });
  });

  it('works alongside ConsoleTransport without unverified warnings', async () => {
    const consoleTransport = new ConsoleTransport();
    const fetchTransport = new FetchTransport({
      url: 'https://collector.example.test/collect',
      getRandom: () => 0,
    });

    const faro = initializeFaro(
      mockConfig({
        isolate: true,
        transports: [consoleTransport, fetchTransport],
        batching: { enabled: true, sendTimeout: 60_000, itemLimit: 50 },
        unpatchedConsole: silentConsole,
      })
    );
    const warnSpy = jest.spyOn(faro.internalLogger, 'warn');

    faro.api.pushLog(['both built-in transports']);
    const result = await faro.api.flush({ timeoutMs: 5_000 });

    expect(result).toEqual({
      transports: [
        { name: '@grafana/faro-web-sdk:transport-console', status: 'confirmed' },
        { name: '@grafana/faro-web-sdk:transport-fetch', status: 'confirmed' },
      ],
    });
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('keeps retrying future transient failures after flush completes (does not enter unload mode)', async () => {
    fetchMock
      .mockResolvedValueOnce(response(202))
      .mockResolvedValueOnce(response(503))
      .mockResolvedValueOnce(response(202));

    const { faro } = createFaroWithFetch({
      retry: { maxAttempts: 3, initialBackoffMs: 100, maxBackoffMs: 5_000 },
    });

    faro.api.pushLog(['before flush']);
    await faro.api.flush({ timeoutMs: 5_000 });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Subsequent telemetry must still use normal retry behavior.
    faro.api.pushLog(['after flush']);
    const secondFlush = faro.api.flush({ timeoutMs: 5_000 });
    await jest.advanceTimersByTimeAsync(100);
    await expect(secondFlush).resolves.toEqual({
      transports: [{ name: '@grafana/faro-web-sdk:transport-fetch', status: 'confirmed' }],
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('keeps working when Promise.prototype.finally is unavailable', async () => {
    const finallyDescriptor = Object.getOwnPropertyDescriptor(Promise.prototype, 'finally');
    Object.defineProperty(Promise.prototype, 'finally', { configurable: true, value: undefined });

    try {
      const { faro } = createFaroWithFetch();
      faro.api.pushLog(['no finally']);
      await expect(faro.api.flush({ timeoutMs: 5_000 })).resolves.toEqual({
        transports: [{ name: '@grafana/faro-web-sdk:transport-fetch', status: 'confirmed' }],
      });
    } finally {
      if (finallyDescriptor) {
        Object.defineProperty(Promise.prototype, 'finally', finallyDescriptor);
      } else {
        delete (Promise.prototype as Partial<Promise<unknown>>).finally;
      }
    }
  });
});
