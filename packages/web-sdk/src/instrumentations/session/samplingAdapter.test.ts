import {
  captureMetas,
  type Faro,
  initializeFaro,
  type MetaSession,
  type TransportItem,
  TransportItemType,
  type UserActionInternalInterface,
} from '@grafana/faro-core';
import { getInternalMetas } from '@grafana/faro-core/internal';
import { mockConfig, MockTransport } from '@grafana/faro-core/src/testUtils';

import { FetchTransport } from '../../transports/fetch/transport';

import { SessionInstrumentation } from './instrumentation';
import { setSamplingAdapter } from './samplingAdapter';
import type { AdoptSampling, SamplingSnapshot, SamplingStorage } from './samplingStore';
import { type FaroUserSession, SESSION_INACTIVITY_TIME, STORAGE_KEY, STORAGE_UPDATE_DELAY } from './sessionManager';

const instances: Faro[] = [];
const pending = { outcome: 'pending', traceSampled: false, triggerable: true } as const;
const dropped = { outcome: 'dropped', traceSampled: false, triggerable: false } as const;
const kept = { outcome: 'kept', replay: 'kept', traceSampled: true, triggerable: false } as const;

beforeEach(() => {
  jest.useFakeTimers();
  window.sessionStorage.clear();
  window.localStorage.clear();
});

afterEach(() => {
  for (const faro of instances.splice(0)) {
    faro.instrumentations.remove(...faro.instrumentations.instrumentations);
  }
  jest.restoreAllMocks();
  jest.useRealTimers();
});

interface Options {
  initial?: SamplingSnapshot['sampling'];
  adopt?: AdoptSampling;
}

function setup(persistent: boolean, keep = true, options: Options = {}) {
  const instrumentation = new SessionInstrumentation();
  const transport = new MockTransport();
  const sampler = jest.fn(() => 0);
  const observed: TransportItem[] = [];
  const ended: MetaSession[] = [];
  const held: Array<() => void> = [];
  const storage = persistent ? window.localStorage : window.sessionStorage;
  const stored = () => JSON.parse(storage.getItem(STORAGE_KEY)!);

  const created: FaroUserSession[] = [];
  let updates: SamplingStorage;
  setSamplingAdapter(instrumentation, (store) => {
    updates = store;
    return {
      resume: (session) =>
        session.sampling === 'incompatible' ? 'decline' : session.sampling === 'bad' ? 'restart' : 'accept',
      start(session) {
        created.push(session);
        return {
          sampling: options.initial ?? (session.sampling as SamplingSnapshot['sampling']) ?? 'waiting',
          view: pending,
        };
      },
      adopt: options.adopt ?? ((session) => (session.sampling === 'accepted' ? kept : undefined)),
      intercept(item, next) {
        observed.push(item);
        held.push(() => next(item));
      },
      finish(session) {
        ended.push(session);
        const hasError = observed.some(
          (item) => item.type === TransportItemType.EXCEPTION && item.meta.session?.id === session.id
        );
        const release = held.splice(0);
        if (keep && session.attributes?.['plan'] === 'pro' && hasError) {
          release.forEach((send) => send());
        }
      },
    };
  });

  const faro = initializeFaro(
    mockConfig({
      transports: [transport],
      instrumentations: [instrumentation],
      sessionTracking: { enabled: true, persistent, sampler, session: { id: 'a', attributes: { plan: 'pro' } } },
    })
  );
  instances.push(faro);
  return {
    faro,
    instrumentation,
    transport,
    sampler,
    observed,
    ended,
    storage,
    stored,
    held,
    created,
    get updates() {
      return updates;
    },
  };
}

