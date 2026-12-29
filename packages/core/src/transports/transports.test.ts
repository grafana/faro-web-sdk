/**
 * @jest-environment jsdom
 */
import type { ExceptionEvent } from '../api';
import { defaultBatchingConfig } from '../config';
import { initializeFaro } from '../initialize';
import { mockConfig } from '../testUtils';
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

      expect(sendSingleMock).toHaveBeenCalledTimes(2);
      expect(sendSingleMock.mock.calls).toEqual([[item1], [item2]]);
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

describe('late transport registration', () => {
  it('delivers startup events once through beforeSend to the first transports', () => {
    const beforeSend = jest.fn((item: TransportItem) => item);
    const { api, transports } = initializeFaro(mockConfig({ transports: [], beforeSend }));
    api.pushEvent('startup');

    const first = new MockSingleTransport();
    const second = new MockTransport();
    transports.add(first, second);
    const later = new MockSingleTransport();
    transports.add(later);

    expect(first.sentItems.map((item) => item.payload)).toEqual([expect.objectContaining({ name: 'startup' })]);
    expect(second.sentItems).toEqual(first.sentItems);
    expect(later.sentItems).toHaveLength(0);
    expect(beforeSend).toHaveBeenCalledTimes(1);
  });

  it('flushes a partial startup batch with the timer disabled and respects beforeSend', () => {
    const { api, transports } = initializeFaro(
      mockConfig({
        transports: [],
        batching: { enabled: true, sendTimeout: 0 },
        beforeSend: (item) => (item.type === TransportItemType.LOG ? null : item),
      })
    );
    api.pushLog(['filtered']);
    api.pushEvent('startup');
    const transport = new MockTransport();
    transports.add(transport);
    expect(transport.sentItems.map((item) => item.payload)).toEqual([expect.objectContaining({ name: 'startup' })]);
  });

  it('keeps the latest batch across timeouts and waits for unpause before dispatch', () => {
    jest.useFakeTimers();
    try {
      const { api, transports } = initializeFaro(
        mockConfig({ transports: [], batching: { enabled: true, itemLimit: 2, sendTimeout: 10 } })
      );
      api.pushEvent('old');
      api.pushEvent('first');
      api.pushEvent('second');
      jest.advanceTimersByTime(20);
      transports.pause();
      api.pushEvent('paused');
      const transport = new MockTransport();
      transports.add(transport);
      expect(transport.sentItems).toHaveLength(0);

      transports.unpause();
      expect(transport.sentItems.map((item) => item.payload)).toEqual([
        expect.objectContaining({ name: 'first' }),
        expect.objectContaining({ name: 'second' }),
      ]);
    } finally {
      jest.useRealTimers();
    }
  });

  it('continues draining after a single transport throws', () => {
    const { api, transports } = initializeFaro(
      mockConfig({ transports: [], batching: { enabled: true, sendTimeout: 0 } })
    );
    api.pushEvent('first');
    api.pushEvent('second');
    api.pushEvent('third');
    const single = new MockSingleTransport();
    const batch = new MockTransport();
    sendSingleMock.mockImplementationOnce(() => {
      throw new Error('send failed');
    });

    expect(() => transports.add(single, batch)).not.toThrow();
    expect(batch.sentItems.map((item) => item.payload)).toEqual([
      expect.objectContaining({ name: 'first' }),
      expect.objectContaining({ name: 'second' }),
      expect.objectContaining({ name: 'third' }),
    ]);
    expect(single.sentItems).toEqual(batch.sentItems.slice(1));
  });

  it('continues draining after a beforeSend hook throws', () => {
    const { api, transports } = initializeFaro(mockConfig({ transports: [] }));
    transports.addBeforeSendHooks(
      jest
        .fn((item: TransportItem) => item)
        .mockImplementationOnce(() => {
          throw new Error('hook failed');
        })
    );
    api.pushEvent('first');
    api.pushEvent('second');
    const transport = new MockSingleTransport();

    expect(() => transports.add(transport)).not.toThrow();
    expect(transport.sentItems.map((item) => item.payload)).toEqual([expect.objectContaining({ name: 'second' })]);
  });

  it('keeps a failed startup batch available for retry', () => {
    jest.useFakeTimers();
    try {
      const { api, transports } = initializeFaro(
        mockConfig({ transports: [], batching: { enabled: true, sendTimeout: 10 } })
      );
      api.pushEvent('first');
      const transport = new MockTransport();
      sendMock.mockImplementationOnce(() => {
        throw new Error('batch failed');
      });

      expect(() => transports.add(transport)).not.toThrow();
      expect(transport.sentItems).toHaveLength(0);
      jest.advanceTimersByTime(10);
      expect(transport.sentItems.map((item) => item.payload)).toEqual([expect.objectContaining({ name: 'first' })]);
    } finally {
      jest.useRealTimers();
    }
  });

  it('resumes the remaining startup items when beforeSend pauses delivery', () => {
    const { api, transports } = initializeFaro(
      mockConfig({ transports: [], batching: { enabled: true, sendTimeout: 0 } })
    );
    transports.addBeforeSendHooks(
      jest
        .fn((item: TransportItem) => item)
        .mockImplementationOnce((item) => {
          transports.pause();
          return item;
        })
    );
    api.pushEvent('first');
    api.pushEvent('second');
    api.pushEvent('third');
    const single = new MockSingleTransport();
    const batch = new MockTransport();
    transports.add(single, batch);
    expect(single.sentItems).toHaveLength(1);
    expect(batch.sentItems).toHaveLength(0);

    transports.unpause();
    expect(single.sentItems.map((item) => item.payload)).toEqual([
      expect.objectContaining({ name: 'first' }),
      expect.objectContaining({ name: 'second' }),
      expect.objectContaining({ name: 'third' }),
    ]);
    expect(batch.sentItems).toEqual(single.sentItems);
  });

  it('uses the default startup limit for NaN', () => {
    const { api, transports } = initializeFaro(
      mockConfig({ transports: [], batching: { enabled: false, itemLimit: Number.NaN } })
    );
    for (let i = 0; i <= defaultBatchingConfig.itemLimit; i++) {
      api.pushEvent(String(i));
    }
    const transport = new MockSingleTransport();
    transports.add(transport);
    expect(transport.sentItems).toHaveLength(defaultBatchingConfig.itemLimit);
    expect(transport.sentItems[0]?.payload).toMatchObject({ name: '1' });
  });
});
