import { captureMetas, type Faro, type TransportBody, type TransportItem, TransportItemType } from '@grafana/faro-core';
import { createTestPromise } from '@grafana/faro-core/src/testUtils';

import { initializeFaro } from '../../initialize';
import { SessionInstrumentation } from '../../instrumentations/session/instrumentation';
import {
  PersistentSessionsManager,
  SESSION_EXPIRATION_TIME,
  SESSION_INACTIVITY_TIME,
  STORAGE_KEY,
  VolatileSessionsManager,
} from '../../instrumentations/session/sessionManager';

import { FetchTransport } from './transport';

type CapturedRequest = { method?: string; header: string | undefined; body: TransportBody };

describe('default Fetch transport session ownership', () => {
  const originalFetch = globalThis.fetch;
  let faro: Faro;
  let requests: CapturedRequest[];
  let invalidateNext: boolean;

  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-09-08T12:00:00Z'));
    window.localStorage.clear();
    window.sessionStorage.clear();
    requests = [];
    invalidateNext = false;
    globalThis.fetch = jest.fn(async (_url, init) => {
      requests.push({
        method: init!.method,
        header: (init!.headers as Record<string, string>)['x-faro-session-id'],
        body: JSON.parse(init!.body as string),
      });
      const invalid = invalidateNext;
      invalidateNext = false;
      return {
        status: 202,
        headers: { get: (name: string) => (name === 'X-Faro-Session-Status' && invalid ? 'invalid' : null) },
        text: async () => '',
      } as unknown as Response;
    });
  });

  afterEach(() => {
    faro?.pause();
    jest.restoreAllMocks();
    jest.clearAllTimers();
    jest.useRealTimers();
    globalThis.fetch = originalFetch;
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  async function start(persistent: boolean, enabled = true, batched = true) {
    faro = initializeFaro({
      url: 'https://collector.test/collect',
      app: { name: 'legacy-compat' },
      isolate: true,
      preventGlobalExposure: true,
      instrumentations: [new SessionInstrumentation()],
      batching: { enabled: batched },
      sessionTracking: { enabled, persistent, samplingRate: 1 },
    });
    expect(faro.transports.transports[0]).toBeInstanceOf(FetchTransport);
    await jest.advanceTimersByTimeAsync(2000);
    requests.length = 0;
  }

  function storage(persistent: boolean) {
    return persistent ? window.localStorage : window.sessionStorage;
  }

  function events() {
    return requests.flatMap(({ header, body }) =>
      (body.events ?? []).map((event) => ({
        name: event.name,
        payloadSession: body.meta.session?.id,
        headerSession: header,
      }))
    );
  }

  describe.each([0, 1])('batched beforeSend edits at sampling rate %i', (samplingRate) => {
    it.each([
      { edit: 'private', attribute: 'tab_id' },
      { edit: 'session_start', attribute: 'tab_id' },
      { edit: 'private', attribute: 'tab_id', replacement: 'masked' },
      { edit: 'private', attribute: 'plan' },
      { edit: 'session_start', attribute: 'plan' },
    ])('keeps each event under its final session metadata (%o)', async ({ edit, attribute, replacement }) => {
      const instrumentation = new SessionInstrumentation();
      const beforeSend = jest.fn((item: TransportItem) => {
        if (!('name' in item.payload) || item.payload.name !== edit) {
          return item;
        }
        const id = item.meta.session!.id;
        const session = replacement ? { id, attributes: { tab_id: replacement } } : { id };
        return { ...item, meta: { ...item.meta, session } };
      });
      faro = initializeFaro({
        url: 'https://collector.test/collect',
        app: { name: 'batched-edits' },
        isolate: true,
        preventGlobalExposure: true,
        instrumentations: [instrumentation],
        sessionTracking: {
          persistent: true,
          samplingRate,
          ...(attribute === 'tab_id' ? { trackTabId: true } : { session: { attributes: { plan: 'pro' } } }),
        },
        beforeSend,
      });
      const { id, attributes } = captureMetas(faro.metas).session!;
      const value = attributes?.[attribute];
      expect(id).toBeTruthy();
      expect(value).toEqual(attribute === 'tab_id' ? expect.any(String) : 'pro');
      const laterHook = jest.fn((item: TransportItem) => item);
      faro.transports.addBeforeSendHooks(laterHook);
      faro.api.pushEvent('private');
      await jest.advanceTimersByTimeAsync(250);
      faro.instrumentations.remove(instrumentation);

      expect(beforeSend).toHaveBeenCalledTimes(2);
      const names = samplingRate ? ['session_start', 'private'] : [];
      const sessions = names.map((name) => {
        const finalValue = name === edit ? replacement : value;
        return finalValue ? { id, attributes: { [attribute]: finalValue } } : { id };
      });
      expect(laterHook.mock.calls.map(([item]) => item.meta.session)).toEqual(sessions);
      expect(
        requests.map(({ method, header, body }) => ({
          method,
          header,
          session: body.meta.session,
          events: body.events?.map((event) => event.name),
        }))
      ).toEqual(names.map((name, index) => ({ method: 'POST', header: id, session: sessions[index], events: [name] })));
    });
  });

  it.each([false, true])(
    'isolates nested beforeSend edits even when the second event is filtered (%s)',
    async (drop) => {
      const email = 'shown@example.test';
      const snapshot = ({ meta }: TransportItem | TransportBody) => [
        meta.view?.name,
        meta.session?.overrides?.geoLocationTrackingEnabled,
        meta.user?.email,
      ];
      const seen: ReturnType<typeof snapshot>[] = [];
      const later: ReturnType<typeof snapshot>[] = [];
      faro = initializeFaro({
        app: { name: 'edits' },
        url: '/collect',
        isolate: true,
        preventGlobalExposure: true,
        trackGeolocation: true,
        sessionTracking: { persistent: true, samplingRate: 1 },
        instrumentations: [new SessionInstrumentation()],
        beforeSend(item) {
          if (!item.meta.user) {
            return item;
          }
          const isPublic = item.meta.view?.name === 'B';
          item.meta.session!.overrides!.geoLocationTrackingEnabled = isPublic;
          if (isPublic) {
            item.meta.user.email = email;
          } else {
            delete item.meta.user.email;
          }
          seen.push(snapshot(item));
          return drop && isPublic ? null : item;
        },
      });
      await jest.advanceTimersByTimeAsync(250);
      requests.length = 0;
      faro.transports.addBeforeSendHooks((item) => {
        later.push(snapshot(item));
        return item;
      });
      faro.api.setUser({ email });
      faro.api.setView({ name: 'A' });
      faro.api.pushEvent('private');
      faro.api.setView({ name: 'B' });
      faro.api.pushEvent('public');
      await jest.advanceTimersByTimeAsync(250);

      expect(seen).toEqual([
        ['A', false, undefined],
        ['B', true, email],
      ]);
      expect(later).toEqual(drop ? seen.slice(0, 1) : seen);
      expect(requests.map(({ body }) => snapshot(body))).toEqual(later);
      expect(requests[0]!.body.meta.user).not.toHaveProperty('email');
    }
  );

  it('keeps a later redaction when beforeSend supplies the same user for a filtered event', async () => {
    const email = 'shown@example.test';
    const user = { email };
    faro = initializeFaro({
      app: { name: 'edits' },
      url: '/collect',
      isolate: true,
      preventGlobalExposure: true,
      sessionTracking: { persistent: true, samplingRate: 1 },
      instrumentations: [new SessionInstrumentation()],
      beforeSend: (item) => ({ ...item, meta: { ...item.meta, user } }),
    });
    await jest.advanceTimersByTimeAsync(250);
    requests.length = 0;
    faro.transports.addBeforeSendHooks((item) => {
      if (item.meta.view?.name === 'B') {
        item.meta.user!.email = email;
        return null;
      }
      delete item.meta.user!.email;
      return item;
    });
    faro.api.setView({ name: 'A' });
    faro.api.pushEvent('private');
    faro.api.setView({ name: 'B' });
    faro.api.pushEvent('public');
    await jest.advanceTimersByTimeAsync(250);

    expect(events().map(({ name }) => name)).toEqual(['private']);
    expect(requests[0]!.body.meta.user).not.toHaveProperty('email');
    expect(user.email).toBe(email);
  });

  it('isolates later measurement edits from the caller and the next measurement', async () => {
    await start(true);
    const values = { duration: 42 };
    faro.transports.addBeforeSendHooks((item) => {
      if ('values' in item.payload && item.payload.type === 'private') {
        item.payload.values['duration'] = 0;
      }
      return item;
    });
    faro.api.pushMeasurement({ type: 'private', values });
    faro.api.pushMeasurement({ type: 'public', values });
    await jest.advanceTimersByTimeAsync(250);

    expect(requests[0]!.body.measurements?.map((measurement) => measurement.values['duration'])).toEqual([0, 42]);
    expect(values.duration).toBe(42);
  });

  it('keeps the original event attributes for deduplication across flushes', async () => {
    await start(true);
    faro.transports.addBeforeSendHooks((item) => {
      if ('attributes' in item.payload) {
        delete item.payload.attributes?.['email'];
      }
      return item;
    });
    for (let i = 0; i < 2; i++) {
      faro.api.pushEvent('purchase', { sku: '123', email: 'shown@example.test' });
      await jest.advanceTimersByTimeAsync(250);
    }
    expect(requests.flatMap(({ body }) => body.events?.map((event) => event.attributes))).toEqual([{ sku: '123' }]);
  });

  it.each(['cycle', 'bigint', 'missing metadata'])(
    'discards only the affected item when a later hook produces %s',
    async (kind) => {
      await start(true);
      const error = jest.spyOn(faro.internalLogger, 'error').mockImplementation(() => {});
      const hook = jest.fn((item: TransportItem) => {
        if ('name' in item.payload && item.payload.name === 'bad') {
          if (kind === 'missing metadata') {
            Object.assign(item.meta, { toJSON: () => undefined });
          } else {
            Object.assign(item.meta, { invalid: kind === 'cycle' ? item.meta : BigInt(1) });
          }
        }
        return item;
      });
      faro.transports.addBeforeSendHooks(hook);
      for (const name of ['A', 'bad', 'B']) {
        faro.api.setView({ name });
        faro.api.pushEvent(name);
      }
      await jest.advanceTimersByTimeAsync(250);
      expect(events().map(({ name }) => name)).toEqual(['A', 'B']);
      faro.api.pushEvent('C');
      await jest.advanceTimersByTimeAsync(250);
      expect(events().map(({ name }) => name)).toEqual(['A', 'B', 'C']);
      expect(hook).toHaveBeenCalledTimes(4);
      expect(error).toHaveBeenCalledTimes(1);
    }
  );

  it.each([3, 30])(
    'delivers every adjacent group in order with a partially occupied %i-slot queue',
    async (bufferSize) => {
      const header = createTestPromise<string>();
      const token = jest.fn().mockReturnValueOnce(header.promise).mockReturnValue('ready');
      const transport = new FetchTransport({
        url: '/collect',
        bufferSize,
        concurrency: bufferSize,
        requestOptions: { headers: { token } },
      });
      faro = initializeFaro({
        app: { name: 'batch' },
        transports: [transport],
        instrumentations: [],
        isolate: true,
        preventGlobalExposure: true,
      });
      const held = createTestPromise<void>();
      const pending = transport.promiseBuffer.add(() => held.promise);
      const responses = createTestPromise<void>();
      const record = globalThis.fetch;
      globalThis.fetch = async (...args) => {
        const response = record(...args);
        await responses.promise;
        return response;
      };
      const expected = Array.from({ length: 50 }, (_, i) => [`event-${i}`, i % 2 ? 'B' : 'A'] as const);
      for (const [name, view] of expected) {
        faro.api.setView({ name: view });
        faro.api.pushEvent(name);
      }
      await jest.advanceTimersByTimeAsync(0);
      expect(token).toHaveBeenCalledTimes(bufferSize - 1);
      expect(requests).toHaveLength(0);
      header.resolve('first');
      await jest.advanceTimersByTimeAsync(0);
      expect(requests).toHaveLength(bufferSize - 1);
      held.resolve();
      await pending;
      await jest.advanceTimersByTimeAsync(0);
      expect(requests).toHaveLength(bufferSize);
      responses.resolve();
      await jest.advanceTimersByTimeAsync(0);
      expect(requests.map(({ body }) => [body.events![0]!.name, body.meta.view!.name])).toEqual(expected);
    }
  );

  describe.each([3, 30])('wrapped Fetch buffer with %i slots', (bufferSize) => {
    it.each(['in-place', 'async', 'async with direct work'])(
      'bounds pending forwards for %s wrappers',
      async (mode) => {
        const transport = new FetchTransport({
          url: '/collect',
          ...(bufferSize === 3 ? { bufferSize, concurrency: 1 } : {}),
        });
        const original = transport.promiseBuffer;
        const add = original.add;
        if (mode === 'in-place') {
          original.add = (producer) => add(() => producer());
        } else {
          transport.promiseBuffer = {
            add: async (producer) => {
              await Promise.resolve();
              return original.add(async () => producer());
            },
          };
        }
        const held = createTestPromise<void>();
        const direct = mode === 'async with direct work' ? transport.promiseBuffer.add(() => held.promise) : undefined;
        const forwarded = jest.spyOn(transport.promiseBuffer, 'add');
        faro = initializeFaro({
          app: { name: 'batch' },
          transports: [transport],
          instrumentations: [],
          isolate: true,
          preventGlobalExposure: true,
        });
        const error = jest.spyOn(faro.internalLogger, 'error').mockImplementation(() => {});
        const responses = createTestPromise<void>();
        const record = globalThis.fetch;
        globalThis.fetch = async (...args) => {
          await responses.promise;
          return record(...args);
        };
        const expected = Array.from({ length: 50 }, (_, i) => [`event-${i}`, i % 2 ? 'B' : 'A'] as const);
        for (const [name, view] of expected) {
          faro.api.setView({ name: view });
          faro.api.pushEvent(name);
        }
        await jest.advanceTimersByTimeAsync(0);
        expect(forwarded).toHaveBeenCalledTimes(bufferSize);
        held.resolve();
        await direct;
        responses.resolve();
        await jest.advanceTimersByTimeAsync(0);
        expect(forwarded).toHaveBeenCalledTimes(50);
        expect(requests.map(({ body }) => [body.events![0]!.name, body.meta.view!.name])).toEqual(expected);
        expect(error).not.toHaveBeenCalled();
      }
    );
  });

  it('uses the final session ID for each request header and keeps adjacent matches together', async () => {
    await start(true);
    const id = faro.api.getSession()!.id;
    faro.transports.addBeforeSendHooks((item) => {
      if ('name' in item.payload && item.payload.name.startsWith('private')) {
        item.meta.session = { id: 'masked' };
      }
      return item;
    });
    for (const name of ['first', 'private-1', 'private-2', 'last']) {
      faro.api.pushEvent(name);
    }
    await jest.advanceTimersByTimeAsync(250);

    expect(requests).toHaveLength(3);
    expect(events()).toEqual([
      { name: 'first', payloadSession: id, headerSession: id },
      { name: 'private-1', payloadSession: 'masked', headerSession: 'masked' },
      { name: 'private-2', payloadSession: 'masked', headerSession: 'masked' },
      { name: 'last', payloadSession: id, headerSession: id },
    ]);
  });

  it.each([true, false])(
    'ordinary delivery and collector invalidation still work, persistent=%s',
    async (persistent) => {
      await start(persistent);
      const previous = faro.api.getSession()?.id;
      faro.api.pushEvent('ordinary');
      await jest.advanceTimersByTimeAsync(250);
      expect(events()).toEqual([
        {
          name: 'ordinary',
          payloadSession: previous,
          headerSession: previous,
        },
      ]);
      requests.length = 0;
      invalidateNext = true;
      faro.api.pushEvent('collector-invalidates');
      await jest.advanceTimersByTimeAsync(500);
      expect(faro.api.getSession()?.id).not.toBe(previous);
      expect(JSON.parse(storage(persistent).getItem(STORAGE_KEY)!).sessionId).toBe(faro.api.getSession()?.id);
    }
  );

  it('delivery still works with session tracking disabled', async () => {
    await start(false, false);
    faro.api.pushEvent('no-session-tracking');
    await jest.advanceTimersByTimeAsync(250);
    expect(events()).toHaveLength(1);
    expect(events()[0]?.name).toBe('no-session-tracking');
    expect(requests[0]?.header).toBe(requests[0]?.body.meta.session?.id);
  });

  describe.each([true, false])('persistent=%s', (persistent) => {
    it.each(['lifetime', 'inactivity'])(
      'keeps the default transport header aligned when a batch crosses %s expiry',
      async (expiry) => {
        await start(persistent);
        const persisted = JSON.parse(storage(persistent).getItem(STORAGE_KEY)!);
        const oldId = faro.api.getSession()?.id;
        const deadline =
          expiry === 'lifetime'
            ? persisted.started + SESSION_EXPIRATION_TIME
            : persisted.lastActivity + SESSION_INACTIVITY_TIME;

        jest.setSystemTime(deadline - 100);
        if (expiry === 'lifetime') {
          // The user remained active; isolate the absolute lifetime boundary.
          persisted.lastActivity = Date.now();
          storage(persistent).setItem(STORAGE_KEY, JSON.stringify(persisted));
        }
        faro.api.pushEvent('before-expiry');
        expect(requests).toHaveLength(0);
        jest.setSystemTime(deadline + 1);
        faro.api.pushEvent('after-expiry');
        await jest.advanceTimersByTimeAsync(250);
        expect(faro.api.getSession()?.id).not.toBe(oldId);
        const observed = events().filter((event) => /^(before|after)-expiry$/.test(event.name));
        expect(observed).toHaveLength(2);
        for (const event of observed) {
          expect(event.headerSession).toBe(event.payloadSession);
        }
      }
    );
  });

  it.each([true, false])('public updateSession still refreshes activity, persistent=%s', async (persistent) => {
    await start(persistent);
    const before = JSON.parse(storage(persistent).getItem(STORAGE_KEY)!);
    const manager = persistent ? new PersistentSessionsManager() : new VolatileSessionsManager();
    jest.setSystemTime(Date.now() + 2000);
    manager.updateSession();
    const after = JSON.parse(storage(persistent).getItem(STORAGE_KEY)!);
    expect(after.sessionId).toBe(before.sessionId);
    expect(after.lastActivity).toBe(Date.now());
  });

  it.each([true, false])('direct transports.execute still reconciles expiry, persistent=%s', async (persistent) => {
    await start(persistent);
    const before = JSON.parse(storage(persistent).getItem(STORAGE_KEY)!);
    jest.setSystemTime(before.lastActivity + SESSION_INACTIVITY_TIME + 1);
    faro.transports.execute({
      type: TransportItemType.EVENT,
      meta: faro.metas.value,
      payload: { name: 'custom-extension-event', timestamp: new Date().toISOString() },
    });
    await jest.advanceTimersByTimeAsync(250);
    expect(faro.api.getSession()?.id).not.toBe(before.sessionId);
    expect(events().find((event) => event.name === 'custom-extension-event')?.payloadSession).toBe(
      faro.api.getSession()?.id
    );
  });

  it('preserves previously captured custom items and explicitly supplied sessions', async () => {
    await start(false);
    const captured = captureMetas(faro.metas);
    const previous = faro.api.getSession()?.id;
    const stored = JSON.parse(storage(false).getItem(STORAGE_KEY)!);
    jest.setSystemTime(stored.lastActivity + SESSION_INACTIVITY_TIME + 1);
    faro.api.pushEvent('establish-replacement');
    const replacement = faro.api.getSession()?.id;
    expect(replacement).not.toBe(previous);
    faro.transports.execute({
      type: TransportItemType.EVENT,
      meta: captured,
      payload: { name: 'already-captured', timestamp: new Date().toISOString() },
    });
    faro.transports.execute({
      type: TransportItemType.EVENT,
      meta: { session: { id: 'explicit-session', attributes: { isSampled: 'true' } } },
      payload: { name: 'explicit-owner', timestamp: new Date().toISOString() },
    });
    await jest.advanceTimersByTimeAsync(250);
    expect(events().find((event) => event.name === 'already-captured')).toMatchObject({
      payloadSession: previous,
      headerSession: previous,
    });
    expect(events().find((event) => event.name === 'explicit-owner')).toMatchObject({
      payloadSession: 'explicit-session',
      headerSession: 'explicit-session',
    });
    expect(faro.api.getSession()?.id).toBe(replacement);
  });

  it('preserves custom attributes and overrides when capture does not rotate the session', async () => {
    await start(false);
    const sessionId = faro.api.getSession()?.id;
    faro.transports.execute({
      type: TransportItemType.EVENT,
      meta: {
        session: {
          id: sessionId,
          attributes: { isSampled: 'true', origin: 'custom-extension' },
          overrides: { serviceName: 'custom-service' },
        },
      },
      payload: { name: 'custom-metadata', timestamp: new Date().toISOString() },
    });
    await jest.advanceTimersByTimeAsync(250);
    expect(requests[0]?.body.meta.session).toEqual({
      id: sessionId,
      attributes: { origin: 'custom-extension' },
      overrides: { serviceName: 'custom-service' },
    });
  });

  it('honors pause triggered by capture before immediate custom delivery', async () => {
    await start(false, true, false);
    faro.config.sessionTracking!.onSessionChange = () => faro.pause();
    const previous = JSON.parse(storage(false).getItem(STORAGE_KEY)!);
    jest.setSystemTime(previous.lastActivity + SESSION_INACTIVITY_TIME + 1);
    faro.transports.execute({
      type: TransportItemType.EVENT,
      meta: faro.metas.value,
      payload: { name: 'paused-during-capture', timestamp: new Date().toISOString() },
    });
    await jest.advanceTimersByTimeAsync(250);
    expect(faro.transports.isPaused()).toBe(true);
    expect(events().some((event) => event.name === 'paused-during-capture')).toBe(false);
    faro.unpause();
    await jest.advanceTimersByTimeAsync(250);
    expect(events().some((event) => event.name === 'paused-during-capture')).toBe(false);
  });
});
