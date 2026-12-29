import { expect, test } from './fixtures';

test.beforeEach(async ({ page }) => {
  await page.route('**/queued.html', (route) =>
    route.fulfill({
      contentType: 'text/html',
      headers: {
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
      },
      body: `<script src="/bundles/faro-web-sdk.iife.js"></script>
              <script src="/bundles/faro-transport-otlp-http.iife.js"></script>
              <script>
                window.Span = class {
                  #name = 'purchase';
                  get name() { return this.#name; }
                  set name(value) { this.#name = value; }
                  toJSON() { return { ...this, name: this.name }; }
                };
                window.PrivateError = class extends Error {
                  #code = 503;
                  toJSON() { return { message: this.message, code: this.#code }; }
                };
                window.SelfRef = class {
                  #cache = { label: 'initial' };
                  toJSON() {
                    this.#cache.owner = this;
                    return this.#cache;
                  }
                  mutate(label) { this.#cache.label = label; }
                  get cache() { return this.#cache; }
                };
              </script>`,
    })
  );
});

for (const trackTabId of [false, true]) {
  for (const otlpFirst of [false, true]) {
    test(`Fetch keeps the original measurement (trackTabId=${trackTabId}, otlpFirst=${otlpFirst})`, async ({
      page,
    }) => {
      await page.goto('/queued.html');
      const result = await page.evaluate(
        async ({ trackTabId, otlpFirst }) => {
          const { initializeFaro, SessionInstrumentation, FetchTransport } = window.GrafanaFaroWebSdk;
          const { OtlpHttpTransport } = window.GrafanaFaroTransportOtlpHttp;
          let release!: () => void;
          const held = new Promise<void>((resolve) => (release = resolve));
          let finish!: (duration: number) => void;
          const measurement = new Promise<number>((resolve) => (finish = resolve));
          let calls = 0;
          let posts = 0;
          window.fetch = async (url, init) => {
            if (url === '/fetch') {
              const body = JSON.parse(String(init!.body));
              if (body.events?.[0]?.name === 'seed') {
                posts++;
                await held;
              } else if (body.measurements) {
                posts++;
                finish(body.measurements[0].values.duration);
              }
            }
            return new Response('{}', { status: 201 });
          };
          const fetch = new FetchTransport({ url: '/fetch', bufferSize: 1, concurrency: 1 });
          const otlp = new OtlpHttpTransport({
            logsURL: '/logs',
            otlpTransform: {
              createMeasurementLogBody(item) {
                calls++;
                item.payload.values['duration'] = 999;
                return 'converted';
              },
            },
          });
          const sdk = initializeFaro({
            app: { name: 'queue' },
            transports: otlpFirst ? [otlp, fetch] : [fetch, otlp],
            instrumentations: trackTabId ? [new SessionInstrumentation()] : [],
            sessionTracking: { persistent: true, trackTabId },
            batching: { enabled: true, itemLimit: 1 },
          });
          await new Promise((resolve) => setTimeout(resolve, 0));
          sdk.api.pushEvent('seed');
          await new Promise((resolve) => setTimeout(resolve, 0));
          const values = { duration: 42 };
          sdk.api.pushMeasurement({ type: 'checkout', values });
          const started = posts;
          release();
          const duration = await measurement;
          sdk.pause();
          return { started, posts, calls, duration, caller: values.duration };
        },
        { trackTabId, otlpFirst }
      );
      expect(result).toEqual({ started: 1, posts: 2, calls: 1, duration: 42, caller: 42 });
    });
  }

  for (const hook of [false, true]) {
    test(`queued spans keep their flushed name (trackTabId=${trackTabId}, beforeSend=${hook})`, async ({ page }) => {
      for (const [bufferSize, occupied] of [
        [1, 1],
        [3, 3],
        [30, 30],
        [3, 1],
      ] as const) {
        await page.goto('/queued.html');
        const result = await page.evaluate(
          async ({ bufferSize, occupied, trackTabId, hook }) => {
            const { initializeFaro, SessionInstrumentation } = window.GrafanaFaroWebSdk;
            const { OtlpHttpTransport } = window.GrafanaFaroTransportOtlpHttp;
            let release!: () => void;
            const held = new Promise<void>((resolve) => (release = resolve));
            let finish!: (names: string[]) => void;
            const trace = new Promise<string[]>((resolve) => (finish = resolve));
            let posts = 0;
            let calls = 0;
            window.fetch = async (url, init) => {
              const body = String(init!.body);
              if (url === '/traces') {
                finish(
                  JSON.parse(body).resourceSpans[0].scopeSpans[0].spans.map((span: { name: string }) => span.name)
                );
              } else if (body.includes('seed-')) {
                posts++;
                await held;
              }
              return new Response('{}', { status: 201 });
            };
            const transport = new OtlpHttpTransport({
              logsURL: '/logs',
              tracesURL: '/traces',
              bufferSize,
              concurrency: 1,
            });
            const sdk = initializeFaro({
              app: { name: 'queue' },
              transports: [transport],
              instrumentations: trackTabId ? [new SessionInstrumentation()] : [],
              sessionTracking: { persistent: true, trackTabId },
              batching: { enabled: true, itemLimit: 1 },
              beforeSend: hook
                ? (item) => {
                    if (item.type === 'trace') {
                      calls++;
                    }
                    return item;
                  }
                : undefined,
            });
            // Let any session-start request finish before occupying the worker.
            await new Promise((resolve) => setTimeout(resolve, 0));
            for (let i = 0; i < occupied; i++) {
              sdk.api.pushEvent('seed-' + i);
            }
            const fields = {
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
            const span = { ...fields, name: 'purchase' };
            const instance = Object.assign(new window.Span(), fields, { spanId: 'ef'.repeat(8) });
            let plainName = 'purchase-plain';
            let nullName = 'purchase-null';
            let dateName = 'purchase-date';
            const plainToJson = {
              ...fields,
              spanId: '11'.repeat(8),
              toJSON: () => ({ ...fields, spanId: '11'.repeat(8), name: plainName }),
            };
            const nullToJson = Object.assign(Object.create(null), {
              ...fields,
              spanId: '22'.repeat(8),
              toJSON: () => ({ ...fields, spanId: '22'.repeat(8), name: nullName }),
            });
            const dateWithOwnToJson = new Date(1000);
            dateWithOwnToJson.toJSON = () => dateName;
            const dateToJson = { ...fields, spanId: '33'.repeat(8), name: dateWithOwnToJson };
            sdk.api.pushTraces({
              resourceSpans: [{ scopeSpans: [{ spans: [span, instance, plainToJson, nullToJson, dateToJson] }] }],
            });
            const started = posts;
            span.name = 'later';
            instance.name = 'later';
            plainName = 'later-plain';
            nullName = 'later-null';
            dateName = 'later-date';
            release();
            const names = await trace;
            sdk.pause();
            return { started, posts, names, calls };
          },
          { bufferSize, occupied, trackTabId, hook }
        );
        expect(result).toEqual({
          started: 1,
          posts: occupied,
          names: ['purchase', 'purchase', 'purchase-plain', 'purchase-null', 'purchase-date'],
          calls: hook ? 1 : 0,
        });
      }
    });
  }
}

test('preserves private Error toJSON, built-in internal slots, and self-cycle copies', async ({ page }) => {
  await page.goto('/queued.html');
  const result = await page.evaluate(async () => {
    const { initializeFaro, FetchTransport } = window.GrafanaFaroWebSdk;
    const errors: string[] = [];
    let posts = 0;
    let resolveLog!: (err: unknown) => void;
    const logDone = new Promise<unknown>((resolve) => (resolveLog = resolve));
    window.fetch = async (_url, init) => {
      const parsed = JSON.parse(String(init!.body));
      if (parsed.logs?.[0]) {
        posts++;
        resolveLog(parsed.logs[0].context?.err);
      }
      return new Response('{}', { status: 201 });
    };
    const selfObj = new window.SelfRef();
    const map = new Map([['k', 1]]);
    const set = new Set([1]);
    const regex = /abc/gi;
    regex.lastIndex = 2;
    const domException = new DOMException('aborted', 'AbortError');
    const url = new URL('https://example.com/a');
    const hasSab = typeof SharedArrayBuffer === 'function';
    const sab = hasSab ? new SharedArrayBuffer(4) : undefined;
    const u8Sab = sab ? new Uint8Array(sab) : undefined;
    u8Sab?.set([1, 2, 3, 4]);

    let copiedSelfRef: { label: string; owner: { label: string } } | undefined;
    let hookCheck: Record<string, unknown> | undefined;
    let doubleCalls = 0;
    const sdk = initializeFaro({
      app: { name: 'copier' },
      instrumentations: [],
      transports: [new FetchTransport({ url: '/fetch' })],
      batching: { enabled: true, itemLimit: 1 },
      unpatchedConsole: {
        ...console,
        error: (...args: unknown[]) => errors.push(args.map(String).join(' ')),
      },
      beforeSend: (item) => {
        if (item.type !== 'log') {
          return item;
        }
        const ctx = (item.payload as { context?: Record<string, unknown> }).context;
        if (!ctx) {
          return item;
        }
        if ((item.payload as { message?: string }).message === 'prim-meta') {
          return { ...item, meta: 'bad-meta' as never };
        }
        const copiedMap = ctx['map'] as Map<string, number>;
        const copiedSet = ctx['set'] as Set<number>;
        const copiedRegex = ctx['regex'] as RegExp;
        const copiedDomEx = ctx['domException'] as DOMException;
        const copiedUrl = ctx['url'] as URL;
        const copiedSelf = ctx['self'] as { label: string; owner: { label: string } };
        copiedSelfRef = copiedSelf;
        const copiedU8 = ctx['u8Sab'] as Uint8Array | undefined;
        hookCheck = {
          mapOk: copiedMap instanceof Map && copiedMap.size === 1 && copiedMap.get('k') === 1,
          setOk: copiedSet instanceof Set && copiedSet.size === 1 && copiedSet.has(1),
          regexOk:
            copiedRegex instanceof RegExp &&
            copiedRegex.source === 'abc' &&
            copiedRegex.flags === 'gi' &&
            copiedRegex.lastIndex === 2 &&
            copiedRegex.test('zzabc'),
          domExOk:
            copiedDomEx instanceof DOMException &&
            copiedDomEx.name === 'AbortError' &&
            copiedDomEx.message === 'aborted' &&
            copiedDomEx.code === 20,
          urlOk: copiedUrl instanceof URL && copiedUrl.href === 'https://example.com/a',
          sabOk: hasSab
            ? copiedU8 instanceof Uint8Array &&
              copiedU8.byteLength === 4 &&
              copiedU8.buffer instanceof SharedArrayBuffer &&
              Array.from(copiedU8).join(',') === '1,2,3,4'
            : true,
          selfOwnerIsCopy: copiedSelf.owner === copiedSelf && copiedSelf.owner !== selfObj.cache,
          selfLabelBefore: copiedSelf.label,
          metaDoubleEmpty: Object.keys(item.meta).length === 0 && JSON.stringify(item.meta) === '{}',
        };
        // Drop the intentional cycle after verifying it so FetchTransport can JSON-serialize the rest.
        delete ctx['self'];
        return item;
      },
    });
    sdk.transports.execute({
      type: 'log' as never,
      payload: {
        message: 'builtins',
        level: 'info' as never,
        timestamp: '2026-01-01T00:00:00Z',
        context: {
          err: new window.PrivateError('down'),
          map,
          set,
          regex,
          domException,
          url,
          self: selfObj,
          ...(u8Sab ? { u8Sab } : {}),
        } as never,
      },
      meta: {
        toJSON() {
          return {
            toJSON() {
              doubleCalls++;
              return { app: { name: 'double' } };
            },
          };
        },
      } as never,
    });
    selfObj.mutate('mutated');
    if (u8Sab) {
      u8Sab[0] = 99;
    }
    const deliveredErr = await logDone;
    const selfLabelAfter = copiedSelfRef?.label;
    sdk.transports.execute({
      type: 'log' as never,
      payload: {
        message: 'prim-meta',
        level: 'info' as never,
        timestamp: '2026-01-01T00:00:01Z',
        context: {} as never,
      },
      meta: {},
    });
    sdk.pause();
    return { posts, deliveredErr, hookCheck, selfLabelAfter, doubleCalls, errors };
  });
  expect(result.errors).toHaveLength(1);
  expect(result.errors[0]).toContain('Skipping item with invalid metadata');
  expect(result.posts).toBe(1);
  expect(result.doubleCalls).toBe(0);
  expect(result.selfLabelAfter).toBe('initial');
  expect(result.deliveredErr).toEqual({ message: 'down', code: 503 });
  expect(result.hookCheck).toEqual({
    mapOk: true,
    setOk: true,
    regexOk: true,
    domExOk: true,
    urlOk: true,
    sabOk: true,
    selfOwnerIsCopy: true,
    selfLabelBefore: 'initial',
    metaDoubleEmpty: true,
  });
});

test('Snapshots preserve cross-realm built-ins, key-specific metadata, buffer bytes, and isolate functions', async ({
  page,
}) => {
  await page.goto('/queued.html');
  const result = await page.evaluate(() => {
    const { initializeFaro } = window.GrafanaFaroWebSdk;
    const iframe = document.createElement('iframe');
    document.body.appendChild(iframe);
    const w = iframe.contentWindow as unknown as Window & typeof globalThis;

    const sent: Array<Record<string, unknown>> = [];
    const metas: Array<Record<string, unknown>> = [];
    const mkSink = (name: string) => ({
      name,
      version: '1',
      isBatched: () => true,
      getIgnoreUrls: () => [],
      send(
        items: Array<{ payload: { resourceSpans: Array<Record<string, unknown>> }; meta: Record<string, unknown> }>
      ) {
        sent.push(items[0]!.payload.resourceSpans[0]!);
        metas.push(items[0]!.meta);
      },
    });
    const sdk = initializeFaro({
      app: { name: 'probe' },
      isolate: true,
      preventGlobalExposure: true,
      instrumentations: [],
      metas: [],
      batching: { enabled: false },
      sessionTracking: { enabled: false },
      beforeSend: (item) => item,
      transports: [mkSink('sink0'), mkSink('sink1')] as never,
    });

    const shared = {
      id: 'default',
      toJSON(key: string) {
        return { id: `${key}-id` };
      },
    };
    const buf = new w.ArrayBuffer(4) as ArrayBuffer & { toJSON?: () => unknown };
    buf.toJSON = () => ({ val: 1 });
    const view = new w.Uint8Array(buf);
    view[0] = 42;
    const fn = Object.assign(() => 'ok', { tag: { v: 1 } });

    const input = {
      buf,
      view,
      fn,
      d: new w.DataView(new w.ArrayBuffer(8), 2, 3),
      u16: new w.Uint16Array([3, 4]),
      u: new w.URL('https://example.com'),
      e: new w.DOMException('oops', 'AbortError'),
      m: new w.Map([[1, 2]]),
      r: new w.RegExp('a', 'g'),
      date: new w.Date(42),
      err: new w.Error('oops'),
      s: new w.Set([1]),
    };

    sdk.transports.execute({
      type: 'trace' as never,
      meta: { user: shared, session: shared } as never,
      payload: { resourceSpans: [input] } as never,
    });
    const out = sent[0]!;
    const outReversed = (() => {
      const reversed: Array<Record<string, unknown>> = [];
      const sdk2 = initializeFaro({
        app: { name: 'probe2' },
        isolate: true,
        preventGlobalExposure: true,
        instrumentations: [],
        metas: [],
        batching: { enabled: false },
        sessionTracking: { enabled: false },
        beforeSend: (item) => item,
        transports: [
          {
            name: 'rev',
            version: '1',
            isBatched: () => true,
            getIgnoreUrls: () => [],
            send(items: Array<{ payload: { resourceSpans: Array<Record<string, unknown>> } }>) {
              reversed.push(items[0]!.payload.resourceSpans[0]!);
            },
          },
        ] as never,
      });
      sdk2.transports.execute({
        type: 'trace' as never,
        meta: {},
        payload: { resourceSpans: [{ view, buf }] } as never,
      });
      return reversed[0]!;
    })();

    return {
      metas,
      bufFirst: { buf: out['buf'], viewBytes: Array.from(out['view'] as Uint8Array) },
      viewFirst: { buf: outReversed['buf'], viewBytes: Array.from(outReversed['view'] as Uint8Array) },
      fnValues: [sent[0]!['fn'], sent[1]!['fn'], fn.tag.v],
      dv: [(out['d'] as DataView).byteOffset, (out['d'] as DataView).byteLength],
      u16: [(out['u16'] as Uint16Array)[1], (out['u16'] as Uint16Array).byteLength],
      url: (out['u'] as URL).href,
      domEx: [(out['e'] as DOMException).name, (out['e'] as DOMException).message],
      map: (out['m'] as Map<number, number>).get(1),
      regex: (out['r'] as RegExp).test('a'),
      date: (out['date'] as Date).getTime(),
      err: (out['err'] as Error).message,
      set: (out['s'] as Set<number>).has(1),
    };
  });

  expect(result).toEqual({
    metas: [
      { user: { id: 'user-id' }, session: { id: 'session-id' } },
      { user: { id: 'user-id' }, session: { id: 'session-id' } },
    ],
    bufFirst: { buf: { val: 1 }, viewBytes: [42, 0, 0, 0] },
    viewFirst: { buf: { val: 1 }, viewBytes: [42, 0, 0, 0] },
    fnValues: [undefined, undefined, 1],
    dv: [2, 3],
    u16: [4, 4],
    url: 'https://example.com/',
    domEx: ['AbortError', 'oops'],
    map: 2,
    regex: true,
    date: 42,
    err: 'oops',
    set: true,
  });
});

declare global {
  interface Window {
    Span: new () => { name: string };
    PrivateError: new (message: string) => Error;
    SelfRef: new () => { mutate: (label: string) => void; cache: object };
    GrafanaFaroWebSdk: typeof import('@grafana/faro-web-sdk');
    GrafanaFaroTransportOtlpHttp: typeof import('@grafana/faro-transport-otlp-http');
  }
}
