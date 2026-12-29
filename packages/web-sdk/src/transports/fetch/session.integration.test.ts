import { captureMetas, type Faro, type TransportBody, TransportItemType } from '@grafana/faro-core';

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

type CapturedRequest = { header: string | undefined; body: TransportBody };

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

  async function start(persistent: boolean, enabled = true, batched = true, storageNamespace?: string) {
    faro = initializeFaro({
      url: 'https://collector.test/collect',
      app: { name: 'legacy-compat' },
      isolate: true,
      preventGlobalExposure: true,
      instrumentations: [new SessionInstrumentation()],
      batching: { enabled: batched },
      sessionTracking: { enabled, persistent, samplingRate: 1, storageNamespace },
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

  it.each([true, false])('rotates only the invalidated namespace, persistent=%s', async (persistent) => {
    await start(persistent, true, true, 'shop');
    const shop = faro;
    const previous = shop.api.getSession()?.id;
    try {
      await start(persistent);
      const other = faro.api.getSession()?.id;
      invalidateNext = true;
      shop.api.pushEvent('collector-invalidates');
      await jest.advanceTimersByTimeAsync(500);
      expect(shop.api.getSession()?.id).not.toBe(previous);
      expect(faro.api.getSession()?.id).toBe(other);
      expect(JSON.parse(storage(persistent).getItem(STORAGE_KEY)!).sessionId).toBe(other);
    } finally {
      shop.pause();
    }
  });

  it('ignores invalidation after the owning session instrumentation is removed', async () => {
    await start(true, true, true, 'shop');
    const previous = faro.api.getSession()?.id;
    invalidateNext = true;
    faro.api.pushEvent('queued-before-removal');
    faro.instrumentations.instrumentations.forEach((instrumentation) => instrumentation.destroy?.());
    await jest.advanceTimersByTimeAsync(500);
    expect(events()).toContainEqual(expect.objectContaining({ name: 'queued-before-removal' }));
    expect(faro.api.getSession()?.id).toBe(previous);
  });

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

  it.each([true, false])(
    'keeps the original storage binding after config changes, persistent=%s',
    async (persistent) => {
      await start(persistent, true, true, 'shop');
      const shop = faro;
      const previous = shop.api.getSession()?.id;
      try {
        await start(persistent, true, true, 'account');
        const accountId = faro.api.getSession()?.id;
        shop.config.sessionTracking!.storageNamespace = 'account';
        invalidateNext = true;
        shop.api.pushEvent('collector-invalidates');
        await jest.advanceTimersByTimeAsync(500);
        const rotated = shop.api.getSession()?.id;
        expect(rotated).not.toBe(previous);
        expect(JSON.parse(storage(persistent).getItem(`${STORAGE_KEY}.shop`)!).sessionId).toBe(rotated);
        expect(JSON.parse(storage(persistent).getItem(`${STORAGE_KEY}.account`)!).sessionId).toBe(accountId);
        expect(faro.api.getSession()?.id).toBe(accountId);
      } finally {
        shop.pause();
      }
    }
  );

  it('ignores isolated invalidation without a session owner', async () => {
    let sequence = 0;
    const shop = initializeFaro({
      url: 'https://collector.test/shop',
      app: { name: 'global-shop' },
      isolate: false,
      preventGlobalExposure: true,
      instrumentations: [new SessionInstrumentation()],
      sessionTracking: { persistent: true, storageNamespace: 'shop', generateSessionId: () => `shop-${++sequence}` },
    });
    try {
      for (const storageNamespace of [undefined, '']) {
        for (const missing of [false, true]) {
          window.sessionStorage.clear();
          const instrumentation = new SessionInstrumentation();
          faro = initializeFaro({
            url: 'https://collector.test/default',
            app: { name: 'default' },
            isolate: true,
            preventGlobalExposure: true,
            batching: { enabled: true },
            instrumentations: missing ? [] : [instrumentation],
            sessionTracking: { persistent: false, storageNamespace, generateSessionId: () => 'def-1' },
          });
          if (missing) {
            faro.api.setSession({ id: 'def-1' });
            window.sessionStorage.setItem(
              STORAGE_KEY,
              JSON.stringify({ sessionId: 'def-1', started: Date.now(), lastActivity: Date.now() })
            );
          }
          await jest.advanceTimersByTimeAsync(2000);
          invalidateNext = true;
          requests.length = 0;
          faro.api.pushEvent('isolated-invalid');
          if (!missing) {
            instrumentation.destroy();
          }
          await jest.advanceTimersByTimeAsync(500);
          expect(events()).toContainEqual(
            expect.objectContaining({ name: 'isolated-invalid', headerSession: 'def-1' })
          );
          expect(invalidateNext).toBe(false);
          expect({
            shopId: shop.api.getSession()?.id,
            shopStored: JSON.parse(window.localStorage.getItem(`${STORAGE_KEY}.shop`)!).sessionId,
            defId: faro.api.getSession()?.id,
            defStored: JSON.parse(window.sessionStorage.getItem(STORAGE_KEY)!).sessionId,
          }).toEqual({ shopId: 'shop-1', shopStored: 'shop-1', defId: 'def-1', defStored: 'def-1' });
          faro.pause();
        }
      }
    } finally {
      shop.pause();
      shop.instrumentations.instrumentations.forEach((item) => item.destroy?.());
    }
  });
});
