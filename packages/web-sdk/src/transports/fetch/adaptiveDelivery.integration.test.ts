import type { Config, TransportBody, TransportItem } from '@grafana/faro-core';
import { getInternalMetas } from '@grafana/faro-core/internal';
import { MockTransport } from '@grafana/faro-core/src/testUtils';

import { initializeFaro } from '../../initialize';

import { adaptiveDelivery } from './adaptiveDelivery';
import { releaseAdaptiveItems } from './adaptiveRelease';
import { FetchTransport } from './transport';

// Test bridge. Live items enter through send after ordinary Core batching.
// Held items enter the same FIFO directly after the keep decision.
class TestDestination extends FetchTransport {
  readonly groups: TransportItem[][] = [];

  override async send(items: TransportItem[]): Promise<void> {
    this.groups.push(items);
  }
}

function setup(concurrency = 1, batching?: Config['batching']) {
  const destination = new TestDestination({ url: 'https://example.test/collect', bufferSize: 2, concurrency });
  const faro = initializeFaro({
    app: { name: 'test' },
    isolate: true,
    preventGlobalExposure: true,
    instrumentations: [],
    metas: [],
    transports: [destination],
    sessionTracking: { enabled: false },
    batching,
  });
  const held: TransportItem[] = [];
  const hooks: string[] = [];
  let verdict: 'pending' | 'keep' | 'drop' = 'pending';
  const remove = getInternalMetas(faro.metas).setInterceptor((item, next) => {
    if (verdict === 'pending') {
      held.push(item);
    } else if (verdict === 'keep') {
      next(item);
    }
  });
  faro.transports.addBeforeSendHooks((item) => {
    if ('name' in item.payload) {
      hooks.push(item.payload.name);
      if (item.payload.name === 'filtered') {
        return null;
      }
    }
    return item;
  });
  const controller = new AbortController();
  const drain = adaptiveDelivery.get(destination)!;
  return {
    hooks,
    faro,
    held,
    groups: destination.groups,
    push: (name: string) => faro.api.pushEvent(name),
    decide(result: 'keep' | 'drop') {
      verdict = result;
      const pending = held.splice(0);
      if (result === 'keep') {
        releaseAdaptiveItems(faro, pending, (transport, group) => {
          if (transport === destination) {
            destination.groups.push(group);
          } else {
            transport.send(transport.isBatched() ? group : group[0]!);
          }
        });
      }
    },
    async flush() {
      const result = await drain(destination.groups, faro.transports.isPaused, controller.signal);
      if (result === 'unsupported') {
        // Explicit terminal refusal in this fixture. Never retry invalid settings.
        const discarded = destination.groups.splice(0).flat().length;
        throw new Error(`Unsupported delivery settings, discarded ${discarded} items`);
      }
      return result;
    },
    close() {
      controller.abort();
      remove();
      faro.pause();
    },
  };
}

