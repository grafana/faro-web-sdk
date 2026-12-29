import { getTransportBody, LogLevel, TransportItemType } from '@grafana/faro-core';
import type { EventEvent, LogEvent, MeasurementEvent, TraceEvent, TransportItem } from '@grafana/faro-core';
import { mockInternalLogger } from '@grafana/faro-core/src/testUtils';

import { FetchTransport } from './transport';
import type { FetchTransportOptions, ReplayDeliveryExhaustion } from './types';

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
const realSetTimeout = globalThis.setTimeout;
Object.assign(globalThis, {
  ReadableStream: globalThis.ReadableStream ?? NodeReadableStream,
  WritableStream: globalThis.WritableStream ?? NodeWritableStream,
  CompressionStream: globalThis.CompressionStream ?? NodeCompressionStream,
});

const waitForCondition = async (predicate: () => boolean, maxTicks = 100): Promise<void> => {
  for (let i = 0; i < maxTicks; i++) {
    if (predicate()) {
      return;
    }
    await new Promise<void>((resolve) => realSetTimeout(resolve, 2));
  }
};

const replayEvent = (
  payloadText = '{"type":2,"data":"secret-dom-snapshot"}',
  name = 'faro.session_recording.event'
): TransportItem<EventEvent> => ({
  type: TransportItemType.EVENT,
  payload: {
    name,
    timestamp: new Date(0).toISOString(),
    attributes: {
      event: payloadText,
      recording_id: 'rec-1',
      gen: '1',
      seq: '0',
    },
  },
  meta: { session: { id: 'session-1' } },
});

const ordinaryLog = (message = 'ordinary-log'): TransportItem<LogEvent> => ({
  type: TransportItemType.LOG,
  payload: {
    context: {},
    level: LogLevel.INFO,
    message,
    timestamp: new Date(0).toISOString(),
  },
  meta: { session: { id: 'session-1' } },
});

const ordinaryEvent = (name = 'user.clicked'): TransportItem<EventEvent> => ({
  type: TransportItemType.EVENT,
  payload: {
    name,
    timestamp: new Date(0).toISOString(),
    attributes: { button: 'submit' },
  },
  meta: { session: { id: 'session-1' } },
});

const ordinaryMeasurement = (): TransportItem<MeasurementEvent> => ({
  type: TransportItemType.MEASUREMENT,
  payload: {
    type: 'web-vitals',
    values: { lcp: 1200 },
    timestamp: new Date(0).toISOString(),
  },
  meta: { session: { id: 'session-1' } },
});

const ordinaryTrace = (): TransportItem<TraceEvent> => ({
  type: TransportItemType.TRACE,
  payload: {
    resourceSpans: [],
  },
  meta: { session: { id: 'session-1' } },
});

const response = (status: number, retryAfter?: string): TestResponse => ({
  status,
  headers: { get: (name) => (name === 'Retry-After' ? retryAfter : undefined) },
  text: async () => undefined,
});

const createLogger = () => ({
  ...mockInternalLogger,
  debug: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
});

const createTransport = (options: Omit<FetchTransportOptions, 'url'> = {}) => {
  const exhausted: ReplayDeliveryExhaustion[] = [];
  const userOnExhausted = options.replayRetention?.onExhausted;
  const transport = new FetchTransport({
    url: 'https://example.com/collect',
    requestTimeoutMs: 10000,
    getRandom: () => 0,
    ...options,
    replayRetention: {
      ...options.replayRetention,
      onExhausted: (outcome) => {
        exhausted.push(outcome);
        userOnExhausted?.(outcome);
      },
    },
  });
  transport.metas.value = { session: { id: 'session-1' } };
  const internalLogger = createLogger();
  transport.internalLogger = internalLogger;
  return { transport, internalLogger, exhausted };
};

