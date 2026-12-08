/**
 * @jest-environment jsdom
 */
import { initializeFaro } from '../initialize';
import { mockConfig } from '../testUtils';
import { VERSION } from '../version';

import { BaseTransport } from './base';
import { FlushError } from './flush';
import type { FlushOptions } from './flush';
import type { TransportItem } from './types';

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class FlushableBatchedTransport extends BaseTransport {
  readonly version: string = VERSION;
  readonly batches: TransportItem[][] = [];
  readonly flushCalls: Array<FlushOptions | undefined> = [];
  private readonly active = new Set<Promise<void>>();
  private readonly pendingControls: Deferred[] = [];
  private autoResolve = false;

  constructor(readonly name = 'flushable-batched') {
    super();
  }

  setAutoResolve(enabled: boolean): void {
    this.autoResolve = enabled;
  }

  send(items: TransportItem[]): Promise<void> {
    this.batches.push(items);
    if (this.autoResolve) {
      return Promise.resolve();
    }
    const deferred = createDeferred();
    this.pendingControls.push(deferred);
    this.active.add(deferred.promise);
    void deferred.promise.then(
      () => this.active.delete(deferred.promise),
      () => this.active.delete(deferred.promise)
    );
    return deferred.promise.catch(() => undefined);
  }

  async flush(options?: FlushOptions): Promise<void> {
    this.flushCalls.push(options);
    const snapshot = Array.from(this.active);
    await Promise.all(snapshot);
  }

  resolveNext(): void {
    const next = this.pendingControls.shift();
    if (!next) {
      throw new Error('No pending batch to resolve');
    }
    next.resolve();
  }

  rejectNext(error: unknown): void {
    const next = this.pendingControls.shift();
    if (!next) {
      throw new Error('No pending batch to reject');
    }
    next.reject(error);
  }

  override isBatched(): boolean {
    return true;
  }
}

class CustomVoidTransport extends BaseTransport {
  readonly version: string = VERSION;
  readonly sent: TransportItem[][] = [];

  constructor(readonly name = 'custom-void') {
    super();
  }

  send(items: TransportItem | TransportItem[]): void {
    this.sent.push(Array.isArray(items) ? items : [items]);
  }

  override isBatched(): boolean {
    return true;
  }
}

class CustomAsyncTransport extends BaseTransport {
  readonly version: string = VERSION;
  readonly sent: TransportItem[][] = [];
  readonly pending: Deferred[] = [];

  constructor(
    readonly name = 'custom-async',
    private readonly batched = true
  ) {
    super();
  }

  send(items: TransportItem | TransportItem[]): Promise<void> {
    this.sent.push(Array.isArray(items) ? items : [items]);
    const deferred = createDeferred();
    this.pending.push(deferred);
    return deferred.promise;
  }

  override isBatched(): boolean {
    return this.batched;
  }
}