describe('adaptive release through Core and Fetch', () => {
  const original = globalThis.fetch;
  const network = jest.fn(async (_url: string, _init: RequestInit) => ({
    status: 202,
    headers: { get: () => null },
    text: async () => '',
  }));
  const sent = () =>
    network.mock.calls.flatMap(([, init]) =>
      JSON.parse(String(init.body)).events.map((event: { name: string }) => event.name)
    );

  beforeEach(() => {
    jest.useFakeTimers();
    network.mockClear();
    Object.assign(globalThis, { fetch: network });
  });

  afterEach(() => {
    Object.assign(globalThis, { fetch: original });
    jest.clearAllTimers();
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('holds until keep, runs hooks once and admits live events behind a saturated backlog', async () => {
    const adapter = setup(1, { enabled: false });
    let unblock!: () => void;
    const gate = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    network.mockImplementationOnce(async () => {
      await gate;
      return { status: 202, headers: { get: () => null }, text: async () => '' };
    });
    try {
      const names = Array.from({ length: 40 }, (_, i) => 'held-' + i);
      names.forEach(adapter.push);
      adapter.push('filtered');
      expect(adapter.hooks).toEqual([]);
      expect(network).not.toHaveBeenCalled();
      adapter.decide('keep');
      const draining = adapter.flush();
      await jest.advanceTimersByTimeAsync(0);
      expect(sent()).toEqual(['held-0']);
      expect(adapter.groups).toHaveLength(38);
      adapter.push('live');
      expect(adapter.groups).toHaveLength(39);
      unblock();
      await jest.advanceTimersByTimeAsync(0);
      expect(await draining).toBe('drained');
      await jest.advanceTimersByTimeAsync(0);
      expect(adapter.hooks).toEqual([...names, 'filtered', 'live']);
      expect(sent()).toEqual([...names, 'live']);
      expect(adapter.groups).toHaveLength(0);
    } finally {
      unblock();
      adapter.close();
    }
  });

  it.each([
    [undefined, 1],
    [50, 20],
    [37, 28],
  ])('releases 1,000 events with itemLimit %s in %i requests', async (itemLimit, requests) => {
    const adapter = setup(1, itemLimit === undefined ? undefined : { itemLimit });
    try {
      const names = Array.from({ length: 1000 }, (_, i) => 'held-' + i);
      names.forEach(adapter.push);
      expect(adapter.hooks).toEqual([]);
      adapter.decide('keep');
      expect(adapter.groups).toHaveLength(requests);
      expect(await adapter.flush()).toBe('drained');
      await jest.advanceTimersByTimeAsync(0);
      expect(network).toHaveBeenCalledTimes(requests!);
      expect(adapter.hooks).toEqual(names);
      expect(sent()).toEqual(names);

      // Live traffic still uses the configured limit and timer.
      const limit = itemLimit ?? 50;
      for (let i = 0; i <= limit; i++) {
        adapter.push('live-' + i);
      }
      expect(adapter.groups.map((group) => group.length)).toEqual([limit]);
      await jest.advanceTimersByTimeAsync(300);
      expect(adapter.groups.map((group) => group.length)).toEqual([limit, 1]);
    } finally {
      adapter.close();
    }
  });

  it('runs hooks once in capture order before grouping by final view and transport fan-out', async () => {
    const adapter = setup();
    const mirror = new MockTransport();
    const instant = new MockTransport();
    instant.isBatched = () => false;
    const instantSend = jest.spyOn(instant, 'send').mockImplementation(() => {});
    adapter.faro.transports.add(mirror, instant);
    try {
      for (const [view, name] of [
        ['A', 'one'],
        ['B', 'two'],
        ['A', 'three'],
        ['A', 'four'],
      ] as const) {
        adapter.faro.api.setView({ name: view });
        adapter.push(name);
      }
      adapter.faro.transports.addBeforeSendHooks((item) => {
        if ('name' in item.payload && item.payload.name === 'four') {
          return { ...item, meta: { ...item.meta, view: { name: 'B' } } };
        }
        return item;
      });
      adapter.decide('keep');
      await adapter.flush();
      await jest.advanceTimersByTimeAsync(0);
      expect(adapter.hooks).toEqual(['one', 'two', 'three', 'four']);
      expect(mirror.items.map((item) => item.meta.view?.name)).toEqual(['A', 'A', 'B', 'B']);
      expect(instantSend.mock.calls.map(([item]) => item)).toMatchObject(
        adapter.hooks.map((name) => ({ payload: { name } }))
      );
      const bodies: TransportBody[] = network.mock.calls.map(([, init]) => JSON.parse(String(init.body)));
      expect(bodies.map((body) => [body.meta.view?.name, body.events?.map((e) => e.name)])).toEqual([
        ['A', ['one', 'three']],
        ['B', ['two', 'four']],
      ]);
    } finally {
      adapter.close();
    }
  });

  it('isolates writable verdicts and separates restored owners even when hooks remove their session', () => {
    const adapter = setup();
    const verdict = { replay: false };
    try {
      const ownerA = { session: { id: 'A' }, sampling: verdict };
      const ownerB = { session: { id: 'B' }, sampling: verdict };
      for (const name of ['one', 'two', 'three']) {
        adapter.push(name);
      }
      adapter.held.forEach((item, index) => {
        item.meta = index === 2 ? ownerB : ownerA;
      });
      adapter.faro.transports.addBeforeSendHooks((item) => {
        const meta = item.meta as typeof item.meta & { sampling: typeof verdict };
        if ('name' in item.payload && item.payload.name === 'one') {
          meta.sampling.replay = true;
        }
        delete meta.session;
        return item;
      });
      adapter.decide('keep');
      expect(verdict.replay).toBe(false);
      expect(ownerA.session.id).toBe('A');
      expect(adapter.groups.map((group) => group.map((item) => item.meta))).toEqual([
        [{ sampling: { replay: true } }],
        [{ sampling: { replay: false } }],
        [{ sampling: { replay: false } }],
      ]);
    } finally {
      adapter.close();
    }
  });

  it('hands off the tail immediately on pagehide without waiting for a timer', async () => {
    const adapter = setup(1, { itemLimit: 50 });
    try {
      const names = Array.from({ length: 51 }, (_, i) => 'held-' + i);
      names.forEach(adapter.push);
      window.dispatchEvent(new Event('pagehide'));
      adapter.decide('keep');
      expect(adapter.groups.map((group) => group.length)).toEqual([50, 1]);
      await adapter.flush();
      await jest.advanceTimersByTimeAsync(0);
      expect(sent()).toEqual(names);
      expect(network.mock.calls.every(([, options]) => options.keepalive)).toBe(true);
      await jest.advanceTimersByTimeAsync(300);
      expect(adapter.groups).toHaveLength(0);
      expect(sent()).toEqual(names);
    } finally {
      adapter.close();
    }
  });

  it('retries a rejected bulk body as smaller requests without re-running hooks', async () => {
    const adapter = setup();
    try {
      const names = ['one', 'two', 'three', 'four'];
      names.forEach(adapter.push);
      adapter.decide('keep');
      network.mockResolvedValueOnce({ status: 413, headers: { get: () => null }, text: async () => '' });
      await adapter.flush();
      await jest.advanceTimersByTimeAsync(0);
      expect(adapter.hooks).toEqual(names);
      expect(network).toHaveBeenCalledTimes(3);
      expect(sent()).toEqual([...names, ...names]);
      expect(network.mock.calls.map(([, init]) => JSON.parse(String(init.body)).events.length)).toEqual([4, 2, 2]);
    } finally {
      adapter.close();
    }
  });

  it('sends nothing for a dropped session', async () => {
    const adapter = setup();
    try {
      adapter.push('held');
      adapter.decide('drop');
      adapter.push('later');
      expect(await adapter.flush()).toBe('drained');
      await jest.advanceTimersByTimeAsync(0);
      expect(adapter.hooks).toEqual([]);
      expect(network).not.toHaveBeenCalled();
    } finally {
      adapter.close();
    }
  });

  it('reports invalid settings once and releases the refused backlog', async () => {
    const adapter = setup(0);
    try {
      adapter.push('one');
      adapter.push('two');
      adapter.decide('keep');
      await expect(adapter.flush()).rejects.toThrow('Unsupported delivery settings, discarded 2 items');
      expect(adapter.groups).toHaveLength(0);
      expect(await adapter.flush()).toBe('drained');
      expect(network).not.toHaveBeenCalled();
    } finally {
      adapter.close();
    }
  });
});