describe.each([false, true])('sampling adapter, persistent=%s', (persistent) => {
  it.each([true, false])(
    'observes an open action error before replacement and releases once only on keep=%s',
    (keep) => {
      const { faro, transport, sampler, observed, ended } = setup(persistent, keep);
      const action = faro.api.startUserAction('checkout') as UserActionInternalInterface;
      faro.api.pushError(new Error('checkout failed'));
      expect(observed.filter((item) => item.type === TransportItemType.EXCEPTION)).toHaveLength(1);
      expect(transport.items).toHaveLength(0);
      faro.api.setSession({ id: 'b', attributes: { plan: 'free' } });
      faro.api.pushEvent('successor');
      action.end();

      expect(observed.some((item) => 'name' in item.payload && item.payload.name === 'faro.user.action')).toBe(false);
      expect(
        observed.find((item) => 'name' in item.payload && item.payload.name === 'successor')?.meta.session?.id
      ).toBe('b');
      expect(ended).toEqual([{ id: 'a', attributes: { plan: 'pro' } }]);
      expect(sampler).not.toHaveBeenCalled();
      expect(observed.filter((item) => item.type === TransportItemType.EXCEPTION)).toHaveLength(1);
      expect(transport.items.filter((item) => item.type === TransportItemType.EXCEPTION)).toHaveLength(keep ? 1 : 0);
      expect(transport.items.every((item) => item.meta.session?.id === 'a')).toBe(true);
      expect(getInternalMetas(faro.metas).getSessionSamplingState('b')).toEqual({ outcome: 'pending' });
    }
  );

  it.each(['pagehide', 'adoption', 'rotation'])(
    'resolves an open action once at %s even if cancelled later',
    (boundary) => {
      const { faro, storage, stored, observed, ended, transport } = setup(persistent);
      const action = faro.api.startUserAction('checkout') as UserActionInternalInterface;
      faro.api.pushError(new Error('early'));
      if (boundary === 'pagehide') {
        window.dispatchEvent(new Event('pagehide'));
      } else {
        if (boundary === 'rotation') {
          jest.advanceTimersByTime(SESSION_INACTIVITY_TIME + 1);
        } else {
          storage.setItem(
            STORAGE_KEY,
            JSON.stringify({ ...stored(), sessionId: 'other', sessionMeta: { id: 'other' } })
          );
          jest.advanceTimersByTime(STORAGE_UPDATE_DELAY);
        }
        faro.api.pushEvent('successor');
        expect(faro.api.getSession()?.id).not.toBe('a');
      }
      const errors = () => transport.items.filter((item) => item.type === TransportItemType.EXCEPTION);
      expect(errors()).toHaveLength(1);
      action.cancel();
      expect(errors()).toHaveLength(1);
      expect(errors()[0]?.meta.session?.id).toBe('a');
      expect(observed.filter((item) => item.type === TransportItemType.EXCEPTION)).toHaveLength(1);
      expect(ended.map((s) => s.id)).toEqual(['a']);
    }
  );

  it('preserves action enrichment when the action finishes before release', () => {
    const { faro, held, transport } = setup(persistent);
    const action = faro.api.startUserAction('checkout') as UserActionInternalInterface;
    faro.api.pushError(new Error('early'));
    action.end();
    held.splice(0).forEach((send) => send());
    expect(transport.items.find((item) => item.type === TransportItemType.EXCEPTION)?.payload).toMatchObject({
      action: { name: 'checkout' },
    });
  });

  it('ignores paused action signals and stale session activity', () => {
    const { faro, stored, observed } = setup(persistent);
    const original = stored();
    jest.advanceTimersByTime(2000);
    const action = faro.api.startUserAction('paused') as UserActionInternalInterface;
    faro.pause();
    faro.api.pushError(new Error('paused'));
    faro.unpause();
    action.cancel();
    faro.transports.execute({
      type: TransportItemType.TRACE,
      payload: { resourceSpans: [] },
      meta: { session: { id: 'stale' } },
    });
    expect(observed).toHaveLength(1);
    expect(stored()).toEqual(original);
  });

  it('accepts a kept owner’s delayed trace and HTTP event once without observing them in the successor', () => {
    const { faro, stored, updates, observed, transport } = setup(persistent);
    const meta = captureMetas(faro.metas);
    const owner = getInternalMetas(faro.metas).traceOwner!;
    const trace = { type: TransportItemType.TRACE, meta, payload: { resourceSpans: [] } };
    const event = { type: TransportItemType.EVENT, meta, payload: { name: 'faro.tracing.http', timestamp: 'now' } };
    expect(updates.update(stored(), { sampling: 'kept', view: kept })).toBe('saved');
    faro.api.setSession({ id: 'b' });
    expect(updates.update(stored(), { sampling: 'dropped', view: dropped })).toBe('saved');
    const successor = stored();
    const previousCount = observed.length;
    jest.advanceTimersByTime(STORAGE_UPDATE_DELAY);

    expect(owner.claim({ ...event, payload: { name: 'checkout', timestamp: 'now' } })).toBe(false);
    expect(owner.claim({ ...trace, meta: { session: { id: 'b' } } })).toBe(false);
    expect(owner.claim(trace)).toBe(true);
    expect(owner.claim(event)).toBe(true);
    faro.transports.execute({ ...trace });
    faro.transports.execute(trace);
    faro.transports.execute(trace);
    faro.transports.execute(event);
    expect(transport.items.map((item) => item.type)).toEqual([TransportItemType.TRACE, TransportItemType.EVENT]);
    expect(transport.items.every((item) => item.meta.session?.id === 'a')).toBe(true);
    expect(observed).toHaveLength(previousCount);
    expect(stored()).toEqual(successor);
  });

  it('does not forward a delayed keep while the successor is blocked or after teardown', () => {
    const { faro, instrumentation, stored, storage, updates } = setup(persistent);
    const owner = getInternalMetas(faro.metas).traceOwner!;
    const item = { type: TransportItemType.TRACE, meta: captureMetas(faro.metas), payload: { resourceSpans: [] } };
    expect(updates.update(stored(), { sampling: 'kept', view: kept })).toBe('saved');
    faro.api.setSession({ id: 'b' });
    storage.setItem(STORAGE_KEY, JSON.stringify({ ...stored(), sampling: 'declined' }));
    jest.advanceTimersByTime(STORAGE_UPDATE_DELAY);
    faro.api.pushEvent('reconcile');
    expect(getInternalMetas(faro.metas).getSessionSamplingView('b')).toEqual(dropped);
    expect(owner.claim(item)).toBe(false);
    faro.instrumentations.remove(instrumentation);
    expect(owner.claim(item)).toBe(false);
  });

  it('rejects a pending or dropped owner even after its session ID is reused', () => {
    const { faro, stored, updates } = setup(persistent);
    const internal = getInternalMetas(faro.metas);
    const pendingOwner = internal.traceOwner!;
    const item = { type: TransportItemType.TRACE, meta: captureMetas(faro.metas), payload: { resourceSpans: [] } };
    faro.api.setSession({ id: 'b' });
    const droppedOwner = internal.traceOwner!;
    const other = { ...item, meta: captureMetas(faro.metas) };
    updates.update(stored(), { sampling: 'dropped', view: dropped });
    faro.api.setSession({ id: 'a' });
    updates.update(stored(), { sampling: 'kept', view: kept });
    expect(pendingOwner.claim(item)).toBe(false);
    expect(droppedOwner.claim(other)).toBe(false);
    expect(internal.traceOwner).not.toBe(pendingOwner);
  });

  it.each(['pause', 'expiry', 'teardown', 'conflict'])('rejects delayed kept spans after %s', (boundary) => {
    const { faro, instrumentation, stored, storage, updates } = setup(persistent);
    const owner = getInternalMetas(faro.metas).traceOwner!;
    const item = { type: TransportItemType.TRACE, meta: captureMetas(faro.metas), payload: { resourceSpans: [] } };
    updates.update(stored(), { sampling: 'kept', view: kept });
    if (boundary === 'conflict') {
      storage.setItem(STORAGE_KEY, JSON.stringify({ ...stored(), sampling: 'declined' }));
    }
    faro.api.setSession({ id: 'b' });
    if (boundary === 'pause') {
      faro.pause();
    } else if (boundary === 'expiry') {
      jest.advanceTimersByTime(30_000);
    } else if (boundary === 'teardown') {
      faro.instrumentations.remove(instrumentation);
      faro.instrumentations.add(instrumentation);
    }
    expect(owner.claim(item)).toBe(false);
  });

  it('saves pending state on the first write and resumes with the original start time', () => {
    const writes = jest.spyOn(Storage.prototype, 'setItem');
    const { faro, stored, created, instrumentation } = setup(persistent);
    expect(JSON.parse(writes.mock.calls.find(([key]) => key === STORAGE_KEY)![1])).toMatchObject({
      sampling: 'waiting',
    });
    expect(stored()).not.toHaveProperty('isSampled');
    faro.instrumentations.remove(instrumentation);
    jest.advanceTimersByTime(25_000);
    faro.instrumentations.add(instrumentation);
    expect(created).toHaveLength(2);
    expect(created[1]!.started + 30_000 - Date.now()).toBe(5_000);
    expect(stored().sessionId).toBe('a');
  });

  it('rejects invalid state before publishing or writing the resumed session', () => {
    const storage = persistent ? window.localStorage : window.sessionStorage;
    storage.setItem(
      STORAGE_KEY,
      JSON.stringify({ sessionId: 'a', started: Date.now(), lastActivity: Date.now(), sampling: 'bad' })
    );
    const writes = jest.spyOn(Storage.prototype, 'setItem');
    const { created, observed } = setup(persistent);
    expect(created).toHaveLength(1);
    expect(created[0]!.sessionId).not.toBe('a');
    expect(observed[0]?.payload).toMatchObject({ name: 'session_start' });
    expect(
      writes.mock.calls.filter(([key]) => key === STORAGE_KEY).every(([, value]) => JSON.parse(value).sessionId !== 'a')
    ).toBe(true);
  });

  it('rejects full event queues and non-serializable updates without notifying consumers', () => {
    const { faro, stored, updates } = setup(persistent);
    const owner = stored();
    const notify = jest.fn();
    getInternalMetas(faro.metas).addSessionSamplingListener(notify);
    // @ts-expect-error The same misuse is rejected for typed adapters.
    expect(updates.update(owner, { sampling: { pending: [{ type: 'error' }] }, view: pending })).toBe('invalid');
    expect(
      updates.update(owner, {
        sampling: {
          toJSON() {
            throw new Error('invalid');
          },
        },
        view: kept,
      })
    ).toBe('invalid');
    jest.advanceTimersByTime(STORAGE_UPDATE_DELAY);
    expect(stored()).toEqual(owner);
    expect(notify).not.toHaveBeenCalled();
  });

  it('does not publish, persist or observe an invalid initial snapshot', () => {
    const warn = jest.spyOn(SessionInstrumentation.prototype, 'logWarn').mockImplementation(() => undefined);
    const { faro, stored, observed, created } = setup(persistent, true, {
      initial: { toJSON: () => ({ pending: [{ type: 'error' }] }) },
    });
    const internal = getInternalMetas(faro.metas);
    expect(internal.getSessionSamplingView('a')).toEqual(dropped);
    for (let i = 0; i < 3; i++) {
      jest.advanceTimersByTime(STORAGE_UPDATE_DELAY);
      faro.api.pushEvent('repeat-' + i);
    }
    expect(warn).toHaveBeenCalledTimes(1);
    expect(stored()).toBeNull();
    expect(observed).toEqual([]);
    expect(internal.getSessionSamplingView(created[created.length - 1]!.sessionId)).toEqual(dropped);
  });

  it('detaches the serialized state at creation, enqueue and save', () => {
    const initial = { fired: [] as string[], unused: undefined };
    const { faro, stored, updates, observed } = setup(persistent, true, { initial });
    const owner = stored();
    initial.fired.push('mutated');
    jest.advanceTimersByTime(STORAGE_UPDATE_DELAY);
    faro.api.pushEvent('after-initial-save');
    expect(observed).toHaveLength(2);
    expect(stored().sampling).toEqual({ fired: [] });
    expect(updates.update(owner, { sampling: initial, view: pending })).toBe('queued');
    initial.fired.push('later');
    jest.advanceTimersByTime(STORAGE_UPDATE_DELAY);
    expect(stored().sampling).toEqual({ fired: ['mutated'] });
    expect(updates.update(owner, { sampling: initial, view: kept })).toBe('saved');
    initial.fired.push('too late');
    expect(stored().sampling.fired).toEqual(['mutated', 'later']);
    expect(updates.update(owner, { sampling: 'final', view: dropped })).toBe('saved');
  });

  it('retains the active decision when the first write fails and saves it when storage recovers', () => {
    const failing = jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    const { faro, stored, created, updates } = setup(persistent);
    const owner = created[0]!;
    expect(stored()).toBeNull();
    expect(updates.update(owner, { sampling: 'decision', view: kept })).toBe('failed');
    jest.advanceTimersByTime(STORAGE_UPDATE_DELAY);
    faro.api.pushEvent('during quota failure');
    expect(created).toHaveLength(1);
    expect(getInternalMetas(faro.metas).getSessionSamplingView('a')).toEqual(kept);
    failing.mockRestore();
    jest.advanceTimersByTime(STORAGE_UPDATE_DELAY);
    faro.api.pushEvent('recovered');
    expect(stored()).toMatchObject({ sampling: 'decision', isSampled: true, sessionId: 'a' });
  });

  it('keeps new metadata and activity from another writer when a failed decision is retried', () => {
    const { stored, storage, updates } = setup(persistent);
    const owner = stored();
    jest.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
      throw new Error('quota');
    });
    expect(updates.update(owner, { sampling: 'local', view: kept })).toBe('failed');
    const external = {
      ...owner,
      extra: 42,
      lastActivity: owner.lastActivity + 100,
      sessionMeta: { id: 'a', attributes: { plan: 'new' } },
    };
    storage.setItem(STORAGE_KEY, JSON.stringify(external));
    expect(updates.update(owner, { sampling: 'retry', view: kept })).toBe('queued');
    jest.advanceTimersByTime(STORAGE_UPDATE_DELAY);
    expect(stored()).toMatchObject({ ...external, sampling: 'retry', isSampled: true });
  });

  it('does not mask another owner after a failed write', () => {
    const { faro, stored, updates, storage } = setup(persistent);
    const owner = stored();
    jest.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
      throw new Error('quota');
    });
    expect(updates.update(owner, { sampling: 'decision', view: kept })).toBe('failed');
    const replacement = { ...owner, started: owner.started + 1, sampling: 'successor' };
    storage.setItem(STORAGE_KEY, JSON.stringify(replacement));
    expect(updates.update(owner, { sampling: 'expired', view: dropped })).toBe('stale');
    expect(getInternalMetas(faro.metas).getSessionSamplingView('a')).toEqual(kept);
    expect(stored()).toEqual(replacement);
  });

  it.each([true, false])('keeps the validated legacy decision on rollback, kept=%s', (decision) => {
    const storage = persistent ? window.localStorage : window.sessionStorage;
    const sampler = jest.fn(() => (decision ? 0 : 1));
    storage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        sessionId: 'a',
        started: Date.now(),
        lastActivity: Date.now(),
        sessionMeta: { id: 'a', attributes: { isSampled: String(decision) } },
        sampling: { kept: decision },
        isSampled: decision,
      })
    );
    const { faro, stored, instrumentation, observed, updates } = setup(persistent, true, {
      initial: { decision: null },
    });
    expect(stored().isSampled).toBe(decision);
    expect(updates.update(stored(), { sampling: { decision }, view: decision ? kept : dropped })).toBe('saved');
    faro.api.setSession({ id: 'a', attributes: { updated: 'yes' } });
    faro.api.pushEvent('after-update');
    expect(faro.api.getSession()?.attributes).not.toHaveProperty('isSampled');
    for (const item of observed) {
      expect(item.meta.session?.attributes ?? {}).not.toHaveProperty('isSampled');
    }
    expect(stored().sessionMeta.attributes).not.toHaveProperty('isSampled');
    expect(stored().isSampled).toBe(decision);
    faro.instrumentations.remove(instrumentation);
    const legacy = initializeFaro(
      mockConfig({
        instrumentations: [new SessionInstrumentation()],
        sessionTracking: { enabled: true, persistent, sampler },
      })
    );
    instances.push(legacy);
    expect(legacy.api.getSession()).toMatchObject({ id: 'a', attributes: { isSampled: String(decision) } });
    expect(sampler).not.toHaveBeenCalled();
  });

  it('does not assign a legacy boolean for an undecided or still triggerable miss', () => {
    const { stored, updates } = setup(persistent);
    expect(stored()).not.toHaveProperty('isSampled');
    updates.update(stored(), { sampling: 'eligible', view: { ...dropped, triggerable: true } });
    expect(stored()).not.toHaveProperty('isSampled');
    updates.update(stored(), { sampling: 'chosen', view: kept });
    expect(stored().isSampled).toBe(true);
  });

  it('restarts on malformed storage and removes legacy activity and metadata listeners on teardown', () => {
    const storage = persistent ? window.localStorage : window.sessionStorage;
    storage.setItem(STORAGE_KEY, '{bad');
    const session = new SessionInstrumentation();
    const faro = initializeFaro(
      mockConfig({
        instrumentations: [session],
        sessionTracking: { enabled: true, persistent, samplingRate: 1 },
      })
    );
    instances.push(faro);
    expect(faro.api.getSession()?.id).toBeTruthy();
    expect(JSON.parse(storage.getItem(STORAGE_KEY)!).sessionId).toBe(faro.api.getSession()?.id);
    faro.instrumentations.remove(session);
    jest.advanceTimersByTime(2000);
    const writes = jest.spyOn(Storage.prototype, 'setItem');
    jest.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    faro.api.setSession({ id: 'after-removal' });
    expect(writes).not.toHaveBeenCalled();
  });

  it('cancels a halted action on replacement without reporting completion in the successor', () => {
    const { faro, observed, transport } = setup(persistent);
    const action = faro.api.startUserAction('checkout') as UserActionInternalInterface;
    faro.api.pushError(new Error('checkout'));
    action.halt();
    faro.api.setSession({ id: 'b' });
    action.end();
    expect(observed.some((item) => 'name' in item.payload && item.payload.name === 'faro.user.action')).toBe(false);
    expect(
      transport.items.filter((item) => item.type === TransportItemType.EXCEPTION).map((item) => item.meta.session?.id)
    ).toEqual(['a']);
  });

  it('releases pre-hide items once and associates only later items with a surviving action', () => {
    const { faro, held, transport } = setup(persistent);
    const action = faro.api.startUserAction('checkout') as UserActionInternalInterface;
    faro.api.pushError(new Error('checkout'));
    window.dispatchEvent(new Event('pagehide'));
    window.dispatchEvent(new Event('pageshow'));
    faro.api.pushEvent('after-pageshow');
    action.end();
    held.splice(0).forEach((send) => send());
    const errors = transport.items.filter((item) => item.type === TransportItemType.EXCEPTION);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.payload).not.toHaveProperty('action');
    expect(
      transport.items.find((item) => 'name' in item.payload && item.payload.name === 'after-pageshow')?.payload
    ).toMatchObject({ action: { name: 'checkout' } });
  });

  it('coalesces compact updates and trigger misses without waking consumers and persists through activity and reload', () => {
    const { faro, instrumentation, updates, stored, created } = setup(persistent);
    const owner = stored();
    const notify = jest.fn();
    getInternalMetas(faro.metas).addSessionSamplingListener(notify);
    const writes = jest.spyOn(Storage.prototype, 'setItem');
    for (let i = 1; i <= 500; i++) {
      expect(updates.update(owner, { sampling: { revision: i }, view: pending })).toBe('queued');
    }
    expect(writes).not.toHaveBeenCalled();
    jest.advanceTimersByTime(STORAGE_UPDATE_DELAY);
    expect(writes).toHaveBeenCalledTimes(1);
    expect(stored().sampling).toEqual({ revision: 500 });
    const miss = { revision: 500, fired: ['miss'] };
    updates.update(owner, { sampling: miss, view: pending });
    window.dispatchEvent(new Event('pagehide'));
    expect(stored().sampling).toEqual(miss);
    expect(notify).not.toHaveBeenCalled();
    jest.advanceTimersByTime(2000);
    faro.api.pushEvent('fresh');
    expect(stored().sampling).toEqual(miss);
    faro.instrumentations.remove(instrumentation);
    faro.instrumentations.add(instrumentation);
    expect(created[1]?.sampling).toEqual(miss);
  });

  it('persists a changed view immediately, preserves other fields, and rejects stale or expired writes', () => {
    const { faro, updates, stored, storage } = setup(persistent);
    const internal = getInternalMetas(faro.metas);
    const owner = stored();
    storage.setItem(STORAGE_KEY, JSON.stringify({ ...owner, differentField: 42 }));
    const notify = jest.fn();
    internal.addSessionSamplingListener(notify);
    expect(updates.read(owner)).toMatchObject({ differentField: 42 });
    expect(updates.update(owner, { sampling: 'saved', view: kept })).toBe('saved');
    expect(stored()).toMatchObject({ sampling: 'saved', differentField: 42, lastActivity: owner.lastActivity });
    expect(internal.getSessionSamplingView('a')).toEqual(kept);
    expect(internal.getSessionSamplingState('a')).toEqual({ outcome: 'kept', replay: 'kept' });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(updates.update({ ...owner, started: owner.started - 1 }, { sampling: 'late', view: pending })).toBe('stale');
    jest.advanceTimersByTime(SESSION_INACTIVITY_TIME);
    expect(updates.update(owner, { sampling: 'expired', view: pending })).toBe('stale');
    expect(stored().sampling).toBe('saved');
    faro.api.pushEvent('rotate');
    expect(updates.update(owner, { sampling: 'old', view: kept })).toBe('stale');
  });

  it('does not replace another tab’s decision with a delayed snapshot', () => {
    const { updates, stored, storage, faro } = setup(persistent);
    const owner = stored();
    updates.update(owner, { sampling: 'queued', view: pending });
    storage.setItem(STORAGE_KEY, JSON.stringify({ ...owner, sampling: 'accepted' }));
    const write = jest.spyOn(Storage.prototype, 'setItem');
    jest.advanceTimersByTime(STORAGE_UPDATE_DELAY);
    expect(stored().sampling).toBe('accepted');
    expect(write).not.toHaveBeenCalled();
    expect(getInternalMetas(faro.metas).getSessionSamplingView('a')).toEqual(kept);
  });

  it('reports a failed write and publishes the active view in memory', () => {
    const { updates, stored, instrumentation, faro } = setup(persistent);
    const owner = stored();
    const warning = jest.spyOn(instrumentation, 'logWarn').mockImplementation(() => undefined);
    jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    expect(updates.update(owner, { sampling: 'lost', view: kept })).toBe('failed');
    expect(warning).toHaveBeenCalledTimes(1);
    expect(stored().sampling).toEqual('waiting');
    expect(getInternalMetas(faro.metas).getSessionSamplingView('a')).toEqual(kept);
  });

  it('never sends a pending release twice or after teardown', () => {
    const { faro, instrumentation, held, transport } = setup(persistent);
    faro.api.pushEvent('old-owner');
    const [approved, pendingRelease] = held;
    approved!();
    approved!();
    expect(transport.items).toHaveLength(1);
    faro.instrumentations.remove(instrumentation);
    faro.instrumentations.add(instrumentation);
    pendingRelease!();
    expect(transport.items).toHaveLength(1);
  });

  it('keeps customer filtering and records a rejected item at capture', () => {
    const { faro, transport, held, stored } = setup(persistent);
    const reject = jest.fn(() => null);
    faro.transports.addBeforeSendHooks(reject);
    jest.advanceTimersByTime(2000);
    faro.api.pushEvent('filtered');
    const captured = stored().lastActivity;
    expect(captured).toBe(Date.now());
    jest.advanceTimersByTime(2000);
    held.splice(0).forEach((send) => send());
    expect(stored().lastActivity).toBe(captured);
    expect(reject).toHaveBeenCalledTimes(2);
    expect(transport.items).toHaveLength(0);
  });

  it('records held activity on capture, never on release, and still expires an idle session', () => {
    const { faro, stored, held } = setup(persistent);
    for (let i = 0; i < 20; i++) {
      jest.advanceTimersByTime(60_000);
      faro.api.pushEvent(String(i));
    }
    expect(stored()).toMatchObject({ sessionId: 'a', lastActivity: Date.now() });
    const lastActivity = stored().lastActivity;
    jest.advanceTimersByTime(2000);
    held.splice(0).forEach((send) => send());
    expect(stored().lastActivity).toBe(lastActivity);
    jest.advanceTimersByTime(SESSION_INACTIVITY_TIME);
    faro.api.pushEvent('after-idle');
    expect(stored().sessionId).not.toBe('a');
  });
});

