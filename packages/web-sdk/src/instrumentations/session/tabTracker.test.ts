import {
  BaseInstrumentation,
  captureMetas,
  type Config,
  defaultBatchingConfig,
  type Faro,
  initializeFaro,
  type TransportItem,
  TransportItemType,
} from '@grafana/faro-core';
import { getInternalMetas } from '@grafana/faro-core/internal';
import { mockConfig, MockTransport } from '@grafana/faro-core/src/testUtils';

import { SessionInstrumentation } from './instrumentation';
import { STORAGE_KEY } from './sessionManager';

class FailingExtension extends BaseInstrumentation {
  readonly name = 'extension';
  readonly version = '1';
  initialize() {
    this.api.pushEvent('before-failure');
    throw new Error('extension init failed');
  }
}

describe('tab attribution', () => {
  let faro: Faro;
  let transport: MockTransport;
  let instrumentation: SessionInstrumentation;
  const originalNavigation = Object.getOwnPropertyDescriptor(window, 'navigation');

  function setNavigation(fromId?: string) {
    Object.defineProperty(window, 'navigation', {
      configurable: true,
      value: { currentEntry: { id: 'outgoing' }, activation: { from: fromId ? { id: fromId } : null } },
    });
  }

  function start(options: Config['sessionTracking'] = {}, overrides: Partial<Config> = {}) {
    instrumentation = new SessionInstrumentation();
    transport = new MockTransport();
    faro = initializeFaro(
      mockConfig({
        ...overrides,
        isolate: true,
        instrumentations: [instrumentation, ...(overrides.instrumentations ?? [])],
        transports: [transport],
        sessionTracking: { enabled: true, persistent: true, trackTabId: true, ...options },
      })
    );
  }

  function tabId() {
    return captureMetas(faro.metas).session?.attributes?.['tab_id'];
  }

  function watchTabListeners() {
    const added = jest.spyOn(window, 'addEventListener');
    const removed = jest.spyOn(window, 'removeEventListener');
    return (event: string) =>
      added.mock.calls.filter(
        ([type, listener, capture]) =>
          type === event &&
          capture === true &&
          !removed.mock.calls.some(([name, fn, options]) => name === type && fn === listener && options === capture)
      );
  }

  afterEach(() => {
    instrumentation.destroy();
    if (originalNavigation) {
      Object.defineProperty(window, 'navigation', originalNavigation);
    } else {
      Reflect.deleteProperty(window, 'navigation');
    }
    jest.restoreAllMocks();
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  it.each(['throwing sampler', 'malformed session', 'later instrumentation failure'])(
    'cleans up after a %s and an isolated retry',
    (failure) => {
      setNavigation();
      const active = watchTabListeners();

      if (failure === 'later instrumentation failure') {
        expect(() => start({}, { instrumentations: [new FailingExtension()] })).toThrow('extension init failed');
        expect(transport.items[0]?.meta.session?.attributes?.['tab_id']).toBeTruthy();
      } else if (failure === 'malformed session') {
        window.localStorage.setItem(STORAGE_KEY, '{');
        expect(() => start()).toThrow(SyntaxError);
        window.localStorage.removeItem(STORAGE_KEY);
      } else {
        expect(() =>
          start({
            sampler: () => {
              throw new Error('sampling failed');
            },
          })
        ).toThrow('sampling failed');
      }
      expect(active('pagehide')).toHaveLength(0);
      expect(active('pageshow')).toHaveLength(0);
      expect(getInternalMetas(instrumentation.metas).captureSession).toBeUndefined();

      start();
      expect(active('pagehide')).toHaveLength(1);
      expect(active('pageshow')).toHaveLength(1);
      expect(transport.items[0]?.meta.session?.attributes?.['tab_id']).toBeTruthy();
      faro.instrumentations.remove(instrumentation);
      expect(active('pagehide')).toHaveLength(0);
      expect(active('pageshow')).toHaveLength(0);
      window.dispatchEvent(new Event('pagehide'));
      expect(window.sessionStorage.length).toBe(0);
    }
  );

  describe.each([false, true])('batched startup with trackTabId=%s', (trackTabId) => {
    function failStartup(samplingRate: number) {
      jest.useFakeTimers();
      const options = { trackTabId, samplingRate };
      expect(() =>
        start(options, { batching: defaultBatchingConfig, instrumentations: [new FailingExtension()] })
      ).toThrow('extension init failed');
      jest.advanceTimersByTime(1000);
      expect(transport.items).toEqual([]);
      expect(getInternalMetas(instrumentation.metas).captureSession).toBeUndefined();
      return options;
    }

    afterEach(() => {
      jest.useRealTimers();
    });

    it.each([0, 1])('discards the failed batch and samples an isolated retry at rate %s', (samplingRate) => {
      const options = failStartup(samplingRate);

      // A retained reference to the failed instance must not be able to flush the old batch.
      instrumentation.transports.unpause();
      jest.advanceTimersByTime(1000);
      expect(transport.items).toEqual([]);

      start(options, { batching: defaultBatchingConfig });
      faro.api.pushEvent('after-retry');
      jest.advanceTimersByTime(1000);
      faro.pause();
      expect(transport.items).toHaveLength(samplingRate === 0 ? 0 : 2);
      for (const item of transport.items) {
        expect(item.meta.session?.attributes ?? {}).not.toHaveProperty('isSampled');
      }
    });

    it.each([0, 1])('samples an isolated retry removed before the first flush at rate %s', (samplingRate) => {
      setNavigation();
      const active = watchTabListeners();
      const options = failStartup(samplingRate);

      start(options, { batching: defaultBatchingConfig });
      const send = jest.spyOn(transport, 'send');
      expect(transport.items).toEqual([]);
      expect(active('pagehide')).toHaveLength(trackTabId ? 1 : 0);
      expect(active('pageshow')).toHaveLength(trackTabId ? 1 : 0);
      faro.instrumentations.remove(instrumentation);
      expect(active('pagehide')).toHaveLength(0);
      expect(active('pageshow')).toHaveLength(0);
      expect(getInternalMetas(faro.metas).captureSession).toBeUndefined();
      window.dispatchEvent(new Event('pagehide'));
      expect(window.sessionStorage.length).toBe(0);

      jest.advanceTimersByTime(1000);
      faro.pause();
      expect(send).toHaveBeenCalledTimes(samplingRate);
      expect(transport.items).toHaveLength(samplingRate);
      for (const item of transport.items) {
        expect(item.payload).toMatchObject({ name: 'session_resume' });
        expect(item.meta.session?.attributes ?? {}).not.toHaveProperty('isSampled');
        expect(item.meta.session?.attributes?.['tab_id']).toEqual(trackTabId ? expect.any(String) : undefined);
      }
    });

    describe.each([0, 1])('session attribute allowlist at rate %s', (samplingRate) => {
      it.each([0, 1000])('uses the captured decision when removed after %i ms', (delay) => {
        const options = failStartup(samplingRate);
        const seen: Array<string | undefined> = [];
        start(options, {
          batching: defaultBatchingConfig,
          beforeSend(item) {
            const { id, attributes } = item.meta.session!;
            seen.push(attributes?.['isSampled']);
            const tab = attributes?.['tab_id'];
            const session = tab ? { id, attributes: { tab_id: tab } } : { id };
            return { ...item, meta: { ...item.meta, session } };
          },
        });
        const id = faro.api.getSession()?.id;
        const tab = tabId();
        const laterHook = jest.fn((item: TransportItem) => item);
        faro.transports.addBeforeSendHooks(laterHook);
        jest.advanceTimersByTime(delay);
        faro.instrumentations.remove(instrumentation);
        jest.advanceTimersByTime(1000);
        faro.pause();

        expect(seen).toEqual([String(samplingRate === 1)]);
        expect(laterHook).toHaveBeenCalledTimes(samplingRate);
        expect(transport.items).toHaveLength(samplingRate);
        if (samplingRate) {
          expect(transport.items[0]?.payload).toMatchObject({ name: 'session_resume' });
          expect(transport.items[0]?.meta.session).toEqual(trackTabId ? { id, attributes: { tab_id: tab } } : { id });
        }
      });
    });

    it('keeps decisions across in-place edits, null results and a session change before flush', () => {
      jest.useFakeTimers();
      const sampler = jest.fn().mockReturnValueOnce(0).mockReturnValue(1);
      start(
        { trackTabId, sampler },
        {
          batching: defaultBatchingConfig,
          beforeSend(item) {
            delete item.meta.session?.attributes?.['isSampled'];
            delete item.meta.session?.attributes?.['tab_id'];
            return 'name' in item.payload && item.payload.name === 'filtered' ? null : item;
          },
        }
      );
      faro.api.pushEvent('dropped');
      faro.api.setSession({ id: 'kept' });
      faro.api.pushEvent('filtered');
      faro.api.pushEvent('accepted');
      faro.instrumentations.remove(instrumentation);
      jest.advanceTimersByTime(250);
      faro.pause();

      expect(transport.items.map(({ payload }) => 'name' in payload && payload.name)).toEqual([
        'session_extend',
        'accepted',
      ]);
      for (const { meta } of transport.items) {
        expect(meta.session?.id).toBe('kept');
        expect(meta.session?.attributes ?? {}).not.toHaveProperty('tab_id');
        expect(meta.session?.attributes ?? {}).not.toHaveProperty('isSampled');
      }
      expect(faro.api.getSession()?.attributes?.['isSampled']).toBe('true');
    });
  });

  it.each([0, 1])(
    'preserves hook order and unrelated batches after removal while paused at rate %s',
    (samplingRate) => {
      jest.useFakeTimers();
      try {
        start({ samplingRate }, { batching: defaultBatchingConfig });
        const laterHook = jest.fn((item: TransportItem) => item);
        faro.transports.addBeforeSendHooks(laterHook);
        faro.api.pushEvent('queued');
        faro.pause();
        faro.instrumentations.remove(instrumentation);
        expect(getInternalMetas(faro.metas).sessionSamplingHook?.recordActivity).toBeUndefined();
        jest.advanceTimersByTime(1000);
        expect(transport.items).toEqual([]);

        faro.unpause();
        jest.advanceTimersByTime(250);
        expect(transport.items).toHaveLength(samplingRate ? 2 : 0);
        expect(laterHook).toHaveBeenCalledTimes(samplingRate ? 2 : 0);
        for (const [item] of laterHook.mock.calls) {
          expect(item.meta.session?.attributes).toEqual({ tab_id: expect.any(String) });
        }

        faro.api.pushEvent('after-removal');
        faro.transports.execute({
          type: TransportItemType.EVENT,
          payload: { name: 'unrelated', timestamp: new Date().toISOString() },
          meta: {},
        });
        jest.advanceTimersByTime(250);
        expect(transport.items).toHaveLength(samplingRate ? 4 : 1);
        expect(transport.items.at(-1)?.payload).toMatchObject({ name: 'unrelated' });
        expect(laterHook).toHaveBeenCalledTimes(transport.items.length);
        for (const item of transport.items) {
          expect(item.meta.session?.attributes ?? {}).not.toHaveProperty('isSampled');
        }

        faro.instrumentations.add(instrumentation);
        expect(faro.transports.getBeforeSendHooks()).toHaveLength(2);
        jest.advanceTimersByTime(250);
        expect(transport.items).toHaveLength(samplingRate ? 5 : 1);
      } finally {
        faro.pause();
        jest.useRealTimers();
      }
    }
  );

  it('attributes fresh extension items in the same session while preserving their own metadata', () => {
    start();
    const id = tabId();
    const meta = faro.metas.value;
    const payload = { name: 'legacy', timestamp: new Date().toISOString() };
    const type = TransportItemType.EVENT;
    faro.transports.execute({ type, meta, payload });
    expect(transport.items.at(-1)?.meta.session?.attributes).toEqual({ tab_id: id });
    expect(meta.session?.attributes).not.toHaveProperty('tab_id');

    const session = {
      id: meta.session?.id,
      attributes: { isSampled: 'true', origin: 'extension' },
      overrides: { serviceName: 'custom' },
    };
    faro.transports.execute({ type, meta: { session }, payload });
    expect(transport.items.at(-1)?.meta.session).toEqual({
      ...session,
      attributes: { origin: 'extension', tab_id: id },
    });
    const custom = { ...session, attributes: { ...session.attributes, tab_id: 'supplied' } };
    faro.transports.execute({ type, meta: { session: custom }, payload });
    expect(transport.items.at(-1)?.meta.session?.attributes?.['tab_id']).toBe('supplied');

    faro.transports.execute({ type, meta: { session: { ...session, id: 'different' } }, payload });
    expect(transport.items.at(-1)?.meta.session).toEqual({
      ...session,
      id: 'different',
      attributes: { origin: 'extension' },
    });
    const captured = captureMetas(faro.metas);
    delete captured.session?.attributes?.['tab_id'];
    faro.transports.execute({ type, meta: captured, payload });
    expect(transport.items.at(-1)?.meta.session?.attributes).toBeUndefined();
    expect(transport.items).toHaveLength(6);
  });

  it.each([{ trackTabId: undefined }, { persistent: false }, { enabled: false }])(
    'does not add a tab ID with %o',
    (options) => {
      start(options);
      faro.api.pushEvent('checkout');
      expect(tabId()).toBeUndefined();
      expect(transport.items.every((item) => item.meta.session?.attributes?.['tab_id'] === undefined)).toBe(true);
    }
  );

  it('keeps the ID on captured signals and out of the live and persisted session', () => {
    start({ session: { attributes: { plan: 'pro' } } });
    const id = tabId();
    expect(id).toBeTruthy();
    faro.api.pushEvent('checkout');
    faro.api.pushLog(['sample']);
    expect(transport.items).toHaveLength(3);
    for (const item of transport.items) {
      expect(item.meta.session?.attributes).toEqual({ plan: 'pro', tab_id: id });
    }
    expect(faro.api.getSession()?.attributes).not.toHaveProperty('tab_id');
    expect(window.localStorage.getItem(STORAGE_KEY)).not.toContain('tab_id');
    expect(window.sessionStorage.length).toBe(0);
  });

  it('keeps already captured events with their original tab ID on session replacement', () => {
    start();
    const previous = captureMetas(faro.metas);
    const id = tabId();
    faro.api.setSession({ id: 'replacement' });
    expect(tabId()).toBeTruthy();
    expect(tabId()).not.toBe(id);
    expect(previous.session?.attributes?.['tab_id']).toBe(id);
  });

  it.each([undefined, 'unrelated'])('discards a pending handoff when the previous entry is %s', (fromId) => {
    setNavigation();
    start();
    const id = tabId();
    window.dispatchEvent(new Event('pagehide'));
    expect(window.sessionStorage.length).toBe(1);
    faro.instrumentations.remove(instrumentation);
    setNavigation(fromId);
    start();
    expect(window.sessionStorage.length).toBe(0);
    expect(tabId()).not.toBe(id);
  });

  it.each(['invalid JSON', '{"sessionId":"unrelated","tabId":"abcdefghij","entryId":"outgoing"}'])(
    'discards an unusable handoff (%s)',
    (raw) => {
      setNavigation('outgoing');
      start();
      window.dispatchEvent(new Event('pagehide'));
      const key = window.sessionStorage.key(0)!;
      faro.instrumentations.remove(instrumentation);
      window.sessionStorage.setItem(key, raw);
      start();
      expect(window.sessionStorage.getItem(key)).toBeNull();
      expect(tabId()).toBeTruthy();
      expect(tabId()).not.toBe('abcdefghij');
    }
  );

  it('respects an application-provided tab ID', () => {
    start({ session: { attributes: { tab_id: 'custom' } } });
    expect(tabId()).toBe('custom');
  });

  it('allows beforeSend to redact the tab ID without affecting later captures', () => {
    start(
      {},
      {
        beforeSend(item) {
          delete item.meta.session?.attributes?.['tab_id'];
          return item;
        },
      }
    );
    expect(transport.items[0]!.meta.session?.attributes).toBeUndefined();
    expect(tabId()).toBeTruthy();
  });

  it('consumes the handoff on a back-forward cache restore and stops tracking on removal', () => {
    setNavigation('outgoing');
    start();
    const id = tabId();
    window.dispatchEvent(new Event('pagehide'));
    expect(window.sessionStorage.length).toBe(1);
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    expect(window.sessionStorage.length).toBe(0);
    expect(tabId()).toBe(id);
    faro.instrumentations.remove(instrumentation);
    expect(tabId()).toBeUndefined();
    window.dispatchEvent(new Event('pagehide'));
    expect(window.sessionStorage.length).toBe(0);
  });

  it('keeps a stable in-memory ID if access to sessionStorage throws', () => {
    setNavigation('outgoing');
    jest.spyOn(window, 'sessionStorage', 'get').mockImplementation(() => {
      throw new Error('storage disabled');
    });
    start();
    const id = tabId();
    expect(id).toBeTruthy();
    window.dispatchEvent(new Event('pagehide'));
    expect(tabId()).toBe(id);
  });
});
