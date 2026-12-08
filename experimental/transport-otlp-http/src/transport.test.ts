import {
  FlushError,
  initializeFaro,
  LogEvent,
  LogLevel,
  TraceEvent,
  TransportItem,
  TransportItemType,
  VERSION,
} from '@grafana/faro-core';
import { mockConfig, mockInternalLogger } from '@grafana/faro-core/src/testUtils';

import type { LogRecord, Logs } from './payload';
import { OtlpHttpTransport } from './transport';

const logTransportItem: TransportItem<LogEvent> = {
  type: TransportItemType.LOG,
  payload: {
    context: {},
    level: LogLevel.INFO,
    message: 'hi',
    timestamp: '2023-01-27T09:53:01.035Z',
  },
  meta: {},
} as const;

const largeItem: TransportItem<LogEvent> = {
  type: TransportItemType.LOG,
  payload: {
    context: {},
    level: LogLevel.INFO,
    message: Buffer.alloc(60_000, 'I').toString('utf-8'),
    timestamp: '2023-01-27T09:53:01.035Z',
  },
  meta: {},
};

const otelTransportPayload: Logs = {
  resourceLogs: [
    {
      resource: {
        attributes: [],
      },
      scopeLogs: [
        {
          scope: {
            name: '@grafana/faro-web-sdk',
            version: VERSION,
          },
          logRecords: [
            {
              timeUnixNano: 1674813181035000000,
              severityNumber: 9,
              severityText: 'INFO',
              body: {
                stringValue: 'hi',
              },
              attributes: [
                {
                  key: 'faro.log.context',
                  value: {
                    kvlistValue: { values: [] },
                  },
                },
              ],
            } as LogRecord,
          ],
        },
      ],
    },
  ],
};

const traceTransportItem: TransportItem<TraceEvent> = {
  type: TransportItemType.TRACE,
  payload: {},
  meta: {},
} as const;

const fetch = jest.fn(() => Promise.resolve({ status: 200 }));
(global as any).fetch = fetch;

