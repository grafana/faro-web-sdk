import {
  initializeFaro,
  LogEvent,
  LogLevel,
  TraceEvent,
  TransportItem,
  TransportItemType,
  VERSION,
} from '@grafana/faro-core';
import { createTestPromise, mockConfig, mockInternalLogger } from '@grafana/faro-core/src/testUtils';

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

const fetch = jest.fn((_url: RequestInfo | URL, _init?: RequestInit): Promise<{ status: number }> =>
  Promise.resolve({ status: 200, text: async () => '' })
);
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
    { logsURL: '/logs', tracesURL: undefined },
    { logsURL: '', tracesURL: '/traces' },
  ])('ignores immediate bursts without a destination before admission (%o)', async ({ logsURL, tracesURL }) => {
    jest.useFakeTimers();
    const transport = new OtlpHttpTransport({ logsURL, tracesURL, bufferSize: 3 });
    const faro = initializeFaro(mockConfig({ batching: { enabled: false }, transports: [transport] }));
    const error = jest.spyOn(faro.internalLogger, 'error').mockImplementation(() => {});
    const trace = () => faro.api.pushTraces({});
    const log = (i: number) => faro.api.pushEvent(`event-${i}`);
    for (let i = 0; i < 3; i++) {
      (logsURL ? trace : log)(i);
    }
    (logsURL ? log : trace)(3);
    await jest.advanceTimersByTimeAsync(0);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(logsURL || tracesURL, expect.objectContaining({ method: 'POST' }));
    expect(error).not.toHaveBeenCalled();
  });

  it.each([
    { blocked: logTransportItem, healthy: traceTransportItem, url: '/traces' },
    { blocked: traceTransportItem, healthy: logTransportItem, url: '/logs' },
  ])('leaves the last slot free for $url while the other signal backs off', async ({ blocked, healthy, url }) => {
    jest.useFakeTimers();
    const transport = new OtlpHttpTransport({ logsURL: '/logs', tracesURL: '/traces', bufferSize: 1 });
    transport.internalLogger = mockInternalLogger;
    fetch.mockImplementationOnce(async () => ({ status: 429, headers: { get: () => '60' }, text: async () => '' }));
    await transport.send([blocked]);
    fetch.mockClear();

    await Promise.all([transport.send([blocked]), transport.send([healthy])]);
    expect(fetch.mock.calls.map(([destination]) => destination)).toEqual([url]);

    await transport.send([logTransportItem, traceTransportItem]);
    expect(fetch.mock.calls.map(([destination]) => destination)).toEqual([url, url]);
  });

  it.each([false, true])('captures queued spans at dispatch with batching %s and no hooks', async (enabled) => {
    jest.useFakeTimers();
    const transport = new OtlpHttpTransport({ logsURL: '/logs', tracesURL: '/traces', bufferSize: 3, concurrency: 1 });
    const faro = initializeFaro(mockConfig({ batching: { enabled, itemLimit: 1 }, transports: [transport] }));
    const held = createTestPromise<Response>();
    fetch.mockImplementationOnce(() => held.promise);
    faro.api.pushLog(['seed']);
    const span = {
      name: 'purchase',
      traceId: 'ab'.repeat(16),
      spanId: 'cd'.repeat(8),
      kind: 1,
      startTimeUnixNano: '1780010201000000000',
      endTimeUnixNano: '1780010201001000000',
      attributes: [],
      droppedAttributesCount: 0,
      events: [],
      droppedEventsCount: 0,
      links: [],
      droppedLinksCount: 0,
      status: { code: 0 },
    };
    faro.api.pushTraces({ resourceSpans: [{ scopeSpans: [{ spans: [span] }] }] });
    expect(fetch).toHaveBeenCalledTimes(1);
    span.name = 'later';
    held.resolve({ status: 201, text: async () => '' } as Response);
    await jest.advanceTimersByTimeAsync(0);
    faro.pause();

    expect(fetch.mock.calls.map(([url]) => url)).toEqual(['/logs', '/traces']);
    const body = JSON.parse(fetch.mock.calls[1]![1]!.body as string);
    expect(body.resourceSpans[0].scopeSpans[0].spans[0].name).toBe('purchase');
  });

  it('still sends spans when logs enter backoff while a mixed group is queued', async () => {
    jest.useFakeTimers();
    const transport = new OtlpHttpTransport({ logsURL: '/logs', tracesURL: '/traces', bufferSize: 2, concurrency: 1 });
    transport.internalLogger = mockInternalLogger;
    fetch.mockImplementationOnce(async () => ({ status: 429, headers: { get: () => '60' }, text: async () => '' }));

    const first = transport.send([logTransportItem]);
    const queued = transport.send([logTransportItem, traceTransportItem]);
    await Promise.all([first, queued]);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(['/logs', '/traces']);
  });

  it('keeps a private log redacted when a later hook edits a shared replacement and drops the next item', async () => {
    jest.useFakeTimers();
    const transport = new OtlpHttpTransport({ logsURL: '/logs' });
    const faro = initializeFaro(mockConfig({ batching: { enabled: true, itemLimit: 2 }, transports: [transport] }));
    const user = { email: 'shown@example.test' };
    const attributes = { sku: '123' };
    faro.transports.addBeforeSendHooks(
      (item) => ({ ...item, meta: { ...item.meta, user }, payload: { ...item.payload, attributes } }),
      (item) => {
        if ('name' in item.payload && item.payload.name === 'private') {
          delete item.meta.user!.email;
          item.payload.attributes!['sku'] = 'masked';
          return item;
        }
        item.meta.user!.email = 'shown@example.test';
        return null;
      }
    );
    faro.api.pushEvent('private');
    faro.api.pushEvent('public');
    await jest.advanceTimersByTimeAsync(0);
    faro.pause();
    expect(fetch).toHaveBeenCalledTimes(1);
    const body: Logs = JSON.parse(fetch.mock.calls[0]![1]!.body as string);
    const records = body.resourceLogs[0]!.scopeLogs[0]!.logRecords;
    expect(records).toHaveLength(1);
    expect(records[0]!.body!.stringValue).toBe('private');
    expect(records[0]!.attributes).not.toContainEqual(expect.objectContaining({ key: 'user.email' }));
    expect(records[0]!.attributes).toContainEqual({
      key: 'event.attributes',
      value: { kvlistValue: { values: [{ key: 'sku', value: { stringValue: 'masked' } }] } },
    });
    expect(attributes.sku).toBe('123');
  });

  it.each([3, 30])('drains a split batch in order with a partially occupied %i-task buffer', async (bufferSize) => {
    jest.useFakeTimers();
    const transport = new OtlpHttpTransport({ logsURL: '/logs', bufferSize, concurrency: bufferSize });
    const faro = initializeFaro(mockConfig({ batching: { enabled: true }, transports: [transport] }));
    const held = createTestPromise<Response>();
    const response = { status: 201, text: async () => '' } as Response;
    fetch.mockImplementationOnce(() => held.promise);
    const pending = transport.send([logTransportItem]);
    const received: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (_, init) => {
      const body: Logs = JSON.parse(init!.body as string);
      for (const log of body.resourceLogs[0]!.scopeLogs[0]!.logRecords) {
        received.push(log.body!.stringValue);
      }
      return response;
    };
    try {
      const names = Array.from({ length: 50 }, (_, i) => `event-${i}`);
      names.forEach((name, i) => {
        faro.api.setView({ name: i % 2 ? 'B' : 'A' });
        faro.api.pushEvent(name);
      });
      expect(received).toHaveLength(bufferSize - 1);
      await jest.advanceTimersByTimeAsync(0);
      expect(received).toEqual(names);
    } finally {
      globalThis.fetch = originalFetch;
      held.resolve(response);
      await pending;
      faro.pause();
    }
  });

  it('keeps the log and trace of each group in one slot while headers resolve out of order', async () => {
    jest.useFakeTimers();
    const header = createTestPromise<string>();
    const token = jest.fn().mockReturnValueOnce(header.promise).mockReturnValue('ready');
    const transport = new OtlpHttpTransport({
      logsURL: '/logs',
      tracesURL: '/traces',
      bufferSize: 2,
      requestOptions: { headers: { token } },
    });
    const faro = initializeFaro(mockConfig({ batching: { enabled: true, itemLimit: 6 }, transports: [transport] }));
    const originalFetch = globalThis.fetch;
    const requests = jest.fn(
      async (_url: RequestInfo | URL, _init?: RequestInit) => ({ status: 201, text: async () => '' }) as Response
    );
    globalThis.fetch = requests;
    try {
      for (const name of ['A', 'B', 'C']) {
        const meta = { view: { name } };
        faro.transports.execute({ ...logTransportItem, meta, payload: { ...logTransportItem.payload, message: name } });
        faro.transports.execute({ ...traceTransportItem, meta });
      }
      await jest.advanceTimersByTimeAsync(0);
      expect(requests).not.toHaveBeenCalled();
      header.resolve('first');
      await jest.advanceTimersByTimeAsync(0);
      const logs = requests.mock.calls.filter(([url]) => url === '/logs');
      expect(
        logs.map(([, init]) => {
          const body: Logs = JSON.parse(init!.body as string);
          return body.resourceLogs[0]!.scopeLogs[0]!.logRecords[0]!.body!.stringValue;
        })
      ).toEqual(['A', 'B', 'C']);
      expect(requests.mock.calls.filter(([url]) => url === '/traces')).toHaveLength(3);
    } finally {
      globalThis.fetch = originalFetch;
      faro.pause();
    }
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
});