describe('faro.api.flush', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('dispatches buffered telemetry immediately without waiting for batching.sendTimeout', async () => {
    const transport = new FlushableBatchedTransport();
    const faro = initializeFaro(
      mockConfig({
        isolate: true,
        transports: [transport],
        batching: { enabled: true, sendTimeout: 60_000, itemLimit: 50 },
      })
    );

    faro.api.pushLog(['buffered message']);
    expect(transport.batches).toHaveLength(0);

    let resolved = false;
    const flushing = faro.api.flush({ timeoutMs: 5_000 }).then((result) => {
      resolved = true;
      return result;
    });

    expect(transport.batches).toHaveLength(1);
    await Promise.resolve();
    expect(resolved).toBe(false);

    transport.resolveNext();
    const result = await flushing;

    expect(resolved).toBe(true);
    expect(result).toEqual({
      transports: [{ name: 'flushable-batched', status: 'confirmed' }],
    });
  });

  it('dispatches buffered telemetry when batching.sendTimeout is 0', async () => {
    const transport = new FlushableBatchedTransport();
    transport.setAutoResolve(true);

    const faro = initializeFaro(
      mockConfig({
        isolate: true,
        transports: [transport],
        batching: { enabled: true, sendTimeout: 0, itemLimit: 50 },
      })
    );

    faro.api.pushLog(['manual flush only']);
    expect(transport.batches).toHaveLength(0);

    await faro.api.flush();
    expect(transport.batches).toHaveLength(1);
  });

  it('waits for every metadata group dispatched by flush', async () => {
    const transport = new FlushableBatchedTransport();
    const faro = initializeFaro(
      mockConfig({
        isolate: true,
        transports: [transport],
        batching: { enabled: true, sendTimeout: 60_000, itemLimit: 50 },
      })
    );

    faro.api.setPage({ url: 'https://example.test/page-1' });
    faro.api.pushEvent('checkpoint');
    faro.api.setPage({ url: 'https://example.test/page-2' });
    faro.api.pushEvent('incremental');

    let done = false;
    const flushing = faro.api.flush({ timeoutMs: 5_000 }).then(() => {
      done = true;
    });

    expect(transport.batches).toHaveLength(2);

    // Resolve only the second (incremental) group first.
    transport.resolveNext();
    await Promise.resolve();
    await Promise.resolve();
    expect(done).toBe(false);

    transport.resolveNext();
    await flushing;
    expect(done).toBe(true);
  });

  it('does not wait for or fail because of telemetry emitted after the flush boundary', async () => {
    const transport = new FlushableBatchedTransport();
    const faro = initializeFaro(
      mockConfig({
        isolate: true,
        transports: [transport],
        batching: { enabled: false },
      })
    );

    faro.api.pushLog(['before boundary']);
    const firstFlush = faro.api.flush({ timeoutMs: 5_000 });

    // Captured after firstFlush established its boundary.
    faro.api.pushLog(['after boundary']);
    const secondFlush = faro.api.flush({ timeoutMs: 5_000 });

    expect(transport.batches).toHaveLength(2);

    // Fail the post-boundary item while the pre-boundary item succeeds.
    transport.resolveNext();
    await expect(firstFlush).resolves.toEqual({
      transports: [{ name: 'flushable-batched', status: 'confirmed' }],
    });

    const postBoundaryFailure = new Error('post-boundary failed');
    transport.rejectNext(postBoundaryFailure);
    await expect(secondFlush).rejects.toMatchObject({
      name: 'FlushError',
      code: 'delivery-failed',
      failures: [expect.objectContaining({ transport: 'flushable-batched', error: postBoundaryFailure })],
    });
  });

  it('handles overlapping concurrent flush calls without duplicating dispatches', async () => {
    const transport = new FlushableBatchedTransport();
    const faro = initializeFaro(
      mockConfig({
        isolate: true,
        transports: [transport],
        batching: { enabled: true, sendTimeout: 60_000, itemLimit: 50 },
      })
    );

    faro.api.pushLog(['item-1']);
    const flush1 = faro.api.flush({ timeoutMs: 5_000 });
    const flush2 = faro.api.flush({ timeoutMs: 5_000 });

    expect(transport.batches).toHaveLength(1);

    transport.resolveNext();
    const [result1, result2] = await Promise.all([flush1, flush2]);
    expect(result1).toEqual({ transports: [{ name: 'flushable-batched', status: 'confirmed' }] });
    expect(result2).toEqual({ transports: [{ name: 'flushable-batched', status: 'confirmed' }] });
    expect(transport.batches).toHaveLength(1);
  });

  it('respects beforeSend filtering and surfaces synchronous beforeSend dispatch errors', async () => {
    const transport = new FlushableBatchedTransport();
    transport.setAutoResolve(true);

    const dropAll = initializeFaro(
      mockConfig({
        isolate: true,
        transports: [transport],
        batching: { enabled: true, sendTimeout: 60_000, itemLimit: 50 },
        beforeSend: () => null,
      })
    );

    dropAll.api.pushLog(['filtered out']);
    await expect(dropAll.api.flush()).resolves.toEqual({
      transports: [{ name: 'flushable-batched', status: 'confirmed' }],
    });
    expect(transport.batches).toHaveLength(0);

    const hookError = new Error('beforeSend exploded');
    const throwingFaro = initializeFaro(
      mockConfig({
        isolate: true,
        transports: [transport],
        batching: { enabled: true, sendTimeout: 60_000, itemLimit: 50 },
        beforeSend: () => {
          throw hookError;
        },
      })
    );

    throwingFaro.api.pushLog(['boom']);
    await expect(throwingFaro.api.flush()).rejects.toMatchObject({
      name: 'FlushError',
      code: 'delivery-failed',
      failures: [expect.objectContaining({ reason: 'dispatch-failed', error: hookError })],
    });
  });

  it('coordinates multiple transports and collects failures across transports', async () => {
    const transportA = new FlushableBatchedTransport('transport-a');
    const transportB = new FlushableBatchedTransport('transport-b');

    const faro = initializeFaro(
      mockConfig({
        isolate: true,
        transports: [transportA, transportB],
        batching: { enabled: true, sendTimeout: 60_000, itemLimit: 50 },
      })
    );

    faro.api.pushLog(['multi-transport']);
    let settled = false;
    const flushing = faro.api.flush({ timeoutMs: 5_000 }).catch((error) => {
      settled = true;
      return error;
    });

    const failureA = new Error('collector A rejected');
    transportA.rejectNext(failureA);
    await Promise.resolve();
    await Promise.resolve();

    // Still drains transport B within the deadline before settling.
    expect(settled).toBe(false);

    transportB.resolveNext();
    const error = await flushing;

    expect(error).toBeInstanceOf(FlushError);
    expect(error).toMatchObject({
      code: 'delivery-failed',
      failures: [expect.objectContaining({ transport: 'transport-a', error: failureA })],
    });
  });

  it('does not silently equate custom transports without flush() with confirmed acknowledgement', async () => {
    const voidTransport = new CustomVoidTransport('legacy-void');
    const asyncTransport = new CustomAsyncTransport('legacy-async', false);
    const confirmedTransport = new FlushableBatchedTransport('confirmed-http');
    confirmedTransport.setAutoResolve(true);

    const faro = initializeFaro(
      mockConfig({
        isolate: true,
        transports: [confirmedTransport, voidTransport, asyncTransport],
        batching: { enabled: true, sendTimeout: 60_000, itemLimit: 50 },
      })
    );
    const warnSpy = jest.spyOn(faro.internalLogger, 'warn');

    faro.api.pushLog(['hello custom']);
    expect(asyncTransport.sent).toHaveLength(1);
    expect(voidTransport.sent).toHaveLength(0);

    let resolved = false;
    const flushing = faro.api.flush({ timeoutMs: 5_000 }).then((result) => {
      resolved = true;
      return result;
    });

    // Batched void transport has been invoked, but async unbatched transport is still pending.
    expect(voidTransport.sent).toHaveLength(1);
    await Promise.resolve();
    expect(resolved).toBe(false);

    asyncTransport.pending[0]!.resolve();
    const result = await flushing;

    expect(resolved).toBe(true);
    expect(result).toEqual({
      transports: [
        { name: 'confirmed-http', status: 'confirmed' },
        { name: 'legacy-void', status: 'unverified' },
        { name: 'legacy-async', status: 'unverified' },
      ],
    });
    expect(warnSpy).toHaveBeenCalledTimes(2);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('legacy-void'));
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('legacy-async'));

    // Subsequent flushes do not spam duplicate warnings for the same transports.
    await faro.api.flush();
    expect(warnSpy).toHaveBeenCalledTimes(2);
  });

  it('surfaces rejections from custom async transports without flush()', async () => {
    const asyncTransport = new CustomAsyncTransport('legacy-async-failing', true);
    const faro = initializeFaro(
      mockConfig({
        isolate: true,
        transports: [asyncTransport],
        batching: { enabled: true, sendTimeout: 60_000, itemLimit: 50 },
      })
    );

    faro.api.pushLog(['will fail']);
    const flushing = faro.api.flush({ timeoutMs: 5_000 });
    const sendError = new Error('custom send failed');
    asyncTransport.pending[0]!.reject(sendError);

    await expect(flushing).rejects.toMatchObject({
      name: 'FlushError',
      code: 'delivery-failed',
      failures: [expect.objectContaining({ transport: 'legacy-async-failing', error: sendError })],
    });
  });

  it('rejects on deadline expiry without discarding work or leaking timers', async () => {
    const transport = new FlushableBatchedTransport();
    const faro = initializeFaro(
      mockConfig({
        isolate: true,
        transports: [transport],
        batching: { enabled: false },
      })
    );

    faro.api.pushLog(['slow']);
    const timedOutFlush = faro.api.flush({ timeoutMs: 100 });
    const catchPromise = timedOutFlush.catch((error) => error);

    await jest.advanceTimersByTimeAsync(100);
    const timeoutError = await catchPromise;
    expect(timeoutError).toBeInstanceOf(FlushError);
    expect(timeoutError).toMatchObject({ code: 'timeout', timeoutMs: 100 });

    // Subsequent flush still observes the pending work and resolves when it completes.
    const secondFlush = faro.api.flush({ timeoutMs: 5_000 });
    transport.resolveNext();
    await expect(secondFlush).resolves.toEqual({
      transports: [{ name: 'flushable-batched', status: 'confirmed' }],
    });
    expect(jest.getTimerCount()).toBe(0);
  });

  it('validates timeoutMs and handles 0 and Infinity cleanly', async () => {
    const transport = new FlushableBatchedTransport();
    const faro = initializeFaro(
      mockConfig({
        isolate: true,
        transports: [transport],
        batching: { enabled: true, sendTimeout: 60_000, itemLimit: 50 },
      })
    );

    faro.api.pushLog(['stays buffered on invalid timeout']);
    await expect(faro.api.flush({ timeoutMs: -1 })).rejects.toBeInstanceOf(RangeError);
    await expect(faro.api.flush({ timeoutMs: Number.NaN })).rejects.toBeInstanceOf(RangeError);
    expect(transport.batches).toHaveLength(0);

    // timeoutMs: 0 resolves when no async work is pending.
    const emptyTransport = new FlushableBatchedTransport('empty');
    emptyTransport.setAutoResolve(true);
    const emptyFaro = initializeFaro(
      mockConfig({
        isolate: true,
        transports: [emptyTransport],
        batching: { enabled: false },
      })
    );
    await expect(emptyFaro.api.flush({ timeoutMs: 0 })).resolves.toEqual({
      transports: [{ name: 'empty', status: 'confirmed' }],
    });

    // timeoutMs: 0 rejects when async work remains pending.
    const pendingZero = faro.api.flush({ timeoutMs: 0 }).catch((error) => error);
    await jest.advanceTimersByTimeAsync(0);
    expect(await pendingZero).toMatchObject({ name: 'FlushError', code: 'timeout', timeoutMs: 0 });

    // timeoutMs: Infinity waits without a deadline timer.
    const infiniteFlush = faro.api.flush({ timeoutMs: Number.POSITIVE_INFINITY });
    transport.resolveNext();
    await expect(infiniteFlush).resolves.toEqual({
      transports: [{ name: 'flushable-batched', status: 'confirmed' }],
    });
  });

  it('does not dispatch paused buffered items while still draining already-dispatched work', async () => {
    const transport = new FlushableBatchedTransport();
    const faro = initializeFaro(
      mockConfig({
        isolate: true,
        transports: [transport],
        batching: { enabled: true, sendTimeout: 100, itemLimit: 50 },
      })
    );

    // Item 1 dispatched before pause.
    faro.api.pushLog(['dispatched-before-pause']);
    jest.advanceTimersByTime(100);
    expect(transport.batches).toHaveLength(1);

    // Item 2 buffered, then Faro is paused.
    faro.api.pushLog(['buffered-before-pause']);
    faro.pause();

    let resolved = false;
    const flushing = faro.api.flush({ timeoutMs: 5_000 }).then((result) => {
      resolved = true;
      return result;
    });

    // Item 2 was not dispatched while paused.
    expect(transport.batches).toHaveLength(1);
    await Promise.resolve();
    expect(resolved).toBe(false);

    // Item 1 completes -> flush resolves.
    transport.resolveNext();
    await flushing;
    expect(resolved).toBe(true);
    expect(transport.batches).toHaveLength(1);
  });
});