it.each(['storage', 'visibility'])(
  'adopts a same-id decision on %s without another write or lifecycle event',
  (source) => {
    const { faro, stored, storage, created, observed, instrumentation } = setup(true);
    const internal = getInternalMetas(faro.metas);
    const publish = jest.fn();
    internal.addSessionSamplingListener(publish);
    const replace = jest.spyOn(faro.api, 'setSession');
    storage.setItem(STORAGE_KEY, JSON.stringify({ ...stored(), sampling: 'accepted' }));
    const write = jest.spyOn(Storage.prototype, 'setItem');
    jest.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    const notify = () =>
      source === 'storage'
        ? window.dispatchEvent(
            new StorageEvent('storage', {
              key: STORAGE_KEY,
              storageArea: window.localStorage,
              newValue: 'ignore this stale value',
            })
          )
        : document.dispatchEvent(new Event('visibilitychange'));
    notify();
    notify();
    expect(internal.getSessionSamplingView('a')).toEqual(kept);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(replace).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(created).toHaveLength(1);
    expect(observed).toHaveLength(1);
    faro.instrumentations.remove(instrumentation);
    publish.mockClear();
    const read = jest.spyOn(Storage.prototype, 'getItem');
    notify();
    expect(read).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  }
);

it('finishes only the sending instance when Fetch receives a session-invalid response', async () => {
  const first = setup(false);
  const second = setup(true);
  const transport = new FetchTransport({ url: 'https://collector.test/collect', requestTimeoutMs: 0 });
  first.faro.transports.add(transport);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = jest.fn().mockResolvedValue({
    status: 202,
    headers: { get: (name: string) => (name === 'X-Faro-Session-Status' ? 'invalid' : null) },
    text: async () => '',
  });
  try {
    await transport.send([first.observed[0]!]);
    expect(first.ended.map((session) => session.id)).toEqual(['a']);
    expect(first.faro.api.getSession()?.id).not.toBe('a');
    expect(second.faro.api.getSession()?.id).toBe('a');
    expect(second.created).toHaveLength(1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

it('does not overwrite a new shared owner when an unrelated meta changes before the storage event', () => {
  const { faro, stored, storage } = setup(true);
  const other = { ...stored(), sessionId: 'b', sessionMeta: { id: 'b' } };
  storage.setItem(STORAGE_KEY, JSON.stringify(other));
  faro.api.setUser({ id: 'updated' });
  expect(stored()).toEqual(other);
  window.dispatchEvent(new StorageEvent('storage', { key: STORAGE_KEY, storageArea: window.localStorage }));
  expect(faro.api.getSession()?.id).toBe('b');
});

it('defers installing the owner until prerender activation', () => {
  const descriptor = Object.getOwnPropertyDescriptor(document, 'prerendering');
  let prerendering = true;
  Object.defineProperty(document, 'prerendering', { configurable: true, get: () => prerendering });
  try {
    const { faro, observed, created, stored } = setup(false);
    faro.api.pushEvent('speculative');
    expect(stored()).toBeNull();
    expect(created).toHaveLength(0);
    expect(observed).toHaveLength(0);
    prerendering = false;
    document.dispatchEvent(new Event('prerenderingchange'));
    expect(created).toHaveLength(1);
    expect(observed).toHaveLength(1);
    expect(stored().sampling).toBe('waiting');
  } finally {
    if (descriptor) {
      Object.defineProperty(document, 'prerendering', descriptor);
    } else {
      Reflect.deleteProperty(document, 'prerendering');
    }
  }
});

it('can resume after another tab replaces an initially incompatible record', () => {
  const original = {
    sessionId: 'a',
    started: Date.now(),
    lastActivity: Date.now(),
    sessionMeta: { id: 'a' },
    sampling: 'incompatible',
  };
  window.localStorage.setItem(STORAGE_KEY, JSON.stringify(original));
  const { faro, stored, storage, observed, created } = setup(true);
  faro.api.pushEvent('blocked');
  expect(observed).toEqual([]);
  expect(created).toEqual([]);
  expect(stored()).toEqual(original);

  storage.setItem(STORAGE_KEY, JSON.stringify({ ...original, sampling: 'waiting' }));
  window.dispatchEvent(new StorageEvent('storage', { key: STORAGE_KEY, storageArea: storage }));
  faro.api.pushEvent('resumed');
  expect(created).toHaveLength(1);
  expect(observed).toHaveLength(1);
  expect(observed[0]?.payload).toMatchObject({ name: 'resumed' });
});

it('declines incompatible shared state without rotating, writing, or observing more events', () => {
  const { faro, stored, storage, observed, created } = setup(true);
  storage.setItem(
    STORAGE_KEY,
    JSON.stringify({ ...stored(), sessionId: 'b', sessionMeta: { id: 'b' }, sampling: 'incompatible' })
  );
  const write = jest.spyOn(Storage.prototype, 'setItem');
  window.dispatchEvent(new StorageEvent('storage', { key: STORAGE_KEY, storageArea: window.localStorage }));
  jest.advanceTimersByTime(2000);
  faro.api.pushEvent('after-incompatible');
  faro.api.setUser({ id: 'updated' });
  expect(observed).toHaveLength(1);
  expect(created).toHaveLength(1);
  expect(write).not.toHaveBeenCalled();
});

function storageChanged() {
  window.dispatchEvent(new StorageEvent('storage', { key: STORAGE_KEY, storageArea: window.localStorage }));
}

it.each(['timer', 'storage', 'pagehide'])('repairs a queued conflict once via %s', (source) => {
  const merged = { sampling: { fired: ['other', 'mine'] }, view: pending };
  const adopt = jest.fn(() => ({ retry: merged }));
  const { stored, storage, updates } = setup(true, true, { adopt });
  const owner = stored();
  const proposal = { sampling: { fired: ['mine'] }, view: pending };
  expect(updates.update(owner, proposal)).toBe('queued');
  const other = { ...owner, sampling: { fired: ['other'] } };
  storage.setItem(STORAGE_KEY, JSON.stringify(other));
  const write = jest.spyOn(Storage.prototype, 'setItem');
  if (source === 'storage') {
    storageChanged();
  } else if (source === 'pagehide') {
    window.dispatchEvent(new Event('pagehide'));
  }
  jest.advanceTimersByTime(5 * STORAGE_UPDATE_DELAY);
  storageChanged();
  expect(adopt).toHaveBeenCalledTimes(1);
  expect(adopt).toHaveBeenCalledWith(other, proposal);
  expect(write).toHaveBeenCalledTimes(1);
  expect(stored().sampling).toEqual(merged.sampling);
});

it('resolves a changed view synchronously before a storage event reaches the tab', () => {
  const upgrade = { sampling: 'merged', view: kept };
  const adopt = jest.fn(() => ({ retry: upgrade }));
  const { stored, storage, updates, faro } = setup(true, true, { adopt });
  const owner = stored();
  const other = { ...owner, sampling: 'rum-only', isSampled: true };
  storage.setItem(STORAGE_KEY, JSON.stringify(other));
  const seen = updates.read(owner)!;
  expect(seen).toEqual(other);
  expect(adopt).not.toHaveBeenCalled();
  expect(updates.update(seen, upgrade)).toBe('saved');
  expect(adopt).toHaveBeenCalledWith(other, upgrade);
  expect(stored().sampling).toBe('merged');
  expect(getInternalMetas(faro.metas).getSessionSamplingView('a')).toEqual(kept);
  storageChanged();
  expect(adopt).toHaveBeenCalledTimes(1);
});

it('allows inspection during adoption but rejects reentrant updates', () => {
  let api: SamplingStorage;
  const adopt = jest.fn((observed: FaroUserSession) => {
    expect(api.read(observed)).toEqual(observed);
    expect(api.update(observed, { sampling: 'recursive', view: kept })).toBe('stale');
    return kept;
  });
  const { stored, storage, updates } = setup(true, true, { adopt });
  api = updates;
  const owner = stored();
  updates.update(owner, { sampling: 'queued', view: pending });
  storage.setItem(STORAGE_KEY, JSON.stringify({ ...owner, sampling: 'other' }));
  storageChanged();
  jest.advanceTimersByTime(5 * STORAGE_UPDATE_DELAY);
  expect(adopt).toHaveBeenCalledTimes(1);
  expect(stored().sampling).toBe('other');
});

it('accepts a stored decision without writing the competing proposal', () => {
  const { stored, storage, updates, faro } = setup(true);
  const owner = stored();
  const other = { ...owner, sampling: 'accepted', isSampled: true };
  storage.setItem(STORAGE_KEY, JSON.stringify(other));
  expect(updates.update(owner, { sampling: 'competing', view: dropped })).toBe('adopted');
  expect(stored()).toEqual(other);
  expect(getInternalMetas(faro.metas).getSessionSamplingView('a')).toEqual(kept);
});

it('checks for a decision on page hide with no pending update or storage event', () => {
  const { stored, storage, faro } = setup(true);
  const other = { ...stored(), sampling: 'accepted', isSampled: true };
  storage.setItem(STORAGE_KEY, JSON.stringify(other));
  window.dispatchEvent(new Event('pagehide'));
  expect(getInternalMetas(faro.metas).getSessionSamplingView('a')).toEqual(kept);
  expect(stored()).toEqual(other);
});

it('suppresses only this tab when adoption declines after a keep and resumes on a validated decision', () => {
  const { faro, stored, storage, updates, observed, held, transport } = setup(true);
  const internal = getInternalMetas(faro.metas);
  const before = stored();
  const views: unknown[] = [];
  internal.addSessionSamplingListener(() => views.push(internal.getSessionSamplingView('a')));
  expect(updates.update(before, { sampling: 'accepted', view: kept })).toBe('saved');
  const decided = stored();
  const release = () => held.splice(0).forEach((send) => send());
  faro.api.pushEvent('kept');
  release();
  const sent = transport.items.length;
  expect(sent).toBeGreaterThan(0);
  storage.setItem(STORAGE_KEY, JSON.stringify(before));
  storageChanged();
  jest.advanceTimersByTime(2 * STORAGE_UPDATE_DELAY);
  faro.api.pushEvent('during-conflict');
  release();
  expect(views).toEqual([kept, dropped]);
  expect(stored()).toEqual(before);
  expect(observed.some((item) => 'name' in item.payload && item.payload.name === 'during-conflict')).toBe(false);
  expect(transport.items).toHaveLength(sent);
  storage.setItem(STORAGE_KEY, JSON.stringify(decided));
  storageChanged();
  faro.api.pushEvent('after-recovery');
  release();
  expect(views).toEqual([kept, dropped, kept]);
  expect(transport.items).toHaveLength(sent + 1);
  expect(transport.items[sent]?.payload).toMatchObject({ name: 'after-recovery' });
});

it('resumes a replacement that reuses the same ID under a different start time', () => {
  const { faro, stored, storage, updates, created } = setup(true);
  const old = stored();
  jest.advanceTimersByTime(2000);
  const replacement = { ...old, started: Date.now(), lastActivity: Date.now(), sampling: 'successor' };
  storage.setItem(STORAGE_KEY, JSON.stringify(replacement));
  faro.api.setSession({ id: old.sessionId, attributes: { plan: 'old' } });
  expect(stored()).toEqual(replacement);
  storageChanged();
  expect(created).toHaveLength(2);
  expect(created[1]?.started).toBe(replacement.started);
  expect(updates.update(old, { sampling: 'old', view: kept })).toBe('stale');
  expect(updates.update(replacement, { sampling: 'accepted', view: kept })).toBe('saved');
});

it('repairs a stale activity write only on an explicit same-owner retry', () => {
  const retry = { sampling: 'newer', view: kept };
  const adopt = jest.fn(() => ({ retry }));
  const { stored, storage, updates, faro } = setup(true, true, { adopt });
  const before = stored();
  const notify = jest.fn();
  getInternalMetas(faro.metas).addSessionSamplingListener(notify);
  expect(updates.update(before, retry)).toBe('saved');
  // Simulate another tab finishing a whole-record write after we saved.
  const older = { ...before, lastActivity: before.lastActivity + 1, unrelated: true };
  storage.setItem(STORAGE_KEY, JSON.stringify(older));
  storageChanged();
  storageChanged();
  expect(adopt).toHaveBeenCalledTimes(1);
  expect(stored()).toMatchObject({ sampling: 'newer', lastActivity: older.lastActivity, unrelated: true });
  expect(notify).toHaveBeenCalledTimes(1);
});

it.each(['owner', 'decision'])('revalidates a conflict repair if the %s changed again', (change) => {
  const adopt = jest.fn((observed: FaroUserSession) => {
    window.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        ...observed,
        sampling: 'concurrent',
        started: observed.started + (change === 'owner' ? 1 : 0),
      })
    );
    return { retry: { sampling: 'mine', view: kept } };
  });
  const { faro, stored, storage } = setup(true, true, { adopt });
  storage.setItem(STORAGE_KEY, JSON.stringify({ ...stored(), sampling: 'older' }));
  storageChanged();
  expect(stored().sampling).toBe('concurrent');
  expect(getInternalMetas(faro.metas).getSessionSamplingView('a')).toEqual(dropped);
  expect(adopt).toHaveBeenCalledTimes(1);
});

it.each(['activity', 'metadata'])('keeps a decision made between a %s read and write', (source) => {
  const { faro, stored, updates, storage } = setup(true);
  const owner = stored();
  const fetch = Storage.prototype.getItem;
  let reads = 0;
  let written = false;
  jest.advanceTimersByTime(2000);
  jest.spyOn(Storage.prototype, 'getItem').mockImplementation(function (this: Storage, key) {
    const value = fetch.call(this, key);
    if (this === storage && key === STORAGE_KEY && ++reads === (source === 'activity' ? 2 : 1)) {
      written = updates.update(owner, { sampling: 'decision', view: kept }) === 'saved';
    }
    return value;
  });
  if (source === 'activity') {
    faro.api.pushEvent('activity');
    expect(stored().lastActivity).toBe(Date.now());
  } else {
    faro.api.setSession({ id: 'a', attributes: { plan: 'updated' } });
    expect(stored().sessionMeta.attributes.plan).toBe('updated');
  }
  expect(written).toBe(true);
  expect(stored()).toMatchObject({ sampling: 'decision', isSampled: true });
});

it('keeps tab observations out of the session record during activity and adoption', () => {
  const tabA = setup(true, true, { adopt: () => pending });
  const tabB = setup(true, true, { adopt: () => pending });
  const owner = tabA.stored();
  for (let i = 0; i < 500; i++) {
    tabA.faro.api.pushEvent('resource-' + i);
  }
  tabB.faro.api.pushError(new Error('tab-b-only'));
  // An untyped adapter attempting to serialize either tab's queue must fail at the shared boundary.
  for (const tab of [tabA, tabB]) {
    const full = { pending: tab.observed } as unknown as SamplingSnapshot['sampling'];
    expect(tab.updates.update(owner, { sampling: full, view: pending })).toBe('invalid');
  }
  jest.advanceTimersByTime(STORAGE_UPDATE_DELAY);
  expect(tabA.stored().sampling).toEqual(owner.sampling);
  expect(tabA.updates.update(owner, { sampling: { fired: ['miss'] }, view: pending })).toBe('queued');
  jest.advanceTimersByTime(STORAGE_UPDATE_DELAY);
  storageChanged();
  const write = jest.spyOn(Storage.prototype, 'setItem');
  for (let i = 0; i < 10; i++) {
    jest.advanceTimersByTime(1000);
    tabB.faro.api.pushEvent('event-' + i);
  }
  expect(tabB.stored().sampling).toEqual({ fired: ['miss'] });
  expect(write.mock.calls).toHaveLength(10);
  expect(write.mock.calls.every(([, value]) => value.length < 500)).toBe(true);
});

it('uses the in-memory session if storage is disabled at startup, and still enforces expiry', () => {
  jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new Error('disabled');
  });
  jest.isolateModules(() => {
    const { initializeFaro } = require('@grafana/faro-core') as typeof import('@grafana/faro-core');
    const { getInternalMetas } = require('@grafana/faro-core/internal') as typeof import('@grafana/faro-core/internal');
    const { mockConfig } =
      require('@grafana/faro-core/src/testUtils') as typeof import('@grafana/faro-core/src/testUtils');
    const { SessionInstrumentation } = require('./instrumentation') as typeof import('./instrumentation');
    const { setSamplingAdapter } = require('./samplingAdapter') as typeof import('./samplingAdapter');
    const session = new SessionInstrumentation();
    const warning = jest.spyOn(session, 'logWarn').mockImplementation(() => undefined);
    let updates!: SamplingStorage;
    let owner!: FaroUserSession;
    setSamplingAdapter(session, (store) => {
      updates = store;
      return {
        resume: () => 'accept',
        adopt: () => undefined,
        start(user) {
          owner = user;
          return { sampling: 'waiting', view: pending };
        },
        intercept: (item, next) => next(item),
        finish: () => undefined,
      };
    });
    const faro = initializeFaro(
      mockConfig({ instrumentations: [session], sessionTracking: { enabled: true, persistent: true } })
    );
    instances.push(faro);
    expect(updates.update(owner, { sampling: 'kept', view: kept })).toBe('unavailable');
    const view = () => getInternalMetas(faro.metas).getSessionSamplingView(owner.sessionId);
    expect(view()).toEqual(kept);
    expect(warning).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(SESSION_INACTIVITY_TIME);
    expect(updates.update(owner, { sampling: 'too late', view: dropped })).toBe('stale');
    expect(view()).toEqual(kept);
  });
});
