import { initializeFaro } from '@grafana/faro-core';
import { getInternalMetas } from '@grafana/faro-core/internal';
import { mockConfig, MockTransport } from '@grafana/faro-core/src/testUtils';

import { SessionInstrumentation } from './instrumentation';
import { registerLegacySampling } from './legacySampling';
import { SESSION_INACTIVITY_TIME, STORAGE_KEY } from './sessionManager';

describe('legacy sampling bridge', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    window.localStorage.clear();
  });

  it.each([0, 1])('uses samplingRate %s at the pre-batch interceptor', (samplingRate) => {
    const transport = new MockTransport();
    const faro = initializeFaro(
      mockConfig({ transports: [transport], sessionTracking: { enabled: true, samplingRate } })
    );
    const events = jest.fn();
    getInternalMetas(faro.metas).addSessionCreatedListener(events);
    const instrumentation = new SessionInstrumentation();
    faro.instrumentations.add(instrumentation);

    faro.api.pushEvent('test');
    expect(events).toHaveBeenCalledWith({
      session: expect.objectContaining({ sampling: { kept: samplingRate === 1 } }),
      reason: 'start',
    });
    expect(transport.items.some((item) => 'name' in item.payload && item.payload.name === 'test')).toBe(
      samplingRate === 1
    );
    expect(faro.api.getSession()?.attributes?.['isSampled']).toBe(String(samplingRate === 1));
    expect(JSON.parse(window.sessionStorage.getItem(STORAGE_KEY)!)).toMatchObject({
      sampling: { kept: samplingRate === 1 },
      isSampled: samplingRate === 1,
    });
    faro.instrumentations.remove(instrumentation);
  });

  it('lets config.beforeSend inspect unsampled items and removes the attribute after it runs', () => {
    const beforeSend = jest.fn((item) => item);
    const transport = new MockTransport();
    const faro = initializeFaro(
      mockConfig({ transports: [transport], beforeSend, sessionTracking: { enabled: true, samplingRate: 0 } })
    );
    const instrumentation = new SessionInstrumentation();
    faro.instrumentations.add(instrumentation);

    faro.api.pushEvent('unsampled');
    expect(beforeSend.mock.calls.some(([item]) => item.meta.session?.attributes?.['isSampled'] === 'false')).toBe(true);
    expect(transport.items.some((item) => 'name' in item.payload && item.payload.name === 'unsampled')).toBe(false);
    faro.instrumentations.remove(instrumentation);
  });

  it('isolates nested metadata mutations by hooks registered after session instrumentation', () => {
    const transport = new MockTransport();
    const faro = initializeFaro(
      mockConfig({ transports: [transport], sessionTracking: { enabled: true, samplingRate: 1 } })
    );
    const instrumentation = new SessionInstrumentation();
    faro.instrumentations.add(instrumentation);
    faro.transports.addBeforeSendHooks((item) => {
      if ('name' in item.payload && item.payload.name === 'redact-app-name' && item.meta.app) {
        item.meta.app.name = 'redacted';
      }

      return item;
    });

    try {
      faro.api.pushEvent('redact-app-name');
      faro.api.pushEvent('keep-app-name');

      const first = transport.items.find((item) => 'name' in item.payload && item.payload.name === 'redact-app-name');
      const second = transport.items.find((item) => 'name' in item.payload && item.payload.name === 'keep-app-name');

      expect(first?.meta.app?.name).toBe('redacted');
      expect(first?.meta.session?.attributes?.['isSampled']).toBeUndefined();
      expect(faro.api.getSession()?.attributes?.['isSampled']).toBe('true');
      expect(faro.metas.value.app?.name).toBe('test');
      expect(second?.meta.app?.name).toBe('test');
    } finally {
      faro.instrumentations.remove(instrumentation);
    }
  });

  it('stores the initial verdict with the first session write', () => {
    const writes = jest.spyOn(Storage.prototype, 'setItem');
    try {
      const faro = initializeFaro(mockConfig({ sessionTracking: { enabled: true, samplingRate: 1 } }));
      const instrumentation = new SessionInstrumentation();
      faro.instrumentations.add(instrumentation);
      const sessionWrites = writes.mock.calls.filter(([key]) => key === STORAGE_KEY);
      expect(sessionWrites.length).toBeGreaterThan(0);
      // Session activity may write again, but the first write must already be decided.
      expect(JSON.parse(sessionWrites[0]![1])).toMatchObject({ sampling: { kept: true }, isSampled: true });
      faro.instrumentations.remove(instrumentation);
    } finally {
      writes.mockRestore();
    }
  });

  it('does not register a sampling listener when another interceptor owns the hook', () => {
    const faro = initializeFaro(mockConfig());
    const internal = getInternalMetas(faro.metas);
    const release = internal.setInterceptor((item, next) => next(item));
    const session = { sessionId: 'adapter-owned', sampling: { outcome: 'pending' } };

    try {
      expect(() => registerLegacySampling(faro)).toThrow('already installed');
      internal.notifySessionCreated(session, 'start');
      expect(session.sampling).toEqual({ outcome: 'pending' });
      expect(session).not.toHaveProperty('isSampled');
      expect(session).not.toHaveProperty('sessionMeta');
    } finally {
      release();
    }
  });

  it('reuses a stored verdict on resume and creates a new verdict for an explicit id', () => {
    const transport = new MockTransport();
    const faro = initializeFaro(
      mockConfig({ transports: [transport], sessionTracking: { enabled: true, samplingRate: 0 } })
    );
    const events = jest.fn();
    getInternalMetas(faro.metas).addSessionCreatedListener(events);
    const instrumentation = new SessionInstrumentation();
    faro.instrumentations.add(instrumentation);
    const stored = JSON.parse(window.sessionStorage.getItem(STORAGE_KEY)!);
    stored.sampling = { kept: true };
    window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(stored));

    faro.instrumentations.remove(instrumentation);
    faro.instrumentations.add(instrumentation);
    faro.api.pushEvent('resumed');
    expect(events).toHaveBeenCalledWith({
      session: expect.objectContaining({ sampling: { kept: true } }),
      reason: 'resume',
    });
    expect(transport.items.some((item) => 'name' in item.payload && item.payload.name === 'resumed')).toBe(true);

    faro.api.setSession({ id: 'explicit' });
    expect(events).toHaveBeenCalledWith({
      session: expect.objectContaining({ sessionId: 'explicit', sampling: { kept: false } }),
      reason: 'explicit',
    });
    faro.api.pushEvent('dropped');
    expect(transport.items.some((item) => 'name' in item.payload && item.payload.name === 'dropped')).toBe(false);
    faro.instrumentations.remove(instrumentation);
  });

  it('notifies a rotation before delivering the first item of the new session', () => {
    jest.useFakeTimers();
    try {
      const transport = new MockTransport();
      const sampler = jest.fn(() => 1);
      const faro = initializeFaro(mockConfig({ transports: [transport], sessionTracking: { enabled: true, sampler } }));
      const events = jest.fn();
      getInternalMetas(faro.metas).addSessionCreatedListener(events);
      const instrumentation = new SessionInstrumentation();
      faro.instrumentations.add(instrumentation);
      const initialId = faro.api.getSession()?.id;
      expect(sampler).toHaveBeenCalledTimes(1);

      jest.advanceTimersByTime(SESSION_INACTIVITY_TIME + 1);
      faro.api.pushEvent('after-idle');
      expect(faro.api.getSession()?.id).not.toBe(initialId);
      expect(sampler).toHaveBeenCalledTimes(2);
      expect(events).toHaveBeenCalledWith({
        session: expect.objectContaining({ sampling: { kept: true } }),
        reason: 'rotate',
      });
      expect(transport.items.some((item) => 'name' in item.payload && item.payload.name === 'after-idle')).toBe(true);
      faro.instrumentations.remove(instrumentation);
    } finally {
      jest.useRealTimers();
    }
  });

  it('adopts a persistent session with its stored verdict unchanged', () => {
    jest.useFakeTimers();
    try {
      const a = initializeFaro(
        mockConfig({
          instrumentations: [new SessionInstrumentation()],
          sessionTracking: { enabled: true, persistent: true },
        })
      );
      const b = initializeFaro(
        mockConfig({
          instrumentations: [new SessionInstrumentation()],
          sessionTracking: { enabled: true, persistent: true },
        })
      );
      const adopted = jest.fn();
      let publishedIdAtNotification: string | undefined;
      getInternalMetas(b.metas).addSessionCreatedListener((event) => {
        publishedIdAtNotification = b.api.getSession()?.id;
        adopted(event);
      });
      const previousId = b.api.getSession()?.id;
      a.api.setSession({ id: 'from-a' });
      const stored = JSON.parse(window.localStorage.getItem(STORAGE_KEY)!);
      stored.sampling = { kept: false };
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(stored));

      jest.advanceTimersByTime(1001);
      b.api.pushEvent('after-adoption');
      expect(b.api.getSession()?.id).toBe('from-a');
      expect(publishedIdAtNotification).toBe(previousId);
      expect(adopted).toHaveBeenCalledWith({
        session: expect.objectContaining({ sessionId: 'from-a', sampling: { kept: false } }),
        reason: 'resume',
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it('round-trips an opaque stored sampling state on resume', () => {
    const sampling = { verdict: { keptBy: 'rule' }, armedRuleIds: ['late-error'] };
    window.sessionStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        sessionId: 'opaque-session',
        started: Date.now(),
        lastActivity: Date.now(),
        sampling,
        sessionMeta: { id: 'opaque-session' },
      })
    );

    const faro = initializeFaro(
      mockConfig({
        instrumentations: [new SessionInstrumentation()],
        sessionTracking: { enabled: true, samplingRate: 1 },
      })
    );
    expect(faro.api.getSession()?.id).toBe('opaque-session');
    expect(JSON.parse(window.sessionStorage.getItem(STORAGE_KEY)!).sampling).toEqual(sampling);
  });
});