describe('OtlpHttpTransport', () => {
  afterEach(() => {
    fetch.mockClear();
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it.each([
    {
      v: logTransportItem,
      type: 'resourceLogs',
      url: 'https://www.example.com/v1/logs',
      payload: otelTransportPayload,
    },
    {
      v: traceTransportItem,
      type: 'resourceSpans',
      url: 'https://www.example.com/v1/traces',
      payload: { resourceSpans: [{ resource: { attributes: [] }, scopeSpans: [] }] },
    },
  ])('Sends $type over fetch to its configured endpoint.', ({ v, url, payload }) => {
    const transport = new OtlpHttpTransport({
      logsURL: 'https://www.example.com/v1/logs',
      tracesURL: 'https://www.example.com/v1/traces',
    });
    transport.internalLogger = mockInternalLogger;

    transport.send([v]);

    expect(fetch).toHaveBeenCalledTimes(1);

    // \"attributes\":[{\"key\":\"faro.log.context\",\"value\":{\"kvlistValue\":{\"values\":[]}}}]

    expect(fetch).toHaveBeenCalledWith(url, {
      body: JSON.stringify(payload),
      headers: {
        'Content-Type': 'application/json',
      },
      keepalive: true,
      method: 'POST',
    });
  });

  it('will not send events if buffer size is exhausted', () => {
    const transport = new OtlpHttpTransport({
      logsURL: 'www.example.com/v1/logs',
      bufferSize: 3,
    });
    transport.internalLogger = mockInternalLogger;

    for (let idx = 0; idx < 6; idx++) {
      transport.send([logTransportItem]);
    }

    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it.each([
    { v: logTransportItem, type: 'resourceLogs' },
    { v: traceTransportItem, type: 'resourceSpans' },
  ])(
    `will back off on 429 for default interval if no retry-after header present while sending $type`,
    async ({ v }) => {
      jest.useFakeTimers();

      const transport = new OtlpHttpTransport({
        logsURL: 'www.example.com/v1/logs',
        tracesURL: 'www.example.com/v1/traces',
        defaultRateLimitBackoffMs: 1000,
      });

      transport.internalLogger = mockInternalLogger;

      fetch.mockImplementationOnce(() =>
        Promise.resolve({
          status: 429,
          headers: {
            get: () => '',
          },
        })
      );

      await transport.send([v]);
      expect(fetch).toHaveBeenCalledTimes(1);

      await transport.send([v]);
      expect(fetch).toHaveBeenCalledTimes(1);

      jest.setSystemTime(new Date(Date.now() + 1001).valueOf());
      await transport.send([v]);
      expect(fetch).toHaveBeenCalledTimes(2);
    }
  );

  it.each([
    { v: logTransportItem, type: 'resourceLogs', otelEndpointUrl: 'www.example.com/v1/logs' },
    { v: traceTransportItem, type: 'resourceSpans', otelEndpointUrl: 'www.example.com/v1/traces' },
  ])(
    'will back off on 429 for default interval if retry-after header present, with delay while sending $type',
    async ({ v, otelEndpointUrl }) => {
      jest.useFakeTimers();

      const transport = new OtlpHttpTransport({
        logsURL: otelEndpointUrl,
        tracesURL: otelEndpointUrl,
        defaultRateLimitBackoffMs: 1000,
      });

      transport.internalLogger = mockInternalLogger;

      fetch.mockImplementationOnce(() =>
        Promise.resolve({
          status: 429,
          headers: {
            get: () => '2',
          },
        })
      );

      await transport.send([v]);
      expect(fetch).toHaveBeenCalledTimes(1);

      jest.setSystemTime(new Date(Date.now() + 1001).valueOf());

      await transport.send([v]);
      expect(fetch).toHaveBeenCalledTimes(1);

      jest.setSystemTime(new Date(Date.now() + 1001).valueOf());
      await transport.send([v]);
      expect(fetch).toHaveBeenCalledTimes(2);
    }
  );

  it.each([
    { v: logTransportItem, type: 'resourceLogs', otelEndpointUrl: 'www.example.com/v1/logs' },
    { v: traceTransportItem, type: 'resourceSpans', otelEndpointUrl: 'www.example.com/v1/traces' },
  ])(
    'will back off on 429 for default interval if retry-after header present, with date while sending $type',
    async ({ v, otelEndpointUrl }) => {
      jest.useFakeTimers();

      const transport = new OtlpHttpTransport({
        logsURL: otelEndpointUrl,
        tracesURL: otelEndpointUrl,
        defaultRateLimitBackoffMs: 1000,
      });

      transport.internalLogger = mockInternalLogger;

      fetch.mockImplementationOnce(() =>
        Promise.resolve({
          status: 429,
          headers: {
            get: () => new Date(Date.now() + 3000).toISOString(),
          },
        })
      );

      await transport.send([v]);
      expect(fetch).toHaveBeenCalledTimes(1);

      jest.setSystemTime(new Date(Date.now() + 1001).valueOf());
      await transport.send([v]);
      expect(fetch).toHaveBeenCalledTimes(1);

      jest.setSystemTime(new Date(Date.now() + 2001).valueOf());
      await transport.send([v]);
      expect(fetch).toHaveBeenCalledTimes(2);
    }
  );

  it('sends batched items', () => {
    const transport = new OtlpHttpTransport({
      logsURL: 'https://www.example.com/v1/logs',
    });

    transport.internalLogger = mockInternalLogger;

    const secondItem = {
      ...logTransportItem,
      payload: { ...logTransportItem.payload, message: 'foo', level: LogLevel.LOG },
    };

    transport.send([logTransportItem, secondItem]);

    expect(fetch).toHaveBeenCalledTimes(1);

    expect(fetch).toHaveBeenCalledWith('https://www.example.com/v1/logs', {
      body: JSON.stringify({
        resourceLogs: [
          {
            resource: {
              attributes: [],
            },
            scopeLogs: [
              {
                scope: {
                  name: '@grafana/faro-web-sdk',
                  version: VERSION,
                },
                logRecords: [
                  {
                    timeUnixNano: 1674813181035000000,
                    severityNumber: 9,
                    severityText: 'INFO',
                    body: {
                      stringValue: 'hi',
                    },
                    attributes: [
                      {
                        key: 'faro.log.context',
                        value: {
                          kvlistValue: { values: [] },
                        },
                      },
                    ],
                  } as LogRecord,
                  {
                    timeUnixNano: 1674813181035000000,
                    severityNumber: 10,
                    severityText: 'INFO2',
                    body: {
                      stringValue: 'foo',
                    },
                    attributes: [
                      {
                        key: 'faro.log.context',
                        value: {
                          kvlistValue: { values: [] },
                        },
                      },
                    ],
                  } as LogRecord,
                ],
              },
            ],
          },
        ],
      }),
      headers: {
        'Content-Type': 'application/json',
      },
      keepalive: true,
      method: 'POST',
    });
  });

  it('will turn off keepalive if the payload length is over 60_000', async () => {
    const transport = new OtlpHttpTransport({
      logsURL: 'www.example.com/v1/logs',
    });

    transport.internalLogger = mockInternalLogger;

    transport.send([largeItem]);

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith('www.example.com/v1/logs', {
      body: JSON.stringify({
        resourceLogs: [
          {
            resource: {
              attributes: [],
            },
            scopeLogs: [
              {
                scope: {
                  name: '@grafana/faro-web-sdk',
                  version: VERSION,
                },
                logRecords: [
                  {
                    timeUnixNano: 1674813181035000000,
                    severityNumber: 9,
                    severityText: 'INFO',
                    body: {
                      stringValue: largeItem.payload.message,
                    },
                    attributes: [
                      {
                        key: 'faro.log.context',
                        value: {
                          kvlistValue: { values: [] },
                        },
                      },
                    ],
                  } as LogRecord,
                ],
              },
            ],
          },
        ],
      }),
      headers: {
        'Content-Type': 'application/json',
      },
      keepalive: false,
      method: 'POST',
    });
  });

  it('will add global ignoredURLs to the ignoredUrls list ', async () => {
    const tracesURL = 'www.example.com/v1/traces';
    const logsURL = 'www.example.com/v1/logs';

    const transport = new OtlpHttpTransport({
      tracesURL,
      logsURL,
    });

    const globalIgnoreUrls = [/.*foo-analytics/, 'http://example-analytics.com'];

    const config = mockConfig({
      transports: [transport],
      ignoreUrls: globalIgnoreUrls,
    });

    const faro = initializeFaro(config);

    transport.internalLogger = mockInternalLogger;

    const ignoreUrls = faro.transports.transports.flatMap((transport) => transport.getIgnoreUrls());
    expect(ignoreUrls).toStrictEqual([tracesURL, logsURL, ...globalIgnoreUrls]);
  });

  it('consumes the response body', async () => {
    const transport = new OtlpHttpTransport({
      logsURL: 'www.example.com/v1/logs',
    });

    transport.internalLogger = mockInternalLogger;

    const mockResponseTextFn = jest.fn(() => Promise.resolve({}));
    fetch.mockImplementationOnce(() => Promise.resolve({ status: 200, text: mockResponseTextFn }));

    await transport.send([logTransportItem]);

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(mockResponseTextFn).toHaveBeenCalledTimes(1);
  });

  it('will add static header values', () => {
    const transport = new OtlpHttpTransport({
      logsURL: 'https://www.example.com/v1/logs',
      requestOptions: {
        headers: {
          Authorization: 'Bearer static-token',
          'X-Static': 'static-value',
        },
      },
    });

    transport.internalLogger = mockInternalLogger;

    transport.send([logTransportItem]);

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(
      'https://www.example.com/v1/logs',
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: 'Bearer static-token',
          'X-Static': 'static-value',
        }),
      })
    );
  });

  it('will add dynamic header values from sync callbacks', async () => {
    const transport = new OtlpHttpTransport({
      logsURL: 'https://www.example.com/v1/logs',
      requestOptions: {
        headers: {
          Authorization: () => 'Bearer dynamic-token',
          'X-User': () => 'user-123',
        },
      },
    });

    transport.internalLogger = mockInternalLogger;

    await transport.send([logTransportItem]);

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(
      'https://www.example.com/v1/logs',
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: 'Bearer dynamic-token',
          'X-User': 'user-123',
        }),
      })
    );
  });

  it('will add static header values and dynamic header values from sync callbacks', async () => {
    const transport = new OtlpHttpTransport({
      logsURL: 'https://www.example.com/v1/logs',
      requestOptions: {
        headers: {
          Authorization: () => 'Bearer dynamic-token',
          'X-Static': 'static-value',
        },
      },
    });

    transport.internalLogger = mockInternalLogger;

    await transport.send([logTransportItem]);

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(
      'https://www.example.com/v1/logs',
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: 'Bearer dynamic-token',
          'X-Static': 'static-value',
        }),
      })
    );
  });

  it('will add dynamic header values from async callbacks', async () => {
    const transport = new OtlpHttpTransport({
      logsURL: 'https://www.example.com/v1/logs',
      requestOptions: {
        headers: {
          Authorization: async () => Promise.resolve('Bearer dynamic-token'),
          'X-Async': async () => Promise.resolve('async-value'),
        },
      },
    });

    transport.internalLogger = mockInternalLogger;

    await transport.send([logTransportItem]);

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(
      'https://www.example.com/v1/logs',
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: 'Bearer dynamic-token',
          'X-Async': 'async-value',
        }),
      })
    );
  });

  it('will not send traces data if traces URL is not set', () => {
    const transport = new OtlpHttpTransport({
      logsURL: 'www.example.com/v1/logs',
    });

    transport.internalLogger = mockInternalLogger;

    transport.send([traceTransportItem]);
    transport.send([logTransportItem]);

    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('will not send logs data if logs URL is not set', () => {
    const transport = new OtlpHttpTransport({
      logsURL: 'www.example.com/v1/traces',
    });

    transport.internalLogger = mockInternalLogger;

    transport.send([traceTransportItem]);
    transport.send([logTransportItem]);

    expect(fetch).toHaveBeenCalledTimes(1);
  });

  describe('flush()', () => {
    it('awaits in-flight OTLP HTTP requests and enforces the delivery boundary', async () => {
      let resolveFirst!: (value: { status: number }) => void;
      let resolveSecond!: (value: { status: number }) => void;
      fetch
        .mockImplementationOnce(() => new Promise((resolve) => (resolveFirst = resolve)))
        .mockImplementationOnce(() => new Promise((resolve) => (resolveSecond = resolve)));

      const transport = new OtlpHttpTransport({
        logsURL: 'https://www.example.com/v1/logs',
      });
      transport.internalLogger = mockInternalLogger;

      void transport.send([logTransportItem]);
      let firstFlushed = false;
      const firstFlush = transport.flush({ timeoutMs: 5_000 }).then(() => {
        firstFlushed = true;
      });

      // Sent after the first flush boundary was established.
      void transport.send([logTransportItem]);
      let secondFlushed = false;
      const secondFlush = transport.flush({ timeoutMs: 5_000 }).then(() => {
        secondFlushed = true;
      });

      await Promise.resolve();
      expect(firstFlushed).toBe(false);
      expect(secondFlushed).toBe(false);

      resolveFirst({ status: 200 });
      await firstFlush;
      expect(firstFlushed).toBe(true);
      expect(secondFlushed).toBe(false);

      resolveSecond({ status: 202 });
      await secondFlush;
      expect(secondFlushed).toBe(true);
    });

    it('rejects on non-2xx collector responses, network failures, and rate-limit drops', async () => {
      const transport = new OtlpHttpTransport({
        logsURL: 'https://www.example.com/v1/logs',
        defaultRateLimitBackoffMs: 5_000,
      });
      transport.internalLogger = mockInternalLogger;

      fetch.mockImplementationOnce(() => Promise.resolve({ status: 500 }));
      void transport.send([logTransportItem]);
      await expect(transport.flush()).rejects.toMatchObject({
        name: 'FlushError',
        code: 'delivery-failed',
        failures: [expect.objectContaining({ status: 500 })],
      });

      const networkError = new TypeError('network down');
      fetch.mockImplementationOnce(() => Promise.reject(networkError));
      void transport.send([logTransportItem]);
      await expect(transport.flush()).rejects.toMatchObject({
        name: 'FlushError',
        code: 'delivery-failed',
        failures: [expect.objectContaining({ error: networkError })],
      });

      jest.useFakeTimers();
      fetch.mockImplementationOnce(() => Promise.resolve({ status: 429, headers: { get: () => '5' } }));
      await transport.send([logTransportItem]);
      await jest.advanceTimersByTimeAsync(0);

      void transport.send([logTransportItem]);
      await expect(transport.flush()).rejects.toMatchObject({
        name: 'FlushError',
        code: 'delivery-failed',
        failures: [expect.objectContaining({ reason: 'rate-limited' })],
      });
    });

    it('rejects with a timeout error without discarding queued requests', async () => {
      jest.useFakeTimers();
      let resolveFetch!: (value: { status: number }) => void;
      fetch.mockImplementationOnce(() => new Promise((resolve) => (resolveFetch = resolve)));

      const transport = new OtlpHttpTransport({
        logsURL: 'https://www.example.com/v1/logs',
      });
      transport.internalLogger = mockInternalLogger;

      void transport.send([logTransportItem]);
      const timedOut = transport.flush({ timeoutMs: 100 }).catch((error) => error);
      await jest.advanceTimersByTimeAsync(100);
      const error = await timedOut;

      expect(error).toBeInstanceOf(FlushError);
      expect(error).toMatchObject({ code: 'timeout', timeoutMs: 100 });

      const retryFlush = transport.flush({ timeoutMs: 5_000 });
      resolveFetch({ status: 200 });
      await expect(retryFlush).resolves.toBeUndefined();
    });
  });
});