describe('FetchTransport replay-critical retention during extended backoff', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(response(202));
  });

  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  describe('classification and collector payload preservation', () => {
    it.each([
      'faro.session_recording.event',
      'faro.session_recording.started',
      'faro.session_recording.paused',
      'faro.session_recording.resumed',
    ])('classifies %s batches as replay-critical without changing collector payload', async (eventName) => {
      fetchMock.mockResolvedValueOnce(response(429, '45')).mockResolvedValueOnce(response(202));
      const { transport, exhausted } = createTransport();
      const batch = [replayEvent('{"type":4}', eventName)];

      const sending = transport.send(batch);
      await jest.advanceTimersByTimeAsync(0);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      const expectedBody = JSON.stringify(getTransportBody(batch));
      expect(fetchMock.mock.calls[0]![1].body).toBe(expectedBody);

      await jest.advanceTimersByTimeAsync(45000);
      await sending;

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock.mock.calls[1]![1].body).toBe(expectedBody);
      expect((fetchMock.mock.calls[1]![1].headers as Record<string, string>)['Idempotency-Key']).toBe(
        (fetchMock.mock.calls[0]![1].headers as Record<string, string>)['Idempotency-Key']
      );
      expect(exhausted).toEqual([]);
    });

    it('classifies a mixed batch containing replay and ordinary signals as replay-critical without modifying payload', async () => {
      fetchMock.mockResolvedValueOnce(response(429, '45')).mockResolvedValueOnce(response(202));
      const { transport, exhausted } = createTransport();
      const mixedBatch: TransportItem[] = [
        ordinaryLog('mixed-log'),
        ordinaryMeasurement(),
        ordinaryEvent('custom.event'),
        ordinaryTrace(),
        replayEvent('{"type":3,"data":"delta"}'),
      ];

      const sending = transport.send(mixedBatch);
      await jest.advanceTimersByTimeAsync(45000);
      await sending;

      const expectedBody = JSON.stringify(getTransportBody(mixedBatch));
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock.mock.calls[0]![1].body).toBe(expectedBody);
      expect(fetchMock.mock.calls[1]![1].body).toBe(expectedBody);
      expect(exhausted).toEqual([]);
    });

    it.each<[string, TransportItem]>([
      ['log', ordinaryLog()],
      ['measurement', ordinaryMeasurement()],
      ['trace', ordinaryTrace()],
      ['non-replay event', ordinaryEvent('faro.navigation')],
    ])('preserves existing best-effort drop behavior for standalone %s batches', async (_label, ordinaryItem) => {
      fetchMock.mockResolvedValueOnce(response(429, '45')).mockResolvedValueOnce(response(202));
      const { transport, internalLogger, exhausted } = createTransport();

      await transport.send([ordinaryItem]);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(exhausted).toEqual([]);
      expect(internalLogger.error).toHaveBeenCalledWith(
        expect.any(String),
        'Permanent delivery failure',
        expect.objectContaining({
          status: 429,
          attempts: 1,
          reason: 'retry-after-too-long',
        })
      );
    });
  });

  describe('rate limiting and extended backoff retention', () => {
    it('retains the rejected replay batch and later replay batches during a 429 Retry-After window without hammering', async () => {
      fetchMock
        .mockResolvedValueOnce(response(429, '45'))
        .mockResolvedValueOnce(response(202))
        .mockResolvedValueOnce(response(202))
        .mockResolvedValueOnce(response(202));

      const { transport, exhausted } = createTransport();
      const firstBatch = [replayEvent('{"seq":0}')];
      const secondBatch = [replayEvent('{"seq":1}')];
      const thirdBatch = [replayEvent('{"seq":2}')];

      const first = transport.send(firstBatch);
      await jest.advanceTimersByTimeAsync(0);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Later replay batches arrive during the active 45s rate-limit window:
      // retained in memory without being dropped or firing into the rate-limited collector.
      await jest.advanceTimersByTimeAsync(5000);
      const second = transport.send(secondBatch);
      await jest.advanceTimersByTimeAsync(5000);
      const third = transport.send(thirdBatch);
      await jest.advanceTimersByTimeAsync(0);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Just before the 45s window closes, nothing has retried yet.
      await jest.advanceTimersByTimeAsync(34999);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Once the window clears, all three replay batches drain with 1ms redelivery pacing.
      await jest.advanceTimersByTimeAsync(1);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      await jest.advanceTimersByTimeAsync(1);
      expect(fetchMock).toHaveBeenCalledTimes(3);
      await jest.advanceTimersByTimeAsync(1);
      await Promise.all([first, second, third]);

      expect(fetchMock).toHaveBeenCalledTimes(4);
      expect(fetchMock.mock.calls[1]![1].body).toBe(JSON.stringify(getTransportBody(firstBatch)));
      expect(fetchMock.mock.calls[2]![1].body).toBe(JSON.stringify(getTransportBody(secondBatch)));
      expect(fetchMock.mock.calls[3]![1].body).toBe(JSON.stringify(getTransportBody(thirdBatch)));
      expect((fetchMock.mock.calls[1]![1].headers as Record<string, string>)['Idempotency-Key']).toBe(
        (fetchMock.mock.calls[0]![1].headers as Record<string, string>)['Idempotency-Key']
      );
      expect(exhausted).toEqual([]);
    });

    it('keeps parked later replay batches waiting when the probe retry receives another 429 Retry-After', async () => {
      fetchMock
        .mockResolvedValueOnce(response(429, '45'))
        .mockResolvedValueOnce(response(429, '45'))
        .mockResolvedValueOnce(response(202))
        .mockResolvedValueOnce(response(202));

      const { transport, exhausted } = createTransport();
      const first = transport.send([replayEvent('{"seq":0}')]);
      await jest.advanceTimersByTimeAsync(5000);
      const second = transport.send([replayEvent('{"seq":1}')]);
      await jest.advanceTimersByTimeAsync(0);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // At t=45s, first probes and gets another 429 Retry-After: 45; second stays parked without fetching.
      await jest.advanceTimersByTimeAsync(40000);
      expect(fetchMock).toHaveBeenCalledTimes(2);

      // At t=89.999s, still parked.
      await jest.advanceTimersByTimeAsync(44999);
      expect(fetchMock).toHaveBeenCalledTimes(2);

      // At t=90s, both succeed.
      await jest.advanceTimersByTimeAsync(2);
      await Promise.all([first, second]);
      expect(fetchMock).toHaveBeenCalledTimes(4);
      expect(exhausted).toEqual([]);
    });

    it('gates subsequent replay batches during a 429 without Retry-After and during a 503 with Retry-After', async () => {
      fetchMock
        .mockResolvedValueOnce(response(429))
        .mockResolvedValueOnce(response(202))
        .mockResolvedValueOnce(response(202));

      const { transport } = createTransport({ retry: { initialBackoffMs: 1000 } });
      const first = transport.send([replayEvent('{"seq":0}')]);
      await jest.advanceTimersByTimeAsync(100);
      const second = transport.send([replayEvent('{"seq":1}')]);
      await jest.advanceTimersByTimeAsync(0);

      expect(fetchMock).toHaveBeenCalledTimes(1);

      await jest.advanceTimersByTimeAsync(901);
      await Promise.all([first, second]);
      expect(fetchMock).toHaveBeenCalledTimes(3);

      // 503 with Retry-After: 40 also gates later replay batches.
      fetchMock.mockReset();
      fetchMock
        .mockResolvedValueOnce(response(503, '40'))
        .mockResolvedValueOnce(response(202))
        .mockResolvedValueOnce(response(202));

      const third = transport.send([replayEvent('{"seq":2}')]);
      await jest.advanceTimersByTimeAsync(1000);
      const fourth = transport.send([replayEvent('{"seq":3}')]);
      await jest.advanceTimersByTimeAsync(0);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      await jest.advanceTimersByTimeAsync(39001);
      await Promise.all([third, fourth]);
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it('keeps ordinary signals unaffected while replay batches wait in extended backoff', async () => {
      fetchMock.mockImplementation(async (_url, init) => {
        const body = JSON.parse(init.body as string);
        if (body.events?.some((e: EventEvent) => e.name.startsWith('faro.session_recording.'))) {
          return fetchMock.mock.calls.length === 1 ? response(429, '45') : response(202);
        }
        return response(202);
      });

      const { transport, exhausted } = createTransport();
      const replaySending = transport.send([replayEvent('{"seq":0}')]);
      await jest.advanceTimersByTimeAsync(0);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Ordinary log delivers immediately during the 45s replay rate-limit window.
      await transport.send([ordinaryLog('immediate-log')]);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(JSON.parse(fetchMock.mock.calls[1]![1].body as string).logs[0].message).toBe('immediate-log');

      await jest.advanceTimersByTimeAsync(45000);
      await replaySending;
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(exhausted).toEqual([]);
    });

    it('isolates ordinary admission exhaustion from replay capacity and vice versa', async () => {
      let releaseOrdinary!: (res: TestResponse) => void;
      let releaseReplay!: (res: TestResponse) => void;
      fetchMock
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              releaseOrdinary = resolve;
            })
        )
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              releaseReplay = resolve;
            })
        )
        .mockResolvedValue(response(202));

      const { transport, exhausted } = createTransport({
        bufferSize: 1,
        concurrency: 2,
        replayRetention: { maxRequests: 1 },
      });

      // Fill ordinary buffer (size 1): replay batch is still admitted.
      const ordinaryInFlight = transport.send([ordinaryLog('o1')]);
      await jest.advanceTimersByTimeAsync(0);
      const replayInFlight = transport.send([replayEvent('{"seq":0}')]);
      await jest.advanceTimersByTimeAsync(0);
      expect(fetchMock).toHaveBeenCalledTimes(2);

      // Release ordinary while replay buffer is still full (size 1): new ordinary still succeeds.
      releaseOrdinary(response(202));
      await ordinaryInFlight;
      await transport.send([ordinaryLog('o2')]);
      expect(fetchMock).toHaveBeenCalledTimes(3);

      releaseReplay(response(202));
      await replayInFlight;
      expect(exhausted).toEqual([]);
    });
  });

  describe('concurrent short retries and out-of-order completion', () => {
    it('allows concurrent replay batches to complete out of order during a short transient retry', async () => {
      const completedBodies: string[] = [];
      let resolveSecond!: (res: TestResponse) => void;
      fetchMock
        .mockResolvedValueOnce(response(503))
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveSecond = resolve;
            })
        )
        .mockResolvedValueOnce(response(202));

      const { transport, exhausted } = createTransport({ concurrency: 2 });
      const firstBatch = [replayEvent('{"seq":0}')];
      const secondBatch = [replayEvent('{"seq":1}')];

      const first = transport.send(firstBatch).then(() => completedBodies.push('first'));
      const second = transport.send(secondBatch).then(() => completedBodies.push('second'));
      await jest.advanceTimersByTimeAsync(0);

      // First batch failed with 503 (no Retry-After) and is waiting 1s; second batch runs concurrently.
      expect(fetchMock).toHaveBeenCalledTimes(2);
      resolveSecond(response(202));
      await second;
      expect(completedBodies).toEqual(['second']);

      await jest.advanceTimersByTimeAsync(1000);
      await first;
      expect(completedBodies).toEqual(['second', 'first']);
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(fetchMock.mock.calls[2]![1].body).toBe(fetchMock.mock.calls[0]![1].body);
      expect(exhausted).toEqual([]);
    });

    it('honors a longer overlapping Retry-After returned by a concurrent in-flight replay batch', async () => {
      let resolveSecond!: (res: TestResponse) => void;
      fetchMock
        .mockResolvedValueOnce(response(429, '45'))
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveSecond = resolve;
            })
        )
        .mockResolvedValueOnce(response(202))
        .mockResolvedValueOnce(response(202));

      const { transport, exhausted } = createTransport({ concurrency: 2 });
      const first = transport.send([replayEvent('{"seq":0}')]);
      const second = transport.send([replayEvent('{"seq":1}')]);
      await jest.advanceTimersByTimeAsync(0);

      // Second in-flight request returns a longer Retry-After (60s) 10ms later.
      await jest.advanceTimersByTimeAsync(10);
      resolveSecond(response(429, '60'));
      await jest.advanceTimersByTimeAsync(0);

      // At t=45s, first wakes from its 45s timer but sees the 60s gate and stays parked.
      await jest.advanceTimersByTimeAsync(59999);
      expect(fetchMock).toHaveBeenCalledTimes(2);

      // At t=60.010s (+1ms pacing), both retry and succeed.
      await jest.advanceTimersByTimeAsync(2);
      await Promise.all([first, second]);
      expect(fetchMock).toHaveBeenCalledTimes(4);
      expect(exhausted).toEqual([]);
    });
  });

  describe('deterministic request and byte buffer bounds', () => {
    it('declines replay overflow synchronously before compression with replay-buffer-full', async () => {
      fetchMock.mockResolvedValueOnce(response(429, '45')).mockResolvedValue(response(202));
      const OriginalCompressionStream = globalThis.CompressionStream;
      const compression = jest.fn((format: CompressionFormat) => new OriginalCompressionStream(format));
      Object.defineProperty(globalThis, 'CompressionStream', {
        configurable: true,
        writable: true,
        value: compression,
      });

      try {
        const { transport, internalLogger, exhausted } = createTransport({
          requestCompression: true,
          replayRetention: { maxRequests: 1 },
        });

        const retained = transport.send([replayEvent('{"seq":0}')]);
        const overflow = transport.send([replayEvent('{"seq":1,"secret":"must-not-leak"}')]);
        await overflow;

        expect(compression).toHaveBeenCalledTimes(1);
        expect(exhausted).toEqual([
          expect.objectContaining({
            reason: 'replay-buffer-full',
            attempts: 0,
            elapsedTimeMs: 0,
            bufferedRequests: 1,
            maxRequests: 1,
          }),
        ]);
        expect(internalLogger.error).toHaveBeenCalledWith(
          expect.any(String),
          'Replay delivery exhausted',
          expect.objectContaining({ reason: 'replay-buffer-full', bufferedRequests: 1, maxRequests: 1 })
        );
        expect(JSON.stringify(internalLogger.error.mock.calls)).not.toContain('must-not-leak');

        // Retained batch enters 45s backoff, then delivers and frees capacity for future replay batches.
        await waitForCondition(() => fetchMock.mock.calls.length === 1);
        await jest.advanceTimersByTimeAsync(0);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        await transport.send([replayEvent('{"seq":2}')]);
        expect(compression).toHaveBeenCalledTimes(1);
        expect(exhausted).toHaveLength(2);
        expect(exhausted[1]!.bufferedBytes).toBeGreaterThan(0);

        await jest.advanceTimersByTimeAsync(45000);
        await retained;
        expect(fetchMock).toHaveBeenCalledTimes(2);

        const third = transport.send([replayEvent('{"seq":3}')]);
        await waitForCondition(() => fetchMock.mock.calls.length === 3);
        await third;
        expect(fetchMock).toHaveBeenCalledTimes(3);
      } finally {
        Object.defineProperty(globalThis, 'CompressionStream', {
          configurable: true,
          writable: true,
          value: OriginalCompressionStream,
        });
      }
    });

    it('enforces UTF-8 byte bounds across retained replay batches and frees bytes after delivery', async () => {
      fetchMock.mockResolvedValueOnce(response(429, '45')).mockResolvedValue(response(202));
      const multiByteBatch = [replayEvent('界'.repeat(100))];
      const singleBatchBytes = new TextEncoder().encode(JSON.stringify(getTransportBody(multiByteBatch))).byteLength;

      const { transport, internalLogger, exhausted } = createTransport({
        replayRetention: {
          maxRequests: 10,
          maxBytes: singleBatchBytes + 50,
        },
      });

      const retained = transport.send(multiByteBatch);
      await jest.advanceTimersByTimeAsync(0);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Second identical batch pushes buffered bytes above maxBytes and exhausts cleanly.
      await transport.send(multiByteBatch);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(exhausted).toEqual([
        {
          reason: 'replay-byte-limit-exceeded',
          attempts: 0,
          elapsedTimeMs: 0,
          batchBytes: singleBatchBytes,
          bufferedRequests: 1,
          bufferedBytes: singleBatchBytes,
          maxRequests: 10,
          maxBytes: singleBatchBytes + 50,
        },
      ]);
      expect(internalLogger.error).toHaveBeenCalledWith(
        expect.any(String),
        'Replay delivery exhausted',
        expect.objectContaining({
          reason: 'replay-byte-limit-exceeded',
          batchBytes: singleBatchBytes,
          bufferedBytes: singleBatchBytes,
        })
      );

      // Once retained batch succeeds, bytes are released and a new batch is accepted.
      await jest.advanceTimersByTimeAsync(45000);
      await retained;
      expect(fetchMock).toHaveBeenCalledTimes(2);

      await transport.send(multiByteBatch);
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it('rejects a single replay batch larger than maxBytes without leaking its request slot', async () => {
      const largeBatch = [replayEvent('x'.repeat(1000))];
      const smallBatch = [replayEvent('ok')];
      const largeBytes = new TextEncoder().encode(JSON.stringify(getTransportBody(largeBatch))).byteLength;
      const smallBytes = new TextEncoder().encode(JSON.stringify(getTransportBody(smallBatch))).byteLength;

      const { transport, exhausted } = createTransport({
        replayRetention: {
          maxRequests: 1,
          maxBytes: smallBytes + 10,
        },
      });

      await transport.send(largeBatch);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(exhausted).toEqual([
        {
          reason: 'replay-byte-limit-exceeded',
          attempts: 0,
          elapsedTimeMs: 0,
          batchBytes: largeBytes,
          bufferedRequests: 0,
          bufferedBytes: 0,
          maxRequests: 1,
          maxBytes: smallBytes + 10,
        },
      ]);

      // Request slot was released cleanly, so the next smaller batch succeeds.
      await transport.send(smallBatch);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('accounts compressed byte sizes against maxBytes when requestCompression is enabled', async () => {
      fetchMock.mockResolvedValueOnce(response(429, '45')).mockResolvedValue(response(202));
      const compressibleBatch = [replayEvent('a'.repeat(5000))];
      const uncompressedBytes = new TextEncoder().encode(
        JSON.stringify(getTransportBody(compressibleBatch))
      ).byteLength;

      const { transport, exhausted } = createTransport({
        requestCompression: true,
        replayRetention: {
          maxRequests: 5,
          // Well below the ~5 KB uncompressed JSON, well above the ~200 B gzip output.
          maxBytes: 500,
        },
      });
      expect(uncompressedBytes).toBeGreaterThan(5000);

      const first = transport.send(compressibleBatch);
      await waitForCondition(() => fetchMock.mock.calls.length === 1);
      await jest.advanceTimersByTimeAsync(0);
      const second = transport.send(compressibleBatch);
      await waitForCondition(() => jest.getTimerCount() >= 1);
      // Give the second batch's CompressionStream a tick to finish and park behind the 45s gate.
      await new Promise<void>((resolve) => realSetTimeout(resolve, 20));
      await jest.advanceTimersByTimeAsync(45001);
      await Promise.all([first, second]);

      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(exhausted).toEqual([]);
    });
  });

  describe('retry-horizon exhaustion and recovery boundaries', () => {
    it('immediately exhausts when Retry-After exceeds maxRetryDurationMs without poisoning later replay batches', async () => {
      fetchMock.mockResolvedValueOnce(response(429, '121')).mockResolvedValueOnce(response(202));
      const { transport, internalLogger, exhausted } = createTransport({
        replayRetention: { maxRetryDurationMs: 120000 },
      });

      await transport.send([replayEvent('{"seq":0,"secret":"top-secret-dom"}')]);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(exhausted).toEqual([
        expect.objectContaining({
          reason: 'retry-after-too-long',
          attempts: 1,
          status: 429,
          bufferedRequests: 0,
          bufferedBytes: 0,
        }),
      ]);
      expect(JSON.stringify(internalLogger.error.mock.calls)).not.toContain('top-secret-dom');

      // A later replay batch is not blocked by the rejected 121s Retry-After.
      await transport.send([replayEvent('{"seq":1}')]);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('immediately exhausts with retry-after-too-long when numeric Retry-After overflows', async () => {
      fetchMock.mockResolvedValueOnce(response(429, '9'.repeat(400)));
      const { transport, exhausted } = createTransport();

      await transport.send([replayEvent()]);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(exhausted).toEqual([
        expect.objectContaining({
          reason: 'retry-after-too-long',
          attempts: 1,
          status: 429,
        }),
      ]);
    });

    it('recovers a replay batch across an extended outage that ends before maxRetryDurationMs', async () => {
      const start = Date.now();
      fetchMock.mockImplementation(async () => (Date.now() - start < 100000 ? response(503) : response(202)));
      const { transport, exhausted } = createTransport({
        replayRetention: { maxRetryDurationMs: 120000, maxBackoffMs: 30000, initialBackoffMs: 1000 },
      });

      const sending = transport.send([replayEvent()]);
      await jest.advanceTimersByTimeAsync(120000);
      await sending;

      // Attempts at t = 0, 1s, 3s, 7s, 15s, 31s, 61s, 91s (all 503), then final retry at t = 120s (202).
      expect(fetchMock).toHaveBeenCalledTimes(9);
      expect(exhausted).toEqual([]);
    });

    it('produces explicit retry-horizon-exceeded exhaustion when an outage exceeds maxRetryDurationMs', async () => {
      fetchMock.mockResolvedValue(response(503));
      const { transport, internalLogger, exhausted } = createTransport({
        replayRetention: {
          maxRetryDurationMs: 5000,
          initialBackoffMs: 1000,
          maxBackoffMs: 3000,
          backoffMultiplier: 2,
        },
      });

      const sending = transport.send([replayEvent('{"seq":0}')]);
      // Attempts at t = 0 (+1s), 1000 (+2s), 3000 (+2s clamped to horizon), 5000 (exhausts).
      await jest.advanceTimersByTimeAsync(5000);
      await sending;

      expect(fetchMock).toHaveBeenCalledTimes(4);
      expect(exhausted).toEqual([
        expect.objectContaining({
          reason: 'retry-horizon-exceeded',
          attempts: 4,
          elapsedTimeMs: 5000,
          status: 503,
          bufferedRequests: 0,
          bufferedBytes: 0,
        }),
      ]);
      expect(internalLogger.error).toHaveBeenCalledWith(
        expect.any(String),
        'Replay delivery exhausted',
        expect.objectContaining({ reason: 'retry-horizon-exceeded', attempts: 4, status: 503 })
      );

      // Does not keep sending indefinitely after exhaustion.
      await jest.advanceTimersByTimeAsync(60000);
      expect(fetchMock).toHaveBeenCalledTimes(4);
    });

    it('exhausts an older batch when repeated Retry-After exceeds its horizon while retaining a newer batch', async () => {
      fetchMock
        .mockResolvedValueOnce(response(429, '45'))
        .mockResolvedValueOnce(response(429, '30'))
        .mockResolvedValueOnce(response(202));

      const { transport, exhausted } = createTransport({
        replayRetention: { maxRetryDurationMs: 60000 },
      });

      // Batch 1 arrives at t=0 (deadline t=60s), gets 429 Retry-After: 45.
      const first = transport.send([replayEvent('{"seq":0}')]);
      await jest.advanceTimersByTimeAsync(0);

      // Batch 2 arrives at t=20s (deadline t=80s), parks behind t=45s gate.
      await jest.advanceTimersByTimeAsync(20000);
      const second = transport.send([replayEvent('{"seq":1}')]);
      await jest.advanceTimersByTimeAsync(0);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // At t=45s, Batch 1 probes and gets 429 Retry-After: 30 (until t=75s):
      // exceeds Batch 1's 60s horizon (exhausts), fits Batch 2's 80s horizon (stays parked until t=75s).
      await jest.advanceTimersByTimeAsync(25000);
      await first;
      expect(exhausted).toEqual([
        expect.objectContaining({
          reason: 'retry-horizon-exceeded',
          attempts: 2,
          elapsedTimeMs: 45000,
          status: 429,
          bufferedRequests: 1,
        }),
      ]);
      expect(fetchMock).toHaveBeenCalledTimes(2);

      // At t=75s, Batch 2 delivers cleanly.
      await jest.advanceTimersByTimeAsync(30000);
      await second;
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(exhausted).toHaveLength(1);
    });

    it('exhausts parked replay batches that cannot finish before an extended gate deadline', async () => {
      fetchMock.mockResolvedValueOnce(response(429, '45')).mockResolvedValueOnce(response(429, '30'));
      const { transport, exhausted } = createTransport({
        replayRetention: { maxRetryDurationMs: 60000 },
      });

      const first = transport.send([replayEvent('{"seq":0}')]);
      await jest.advanceTimersByTimeAsync(0);
      await jest.advanceTimersByTimeAsync(5000);
      // Batch 2 arrives at t=5s (deadline t=65s).
      const second = transport.send([replayEvent('{"seq":1}')]);
      await jest.advanceTimersByTimeAsync(0);

      // At t=45s, Batch 1 gets Retry-After: 30 (gate extended to t=75s > Batch 2's t=65s deadline).
      await jest.advanceTimersByTimeAsync(40001);
      await Promise.all([first, second]);

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(exhausted).toEqual([
        expect.objectContaining({ reason: 'retry-horizon-exceeded', attempts: 2, status: 429 }),
        expect.objectContaining({ reason: 'retry-horizon-exceeded', attempts: 0, status: 429 }),
      ]);
    });

    it('bounds repeated Retry-After: 0 responses with maxAttempts and reports retries-exhausted', async () => {
      fetchMock.mockResolvedValue(response(429, '0'));
      const { transport, exhausted } = createTransport({
        replayRetention: { maxAttempts: 4, maxRetryDurationMs: 120000 },
      });

      const sending = transport.send([replayEvent()]);
      await jest.advanceTimersByTimeAsync(100);
      await sending;

      expect(fetchMock).toHaveBeenCalledTimes(4);
      expect(exhausted).toEqual([
        expect.objectContaining({
          reason: 'retries-exhausted',
          attempts: 4,
          status: 429,
          bufferedRequests: 0,
          bufferedBytes: 0,
        }),
      ]);
    });

    it('retries network failures within the replay horizon and exhausts with the last error', async () => {
      const networkError = new TypeError('Failed to fetch');
      fetchMock.mockRejectedValue(networkError);
      const { transport, exhausted } = createTransport({
        requestOptions: { keepalive: false },
        replayRetention: {
          maxRetryDurationMs: 3000,
          initialBackoffMs: 1000,
          maxBackoffMs: 2000,
          backoffMultiplier: 2,
        },
      });

      const sending = transport.send([replayEvent()]);
      await jest.advanceTimersByTimeAsync(3000);
      await sending;

      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(exhausted).toEqual([
        expect.objectContaining({
          reason: 'retry-horizon-exceeded',
          attempts: 3,
          error: networkError,
        }),
      ]);
    });

    it('treats permanent 4xx errors on replay batches as terminal failures rather than retry exhaustion', async () => {
      fetchMock.mockResolvedValueOnce(response(400));
      const { transport, internalLogger, exhausted } = createTransport();

      await transport.send([replayEvent()]);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(exhausted).toEqual([]);
      expect(internalLogger.error).toHaveBeenCalledWith(
        expect.any(String),
        'Permanent delivery failure',
        expect.objectContaining({ status: 400, attempts: 1 })
      );
    });
  });

  describe('callback safety, lifecycle, clock edge cases, and promiseBuffer compatibility', () => {
    it('releases reservation before invoking onExhausted and catches callback errors safely', async () => {
      fetchMock.mockResolvedValueOnce(response(429, '121')).mockResolvedValueOnce(response(202));
      let recoveryPromise: Promise<void> | undefined;
      const { transport, internalLogger } = createTransport({
        replayRetention: {
          maxRequests: 1,
          maxRetryDurationMs: 120000,
          onExhausted: (outcome) => {
            expect(outcome.bufferedRequests).toBe(0);
            expect(outcome.bufferedBytes).toBe(0);
            // A synchronous recovery checkpoint triggered from onExhausted can be admitted immediately.
            recoveryPromise = transport.send([replayEvent('{"type":2,"recovery":true}')]);
            throw new Error('listener exploded');
          },
        },
      });

      await transport.send([replayEvent('{"seq":0}')]);
      await recoveryPromise;

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(internalLogger.warn).toHaveBeenCalledWith(
        expect.any(String),
        'Replay exhaustion callback failed',
        expect.any(Error)
      );
    });

    it('flushes parked replay batches once on pagehide and resumes retention after bfcache pageshow', async () => {
      fetchMock
        .mockResolvedValueOnce(response(429, '45'))
        .mockResolvedValueOnce(response(202))
        .mockResolvedValueOnce(response(202));

      const { transport, exhausted } = createTransport();
      const first = transport.send([replayEvent('{"seq":0}')]);
      await jest.advanceTimersByTimeAsync(1000);
      const second = transport.send([replayEvent('{"seq":1}')]);
      await jest.advanceTimersByTimeAsync(0);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      window.dispatchEvent(new Event('pagehide'));
      await jest.advanceTimersByTimeAsync(0);
      await Promise.all([first, second]);

      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(fetchMock.mock.calls[1]![1].keepalive).toBe(true);
      expect(fetchMock.mock.calls[2]![1].keepalive).toBe(true);

      // After bfcache restoration, extended replay retention works again.
      const pageShow = new Event('pageshow');
      Object.defineProperty(pageShow, 'persisted', { value: true });
      window.dispatchEvent(pageShow);

      fetchMock.mockReset();
      fetchMock.mockResolvedValueOnce(response(429, '45')).mockResolvedValueOnce(response(202));

      const afterResume = transport.send([replayEvent('{"seq":2}')]);
      await jest.advanceTimersByTimeAsync(45000);
      await afterResume;
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(exhausted).toEqual([]);
    });

    it('terminates cleanly with a frozen getNow clock', async () => {
      const fixedNow = Date.parse('2026-12-09T12:00:00Z');
      fetchMock.mockResolvedValueOnce(response(429, '45')).mockResolvedValueOnce(response(202));
      const { transport, exhausted } = createTransport({
        getNow: () => fixedNow,
        replayRetention: { maxRetryDurationMs: 120000, maxAttempts: 3 },
      });

      const sending = transport.send([replayEvent()]);
      await jest.advanceTimersByTimeAsync(45000);
      await sending;

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(exhausted).toEqual([]);
    });

    it('preserves replay retention through a wrapped promiseBuffer', async () => {
      fetchMock.mockResolvedValueOnce(response(429, '45')).mockResolvedValueOnce(response(202));
      const { transport, exhausted } = createTransport();
      const original = transport.promiseBuffer;
      const add = jest.fn((producer) => original.add(producer));
      transport.promiseBuffer = { add };

      const sending = transport.send([replayEvent()]);
      await jest.advanceTimersByTimeAsync(45000);
      await sending;

      expect(add).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(exhausted).toEqual([]);
    });
  });
});
