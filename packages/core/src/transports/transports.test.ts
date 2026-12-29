/**
 * @jest-environment jsdom
 */
import type { ExceptionEvent } from '../api';
import { initializeFaro } from '../initialize';
import { createTestPromise, mockConfig } from '../testUtils';
import { getCurrentTimestamp } from '../utils';
import { VERSION } from '../version';

import { BaseTransport } from './base';
import { TransportItemType } from './const';
import type { Transport, TransportItem } from './types';

class MockSingleTransport extends BaseTransport implements Transport {
  readonly name = '@grafana/transport-mock';
  readonly version = VERSION;

  sentItems: TransportItem[] = [];

  send(item: TransportItem): void | Promise<void> {
    this.sentItems.push(item);
  }
}

const sendSingleMock = jest.spyOn(MockSingleTransport.prototype, 'send');

class MockTransport extends BaseTransport implements Transport {
  readonly name = '@grafana/transport-single-mock';
  readonly version = VERSION;

  sentItems: TransportItem[] = [];

  send(items: TransportItem | TransportItem[]): void | Promise<void> {
    const itemsArray = Array.isArray(items) ? items : [items];
    this.sentItems.push(...itemsArray);
  }

  override isBatched(): boolean {
    return true;
  }
}

const sendMock = jest.spyOn(MockTransport.prototype, 'send');

