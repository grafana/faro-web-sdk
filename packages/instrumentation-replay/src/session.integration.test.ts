import { initializeFaro, type MetaSession, type TransportBody } from '@grafana/faro-core';
import { getInternalMetas } from '@grafana/faro-core/internal';
import { mockConfig } from '@grafana/faro-core/src/testUtils';
import { EventType } from '@grafana/rrweb-types';

import { makeCoreConfig } from '../../../packages/web-sdk/src/config/makeCoreConfig';
import { SessionInstrumentation } from '../../../packages/web-sdk/src/instrumentations/session/instrumentation';
import { setSamplingAdapter } from '../../../packages/web-sdk/src/instrumentations/session/samplingAdapter';
import type {
  AdoptSampling,
  SamplingStorage,
} from '../../../packages/web-sdk/src/instrumentations/session/samplingStore';
import {
  SESSION_EXPIRATION_TIME,
  SESSION_INACTIVITY_TIME,
  STORAGE_KEY,
} from '../../../packages/web-sdk/src/instrumentations/session/sessionManager';
import { FetchTransport } from '../../../packages/web-sdk/src/transports/fetch/transport';

import { ReplayInstrumentation } from './instrumentation';

describe.each([true, false])('Replay through Fetch with persistent=%s', (persistent) => {
  const originalFetch = globalThis.fetch;
  let replay: ReplayInstrumentation;
  let requests: Array<{ sessionId: string; body: TransportBody }>;

  beforeEach(() => {
    jest.useFakeTimers();
    window.sessionStorage.clear();
    window.localStorage.clear();
    requests = [];
    globalThis.fetch = jest.fn(async (_url, init) => {
      requests.push({
        sessionId: (init!.headers as Record<string, string>)['x-faro-session-id']!,
        body: JSON.parse(init!.body as string),
      });
      return { status: 202, headers: { get: () => null }, text: async () => '' } as unknown as Response;
    });
  });

  afterEach(() => {
    replay?.destroy();
    jest.clearAllTimers();
    jest.useRealTimers();
    globalThis.fetch = originalFetch;
    window.sessionStorage.clear();
    window.localStorage.clear();
  });

  function start(inactivityThresholdMs: number, session?: MetaSession, replayFirst = false) {
    replay = new ReplayInstrumentation({ recordAfter: 'DOMContentLoaded', inactivityThresholdMs });
    return initializeFaro(
      makeCoreConfig(
        mockConfig({
          batching: {},
          instrumentations: replayFirst
            ? [replay, new SessionInstrumentation()]
            : [new SessionInstrumentation(), replay],
          sessionTracking: { enabled: true, persistent, samplingRate: 1, session },
          transports: [new FetchTransport({ url: 'https://collector.test/collect', requestTimeoutMs: 0 })],
        })
      )!
    );
  }

  async function flush() {
    await jest.advanceTimersByTimeAsync(250);
  }

  function recordings() {
    return requests.flatMap(({ body }) =>
      (body.events ?? [])
        .filter((event) => event.name === 'faro.session_recording.event')
        .map((event) => ({ sessionId: body.meta.session?.id, attributes: event.attributes! }))
    );
  }

  function expectConsistentOwnership() {
    expect(requests.every(({ sessionId, body }) => sessionId === body.meta.session?.id)).toBe(true);
    const owners = new Map<string, string | undefined>();
    for (const { sessionId, attributes } of recordings()) {
      const recordingId = attributes['recording_id']!;
      if (owners.has(recordingId)) {
        expect(sessionId).toBe(owners.get(recordingId));
      } else {
        owners.set(recordingId, sessionId);
      }
    }
    expect(owners.size).toBe(2);
  }

  it.each(['none', 'api', 'config', 'api-replay-first', 'config-replay-first'])(
    'starts a complete recording after prerender activation, sampled session from %s',
    async (source) => {
      const originalPrerendering = Object.getOwnPropertyDescriptor(document, 'prerendering');
      let prerendering = true;
      Object.defineProperty(document, 'prerendering', { configurable: true, get: () => prerendering });
      const explicitSession = { id: 'explicit-session', attributes: { isSampled: 'true' } };
      const faro = start(0, source.startsWith('config') ? explicitSession : undefined, source.endsWith('replay-first'));

      try {
        if (source.startsWith('api')) {
          faro.api.setSession(explicitSession);
        }
        faro.api.pushEvent('speculative-event');
        await flush();
        if (source === 'none') {
          expect(faro.api.getSession()).toBeUndefined();
        }
        expect(requests).toEqual([]);

        window.sessionStorage.clear();
        prerendering = false;
        document.dispatchEvent(new Event('prerenderingchange'));
        await flush();
        document.body.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 11 }));
        await flush();

        const sessionId = faro.api.getSession()?.id;
        expect(sessionId).toEqual(expect.any(String));
        expect(
          requests.every((request) => request.sessionId === sessionId && request.body.meta.session?.id === sessionId)
        ).toBe(true);
        const names = requests.flatMap(({ body }) => (body.events ?? []).map((event) => event.name));
        expect(names.filter((name) => name === 'session_start')).toHaveLength(1);
        expect(names.filter((name) => name === 'faro.session_recording.started')).toHaveLength(1);
        expect(names).not.toContain('speculative-event');
        expect(recordings().length).toBeGreaterThanOrEqual(2);
        expect(new Set(recordings().map((event) => event.attributes['recording_id'])).size).toBe(1);
        expect(recordings().map((event) => event.attributes['seq'])).toEqual(
          recordings().map((_, index) => String(index))
        );
        expect(
          recordings()
            .slice(0, 2)
            .map((event) => JSON.parse(event.attributes['event']!).type)
        ).toEqual([EventType.Meta, EventType.FullSnapshot]);
      } finally {
        faro.instrumentations.remove(...faro.instrumentations.instrumentations);
        if (originalPrerendering) {
          Object.defineProperty(document, 'prerendering', originalPrerendering);
        } else {
          Reflect.deleteProperty(document, 'prerendering');
        }
      }
    }
  );

  it.each([false, true])('cleans up a deferred replay initialization, readd=%s', async (readd) => {
    const originalPrerendering = Object.getOwnPropertyDescriptor(document, 'prerendering');
    let prerendering = true;
    Object.defineProperty(document, 'prerendering', { configurable: true, get: () => prerendering });
    const faro = start(0, { id: 'explicit-session', attributes: { isSampled: 'true' } });
    try {
      faro.instrumentations.remove(replay);
      if (readd) {
        faro.instrumentations.add(replay);
      }
      await flush();
      expect(requests).toEqual([]);
      prerendering = false;
      document.dispatchEvent(new Event('prerenderingchange'));
      await flush();

      expect(recordings().map((event) => event.attributes['seq'])).toEqual(readd ? ['0', '1'] : []);
    } finally {
      faro.instrumentations.remove(...faro.instrumentations.instrumentations);
      if (originalPrerendering) {
        Object.defineProperty(document, 'prerendering', originalPrerendering);
      } else {
        Reflect.deleteProperty(document, 'prerendering');
      }
    }
  });

  it('does not let opaque storage override a legacy Replay rate of zero', async () => {
    const storage = persistent ? window.localStorage : window.sessionStorage;
    storage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        sessionId: 'legacy',
        started: Date.now(),
        lastActivity: Date.now(),
        sampling: { outcome: 'kept', replay: 'kept' },
        sessionMeta: { id: 'legacy' },
      })
    );
    replay = new ReplayInstrumentation({ recordAfter: 'DOMContentLoaded', samplingRate: 0 });
    const faro = initializeFaro(
      makeCoreConfig(
        mockConfig({
          instrumentations: [new SessionInstrumentation(), replay],
          sessionTracking: { enabled: true, persistent, samplingRate: 1 },
          transports: [new FetchTransport({ url: 'https://collector.test/collect', requestTimeoutMs: 0 })],
        })
      )!
    );
    try {
      await flush();
      expect(recordings()).toHaveLength(0);
      expect(JSON.parse(storage.getItem(STORAGE_KEY)!).sampling).toEqual({ outcome: 'kept', replay: 'kept' });
    } finally {
      faro.instrumentations.remove(...faro.instrumentations.instrumentations);
    }
  });

  function adaptive(
    id: string,
    persistentSession: boolean,
    samplingRate: number,
    metadataOnly = false,
    adopt: AdoptSampling = () => undefined
  ) {
    const session = new SessionInstrumentation();
    const recorder = new ReplayInstrumentation({ recordAfter: 'DOMContentLoaded', samplingRate });
    let store!: SamplingStorage;
    setSamplingAdapter(session, (updates) => {
      store = updates;
      return {
        resume: () => 'accept',
        adopt,
        start: () => ({ sampling: 'initial', view: { outcome: 'pending', traceSampled: false, triggerable: true } }),
        intercept: (item, next) => next(item),
        finish: () => undefined,
      };
    });
    const faro = initializeFaro(
      makeCoreConfig(
        mockConfig({
          instrumentations: [session],
          sessionTracking: { enabled: true, persistent: persistentSession, session: { id } },
          transports: [new FetchTransport({ url: 'https://collector.test/collect', requestTimeoutMs: 0 })],
        })
      )!
    );
    // Model a metadata-only Replay consumer. The source-version matrix runs separately.
    if (metadataOnly) {
      Reflect.deleteProperty(getInternalMetas(faro.metas), 'addSessionSamplingListener');
    }
    faro.instrumentations.add(recorder);
    const storage = persistentSession ? window.localStorage : window.sessionStorage;
    return {
      faro,
      recorder,
      keep() {
        return store.update(JSON.parse(storage.getItem(STORAGE_KEY)!), {
          sampling: 'decision',
          view: { outcome: 'kept', replay: 'kept', traceSampled: true, triggerable: false },
        });
      },
      remove: () => faro.instrumentations.remove(...faro.instrumentations.instrumentations),
    };
  }

  it('isolates same-ID upgrades and cancels a deferred start on Replay teardown', async () => {
    const first = adaptive('same', persistent, 0);
    const second = adaptive('same', !persistent, 0);
    try {
      await flush();
      expect(recordings()).toEqual([]);
      expect(first.keep()).toBe('saved');
      first.faro.instrumentations.remove(first.recorder);
      await flush();
      expect(recordings()).toEqual([]);
      expect(second.keep()).toBe('saved');
      await flush();
      expect(recordings().map((event) => event.attributes['seq'])).toEqual(['0', '1']);
      expect(new Set(recordings().map((event) => event.attributes['recording_id'])).size).toBe(1);
    } finally {
      first.remove();
      second.remove();
    }
  });

  it('defers adaptive sampling and recording through prerender activation', async () => {
    const descriptor = Object.getOwnPropertyDescriptor(document, 'prerendering');
    let prerendering = true;
    Object.defineProperty(document, 'prerendering', { configurable: true, get: () => prerendering });
    const app = adaptive('prerender', persistent, 0);
    try {
      await flush();
      expect(requests).toEqual([]);
      prerendering = false;
      document.dispatchEvent(new Event('prerenderingchange'));
      await flush();
      expect(recordings()).toEqual([]);
      expect(app.keep()).toBe('saved');
      await flush();
      expect(recordings().map((event) => event.sessionId)).toEqual(['prerender', 'prerender']);
    } finally {
      app.remove();
      if (descriptor) {
        Object.defineProperty(document, 'prerendering', descriptor);
      } else {
        Reflect.deleteProperty(document, 'prerendering');
      }
    }
  });

  it.each([0, 1])('a metadata-only Replay consumer rechecks on a real metadata change at rate %d', async (rate) => {
    const app = adaptive('mixed', persistent, rate, true);
    try {
      await flush();
      const setSession = jest.spyOn(app.faro.api, 'setSession');
      expect(app.keep()).toBe('saved');
      await flush();
      expect(recordings()).toEqual([]);
      expect(setSession).not.toHaveBeenCalled();
      app.faro.api.setView({ name: 'checkout' });
      await flush();
      expect(recordings()).toHaveLength(rate === 1 ? 2 : 0);
    } finally {
      app.remove();
    }
  });

  it.each([false, true])('handles an older record during recording, repair=%s', async (repair) => {
    const view = { outcome: 'kept', replay: 'kept', traceSampled: true, triggerable: false } as const;
    const app = adaptive('conflict', persistent, 0, false, (observed) => {
      if (observed.sampling === 'decision') {
        return view;
      }
      return repair ? { retry: { sampling: 'decision', view } } : undefined;
    });
    const storage = persistent ? window.localStorage : window.sessionStorage;
    const events = () => requests.flatMap(({ body }) => body.events ?? []);
    const starts = () => events().filter((event) => event.name === 'faro.session_recording.started');
    const sync = (value: string) => {
      storage.setItem(STORAGE_KEY, value);
      if (persistent) {
        window.dispatchEvent(new StorageEvent('storage', { key: STORAGE_KEY, storageArea: storage }));
      } else {
        document.dispatchEvent(new Event('visibilitychange'));
      }
    };
    try {
      const earlier = storage.getItem(STORAGE_KEY)!;
      expect(app.keep()).toBe('saved');
      await flush();
      const decision = storage.getItem(STORAGE_KEY)!;
      const count = recordings().length;
      expect(count).toBeGreaterThanOrEqual(2);
      sync(earlier);
      await flush();
      app.faro.api.pushEvent('during-conflict');
      document.body.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 22 }));
      await flush();
      expect(events().some((event) => event.name === 'during-conflict')).toBe(repair);
      if (repair) {
        expect(recordings().length).toBeGreaterThan(count);
        expect(JSON.parse(storage.getItem(STORAGE_KEY)!)).toMatchObject({ sampling: 'decision', isSampled: true });
      } else {
        expect(recordings()).toHaveLength(count);
        expect(storage.getItem(STORAGE_KEY)).toBe(earlier);
      }
      sync(decision);
      await flush();
      expect(starts()).toHaveLength(repair ? 1 : 2);
    } finally {
      app.remove();
    }
  });

  it('starts Replay when a decision is held in memory after a quota failure', async () => {
    const app = adaptive('quota', persistent, 0);
    const set = Storage.prototype.setItem;
    const quota = jest.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
      if (key === STORAGE_KEY) {
        throw new Error('quota');
      }
      set.call(this, key, value);
    });
    try {
      expect(app.keep()).toBe('failed');
      await flush();
      expect(recordings().map((event) => event.sessionId)).toEqual(['quota', 'quota']);
    } finally {
      quota.mockRestore();
      app.remove();
    }
  });

  it.each([true, false])(
    'applies same-session Replay eligibility before and during recording, keep=%s',
    async (keep) => {
      const session = new SessionInstrumentation();
      replay = new ReplayInstrumentation({ recordAfter: 'DOMContentLoaded', samplingRate: keep ? 0 : 1 });
      let store!: SamplingStorage;
      let live = false;
      const held: Array<() => void> = [];
      setSamplingAdapter(session, (storage) => {
        store = storage;
        return {
          resume: () => 'accept',
          adopt: () => undefined,
          start: () => ({
            sampling: 'initial',
            view: { outcome: 'pending', replay: 'pending', traceSampled: false, triggerable: true },
          }),
          intercept(item, next) {
            if (live) {
              next(item);
            } else {
              held.push(() => next(item));
            }
          },
          finish: () => undefined,
        };
      });
      const faro = initializeFaro(
        makeCoreConfig(
          mockConfig({
            instrumentations: [session, replay],
            sessionTracking: { enabled: true, persistent },
            transports: [new FetchTransport({ url: 'https://collector.test/collect', requestTimeoutMs: 0 })],
          })
        )!
      );
      try {
        const storage = persistent ? window.localStorage : window.sessionStorage;
        const owner = JSON.parse(storage.getItem(STORAGE_KEY)!);
        faro.api.pushEvent('lead-up');
        await flush();
        expect(requests).toEqual([]);
        const update = jest.fn();
        getInternalMetas(faro.metas).addSessionSamplingListener(update);
        const view = {
          outcome: keep ? 'kept' : 'dropped',
          replay: keep ? 'kept' : 'dropped',
          traceSampled: keep,
          triggerable: false,
        } as const;
        live = keep;
        if (keep) {
          expect(
            store.update(owner, { sampling: 'rum-only', view: { ...view, replay: 'dropped', triggerable: true } })
          ).toBe('saved');
          held.splice(0).forEach((send) => send());
          await flush();
          expect(recordings()).toHaveLength(0);
        }
        expect(store.update(owner, { sampling: 'verdict', view })).toBe('saved');
        store.update(owner, { sampling: 'verdict', view });
        await flush();
        document.body.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 22 }));
        await flush();

        expect(update).toHaveBeenCalledTimes(keep ? 2 : 1);
        expect(faro.api.getSession()?.id).toBe(owner.sessionId);
        const events = requests.flatMap(({ body }) => body.events ?? []);
        expect(events.filter((event) => event.name === 'lead-up')).toHaveLength(keep ? 1 : 0);
        expect(events.filter((event) => event.name === 'faro.session_recording.started')).toHaveLength(keep ? 1 : 0);
        if (keep) {
          expect(recordings().length).toBeGreaterThan(2);
          expect(recordings().every((event) => event.sessionId === owner.sessionId)).toBe(true);
        } else {
          expect(requests).toEqual([]);
        }
      } finally {
        faro.instrumentations.remove(...faro.instrumentations.instrumentations);
      }
    }
  );

  it('starts a new recording before resuming an expired session', async () => {
    const faro = start(1000);
    const sessionA = faro.api.getSession()?.id;
    await flush();
    const recordingA = recordings()[0]!.attributes['recording_id'];
    await jest.advanceTimersByTimeAsync(1000);
    await flush();
    jest.setSystemTime(Date.now() + SESSION_INACTIVITY_TIME + 1);
    document.dispatchEvent(new Event('pointerdown'));
    await flush();

    const sessionB = faro.api.getSession()?.id;
    expect(sessionB).not.toBe(sessionA);
    expect(
      recordings()
        .filter((event) => event.sessionId === sessionB)
        .map((event) => event.attributes['seq'])
    ).toEqual(['0', '1']);
    expect(
      recordings()
        .filter((event) => event.sessionId === sessionB)
        .every((event) => event.attributes['recording_id'] !== recordingA)
    ).toBe(true);
    expectConsistentOwnership();
  });

  it('does not move queued incremental events at a lifetime boundary', async () => {
    const faro = start(0);
    await flush();
    const sessionA = faro.api.getSession()?.id;
    document.body.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 11 }));
    const storage = persistent ? window.localStorage : window.sessionStorage;
    const stored = JSON.parse(storage.getItem(STORAGE_KEY)!);
    jest.setSystemTime(stored.started + SESSION_EXPIRATION_TIME + 1);
    stored.lastActivity = Date.now();
    storage.setItem(STORAGE_KEY, JSON.stringify(stored));
    document.body.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 22 }));
    await flush();

    expect(faro.api.getSession()?.id).not.toBe(sessionA);
    const before = recordings().find((event) => JSON.parse(event.attributes['event']!).data?.x === 11);
    expect(before?.sessionId).toBe(sessionA);
    expectConsistentOwnership();
  });

  it('ignores a delayed session-invalid response for a rotated-away session and keeps the new recording', async () => {
    // Hold the first request so the collector can answer it after the session has rotated.
    let held: { sessionId: string; resolve: (response: Response) => void } | undefined;
    globalThis.fetch = jest.fn((_url, init) => {
      const sessionId = (init!.headers as Record<string, string>)['x-faro-session-id']!;
      requests.push({ sessionId, body: JSON.parse(init!.body as string) });
      if (!held) {
        return new Promise<Response>((resolve) => (held = { sessionId, resolve }));
      }
      return Promise.resolve({
        status: 202,
        headers: { get: () => null },
        text: async () => '',
      } as unknown as Response);
    });

    const faro = start(1000);
    const sessionA = faro.api.getSession()!.id;
    await flush();
    expect(held?.sessionId).toBe(sessionA);

    await jest.advanceTimersByTimeAsync(1000);
    jest.setSystemTime(Date.now() + SESSION_INACTIVITY_TIME + 1);
    document.dispatchEvent(new Event('pointerdown'));
    await flush();
    const sessionB = faro.api.getSession()!.id;
    expect(sessionB).not.toBe(sessionA);
    const recordingB = recordings().find((event) => event.sessionId === sessionB)!.attributes['recording_id'];

    held!.resolve({
      status: 202,
      headers: { get: (name: string) => (name === 'X-Faro-Session-Status' ? 'invalid' : null) },
      text: async () => '',
    } as unknown as Response);
    await flush();
    document.body.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 5 }));
    await flush();

    expect(faro.api.getSession()!.id).toBe(sessionB);
    const underB = recordings().filter((event) => event.sessionId === sessionB);
    expect(underB.length).toBeGreaterThan(2);
    expect(underB.every((event) => event.attributes['recording_id'] === recordingB)).toBe(true);
    expect(underB.map((event) => event.attributes['seq'])).toEqual(underB.map((_, index) => String(index)));
    expectConsistentOwnership();
  });
});
