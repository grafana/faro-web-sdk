import { initializeFaro, type TransportItem } from '@grafana/faro-core';
import { getInternalMetas } from '@grafana/faro-core/internal';
import { mockConfig } from '@grafana/faro-core/src/testUtils';

import { adaptiveDelivery } from './adaptiveDelivery';
import { FetchTransport } from './transport';

// Test-only bridge. Core runs its normal hooks before handing each group to
// this destination. Fetch still owns preparation, admission and delivery.
class TestDestination extends FetchTransport {
  readonly groups: TransportItem[][] = [];

  override async send(items: TransportItem[]): Promise<void> {
    this.groups.push(items);
  }
}

function setup(concurrency = 1) {
  const destination = new TestDestination({ url: 'https://example.test/collect', bufferSize: 2, concurrency });
  const faro = initializeFaro(mockConfig({ transports: [destination], batching: { enabled: false } }));
  const held: Array<() => void> = [];
  const hooks: string[] = [];
  let verdict: 'pending' | 'keep' | 'drop' = 'pending';
  const remove = getInternalMetas(faro.metas).setInterceptor((item, next) => {
    if (verdict === 'pending') {
      held.push(() => next(item));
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
    groups: destination.groups,
    push: (name: string) => faro.api.pushEvent(name),
    decide(result: 'keep' | 'drop') {
      verdict = result;
      const pending = held.splice(0);
      if (result === 'keep') {
        pending.forEach((release) => release());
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
    jest.useRealTimers();
  });

  it('holds until keep, runs hooks once and admits live events behind a saturated backlog', async () => {
    const adapter = setup();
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