describe('transports', () => {
  describe('config.beforeSend', () => {
    it('will not send events that are rejected by beforeSend hook', () => {
      const transport = new MockTransport();
      const hookedItems: TransportItem[] = [];

      const { transports } = initializeFaro(
        mockConfig({
          transports: [transport],
          beforeSend: (item: TransportItem) => {
            hookedItems.push(item);

            if (item.type === TransportItemType.EXCEPTION && (item.payload as ErrorEvent).type === 'TypeError') {
              return null;
            }

            return item;
          },
        })
      );

      transports.execute(makeExceptionTransportItem('Error', 'ResizeObserver loop limit exceeded'));
      transports.execute(makeExceptionTransportItem('TypeError', '_.viz is undefined'));

      expect(transport.sentItems).toHaveLength(1);
      expect(hookedItems).toHaveLength(2);
      expect((transport.sentItems[0]?.payload as ErrorEvent).type).toEqual('Error');
    });

    it('events can be modified by beforeSend hook', () => {
      const transport = new MockTransport();

      const { transports } = initializeFaro(
        mockConfig({
          transports: [transport],
          beforeSend: (item: TransportItem) => {
            if (item.type === TransportItemType.EXCEPTION) {
              return {
                ...item,
                payload: {
                  ...item.payload,
                  type: 'NewType',
                },
              };
            }
            return item;
          },
        })
      );

      transports.execute(makeExceptionTransportItem('Error', 'ResizeObserver loop limit exceeded'));
      expect(transport.sentItems).toHaveLength(1);
      expect((transport.sentItems[0]?.payload as ErrorEvent).type).toEqual('NewType');
    });

    it('Only call beforeSentHooks once in batched mode.', () => {
      const transport = new MockTransport();

      const mockBeforeSend = jest.fn((item) => item);

      const { transports } = initializeFaro(
        mockConfig({
          transports: [transport],
          beforeSend: mockBeforeSend,
          batching: {
            enabled: true,
            sendTimeout: 1,
            itemLimit: 1,
          },
        })
      );

      transports.execute(makeExceptionTransportItem('Error', 'ResizeObserver loop limit exceeded'));
      expect(mockBeforeSend).toHaveBeenCalledTimes(1);
    });

    it('Call beforeSentHooks two times if in batched mode but with an existing transport which is not batched', () => {
      const transport = new MockTransport();

      const nonBachedTransport = new MockTransport();
      nonBachedTransport.isBatched = () => false;
      (nonBachedTransport.name as any) = 'non-batched-transport';

      const mockBeforeSend = jest.fn((item) => item);

      const { transports } = initializeFaro(
        mockConfig({
          transports: [transport, nonBachedTransport],
          beforeSend: mockBeforeSend,
          batching: {
            enabled: true,
            sendTimeout: 1,
            itemLimit: 1,
          },
        })
      );

      transports.execute(makeExceptionTransportItem('Error', 'ResizeObserver loop limit exceeded'));
      expect(mockBeforeSend).toHaveBeenCalledTimes(2);
    });

    it('Sanitizes data before sending', () => {
      const transport = new MockTransport();
      const { api } = initializeFaro(
        mockConfig({
          isolate: true,
          instrumentations: [],
          transports: [transport],
          batching: {
            enabled: true,
            itemLimit: 1,
          },
          preserveOriginalError: true,
        })
      );

      api.pushError(new Error('Kaboom1'));
      api.pushError(new Error('Kaboom2'));

      expect(transport.sentItems).toHaveLength(2);
      expect(transport.sentItems[0]).not.toHaveProperty('originalError');
      expect(transport.sentItems[1]).not.toHaveProperty('originalError');
    });

    it('Original error is available in beforeSend function', () => {
      const mockBeforeSend = jest.fn();
      const transport = new MockTransport();
      const { api } = initializeFaro(
        mockConfig({
          isolate: true,
          instrumentations: [],
          transports: [transport],
          batching: {
            enabled: true,
            itemLimit: 1,
          },
          preserveOriginalError: true,
          beforeSend: mockBeforeSend,
        })
      );

      const myError = new Error('Kaboom');
      api.pushError(myError, { originalError: myError });

      expect(mockBeforeSend).toHaveBeenCalledTimes(1);
      expect(mockBeforeSend.mock.calls[0][0]).toHaveProperty('payload.originalError', myError);
    });
  });

  describe('removeBeforeSendHooks', () => {
    it('stops calling a hook after it is removed', () => {
      const transport = new MockTransport();
      const hook = jest.fn((item: TransportItem) => item);

      const { transports } = initializeFaro(
        mockConfig({
          isolate: true,
          instrumentations: [],
          transports: [transport],
        })
      );

      transports.addBeforeSendHooks(hook);
      transports.execute(makeExceptionTransportItem('Error', 'Kaboom'));
      expect(hook).toHaveBeenCalledTimes(1);

      transports.removeBeforeSendHooks(hook);
      expect(transports.getBeforeSendHooks()).not.toContain(hook);

      transports.execute(makeExceptionTransportItem('Error', 'Kaboom'));
      expect(hook).toHaveBeenCalledTimes(1);
      expect(transport.sentItems).toHaveLength(2);
    });

    it('keeps the hooks which are not removed', () => {
      const transport = new MockTransport();
      const hookToRemove = jest.fn((item: TransportItem) => item);
      const hookToKeep = jest.fn((item: TransportItem) => item);

      const { transports } = initializeFaro(
        mockConfig({
          isolate: true,
          instrumentations: [],
          transports: [transport],
        })
      );

      transports.addBeforeSendHooks(hookToRemove, hookToKeep);
      transports.removeBeforeSendHooks(hookToRemove);

      transports.execute(makeExceptionTransportItem('Error', 'Kaboom'));

      expect(hookToRemove).not.toHaveBeenCalled();
      expect(hookToKeep).toHaveBeenCalledTimes(1);
      expect(transports.getBeforeSendHooks()).toEqual([hookToKeep]);
    });
  });

  describe('multiple transports of the same type', () => {
    const transport1 = new MockTransport();
    const transport2 = new MockTransport();

    const { transports } = initializeFaro(
      mockConfig({
        isolate: true,
        instrumentations: [],
        transports: [transport1, transport2],
      })
    );

    it('will all be added and receive events', () => {
      transports.execute(makeExceptionTransportItem('Error', 'ResizeObserver loop limit exceeded'));
      expect(transport1.sentItems).toHaveLength(1);
      expect(transport2.sentItems).toHaveLength(1);
    });

    it('one of them can be removed by instance', () => {
      transports.remove(transport1);
      transports.execute(makeExceptionTransportItem('Error', 'Kaboom'));
      expect(transport1.sentItems).toHaveLength(1);
      expect(transport2.sentItems).toHaveLength(2);
    });
  });

  describe('test batched transports and single item ones', () => {
    beforeAll(() => {
      jest.useFakeTimers();
    });

    beforeEach(() => {
      jest.clearAllMocks();
    });

    it('single item transports with batching enabled', () => {
      const transport = new MockSingleTransport();
      const beforeSend = jest.fn((item: TransportItem) => item);
      const { transports } = initializeFaro(
        mockConfig({
          isolate: true,
          instrumentations: [],
          transports: [transport],
          beforeSend,
          batching: {
            enabled: true,
            sendTimeout: 1,
          },
        })
      );

      const item1 = makeExceptionTransportItem('Error', 'Kaboom');
      const item2 = makeExceptionTransportItem('Error', 'Kaboom');

      transports.execute(item1);
      transports.execute(item2);
      jest.advanceTimersByTime(1);

      expect(sendSingleMock).toHaveBeenCalledTimes(2);
      expect(sendSingleMock.mock.calls).toEqual([[item1], [item2]]);
      expect(beforeSend).toHaveBeenCalledTimes(2);
    });

    it('multiple item transports', () => {
      const transport = new MockTransport();
      const { transports } = initializeFaro(
        mockConfig({
          isolate: true,
          instrumentations: [],
          transports: [transport],
          batching: {
            enabled: true,
            sendTimeout: 1,
          },
        })
      );

      const item1 = makeExceptionTransportItem('Error', 'Kaboom');
      const item2 = makeExceptionTransportItem('Error', 'Kaboom');

      transports.execute(item1);
      transports.execute(item2);
      jest.advanceTimersByTime(1);

      expect(sendMock).toHaveBeenCalledWith([item1, item2]);
    });

    it.each([false, true])('preserves undefined properties and NaN across hooks with batching %s', (enabled) => {
      const transport = new MockTransport();
      const first = jest.fn((item: TransportItem) => item);
      const faro = initializeFaro(
        mockConfig({ transports: [transport], batching: { enabled, itemLimit: 2 }, beforeSend: first })
      );
      faro.transports.addBeforeSendHooks((item) => {
        if (item.type === TransportItemType.LOG && 'context' in item.payload) {
          item.payload.context = { source: 'app' };
        }
        if ('values' in item.payload && Number.isNaN(item.payload.values['duration'])) {
          item.payload.values['duration'] = -1;
        }
        return item;
      });

      const values = { duration: NaN };
      faro.api.pushLog(['hello']);
      faro.api.pushMeasurement({ type: 'duration', values });
      faro.pause();

      expect(first.mock.calls[0]![0].payload).toHaveProperty('context', undefined);
      expect(first.mock.calls[1]![0].payload).toHaveProperty('values.duration', NaN);
      expect(transport.sentItems[0]!.payload).toHaveProperty('context', { source: 'app' });
      expect(transport.sentItems[1]!.payload).toHaveProperty('values.duration', -1);
      expect(values.duration).toBeNaN();
    });

    it.each([0, false, '', undefined])(
      'preserves %p only for the first hook on each delivery path',
      (originalError) => {
        const batched = new MockTransport();
        const immediate = new MockSingleTransport();
        const first = jest.fn((item: TransportItem) => item);
        const later = jest.fn((item: TransportItem) => item);
        const { transports } = initializeFaro(
          mockConfig({
            transports: [batched, immediate],
            batching: { enabled: true, itemLimit: 1 },
            preserveOriginalError: true,
            beforeSend: first,
          })
        );
        transports.addBeforeSendHooks(later);
        const item = makeExceptionTransportItem('Error', 'Uncaught');
        const payload = { ...item.payload, originalError };
        transports.execute({ ...item, payload });
        transports.pause();

        expect(first).toHaveBeenCalledTimes(2);
        for (const [received] of first.mock.calls) {
          expect(received.payload).toHaveProperty('originalError', originalError);
        }
        expect(later).toHaveBeenCalledTimes(2);
        for (const [received] of later.mock.calls) {
          expect(received.payload).not.toHaveProperty('originalError');
        }
        for (const transport of [immediate, batched]) {
          expect(transport.sentItems).toStrictEqual([item]);
        }
      }
    );

    it('isolates shared metadata without copying the original error across immediate and batched hooks', () => {
      const batched = new MockTransport();
      const immediate = new MockSingleTransport();
      const errors: unknown[] = [];
      const original = new Error('original');
      Object.assign(original, { self: original });
      const shared = {
        app: { name: 'app' },
        browser: { brands: [{ brand: 'brand' }] },
        page: { attributes: { key: 'value' } },
        view: { name: 'view' },
      };
      const { transports } = initializeFaro(
        mockConfig({
          transports: [batched, immediate],
          batching: { enabled: true, itemLimit: 2 },
          preserveOriginalError: true,
          beforeSend(item) {
            const payload = item.payload as ExceptionEvent<true>;
            errors.push(payload.originalError);
            const { app, browser, page, view } = item.meta;
            app!.name = payload.value;
            if (Array.isArray(browser!.brands)) {
              browser!.brands[0]!.brand = payload.value;
            }
            page!.attributes!['key'] = payload.value;
            view!.name = payload.value;
            return item;
          },
        })
      );
      const later = jest.fn((item: TransportItem) => item);
      transports.addBeforeSendHooks(later);
      for (const name of ['first', 'second']) {
        const item = makeExceptionTransportItem('Error', name);
        const payload: ExceptionEvent<true> = { ...item.payload, originalError: original };
        transports.execute({ ...item, payload, meta: shared });
      }
      transports.pause();
      expect(errors).toHaveLength(4);
      expect(later).toHaveBeenCalledTimes(4);
      for (const [item] of later.mock.calls) {
        expect(item.payload).not.toHaveProperty('originalError');
      }
      for (const error of errors) {
        expect(error).toBe(original);
      }
      for (const transport of [batched, immediate]) {
        expect(transport.sentItems.map(({ meta }) => meta)).toEqual(
          ['first', 'second'].map((name) => ({
            app: { name },
            browser: { brands: [{ brand: name }] },
            page: { attributes: { key: name } },
            view: { name },
          }))
        );
        for (const item of transport.sentItems) {
          expect(item.payload).not.toHaveProperty('originalError');
        }
      }
      expect(shared.view.name).toBe('view');
    });

    it.each([false, true])(
      'owns every group waiting for capacity without converting the payload to JSON (hook=%s)',
      async (hook) => {
        const slot = createTestPromise<void>();
        let full = true;
        const blocked = Object.assign(new MockTransport(), {
          waitForCapacity: () => (full ? slot.promise : undefined),
        });
        const beforeSend = jest.fn((item: TransportItem) => item);
        const faro = initializeFaro(
          mockConfig({
            transports: [blocked],
            batching: { enabled: true, itemLimit: 2 },
            beforeSend: hook ? beforeSend : undefined,
          })
        );
        const shared = {
          date: new Date(42),
          bytes: new Uint8Array([7]),
          wide: new Uint16Array([500]),
          error: new Error('original'),
        };
        const data = { shared, alias: shared, values: [-0, undefined, NaN, Infinity, BigInt(1)] };
        Object.assign(data, { self: data });
        for (const name of ['A', 'B']) {
          const item = makeExceptionTransportItem('Error', name);
          item.meta = { view: { name } };
          Object.assign(item.payload, { data });
          faro.transports.execute(item);
        }
        expect(blocked.sentItems).toHaveLength(0);
        shared.date.setTime(99);
        shared.bytes[0] = 9;
        shared.wide[0] = 0;
        shared.error.message = 'later';
        data.values.length = 0;
        full = false;
        slot.resolve();
        await slot.promise;
        faro.pause();
        expect(blocked.sentItems).toHaveLength(2);
        expect(beforeSend).toHaveBeenCalledTimes(hook ? 2 : 0);
        for (const item of [...blocked.sentItems, ...beforeSend.mock.calls.map(([item]) => item)]) {
          const { data: saved } = item.payload as unknown as { data: typeof data };
          expect(saved).toHaveProperty('self', saved);
          expect(saved.shared).toBe(saved.alias);
          expect(saved.shared.date).toEqual(new Date(42));
          expect(saved.shared.bytes).toEqual(new Uint8Array([7]));
          expect(saved.shared.wide).toStrictEqual(new Uint16Array([500]));
          expect(saved.shared.error).toBeInstanceOf(Error);
          expect(saved.shared.error.message).toBe('original');
          expect(saved.values).toStrictEqual([-0, undefined, NaN, Infinity, BigInt(1)]);
        }
      }
    );

    it('holds a full split batch only for the blocked receiver and resumes without repeating hooks', async () => {
      const slot = createTestPromise<void>();
      let full = true;
      const blocked = Object.assign(new MockTransport(), { waitForCapacity: () => (full ? slot.promise : undefined) });
      const batched = new MockTransport();
      const immediate = new MockSingleTransport();
      const hook = jest.fn((item: TransportItem) => item);
      const faro = initializeFaro(
        mockConfig({
          transports: [blocked, batched, immediate],
          batching: { enabled: true },
          beforeSend: hook,
        })
      );
      const items = Array.from({ length: 50 }, (_, i) => ({
        ...makeExceptionTransportItem('Error', String(i)),
        meta: { view: { name: i % 2 ? 'B' : 'A' } },
      }));
      items.forEach((item) => faro.transports.execute(item));
      expect(batched.sentItems).toEqual(items);
      expect(immediate.sentItems).toEqual(items);
      expect(blocked.sentItems).toEqual([]);
      faro.pause();
      full = false;
      slot.resolve();
      await slot.promise;
      expect(blocked.sentItems).toEqual([]);
      faro.unpause();
      expect(blocked.sentItems).toEqual(items);
      expect(hook).toHaveBeenCalledTimes(100);
      faro.pause();
    });

    it('batches only adjacent matches after the last hook and filtering, once per delivery path', () => {
      const first = new MockTransport();
      const second = new MockTransport();
      first.send = jest.fn();
      second.send = jest.fn();
      const single = new MockSingleTransport();
      const beforeSend = jest.fn((item: TransportItem) => (item.meta.user?.id === 'drop' ? null : item));
      const { transports } = initializeFaro(
        mockConfig({
          transports: [first, second, single],
          beforeSend,
          batching: { enabled: true, sendTimeout: 1 },
        })
      );
      const lastHook = jest.fn((item: TransportItem) =>
        'value' in item.payload && item.payload.value === 'edit' ? { ...item, meta: { user: { id: 'B' } } } : item
      );
      transports.addBeforeSendHooks(lastHook);
      const event = (value: string, id: string) => ({
        ...makeExceptionTransportItem('Error', value),
        meta: { user: { id } },
      });
      const start = event('first', 'A');
      const edit = event('edit', 'A');
      const next = event('next', 'B');
      const end = event('last', 'A');
      for (const item of [start, edit, event('ignored', 'drop'), next, end]) {
        transports.execute(item);
      }
      jest.advanceTimersByTime(1);
      transports.pause();

      const edited = { ...edit, meta: next.meta };
      expect(single.sentItems).toEqual([start, edited, next, end]);
      for (const transport of [first, second]) {
        expect(transport.send).toHaveBeenCalledTimes(3);
        expect(transport.send).toHaveBeenNthCalledWith(1, [start]);
        expect(transport.send).toHaveBeenNthCalledWith(2, [edited, next]);
        expect(transport.send).toHaveBeenNthCalledWith(3, [end]);
      }
      expect(beforeSend).toHaveBeenCalledTimes(10);
      expect(lastHook).toHaveBeenCalledTimes(8);
    });

    it('snapshots plain, null-prototype, and Date objects with overridden own toJSON() before mutation', async () => {
      const slot = createTestPromise<void>();
      let full = true;
      const blocked = Object.assign(new MockTransport(), {
        waitForCapacity: () => (full ? slot.promise : undefined),
      });
      let hookView: Record<string, unknown> | undefined;
      const faro = initializeFaro(
        mockConfig({
          transports: [blocked],
          batching: { enabled: true, itemLimit: 1 },
          beforeSend: (item) => {
            hookView = (item.payload as unknown as { data: Record<string, unknown> }).data;
            return item;
          },
        })
      );

      let plainName = 'purchase-plain';
      let nullName = 'purchase-null';
      let dateName = 'purchase-date';
      let urlName = 'purchase-url';
      const plain = { toJSON: () => ({ name: plainName }) };
      const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, {
        toJSON: () => ({ name: nullName }),
      });
      const overriddenDate = new Date(1000);
      overriddenDate.toJSON = () => dateName;
      const overriddenUrl = new URL('https://example.com/initial');
      overriddenUrl.toJSON = () => urlName;
      const normalDate = new Date(2000);
      const normalUrl = new URL('https://example.com/keep');

      const item = makeExceptionTransportItem('Error', 'tojson');
      Object.assign(item.payload, {
        data: { plain, nullProto, overriddenDate, overriddenUrl, normalDate, normalUrl },
      });
      faro.transports.execute(item);
      plainName = 'later-plain';
      nullName = 'later-null';
      dateName = 'later-date';
      urlName = 'later-url';
      normalDate.setTime(9999);
      normalUrl.pathname = '/mutated';
      full = false;
      slot.resolve();
      await slot.promise;
      faro.pause();

      const delivered = (blocked.sentItems[0]!.payload as unknown as { data: Record<string, unknown> }).data;
      for (const view of [hookView!, delivered]) {
        expect(view['plain']).toEqual({ name: 'purchase-plain' });
        expect(view['nullProto']).toEqual({ name: 'purchase-null' });
        expect(view['overriddenDate']).toBe('purchase-date');
        expect(view['overriddenUrl']).toBe('purchase-url');
        expect(view['normalDate']).toEqual(new Date(2000));
        expect(view['normalUrl']).toBeInstanceOf(URL);
        expect((view['normalUrl'] as URL).href).toBe('https://example.com/keep');
      }
    });

    it('invokes toJSON() on Error subclasses with private fields before instanceof Error fallback', () => {
      class PrivateError extends Error {
        #code = 503;

        toJSON() {
          return { message: this.message, code: this.#code };
        }
      }

      const transport = new MockTransport();
      const plainErr = new Error('plain');
      const errWithCause = new Error('outer', { cause: 'root' });
      let hookView: Record<string, unknown> | undefined;
      const faro = initializeFaro(
        mockConfig({
          transports: [transport],
          batching: { enabled: true, itemLimit: 1 },
          beforeSend: (item) => {
            hookView = (item.payload as unknown as { data: Record<string, unknown> }).data;
            return item;
          },
        })
      );
      const item = makeExceptionTransportItem('Error', 'priv-err');
      Object.assign(item.payload, {
        data: { privateErr: new PrivateError('down'), plainErr, errWithCause },
      });
      faro.transports.execute(item);
      plainErr.message = 'changed';
      faro.pause();

      const delivered = (transport.sentItems[0]!.payload as unknown as { data: Record<string, unknown> }).data;
      for (const view of [hookView!, delivered]) {
        expect(JSON.stringify(view['privateErr'])).toBe('{"message":"down","code":503}');
        expect(view['privateErr']).toEqual({ message: 'down', code: 503 });
        expect(view['plainErr']).toBeInstanceOf(Error);
        expect((view['plainErr'] as Error).message).toBe('plain');
        expect(view['errWithCause']).toBeInstanceOf(Error);
        expect((view['errWithCause'] as Error & { cause?: unknown }).cause).toBe('root');
      }
    });

    it('clones built-ins with internal slots cleanly and avoids Buffer() deprecation warnings', () => {
      const warnings: string[] = [];
      const onWarning = (warning: Error & { code?: string }) => {
        warnings.push(`${warning.code ?? warning.name}: ${warning.message}`);
      };
      process.on('warning', onWarning);
      try {
        const transport = new MockTransport();
        let hookView: Record<string, unknown> | undefined;
        const faro = initializeFaro(
          mockConfig({
            transports: [transport],
            batching: { enabled: true, itemLimit: 1 },
            beforeSend: (item) => {
              hookView = (item.payload as unknown as { data: Record<string, unknown> }).data;
              return item;
            },
          })
        );

        const map = new Map<unknown, unknown>([['k', 1]]);
        map.set('self', map);
        const set = new Set<unknown>([1]);
        set.add(set);
        const regex = /abc/gi;
        regex.lastIndex = 2;
        const url = new URL('https://example.com/a');
        const domException = new DOMException('aborted', 'AbortError');
        const sab = new SharedArrayBuffer(4);
        const u8Sab = new Uint8Array(sab);
        u8Sab.set([1, 2, 3, 4]);
        const dvSab = new DataView(sab, 1, 2);
        const buf = Buffer.from([9, 8, 7]);
        const bufOnSab = Buffer.from(sab, 0, 4);

        const item = makeExceptionTransportItem('Error', 'builtins');
        Object.assign(item.payload, {
          data: { map, set, regex, url, domException, sab, u8Sab, dvSab, buf, bufOnSab },
        });
        faro.transports.execute(item);

        map.set('k', 99);
        set.add(2);
        regex.lastIndex = 0;
        url.pathname = '/b';
        u8Sab[0] = 99;
        buf[0] = 0;
        faro.pause();

        const delivered = (transport.sentItems[0]!.payload as unknown as { data: Record<string, unknown> }).data;
        for (const view of [hookView!, delivered]) {
          const copiedMap = view['map'] as Map<unknown, unknown>;
          expect(copiedMap).toBeInstanceOf(Map);
          expect(copiedMap.size).toBe(2);
          expect(copiedMap.get('k')).toBe(1);
          expect(copiedMap.get('self')).toBe(copiedMap);

          const copiedSet = view['set'] as Set<unknown>;
          expect(copiedSet).toBeInstanceOf(Set);
          expect(copiedSet.size).toBe(2);
          expect(copiedSet.has(1)).toBe(true);
          expect(copiedSet.has(copiedSet)).toBe(true);

          const copiedRegex = view['regex'] as RegExp;
          expect(copiedRegex).toBeInstanceOf(RegExp);
          expect(copiedRegex.source).toBe('abc');
          expect(copiedRegex.flags).toBe('gi');
          expect(copiedRegex.lastIndex).toBe(2);
          expect(copiedRegex.test('zzabc')).toBe(true);

          const copiedUrl = view['url'] as URL;
          expect(copiedUrl).toBeInstanceOf(URL);
          expect(copiedUrl.href).toBe('https://example.com/a');

          const copiedDomEx = view['domException'] as DOMException;
          expect(copiedDomEx).toBeInstanceOf(DOMException);
          expect(copiedDomEx.name).toBe('AbortError');
          expect(copiedDomEx.message).toBe('aborted');
          expect(copiedDomEx.code).toBe(20);

          const copiedSab = view['sab'] as SharedArrayBuffer;
          expect(copiedSab).toBeInstanceOf(SharedArrayBuffer);
          expect(copiedSab.byteLength).toBe(4);
          expect(Array.from(new Uint8Array(copiedSab))).toEqual([1, 2, 3, 4]);

          const copiedU8Sab = view['u8Sab'] as Uint8Array;
          expect(copiedU8Sab).toBeInstanceOf(Uint8Array);
          expect(copiedU8Sab.byteLength).toBe(4);
          expect(copiedU8Sab.buffer).toBe(copiedSab);
          expect(Array.from(copiedU8Sab)).toEqual([1, 2, 3, 4]);

          const copiedDvSab = view['dvSab'] as DataView;
          expect(copiedDvSab).toBeInstanceOf(DataView);
          expect(copiedDvSab.byteOffset).toBe(1);
          expect(copiedDvSab.byteLength).toBe(2);
          expect(copiedDvSab.buffer).toBe(copiedSab);
          expect(copiedDvSab.getUint8(0)).toBe(2);

          const copiedBuf = view['buf'] as Buffer;
          expect(Buffer.isBuffer(copiedBuf)).toBe(true);
          expect(Array.from(copiedBuf)).toEqual([9, 8, 7]);

          const copiedBufOnSab = view['bufOnSab'] as Buffer;
          expect(Buffer.isBuffer(copiedBufOnSab)).toBe(true);
          expect(copiedBufOnSab.buffer).toBe(copiedSab);
          expect(Array.from(copiedBufOnSab)).toEqual([1, 2, 3, 4]);
        }

        expect(warnings.filter((warning) => warning.includes('DEP0005'))).toEqual([]);
      } finally {
        process.off('warning', onWarning);
      }
    });

    it('breaks self and mutual toJSON() cycles using allocated copies without leaking raw references', () => {
      class SelfRef {
        #cache: Record<string, unknown> = { label: 'initial' };

        toJSON() {
          this.#cache['owner'] = this;
          return this.#cache;
        }

        mutate(label: string) {
          this.#cache['label'] = label;
        }

        get cache() {
          return this.#cache;
        }
      }

      class MutualNode {
        #name: string;
        other?: MutualNode;

        constructor(name: string) {
          this.#name = name;
        }

        setName(name: string) {
          this.#name = name;
        }

        toJSON() {
          return { name: this.#name, other: this.other };
        }
      }

      const selfObj = new SelfRef();
      const nodeA = new MutualNode('a-orig');
      const nodeB = new MutualNode('b-orig');
      nodeA.other = nodeB;
      nodeB.other = nodeA;

      let hookView: { self: Record<string, unknown>; mutual: Record<string, unknown> } | undefined;
      const transport = new MockTransport();
      const faro = initializeFaro(
        mockConfig({
          transports: [transport],
          batching: { enabled: true, itemLimit: 1 },
          beforeSend: (item) => {
            hookView = (
              item.payload as unknown as {
                data: { self: Record<string, unknown>; mutual: Record<string, unknown> };
              }
            ).data;
            return item;
          },
        })
      );

      const item = makeExceptionTransportItem('Error', 'cycles');
      Object.assign(item.payload, { data: { self: selfObj, mutual: nodeA } });
      faro.transports.execute(item);
      selfObj.mutate('mutated');
      nodeA.setName('a-mutated');
      nodeB.setName('b-mutated');
      faro.pause();

      const delivered = (
        transport.sentItems[0]!.payload as unknown as {
          data: { self: Record<string, unknown>; mutual: Record<string, unknown> };
        }
      ).data;
      for (const view of [hookView!, delivered]) {
        const owner = view.self['owner'] as Record<string, unknown>;
        expect(view.self['label']).toBe('initial');
        expect(owner['label']).toBe('initial');
        expect(owner).toBe(view.self);
        expect(owner).not.toBe(selfObj.cache);

        const other = view.mutual['other'] as Record<string, unknown>;
        const back = other['other'] as Record<string, unknown>;
        const backOther = back['other'] as Record<string, unknown>;
        expect(view.mutual['name']).toBe('a-orig');
        expect(other['name']).toBe('b-orig');
        expect(back['name']).toBe('a-orig');
        expect(back).toBe(view.mutual);
        expect(backOther).toBe(other);
        expect(backOther).not.toBe(nodeB);
        expect(backOther['name']).toBe('b-orig');
      }
    });

    it('invokes toJSON() once per value without recursion across snapshots and hooks', () => {
      let innerCalls = 0;
      let nestedInnerCalls = 0;
      class Inner {
        #secret = 'inner-val';

        toJSON() {
          innerCalls++;
          return this.#secret;
        }
      }
      class NestedInner {
        #secret = 'nested-val';

        toJSON() {
          nestedInnerCalls++;
          return this.#secret;
        }
      }
      class Outer {
        toJSON() {
          return new Inner();
        }
      }
      class OuterWithChild {
        toJSON() {
          return { nested: new NestedInner() };
        }
      }

      const transport1 = new MockTransport();
      const transport2 = new MockTransport();
      const faro = initializeFaro(
        mockConfig({
          transports: [transport1, transport2],
          batching: { enabled: true, itemLimit: 1 },
          beforeSend: (item) => item,
        })
      );
      faro.transports.addBeforeSendHooks((item) => item);

      const item = makeExceptionTransportItem('Error', 'single-step');
      Object.assign(item.payload, {
        data: { direct: new Outer(), nested: new OuterWithChild() },
      });
      faro.transports.execute(item);
      faro.pause();

      for (const transport of [transport1, transport2]) {
        const data = (transport.sentItems[0]!.payload as unknown as { data: Record<string, unknown> }).data;
        expect(JSON.stringify(data['direct'])).toBe('{}');
        expect(data['nested']).toEqual({ nested: 'nested-val' });
      }
      expect(innerCalls).toBe(0);
      expect(nestedInnerCalls).toBe(1);
    });

    it.each([0, 1, 2])('validates meta.toJSON consistently with %i hooks', (hookCount) => {
      const transport = new MockTransport();
      const errors: string[] = [];
      const consoleMock = {
        ...console,
        error: (...args: unknown[]) => errors.push(args.map(String).join(' ')),
      };
      const hooks = Array.from({ length: hookCount }, () => (item: TransportItem) => item);
      const faro = initializeFaro(
        mockConfig({
          transports: [transport],
          batching: { enabled: true, itemLimit: 5, sendTimeout: 0 },
          unpatchedConsole: consoleMock,
          beforeSend: hooks[0],
        })
      );
      if (hooks.length > 1) {
        faro.transports.addBeforeSendHooks(...hooks.slice(1));
      }

      let doubleCalls = 0;
      const metaDouble = {
        toJSON() {
          return {
            toJSON() {
              doubleCalls++;
              return { app: { name: 'double' } };
            },
          };
        },
      };
      const items = [
        { ...makeExceptionTransportItem('Error', 'm-null'), meta: { toJSON: () => null } },
        { ...makeExceptionTransportItem('Error', 'm-str'), meta: { toJSON: () => 'str' } },
        { ...makeExceptionTransportItem('Error', 'm-arr'), meta: { toJSON: () => [1, 2] } },
        { ...makeExceptionTransportItem('Error', 'm-double'), meta: metaDouble },
        { ...makeExceptionTransportItem('Error', 'm-ok'), meta: { app: { name: 'ok' } } },
      ];
      items.forEach((item) => faro.transports.execute(item as unknown as TransportItem));
      faro.pause();

      expect(
        transport.sentItems.map((item) => ({ value: (item.payload as ExceptionEvent).value, meta: item.meta }))
      ).toEqual([
        { value: 'm-double', meta: {} },
        { value: 'm-ok', meta: { app: { name: 'ok' } } },
      ]);
      expect(doubleCalls).toBe(0);
      expect(errors).toHaveLength(3);
      for (const message of errors) {
        expect(message).toContain('Skipping item with invalid metadata');
      }
    });

    it('rejects primitive meta returned by a hook as invalid metadata', () => {
      const transport = new MockTransport();
      const errors: string[] = [];
      const consoleMock = {
        ...console,
        error: (...args: unknown[]) => errors.push(args.map(String).join(' ')),
      };
      const faro = initializeFaro(
        mockConfig({
          transports: [transport],
          batching: { enabled: true, itemLimit: 1, sendTimeout: 0 },
          unpatchedConsole: consoleMock,
          beforeSend: (item) => ({ ...item, meta: 'bad-meta' as unknown as TransportItem['meta'] }),
        })
      );

      faro.transports.execute(makeExceptionTransportItem('Error', 'prim-meta'));
      faro.pause();

      expect(transport.sentItems).toHaveLength(0);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain('Skipping item with invalid metadata');
    });

    it.each([
      [0, 1],
      [0, 2],
      [1, 1],
      [1, 2],
      [2, 1],
      [2, 2],
    ])('preserves key-specific toJSON() attribution with %i hooks and %i sinks', (hookCount, sinkCount) => {
      const sinks = Array.from({ length: sinkCount }, () => new MockTransport());
      const hooks = Array.from({ length: hookCount }, () => (item: TransportItem) => item);
      const faro = initializeFaro(
        mockConfig({
          transports: sinks,
          batching: { enabled: true, itemLimit: 1, sendTimeout: 0 },
          beforeSend: hooks[0],
        })
      );
      if (hooks.length > 1) {
        faro.transports.addBeforeSendHooks(...hooks.slice(1));
      }

      const sharedMeta = {
        id: 'default',
        toJSON(key: string) {
          return { id: `${key}-id` };
        },
      };
      const sharedField = {
        toJSON(key: string) {
          return { field: key };
        },
      };
      const ordinary = { count: 1 };
      const item = makeExceptionTransportItem('Error', 'shared-serializer');
      Object.assign(item.payload, {
        data: { a: sharedField, b: sharedField, p1: ordinary, p2: ordinary },
      });
      item.meta = { user: sharedMeta, session: sharedMeta } as unknown as TransportItem['meta'];

      faro.transports.execute(item);
      faro.pause();

      for (const sink of sinks) {
        const sent = sink.sentItems[0]!;
        expect(JSON.stringify(sent.meta)).toBe('{"user":{"id":"user-id"},"session":{"id":"session-id"}}');
        const data = (sent.payload as unknown as { data: Record<string, unknown> }).data;
        expect(JSON.stringify({ a: data['a'], b: data['b'] })).toBe('{"a":{"field":"a"},"b":{"field":"b"}}');
        if (hookCount > 0 || sinkCount > 1) {
          expect(sent.meta).toEqual({ user: { id: 'user-id' }, session: { id: 'session-id' } });
          expect(data['a']).toEqual({ field: 'a' });
          expect(data['b']).toEqual({ field: 'b' });
          expect(data['p1']).not.toBe(ordinary);
        }
        expect(data['p1']).toBe(data['p2']);
      }
    });

    it('keeps suppressed immediate toJSON() return values independent from later direct references', () => {
      const transport = new MockTransport();
      const faro = initializeFaro(
        mockConfig({
          transports: [transport],
          batching: { enabled: true, itemLimit: 1, sendTimeout: 0 },
          beforeSend: (item) => item,
        })
      );

      const inner = {
        v: 42,
        toJSON() {
          return 'inner';
        },
      };
      const outer = {
        toJSON() {
          return inner;
        },
      };
      const selfInner: Record<string, unknown> = {
        v: 7,
        toJSON() {
          return 'self-inner';
        },
      };
      selfInner['self'] = selfInner;
      const outerSelfInner = {
        toJSON() {
          return selfInner;
        },
      };

      const item1 = makeExceptionTransportItem('Error', 'chain-1');
      Object.assign(item1.payload, { data: { outer, inner, outerSelfInner, selfInner } });
      const item2 = makeExceptionTransportItem('Error', 'chain-2');
      Object.assign(item2.payload, { data: { inner, outer, selfInner, outerSelfInner } });

      faro.transports.execute(item1);
      faro.transports.execute(item2);
      faro.pause();

      for (const sent of transport.sentItems) {
        const data = (sent.payload as unknown as { data: Record<string, unknown> }).data;
        expect(JSON.stringify({ outer: data['outer'], inner: data['inner'] })).toBe(
          '{"outer":{"v":42},"inner":"inner"}'
        );
        expect(data['inner']).toBe('inner');
        expect(JSON.stringify({ outerSelfInner: data['outerSelfInner'], selfInner: data['selfInner'] })).toBe(
          '{"outerSelfInner":{"v":7,"self":"self-inner"},"selfInner":"self-inner"}'
        );
        const copiedSelf = data['outerSelfInner'] as Record<string, unknown>;
        expect(copiedSelf['v']).toBe(7);
        expect(copiedSelf['self']).toBe('self-inner');
        expect(data['selfInner']).toBe('self-inner');
      }
    });

    it('keeps raw backing buffers separate from custom toJSON() outputs regardless of property order', () => {
      const transport = new MockTransport();
      const faro = initializeFaro(
        mockConfig({
          transports: [transport],
          batching: { enabled: true, itemLimit: 1, sendTimeout: 0 },
          beforeSend: (item) => item,
        })
      );

      const ab = new ArrayBuffer(4) as ArrayBuffer & { toJSON?: () => unknown };
      ab.toJSON = () => ({ val: 1 });
      const view = new Uint8Array(ab);
      view[0] = 42;
      const sliceView = new DataView(ab, 1, 2);

      const sab = new SharedArrayBuffer(4) as SharedArrayBuffer & { toJSON?: () => unknown };
      sab.toJSON = () => ({ shared: true });
      const sabView = new Uint8Array(sab);
      sabView[0] = 9;

      const throwingBuf = new ArrayBuffer(4) as ArrayBuffer & { toJSON?: () => unknown };
      throwingBuf.toJSON = () => {
        throw new Error('must not run for backing buffer');
      };
      const safeView = new Uint8Array(throwingBuf);
      safeView[0] = 77;

      const orders = [
        { buf: ab, view, sliceView, sab, sabView },
        { view, buf: ab, sliceView, sabView, sab },
        { view, sliceView, buf: ab, sabView, sab },
      ];
      orders.forEach((data, index) => {
        const item = makeExceptionTransportItem('Error', `buf-${index}`);
        Object.assign(item.payload, { data });
        faro.transports.execute(item);
      });
      const safeItem = makeExceptionTransportItem('Error', 'safe-view');
      Object.assign(safeItem.payload, { data: { safeView } });
      faro.transports.execute(safeItem);
      faro.pause();

      expect(transport.sentItems).toHaveLength(4);
      for (let i = 0; i < orders.length; i++) {
        const data = (transport.sentItems[i]!.payload as unknown as { data: Record<string, unknown> }).data;
        expect(data['buf']).toEqual({ val: 1 });
        expect(data['sab']).toEqual({ shared: true });
        const copiedView = data['view'] as Uint8Array;
        const copiedSlice = data['sliceView'] as DataView;
        const copiedSabView = data['sabView'] as Uint8Array;
        expect(copiedView).toBeInstanceOf(Uint8Array);
        expect(Array.from(copiedView)).toEqual([42, 0, 0, 0]);
        expect(copiedSlice).toBeInstanceOf(DataView);
        expect(copiedSlice.byteOffset).toBe(1);
        expect(copiedSlice.byteLength).toBe(2);
        expect(copiedSlice.buffer).toBe(copiedView.buffer);
        expect(copiedView.buffer).toBeInstanceOf(ArrayBuffer);
        expect(Array.from(copiedSabView)).toEqual([9, 0, 0, 0]);
        expect(copiedSabView.buffer).toBeInstanceOf(SharedArrayBuffer);
      }

      const safeData = (transport.sentItems[3]!.payload as unknown as { data: { safeView: Uint8Array } }).data;
      expect(Array.from(safeData.safeView)).toEqual([77, 0, 0, 0]);
    });

    it('clones cross-realm built-ins and views using native brand checks and accessors', () => {
      const vm = require('node:vm') as typeof import('node:vm');
      const transport = new MockTransport();
      let hookData: Record<string, unknown> | undefined;
      const faro = initializeFaro(
        mockConfig({
          transports: [transport],
          batching: { enabled: true, itemLimit: 1, sendTimeout: 0 },
          beforeSend: (item) => {
            hookData = (item.payload as unknown as { data: Record<string, unknown> }).data;
            return item;
          },
        })
      );

      const crossRealm = vm.runInNewContext(`({
        map: new Map([[1, 2]]),
        set: new Set([1, 2]),
        regex: Object.assign(/a/gi, { lastIndex: 1 }),
        date: new Date(42),
        invalidDate: new Date(NaN),
        customDate: Object.assign(new Date(0), { toJSON() { return 'custom-date'; } }),
        err: new Error('oops', { cause: 'root' }),
        typeErr: new TypeError('bad-type'),
        ab: new ArrayBuffer(4),
        sab: new SharedArrayBuffer(4),
        u16: new Uint16Array([3, 4]),
        dv: new DataView(new ArrayBuffer(8), 2, 3),
        tamperedDv: Object.defineProperties(new DataView(new ArrayBuffer(8), 2, 3), {
          byteLength: { value: 99 },
          byteOffset: { value: 0 },
        }),
        tamperedU16: Object.defineProperties(new Uint16Array([5, 6]), {
          length: { value: 99 },
        }),
      })`) as Record<string, unknown>;
      const item = makeExceptionTransportItem('Error', 'cross-realm');
      Object.assign(item.payload, { data: crossRealm });
      faro.transports.execute(item);
      faro.pause();

      const delivered = (transport.sentItems[0]!.payload as unknown as { data: Record<string, unknown> }).data;
      for (const view of [hookData!, delivered]) {
        expect((view['map'] as Map<number, number>).get(1)).toBe(2);
        expect((view['set'] as Set<number>).has(2)).toBe(true);
        const regex = view['regex'] as RegExp;
        expect(regex.flags).toBe('gi');
        expect(regex.lastIndex).toBe(1);
        expect(regex.test('ba')).toBe(true);
        expect(view['date']).toBeInstanceOf(Date);
        expect((view['date'] as Date).getTime()).toBe(42);
        expect(Number.isNaN((view['invalidDate'] as Date).getTime())).toBe(true);
        expect(view['customDate']).toBe('custom-date');
        expect((view['err'] as Error).message).toBe('oops');
        expect((view['err'] as Error & { cause?: unknown }).cause).toBe('root');
        expect(view['err']).toBeInstanceOf(Error);
        expect((view['typeErr'] as Error).name).toBe('TypeError');
        expect((view['typeErr'] as Error).message).toBe('bad-type');
        expect((view['ab'] as ArrayBuffer).byteLength).toBe(4);
        expect((view['sab'] as SharedArrayBuffer).byteLength).toBe(4);
        expect((view['u16'] as Uint16Array)[1]).toBe(4);
        expect((view['u16'] as Uint16Array).byteLength).toBe(4);
        const dv = view['dv'] as DataView;
        expect(dv.byteOffset).toBe(2);
        expect(dv.byteLength).toBe(3);
        const tamperedDv = view['tamperedDv'] as DataView;
        expect(tamperedDv.byteOffset).toBe(2);
        expect(tamperedDv.byteLength).toBe(3);
        const tamperedU16 = view['tamperedU16'] as Uint16Array;
        expect(tamperedU16.length).toBe(2);
        expect(tamperedU16[1]).toBe(6);
      }
    });

    it('replaces function values with undefined so mutable function properties are never shared', () => {
      const sink0 = new MockTransport();
      const sink1 = new MockTransport();
      let hookFn: unknown = 'unset';
      const faro = initializeFaro(
        mockConfig({
          transports: [sink0, sink1],
          batching: { enabled: true, itemLimit: 1, sendTimeout: 0 },
          beforeSend: (item) => {
            hookFn = (item.payload as unknown as { data: { fn: unknown } }).data.fn;
            return item;
          },
        })
      );

      const fn = Object.assign(() => 'ok', { tag: { v: 1 } });
      const fromToJson = { toJSON: () => fn };
      const item = makeExceptionTransportItem('Error', 'fn-value');
      Object.assign(item.payload, { data: { fn, fromToJson, arr: [fn, 1] } });
      faro.transports.execute(item);
      faro.pause();

      expect(hookFn).toBeUndefined();
      for (const sink of [sink0, sink1]) {
        const data = (sink.sentItems[0]!.payload as unknown as { data: Record<string, unknown> }).data;
        expect(data['fn']).toBeUndefined();
        expect(data['fromToJson']).toBeUndefined();
        expect(data['arr']).toEqual([undefined, 1]);
        expect(JSON.stringify(data)).toBe('{"arr":[null,1]}');
      }
      expect(fn.tag.v).toBe(1);
    });

    it.each([
      [0, 1, true],
      [0, 2, true],
      [1, 1, true],
      [1, 2, true],
      [2, 1, true],
      [2, 2, true],
      [0, 1, false],
      [0, 2, false],
      [1, 1, false],
      [1, 2, false],
      [2, 1, false],
      [2, 2, false],
    ])(
      'preserves key-dependent session.toJSON() containing this under another key (%i hooks, %i sinks, batched=%s)',
      (hookCount, sinkCount, batched) => {
        const errors: string[] = [];
        const consoleMock = {
          ...console,
          error: (...args: unknown[]) => errors.push(args.map(String).join(' ')),
        };
        const out: TransportItem[] = [];
        const sinks: Transport[] = Array.from({ length: sinkCount }, (_, index) => ({
          name: `sink-${index}`,
          isBatched: () => batched,
          send: (items: TransportItem | TransportItem[]) => {
            out.push(Array.isArray(items) ? items[0]! : items);
          },
          getIgnoreUrls: () => [],
        })) as unknown as Transport[];
        const hooks = Array.from({ length: hookCount }, () => (item: TransportItem) => item);
        const faro = initializeFaro(
          mockConfig({
            transports: sinks,
            batching: { enabled: batched, itemLimit: 1, sendTimeout: 0 },
            unpatchedConsole: consoleMock,
            beforeSend: hooks[0],
          })
        );
        if (hooks.length > 1) {
          faro.transports.addBeforeSendHooks(...hooks.slice(1));
        }

        const session = {
          id: 'S',
          attributes: { tab_id: 'T' },
          toJSON(key: string) {
            return key === 'session' ? { id: this.id, attributes: { ...this.attributes, source: this } } : this.id;
          },
        };
        const meta = { session } as unknown as TransportItem['meta'];
        const expectedMetaJson = JSON.stringify(meta);

        const item = makeExceptionTransportItem('Error', 'key-dep-session');
        item.meta = meta;
        faro.transports.execute(item);
        faro.pause();

        expect(errors).toEqual([]);
        expect(out).toHaveLength(sinkCount);
        for (const delivered of out) {
          expect(JSON.stringify(delivered.meta)).toBe(expectedMetaJson);
        }
      }
    );

    it.each([
      [0, 1, true],
      [0, 2, true],
      [1, 1, true],
      [1, 2, true],
      [2, 1, true],
      [2, 2, true],
      [0, 1, false],
      [0, 2, false],
      [1, 1, false],
      [1, 2, false],
      [2, 1, false],
      [2, 2, false],
    ])(
      'matches native JSON for return-this descendant conversion and indirect return of active converter (%i hooks, %i sinks, batched=%s)',
      (hookCount, sinkCount, batched) => {
        const errors: string[] = [];
        const consoleMock = {
          ...console,
          error: (...args: unknown[]) => errors.push(args.map(String).join(' ')),
        };
        const out: TransportItem[] = [];
        const sinks: Transport[] = Array.from({ length: sinkCount }, (_, index) => ({
          name: `sink-${index}`,
          isBatched: () => batched,
          send: (items: TransportItem | TransportItem[]) => {
            out.push(Array.isArray(items) ? items[0]! : items);
          },
          getIgnoreUrls: () => [],
        })) as unknown as Transport[];
        const hooks = Array.from({ length: hookCount }, () => (item: TransportItem) => item);
        const faro = initializeFaro(
          mockConfig({
            transports: sinks,
            batching: { enabled: batched, itemLimit: 1, sendTimeout: 0 },
            unpatchedConsole: consoleMock,
            beforeSend: hooks[0],
          })
        );
        if (hooks.length > 1) {
          faro.transports.addBeforeSendHooks(...hooks.slice(1));
        }

        const returnThisSession: {
          id: string;
          attributes: { tab_id: string; source?: unknown };
          toJSON: (key: string) => unknown;
        } = {
          id: 'S',
          attributes: { tab_id: 'T' },
          toJSON(key: string) {
            return key === 'session' ? this : this.id;
          },
        };
        returnThisSession.attributes.source = returnThisSession;

        const a = {
          id: 'S',
          toJSON() {
            return { source: b };
          },
        };
        const b = {
          toJSON() {
            return a;
          },
        };

        const av200Session = {
          id: 'S',
          attributes: { tab_id: 'T' },
          toJSON(key: string) {
            return key === 'session' ? { id: this.id, attributes: { ...this.attributes, source: this } } : this.id;
          },
        };

        const cases: Array<[Record<string, unknown>, string]> = [
          [{ session: returnThisSession }, '{"session":{"id":"S","attributes":{"tab_id":"T","source":"S"}}}'],
          [{ session: a }, '{"session":{"source":{"id":"S"}}}'],
          [{ session: av200Session }, '{"session":{"id":"S","attributes":{"tab_id":"T","source":"S"}}}'],
        ];

        for (const [meta, expectedJson] of cases) {
          expect(JSON.stringify(meta)).toBe(expectedJson);
          out.length = 0;
          errors.length = 0;

          const item = makeExceptionTransportItem('Error', 'av205-matrix');
          item.meta = meta as unknown as TransportItem['meta'];
          faro.transports.execute(item);
          faro.pause();
          faro.unpause();

          expect(errors).toEqual([]);
          expect(out).toHaveLength(sinkCount);
          for (const delivered of out) {
            expect(JSON.stringify(delivered.meta)).toBe(expectedJson);
          }
        }
        faro.pause();
      }
    );

    it('breaks genuine return-this and indirect-return cycles without stack overflow', () => {
      const errors: string[] = [];
      const consoleMock = {
        ...console,
        error: (...args: unknown[]) => errors.push(args.map(String).join(' ')),
      };
      const transport = new MockTransport();
      const faro = initializeFaro(
        mockConfig({
          transports: [transport],
          batching: { enabled: true, itemLimit: 1, sendTimeout: 0 },
          unpatchedConsole: consoleMock,
          beforeSend: (item) => item,
        })
      );

      const alwaysThis: { id: string; self?: unknown; toJSON: () => unknown } = {
        id: 'S',
        toJSON() {
          return this;
        },
      };
      alwaysThis.self = alwaysThis;

      const cycleA: { id: string; source?: unknown; toJSON: () => unknown } = {
        id: 'A',
        toJSON() {
          return { source: cycleB };
        },
      };
      const cycleB = {
        toJSON() {
          return cycleA;
        },
      };
      cycleA.source = cycleB;

      const item1 = makeExceptionTransportItem('Error', 'always-this');
      item1.meta = { session: alwaysThis } as unknown as TransportItem['meta'];
      const item2 = makeExceptionTransportItem('Error', 'indirect-cycle');
      item2.meta = { session: cycleA } as unknown as TransportItem['meta'];
      faro.transports.execute(item1);
      faro.transports.execute(item2);
      faro.pause();

      expect(transport.sentItems).toHaveLength(0);
      expect(errors).toHaveLength(2);
      for (const message of errors) {
        expect(message).toContain('Skipping item with unserializable metadata');
      }
    });

    it('preserves non-callable enumerable toJSON properties from serializer results', () => {
      const sink0 = new MockTransport();
      const sink1 = new MockTransport();
      const faro = initializeFaro(
        mockConfig({
          transports: [sink0, sink1],
          batching: { enabled: true, itemLimit: 1, sendTimeout: 0 },
          beforeSend: (item) => item,
        })
      );

      const nestedToJsonVal = {
        toJSON() {
          return { a: 1, toJSON: { nested: true, toJSON: () => 'nested-val' } };
        },
      };
      const raw = {
        session: {
          toJSON() {
            return { id: 'S', toJSON: 'string' };
          },
        },
        nestedToJsonVal,
        callableDropped: {
          toJSON() {
            return { id: 'C', toJSON: () => 'must-not-run' };
          },
        },
      };
      const expectedMetaJson = JSON.stringify(raw);

      const item = makeExceptionTransportItem('Error', 'non-callable-tojson');
      item.meta = raw as unknown as TransportItem['meta'];
      faro.transports.execute(item);
      faro.pause();

      for (const sink of [sink0, sink1]) {
        expect(sink.sentItems).toHaveLength(1);
        expect(JSON.stringify(sink.sentItems[0]!.meta)).toBe(expectedMetaJson);
        expect((sink.sentItems[0]!.meta.session as unknown as { toJSON: string }).toJSON).toBe('string');
      }
    });

    it('guards genuinely recursive key-dependent toJSON() chains while preserving finite chains and raw cycles', () => {
      const transport = new MockTransport();
      const faro = initializeFaro(
        mockConfig({
          transports: [transport],
          batching: { enabled: true, itemLimit: 1, sendTimeout: 0 },
          beforeSend: (item) => item,
        })
      );

      const selfWrap: { toJSON: (key: string) => unknown } = {
        toJSON() {
          return { self: this };
        },
      };
      const keyedSelfWrap: { toJSON: (key: string) => unknown } = {
        toJSON(key: string) {
          return { self: this, key };
        },
      };
      let dynCount = 0;
      const infiniteDynamic: { toJSON: () => unknown } = {
        toJSON() {
          dynCount += 1;
          return { [`k${dynCount}`]: this };
        },
      };
      let finiteCount = 0;
      const finiteDynamic: { toJSON: () => unknown } = {
        toJSON() {
          finiteCount += 1;
          return finiteCount <= 4 ? { [`k${finiteCount}`]: this } : 'stop';
        },
      };
      const multiA: { toJSON: (key: string) => unknown } = {
        toJSON(key: string) {
          return key === 'session' ? { mid: multiB } : 'A';
        },
      };
      const multiB: { toJSON: () => unknown } = {
        toJSON() {
          return { src: multiA };
        },
      };
      const rawCycle: Record<string, unknown> = { label: 'raw' };
      rawCycle['self'] = rawCycle;

      const returnThisAlt: { x: number; toJSON: (key: string) => unknown } = {
        x: 7,
        toJSON(key: string) {
          return key === 'a' ? { nested: this } : this;
        },
      };
      const returnDiffObjAlt: { toJSON: (key: string) => unknown } = {
        toJSON(key: string) {
          return key === 'outer' ? { ref: this } : { ref: 'done' };
        },
      };

      const item = makeExceptionTransportItem('Error', 'key-dep-guards');
      Object.assign(item.payload, {
        data: {
          selfWrap,
          keyedSelfWrap,
          infiniteDynamic,
          finiteDynamic,
          session: multiA,
          rawCycle,
          a: returnThisAlt,
          outer: returnDiffObjAlt,
        },
      });
      faro.transports.execute(item);
      faro.pause();

      const data = (transport.sentItems[0]!.payload as unknown as { data: Record<string, unknown> }).data;
      const copiedSelfWrap = data['selfWrap'] as Record<string, unknown>;
      expect(copiedSelfWrap['self']).toBe(copiedSelfWrap);

      const copiedKeyed = data['keyedSelfWrap'] as Record<string, unknown>;
      expect(copiedKeyed['key']).toBe('keyedSelfWrap');
      const copiedKeyedSelf = copiedKeyed['self'] as Record<string, unknown>;
      expect(copiedKeyedSelf['key']).toBe('self');
      expect(copiedKeyedSelf['self']).toBe(copiedKeyedSelf);

      expect(data['infiniteDynamic']).toBeDefined();
      expect(dynCount).toBeLessThan(200);

      expect(JSON.stringify(data['finiteDynamic'])).toBe('{"k1":{"k2":{"k3":{"k4":"stop"}}}}');
      expect(JSON.stringify(data['session'])).toBe('{"mid":{"src":"A"}}');
      expect(JSON.stringify(data['a'])).toBe('{"nested":{"x":7}}');
      expect(JSON.stringify(data['outer'])).toBe('{"ref":{"ref":"done"}}');

      const copiedRaw = data['rawCycle'] as Record<string, unknown>;
      expect(copiedRaw['label']).toBe('raw');
      expect(copiedRaw['self']).toBe(copiedRaw);
      expect(copiedRaw).not.toBe(rawCycle);
    });

    it('preserves enumerable non-index custom properties on TypedArray, Buffer, and DataView independently of bytes', () => {
      const sink0 = new MockTransport();
      const sink1 = new MockTransport();
      const faro = initializeFaro(
        mockConfig({
          transports: [sink0, sink1],
          batching: { enabled: true, itemLimit: 1, sendTimeout: 0 },
          beforeSend: (item) => item,
        })
      );

      const ab = new ArrayBuffer(4);
      const view = Object.assign(new Uint8Array(ab), {
        tag: 'keep',
        nested: { level: 1 },
      });
      view[0] = 1;
      const dv = Object.assign(new DataView(ab, 1, 2), { '0': 'dv-zero', dvTag: 'dv-keep' });
      const buf = Object.assign(Buffer.from([9, 8]), { bufTag: 'buf-keep' });
      const float16Ctor = (globalThis as { Float16Array?: new (values: number[]) => ArrayBufferView }).Float16Array;
      const f16 = float16Ctor ? Object.assign(new float16Ctor([1.5]), { f16Tag: 'f16-keep' }) : undefined;

      const sourceData: Record<string, unknown> = { view, dv, buf };
      if (f16) {
        sourceData['f16'] = f16;
      }
      const expectedViewJson = JSON.stringify({ view });
      const expectedDvJson = JSON.stringify({ dv });
      const expectedBufJson = JSON.stringify({ buf });
      const expectedF16Json = f16 ? JSON.stringify({ f16 }) : undefined;

      const item = makeExceptionTransportItem('Error', 'view-custom-props');
      Object.assign(item.payload, { data: sourceData });
      faro.transports.execute(item);
      view[0] = 99;
      view.tag = 'mutated';
      view.nested.level = 99;
      dv.dvTag = 'dv-mutated';
      buf.bufTag = 'buf-mutated';
      faro.pause();

      const first = (sink0.sentItems[0]!.payload as unknown as { data: Record<string, unknown> }).data;
      const second = (sink1.sentItems[0]!.payload as unknown as { data: Record<string, unknown> }).data;

      for (const data of [first, second]) {
        const copiedView = data['view'] as Uint8Array & { tag: string; nested: { level: number } };
        const copiedDv = data['dv'] as DataView & { '0': string; dvTag: string };
        const copiedBuf = data['buf'] as Buffer & { bufTag: string };

        expect(JSON.stringify({ view: copiedView })).toBe(expectedViewJson);
        expect(JSON.stringify({ dv: copiedDv })).toBe(expectedDvJson);
        expect(JSON.stringify({ buf: copiedBuf })).toBe(expectedBufJson);
        expect(copiedDv.buffer).toBe(copiedView.buffer);
        expect(copiedView.buffer).not.toBe(ab);
        expect(copiedView.tag).toBe('keep');
        expect(copiedView.nested).toEqual({ level: 1 });
        expect(copiedView.nested).not.toBe(view.nested);
        expect(copiedDv['0']).toBe('dv-zero');
        expect(copiedDv.dvTag).toBe('dv-keep');
        expect(copiedBuf.bufTag).toBe('buf-keep');
        if (expectedF16Json) {
          expect(JSON.stringify({ f16: data['f16'] })).toBe(expectedF16Json);
        }
      }

      const firstView = first['view'] as Uint8Array & { tag: string; nested: { level: number } };
      const secondView = second['view'] as Uint8Array & { tag: string; nested: { level: number } };
      firstView[0] = 55;
      firstView.tag = 'sink0';
      firstView.nested.level = 55;
      expect(secondView[0]).toBe(1);
      expect(secondView.tag).toBe('keep');
      expect(secondView.nested.level).toBe(1);
    });

    it('honors callable toJSON() on functions while keeping ordinary functions isolated', () => {
      const vm = require('node:vm') as typeof import('node:vm');
      const sink0 = new MockTransport();
      const sink1 = new MockTransport();
      const faro = initializeFaro(
        mockConfig({
          transports: [sink0, sink1],
          batching: { enabled: true, itemLimit: 1, sendTimeout: 0 },
          beforeSend: (item) => item,
        })
      );

      const fnKey = Object.assign(() => {}, { toJSON: (key: string) => key });
      const fnSelf = Object.assign(() => {}, {
        toJSON() {
          return this;
        },
      });
      const fnRetFn = Object.assign(() => {}, {
        toJSON: () => Object.assign(() => {}, { toJSON: () => 'nested' }),
      });
      const fnKeyDep = Object.assign(() => {}, {
        toJSON(key: string) {
          return key === 'fnKeyDep' ? { source: this } : 'ref';
        },
      });
      const fnNonCallable = Object.assign(() => {}, { toJSON: 123 });
      const fnPlain = Object.assign(() => 'plain', { tag: { v: 1 } });
      const fnCrossRealm = vm.runInNewContext('Object.assign(() => {}, { toJSON: key => key })');

      const sourceData = {
        fn: fnKey,
        fnSelf,
        fnRetFn,
        fnKeyDep,
        fnNonCallable,
        fnPlain,
        fnCrossRealm,
        arr: [fnKey, fnPlain, 1],
      };
      const expectedJson = JSON.stringify(sourceData);

      const item = makeExceptionTransportItem('Error', 'fn-tojson');
      Object.assign(item.payload, { data: sourceData });
      faro.transports.execute(item);
      faro.pause();

      for (const sink of [sink0, sink1]) {
        const data = (sink.sentItems[0]!.payload as unknown as { data: Record<string, unknown> }).data;
        expect(JSON.stringify(data)).toBe(expectedJson);
        expect(data['fn']).toBe('fn');
        expect(data['fnSelf']).toBeUndefined();
        expect(data['fnRetFn']).toBeUndefined();
        expect(data['fnKeyDep']).toEqual({ source: 'ref' });
        expect(data['fnNonCallable']).toBeUndefined();
        expect(data['fnPlain']).toBeUndefined();
        expect(data['fnCrossRealm']).toBe('fnCrossRealm');
        expect(data['arr']).toEqual(['0', undefined, 1]);
      }
    });

    it('preserves boxed primitives and their internal slots across realms', () => {
      const vm = require('node:vm') as typeof import('node:vm');
      const sink0 = new MockTransport();
      const sink1 = new MockTransport();
      const faro = initializeFaro(
        mockConfig({
          transports: [sink0, sink1],
          batching: { enabled: true, itemLimit: 1, sendTimeout: 0 },
          beforeSend: (item) => item,
        })
      );

      const hostData = {
        num: Object.assign(new Number(42), {
          tag: 'n',
          nested: { v: 1 },
          valueOf() {
            return 999;
          },
          toString() {
            return '999';
          },
        }),
        nanNum: new Number(NaN),
        str: Object.assign(new String('hi'), {
          tag: 's',
          valueOf() {
            return 'tampered';
          },
        }),
        strOverridden: Object.assign(new String('hi'), {
          toString() {
            return 'override-str';
          },
        }),
        bnCustomProto: Object.setPrototypeOf(new Number(42), { attributes: { tab_id: 'BP' } }),
        boolTrue: new Boolean(true),
        boolFalse: new Boolean(false),
        sym: Object(Symbol('x')),
        bigWithToJson: Object.assign(Object(BigInt(9)), { toJSON: () => '9n' }),
        numWithToJson: Object.assign(new Number(7), { toJSON: () => 'custom-num' }),
        vm: vm.runInNewContext(`({
          num: new Number(42),
          str: new String('hi'),
          boolTrue: new Boolean(true),
          boolFalse: new Boolean(false),
          bigWithToJson: Object.assign(Object(12n), { toJSON: () => '12n' }),
        })`),
      };
      const expectedJson = JSON.stringify(hostData);
      const rawBig = Object(BigInt(5));

      const item = makeExceptionTransportItem('Error', 'boxed-primitives');
      Object.assign(item.payload, { data: { ...hostData, rawBig } });
      faro.transports.execute(item);
      hostData.num.nested.v = 99;
      faro.pause();

      for (const sink of [sink0, sink1]) {
        const data = (sink.sentItems[0]!.payload as unknown as { data: Record<string, unknown> }).data;
        const { rawBig: copiedBig, ...serializable } = data;
        expect(JSON.stringify(serializable)).toBe(expectedJson);
        expect(Number.prototype.valueOf.call(serializable['num'])).toBe(42);
        expect((serializable['num'] as { tag: string }).tag).toBe('n');
        expect((serializable['num'] as { nested: { v: number } }).nested).toEqual({ v: 1 });
        expect(Number.isNaN(Number.prototype.valueOf.call(serializable['nanNum']))).toBe(true);
        expect(String.prototype.valueOf.call(serializable['str'])).toBe('hi');
        expect((serializable['str'] as { tag: string }).tag).toBe('s');
        expect(String.prototype.valueOf.call(serializable['strOverridden'])).toBe('hi');
        expect(Number.prototype.valueOf.call(serializable['bnCustomProto'])).toBe(42);
        expect(Boolean.prototype.valueOf.call(serializable['boolTrue'])).toBe(true);
        expect(Boolean.prototype.valueOf.call(serializable['boolFalse'])).toBe(false);
        expect(BigInt.prototype.valueOf.call(copiedBig)).toBe(BigInt(5));
        expect(copiedBig).not.toBe(rawBig);
        expect(typeof Symbol.prototype.valueOf.call(serializable['sym'])).toBe('symbol');

        const vmData = serializable['vm'] as Record<string, unknown>;
        expect(Number.prototype.valueOf.call(vmData['num'])).toBe(42);
        expect(String.prototype.valueOf.call(vmData['str'])).toBe('hi');
        expect(Boolean.prototype.valueOf.call(vmData['boolTrue'])).toBe(true);
        expect(Boolean.prototype.valueOf.call(vmData['boolFalse'])).toBe(false);
        expect(vmData['bigWithToJson']).toBe('12n');
      }

      const firstBnCustom = (sink0.sentItems[0]!.payload as unknown as { data: Record<string, unknown> }).data[
        'bnCustomProto'
      ] as {
        attributes: { tab_id: string };
      };
      const secondBnCustom = (sink1.sentItems[0]!.payload as unknown as { data: Record<string, unknown> }).data[
        'bnCustomProto'
      ] as {
        attributes: { tab_id: string };
      };
      firstBnCustom.attributes.tab_id = 'mutated';
      expect((hostData.bnCustomProto as { attributes: { tab_id: string } }).attributes.tab_id).toBe('BP');
      expect(secondBnCustom.attributes.tab_id).toBe('BP');
    });

    it.each([
      [0, 1, true],
      [0, 2, true],
      [1, 1, true],
      [1, 2, true],
      [2, 1, true],
      [2, 2, true],
      [0, 1, false],
      [0, 2, false],
      [1, 1, false],
      [1, 2, false],
      [2, 1, false],
      [2, 2, false],
    ])(
      'preserves inherited Number/String coercion overrides in host and VM realms (%i hooks, %i sinks, batched=%s)',
      (hookCount, sinkCount, batched) => {
        const vm = require('node:vm') as typeof import('node:vm');
        const errors: string[] = [];
        const consoleMock = {
          ...console,
          error: (...args: unknown[]) => errors.push(args.map(String).join(' ')),
        };
        const out: TransportItem[] = [];
        const sinks: Transport[] = Array.from({ length: sinkCount }, (_, index) => ({
          name: `sink-${index}`,
          isBatched: () => batched,
          send: (items: TransportItem | TransportItem[]) => {
            out.push(Array.isArray(items) ? items[0]! : items);
          },
          getIgnoreUrls: () => [],
        })) as unknown as Transport[];
        const hooks = Array.from({ length: hookCount }, () => (item: TransportItem) => item);
        const faro = initializeFaro(
          mockConfig({
            transports: sinks,
            batching: { enabled: batched, itemLimit: 1, sendTimeout: 0 },
            unpatchedConsole: consoleMock,
            beforeSend: hooks[0],
          })
        );
        if (hooks.length > 1) {
          faro.transports.addBeforeSendHooks(...hooks.slice(1));
        }

        class SubNum extends Number {
          override valueOf() {
            return 7;
          }
        }
        class SubStr extends String {
          override toString() {
            return 'new';
          }
        }
        class SubNumPrim extends Number {
          [Symbol.toPrimitive]() {
            return 9;
          }
        }
        const meta = {
          session: {
            attributes: {
              hostNum: new SubNum(42),
              hostStr: new SubStr('old'),
              hostNumPrim: new SubNumPrim(42),
              vmNum: vm.runInNewContext('class N extends Number { valueOf() { return 7; } }; new N(42)'),
              vmStr: vm.runInNewContext("class S extends String { toString() { return 'new'; } }; new S('old')"),
              vmPlainNum: vm.runInNewContext('new Number(42)'),
              vmPlainStr: vm.runInNewContext("new String('old')"),
            },
          },
        };
        const expectedMetaJson = JSON.stringify(meta);

        const item = makeExceptionTransportItem('Error', 'boxed-subclass');
        item.meta = meta as unknown as TransportItem['meta'];
        faro.transports.execute(item);
        faro.pause();

        expect(errors).toEqual([]);
        expect(out).toHaveLength(sinkCount);
        for (const delivered of out) {
          expect(JSON.stringify(delivered.meta)).toBe(expectedMetaJson);
        }
      }
    );

    it('isolates inherited mutable properties on custom prototypes while matching native JSON output', () => {
      const vm = require('node:vm') as typeof import('node:vm');
      const sink0 = new MockTransport();
      const sink1 = new MockTransport();
      const faro = initializeFaro(
        mockConfig({
          transports: [sink0, sink1],
          batching: { enabled: true, itemLimit: 1, sendTimeout: 0 },
          beforeSend: (item) => item,
        })
      );

      const proto = { attributes: { tab_id: 'T' } };
      const inherited = Object.assign(Object.create(proto) as { id: string; attributes: { tab_id: string } }, {
        id: 'S',
      });
      const fnProto = Object.assign(function () {}, { attributes: { tab_id: 'FN' } });
      const fromFnProto = Object.assign(Object.create(fnProto) as { id: string; attributes: { tab_id: string } }, {
        id: 'FS',
      });
      const vmFnProto = vm.runInNewContext("Object.assign(function () {}, { attributes: { tab_id: 'VMFN' } })") as {
        attributes: { tab_id: string };
      };
      const fromVmFnProto = Object.assign(Object.create(vmFnProto) as { id: string; attributes: { tab_id: string } }, {
        id: 'VFS',
      });
      const sibling = Object.assign(Object.create(proto) as { id: string; attributes: { tab_id: string } }, {
        id: 'S2',
      });
      const grandProto = { shared: { nested: 'G' } };
      const midProto = Object.assign(Object.create(grandProto), { kind: 'session' });
      const multiLevel = Object.assign(Object.create(midProto), { id: 'M' });
      const nullProtoBase = Object.assign(Object.create(null) as Record<string, unknown>, {
        attributes: { tab_id: 'N' },
      });
      const fromNullProto = Object.assign(Object.create(nullProtoBase), { id: 'NS' });
      const getterProto = {
        get self() {
          return this;
        },
        get attrs() {
          return { fromGetter: 'ok' };
        },
      };
      const fromGetterProto = Object.assign(Object.create(getterProto), { id: 'GS' });
      const inheritedGetterGrand = {
        get tag(): string {
          return (this as unknown as { id: string }).id;
        },
      };
      const inheritedGetterMid = Object.assign(Object.create(inheritedGetterGrand), {
        attributes: { tab_id: 'IG' },
      });
      const inheritedGetterOne = Object.assign(Object.create(inheritedGetterMid), { id: 'IG1' });
      const inheritedGetterTwo = Object.assign(Object.create(inheritedGetterMid), { id: 'IG2' });
      const shadowProto = {
        attributes: { tab_id: 'SH' },
        toJSON() {
          return 'must-not-run';
        },
      };
      const shadowed = Object.assign(Object.create(shadowProto), { id: 'SHS', toJSON: undefined });
      const symKey = Symbol('meta');
      const symProto: Record<PropertyKey, unknown> = { [symKey]: { secret: 'init' } };
      const fromSymProto = Object.assign(Object.create(symProto), { id: 'SY' });
      const vmInherited = vm.runInNewContext(
        "Object.assign(Object.create({ attributes: { tab_id: 'VM' } }), { id: 'V' })"
      ) as { id: string; attributes: { tab_id: string } };

      const item = makeExceptionTransportItem('Error', 'inherited-proto');
      item.meta = { session: inherited } as unknown as TransportItem['meta'];
      Object.assign(item.payload, {
        data: {
          sibling,
          fromFnProto,
          fromVmFnProto,
          multiLevel,
          fromNullProto,
          fromGetterProto,
          inheritedGetterOne,
          inheritedGetterTwo,
          shadowed,
          fromSymProto,
          vmInherited,
        },
      });
      const expectedMetaJson = JSON.stringify(item.meta);
      const expectedDataJson = JSON.stringify((item.payload as unknown as { data: Record<string, unknown> }).data);

      faro.transports.execute(item);
      faro.pause();

      const first = sink0.sentItems[0]!;
      const second = sink1.sentItems[0]!;
      const firstMetaSession = first.meta.session as unknown as { id: string; attributes: { tab_id: string } };
      const secondMetaSession = second.meta.session as unknown as { id: string; attributes: { tab_id: string } };
      const firstData = (first.payload as unknown as { data: Record<string, any> }).data;
      const secondData = (second.payload as unknown as { data: Record<string, any> }).data;

      expect(JSON.stringify(first.meta)).toBe(expectedMetaJson);
      expect(JSON.stringify(second.meta)).toBe(expectedMetaJson);
      expect(JSON.stringify(firstData)).toBe(expectedDataJson);
      expect(JSON.stringify(secondData)).toBe(expectedDataJson);

      firstMetaSession.attributes.tab_id = 'changed';
      expect(inherited.attributes.tab_id).toBe('T');
      expect(secondMetaSession.attributes.tab_id).toBe('T');
      expect(sibling.attributes.tab_id).toBe('T');

      firstData['multiLevel'].shared.nested = 'changed';
      expect(grandProto.shared.nested).toBe('G');
      expect(secondData['multiLevel'].shared.nested).toBe('G');
      expect(secondData['multiLevel'].kind).toBe('session');

      firstData['fromNullProto'].attributes.tab_id = 'changed';
      expect((nullProtoBase['attributes'] as { tab_id: string }).tab_id).toBe('N');
      expect(secondData['fromNullProto'].attributes.tab_id).toBe('N');

      expect(firstData['fromGetterProto'].self).toBe(firstData['fromGetterProto']);
      firstData['fromGetterProto'].attrs.fromGetter = 'changed';
      expect(secondData['fromGetterProto'].attrs.fromGetter).toBe('ok');

      expect(firstData['inheritedGetterOne'].tag).toBe('IG1');
      expect(firstData['inheritedGetterTwo'].tag).toBe('IG2');
      firstData['inheritedGetterOne'].attributes.tab_id = 'changed';
      expect(inheritedGetterMid.attributes.tab_id).toBe('IG');
      expect(secondData['inheritedGetterTwo'].attributes.tab_id).toBe('IG');
      expect(secondData['inheritedGetterTwo'].tag).toBe('IG2');

      firstData['shadowed'].attributes.tab_id = 'changed';
      expect(shadowProto.attributes.tab_id).toBe('SH');
      expect(secondData['shadowed'].attributes.tab_id).toBe('SH');

      firstData['fromSymProto'][symKey].secret = 'changed';
      expect((symProto[symKey] as { secret: string }).secret).toBe('init');
      expect(secondData['fromSymProto'][symKey].secret).toBe('init');

      firstData['vmInherited'].attributes.tab_id = 'changed';
      expect(vmInherited.attributes.tab_id).toBe('VM');
      expect(secondData['vmInherited'].attributes.tab_id).toBe('VM');

      firstData['fromFnProto'].attributes.tab_id = 'changed';
      expect(fromFnProto.attributes.tab_id).toBe('FN');
      expect(secondData['fromFnProto'].attributes.tab_id).toBe('FN');

      firstData['fromVmFnProto'].attributes.tab_id = 'changed';
      expect(fromVmFnProto.attributes.tab_id).toBe('VMFN');
      expect(secondData['fromVmFnProto'].attributes.tab_id).toBe('VMFN');
    });

    it('matches native JSON for toJSON getter reads, terminating same-key recursion, boxed results, non-enumerable array indices, and callable toJSON fields', () => {
      const deliver = (
        payload: Record<string, unknown>,
        meta: Record<string, unknown>,
        hookCount: number,
        sinkCount: number,
        batched: boolean
      ) => {
        const errors: string[] = [];
        const consoleMock = {
          ...console,
          error: (...args: unknown[]) => errors.push(args.map(String).join(' ')),
        };
        const out: TransportItem[] = [];
        const sinks: Transport[] = Array.from({ length: sinkCount }, (_, index) => ({
          name: `sink-${index}`,
          isBatched: () => batched,
          send: (items: TransportItem | TransportItem[]) => {
            out.push(Array.isArray(items) ? items[0]! : items);
          },
          getIgnoreUrls: () => [],
        })) as unknown as Transport[];
        const hooks = Array.from({ length: hookCount }, () => (item: TransportItem) => item);
        const faro = initializeFaro(
          mockConfig({
            transports: sinks,
            batching: { enabled: batched, itemLimit: 1, sendTimeout: 0 },
            unpatchedConsole: consoleMock,
            beforeSend: hooks[0],
          })
        );
        if (hooks.length > 1) {
          faro.transports.addBeforeSendHooks(...hooks.slice(1));
        }
        const item = makeExceptionTransportItem('Error', 'av210-cases');
        Object.assign(item.payload, payload);
        item.meta = meta as unknown as TransportItem['meta'];
        faro.transports.execute(item);
        faro.pause();
        return { out, errors };
      };

      const factories: Array<() => unknown> = [
        // #1: enumerable non-callable toJSON getter must only be read twice
        () => {
          let n = 0;
          return {
            id: 'S',
            get toJSON() {
              if (++n > 2) {
                throw new Error('third read');
              }
              return 'data';
            },
          };
        },
        // #1b: non-enumerable own toJSON getter returning undefined must only be read once and still shadow prototype
        () => {
          let n = 0;
          const proto = { toJSON: () => 'proto-must-not-run' };
          return Object.defineProperty(Object.create(proto) as Record<string, unknown>, 'toJSON', {
            enumerable: false,
            get() {
              if (++n > 1) {
                throw new Error('second read');
              }
              return undefined;
            },
          });
        },
        // #2: terminating stateful two-call same-key toJSON
        () => {
          let n = 0;
          return {
            toJSON() {
              return ++n === 2 ? 'S' : { session: this };
            },
          };
        },
        // #3: boxed Number/String/Boolean returned from toJSON with throwing unrelated getter
        () => ({
          toJSON() {
            return Object.defineProperty(new Number(7), 'extra', {
              enumerable: true,
              get() {
                throw new Error('ignored');
              },
            });
          },
        }),
        () => ({
          toJSON() {
            return Object.defineProperty(
              Object.assign(new Number(7), {
                valueOf() {
                  return 42;
                },
              }),
              'extra',
              {
                enumerable: true,
                get() {
                  throw new Error('ignored');
                },
              }
            );
          },
        }),
        () => ({
          toJSON() {
            return Object.defineProperty(new String('hi'), 'extra', {
              enumerable: true,
              get() {
                throw new Error('ignored');
              },
            });
          },
        }),
        () => ({
          toJSON() {
            return Object.defineProperty(
              Object.assign(new Boolean(true), {
                valueOf() {
                  return false;
                },
              }),
              'extra',
              {
                enumerable: true,
                get() {
                  throw new Error('ignored');
                },
              }
            );
          },
        }),
        // #4: non-enumerable array index 0, sparse holes, inherited index, single-read getter, ignored non-enum extra
        () => ({
          toJSON() {
            return Object.defineProperty(['T'], 0, { enumerable: false });
          },
        }),
        () => {
          let reads = 0;
          const arr = Object.defineProperty([] as unknown[], 0, {
            enumerable: true,
            get() {
              if (++reads > 1) {
                throw new Error('read twice');
              }
              return 'once';
            },
          });
          Object.defineProperty(arr, 'secret', {
            enumerable: false,
            get() {
              throw new Error('must not read non-enumerable extra');
            },
          });
          return arr;
        },
        () => {
          const proto = Object.create(Array.prototype) as unknown[];
          proto[0] = 'inherited';
          return Object.setPrototypeOf(new Array(2), proto);
        },
        // #5: suppressed result's enumerable toJSON function with its own serializer
        () => ({
          toJSON() {
            return {
              id: 'S',
              toJSON: Object.assign(() => 0, {
                toJSON(key: string) {
                  return key === 'toJSON' ? 'data' : 'wrong-key';
                },
              }),
            };
          },
        }),
        () => ({
          toJSON() {
            return {
              id: 'F',
              toJSON: Object.assign(() => 0, {
                toJSON() {
                  return 0;
                },
              }),
            };
          },
        }),
        () => ({
          toJSON() {
            return {
              id: 'O',
              toJSON: () => 'must-not-run',
            };
          },
        }),
      ];

      for (const make of factories) {
        const expected = JSON.stringify({ session: make() });
        const { out, errors } = deliver({}, { session: make() }, 1, 2, true);
        expect(errors).toEqual([]);
        expect(out).toHaveLength(2);
        for (const delivered of out) {
          expect(JSON.stringify(delivered.meta)).toBe(expected);
        }
      }

      // Ordinary function on suppressed toJSON property must not appear as an enumerable key
      const ordinaryRes = deliver(
        {},
        { session: { toJSON: () => ({ id: 'O', toJSON: () => 'must-not-run' }) } },
        1,
        1,
        true
      );
      expect(Object.keys(ordinaryRes.out[0]!.meta.session as unknown as object)).toEqual(['id']);

      // Same-key infinite stateful cycle returning distinct objects must stop at MAX_ACTIVE_TO_JSON_DEPTH = 64
      let sameKeyCalls = 0;
      const sameKeyInfinite = {
        toJSON() {
          sameKeyCalls += 1;
          return { session: this, n: sameKeyCalls };
        },
      };
      deliver({ data: { session: sameKeyInfinite } }, {}, 1, 1, false);
      expect(sameKeyCalls).toBe(64);
    });

    it('omits or isolates functions holding mutable attributes on custom callable prototypes across hooks and sinks', () => {
      const vm = require('node:vm') as typeof import('node:vm');

      for (const batched of [false, true]) {
        const proto = Object.assign(() => {}, {
          helper: Object.assign(() => {}, { attributes: { tab_id: 'T' } }),
          customHelper: Object.assign(() => {}, {
            attributes: { tab_id: 'C' },
            toJSON() {
              return { attributes: { tab_id: 'C' } };
            },
          }),
        });
        const session = Object.create(proto) as {
          helper?: { attributes: { tab_id: string } };
          customHelper?: { attributes: { tab_id: string } };
        };
        const fnProto = Object.assign(function () {}, {
          helper: Object.assign(() => {}, { attributes: { tab_id: 'FN' } }),
        });
        const fnSession = Object.create(fnProto) as {
          helper?: { attributes: { tab_id: string } };
          prototype?: { constructor?: { helper?: { attributes: { tab_id: string } } } };
        };
        const vmSession = vm.runInNewContext(
          "Object.create(Object.assign(() => {}, { helper: Object.assign(() => {}, { attributes: { tab_id: 'VM' } }) }))"
        ) as { helper?: { attributes: { tab_id: string } } };
        const vmDirtyNumber = vm.runInNewContext(
          "Number.prototype.helper = Object.assign(() => {}, { attributes: { tab_id: 'NUM' } }); new Number(42)"
        ) as Number & { helper?: { attributes: { tab_id: string } } };

        const hookOneSeen: Array<unknown> = [];
        const hookTwoSeen: Array<unknown> = [];
        const out: TransportItem[] = [];
        const sinks: Transport[] = [0, 1].map((index) => ({
          name: `sink-${index}`,
          isBatched: () => batched,
          send: (items: TransportItem | TransportItem[]) => {
            out.push(Array.isArray(items) ? items[0]! : items);
          },
          getIgnoreUrls: () => [],
        })) as unknown as Transport[];

        const faro = initializeFaro(
          mockConfig({
            transports: sinks,
            batching: { enabled: batched, itemLimit: 1, sendTimeout: 0 },
            beforeSend: (item) => {
              const s = item.meta.session as unknown as typeof session;
              hookOneSeen.push(s.helper);
              if (s.helper) {
                s.helper.attributes.tab_id = 'hook';
              }
              if (s.customHelper) {
                s.customHelper.attributes.tab_id = 'hook';
              }
              return item;
            },
          })
        );
        faro.transports.addBeforeSendHooks((item) => {
          const s = item.meta.session as unknown as typeof session;
          hookTwoSeen.push(s.helper);
          return item;
        });

        const item = makeExceptionTransportItem('Error', 'callable-proto-helper');
        item.meta = { session } as unknown as TransportItem['meta'];
        Object.assign(item.payload, { data: { fnSession, vmSession, vmDirtyNumber } });
        faro.transports.execute(item);
        faro.pause();

        expect(out).toHaveLength(2);
        expect(hookOneSeen).toEqual([undefined]);
        expect(hookTwoSeen).toEqual([undefined]);

        const firstMeta = out[0]!.meta.session as unknown as typeof session;
        const secondMeta = out[1]!.meta.session as unknown as typeof session;
        if (firstMeta.helper) {
          firstMeta.helper.attributes.tab_id = 'changed';
        }
        firstMeta.customHelper!.attributes.tab_id = 'changed';
        expect(firstMeta.helper).toBeUndefined();
        expect(secondMeta.helper).toBeUndefined();
        expect(session.helper!.attributes.tab_id).toBe('T');
        expect(session.customHelper!.attributes.tab_id).toBe('C');
        expect(secondMeta.customHelper!.attributes.tab_id).toBe('hook');

        const firstData = (out[0]!.payload as unknown as { data: Record<string, any> }).data;
        const secondData = (out[1]!.payload as unknown as { data: Record<string, any> }).data;
        expect(firstData['fnSession'].helper).toBeUndefined();
        expect(firstData['fnSession'].prototype?.constructor).not.toBe(fnProto);
        expect(firstData['fnSession'].prototype?.constructor?.helper).toBeUndefined();
        expect(fnSession.helper!.attributes.tab_id).toBe('FN');
        expect(firstData['vmSession'].helper).toBeUndefined();
        expect(vmSession.helper!.attributes.tab_id).toBe('VM');
        expect(firstData['vmDirtyNumber'].helper).toBeUndefined();
        expect(secondData['vmDirtyNumber'].helper).toBeUndefined();
        expect(vmDirtyNumber.helper!.attributes.tab_id).toBe('NUM');
        expect(JSON.stringify({ n: firstData['vmDirtyNumber'] })).toBe('{"n":42}');
      }
    });
  });
});

function makeExceptionTransportItem(type: string, value: string): TransportItem<ExceptionEvent> {
  return {
    type: TransportItemType.EXCEPTION,
    payload: {
      type,
      value,
      timestamp: getCurrentTimestamp(),
      stacktrace: {
        frames: [],
      },
    },
    meta: {},
  };
}

describe('transport change listeners', () => {
  it('notifies once after each real change and supports unsubscribing', () => {
    const { transports } = initializeFaro(mockConfig({ transports: [] }));
    const snapshots: Transport[][] = [];
    const unsubscribe = transports.onChange!(() => snapshots.push(transports.transports));
    const first = new MockTransport();
    const second = new MockTransport();
    transports.add(first, second);
    transports.add(first);
    transports.remove(new MockTransport());
    transports.remove(first);
    expect(snapshots).toEqual([[first, second], [second]]);
    unsubscribe();
    transports.remove(second);
    expect(snapshots).toHaveLength(2);
  });

  it('continues notifying other listeners when a listener throws', () => {
    const { transports } = initializeFaro(mockConfig({ transports: [] }));
    transports.onChange!(() => {
      throw new Error('listener failure');
    });
    const listener = jest.fn();
    transports.onChange!(listener);
    expect(() => transports.add(new MockTransport())).not.toThrow();
    expect(listener).toHaveBeenCalledTimes(1);
  });
});
