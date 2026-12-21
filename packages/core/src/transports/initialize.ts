import type { APIEvent, ExceptionEvent } from '../api';
import type { Config } from '../config';
import { getInternalMetas } from '../internal';
import type { InternalLogger } from '../internalLogger';
import type { Metas } from '../metas';
import { captureMetas, isMetaCaptured, markMetaCaptured } from '../metas/capture';
import type { UnpatchedConsole } from '../unpatchedConsole';

import { BatchExecutor } from './batchExecutor';
import { TransportItemType } from './const';
import type { BeforeSendHook, Transport, TransportItem, Transports } from './types';

export function initializeTransports(
  unpatchedConsole: UnpatchedConsole,
  internalLogger: InternalLogger,
  config: Config,
  metas: Metas
): Transports {
  internalLogger.debug('Initializing transports');

  const transports: Transport[] = [];
  const changeListeners = new Set<() => void>();
  const onChange: NonNullable<Transports['onChange']> = (listener) => {
    changeListeners.add(listener);
    return () => {
      changeListeners.delete(listener);
    };
  };
  const notifyChange = () => {
    for (const listener of changeListeners) {
      try {
        listener();
      } catch (error) {
        internalLogger.error('Transport change listener failed', error);
      }
    }
  };

  // `config.paused` is the single source of truth so that the paused state stays
  // observable through `faro.config.paused` after `faro.pause()` / `faro.unpause()`
  let beforeSendHooks: BeforeSendHook[] = [];

  const add: Transports['add'] = (...newTransports) => {
    internalLogger.debug('Adding transports');
    let changed = false;

    newTransports.forEach((newTransport) => {
      internalLogger.debug(`Adding "${newTransport.name}" transport`);

      const exists = transports.some((existingTransport) => existingTransport === newTransport);

      if (exists) {
        internalLogger.warn(`Transport ${newTransport.name} is already added`);

        return;
      }

      newTransport.unpatchedConsole = unpatchedConsole;
      newTransport.internalLogger = internalLogger;
      newTransport.config = config;
      newTransport.metas = metas;

      transports.push(newTransport);
      changed = true;
    });
    if (changed) {
      notifyChange();
    }
  };

  const addBeforeSendHooks: Transports['addBeforeSendHooks'] = (...newBeforeSendHooks) => {
    internalLogger.debug('Adding beforeSendHooks\n', beforeSendHooks);

    newBeforeSendHooks.forEach((beforeSendHook) => {
      if (beforeSendHook) {
        beforeSendHooks.push(beforeSendHook);
      }
    });
  };

  const applyBeforeSendHooks = (items: TransportItem[]): TransportItem[] => {
    let filteredItems = items;
    for (const hook of beforeSendHooks) {
      const modified = filteredItems.map(hook).filter((item, index): item is TransportItem => {
        if (!item) {
          return false;
        }
        // A hook may replace an item. Keep the delivery hint private and off the wire.
        if (item !== filteredItems[index]) {
          const split = getInternalMetas(metas).splitTraceItems;
          if (split?.has(filteredItems[index]!)) {
            split.add(item);
          }
        }
        return true;
      });

      if (modified.length === 0) {
        return [];
      }

      filteredItems = sanitizeItems(modified, config);
    }
    return filteredItems;
  };

  const batchedSend = (items: TransportItem[]) => {
    const filteredItems = applyBeforeSendHooks(items);

    if (filteredItems.length === 0) {
      return;
    }

    for (const transport of transports) {
      internalLogger.debug(`Transporting item using ${transport.name}\n`, filteredItems);
      if (transport.isBatched()) {
        transport.send(filteredItems);
      }
    }
  };

  const instantSend = (item: TransportItem) => {
    // prevent all beforeSend hooks being executed twice if batching is enabled.
    if (config.batching?.enabled && transports.every((transport) => transport.isBatched())) {
      return;
    }

    const [filteredItem] = applyBeforeSendHooks([item]);

    if (filteredItem === undefined) {
      return;
    }

    for (const transport of transports) {
      internalLogger.debug(`Transporting item using ${transport.name}\n`, filteredItem);
      if (!transport.isBatched()) {
        transport.send(filteredItem);
      } else if (!config.batching?.enabled) {
        transport.send([filteredItem]);
      }
    }
  };

  let batchExecutor: BatchExecutor | undefined;

  if (config.batching?.enabled) {
    batchExecutor = new BatchExecutor(batchedSend, {
      sendTimeout: config.batching.sendTimeout,
      itemLimit: config.batching.itemLimit,
      paused: config.paused,
    });
  }

  // Send a signal to the appropriate transports
  //
  // 1. If SDK is paused, early return
  // 2. If batching is not enabled send the signal to all transports
  //    instantly.
  // 3i. If batching is enabled, enqueue the signal
  // 3ii. Send the signal instantly to all un-batched transports
  const execute: Transports['execute'] = (item) => {
    if (config.paused || !getInternalMetas(metas).shouldCapture()) {
      return;
    }

    // Older extensions submit fresh items using metas.value. Reconcile those at
    // entry, while previously captured items (including delayed user actions)
    // retain their ownership. Explicitly supplied different sessions stay intact.
    if (!isMetaCaptured(item.meta)) {
      const previousSessionId = metas.value.session?.id;
      const meta = captureMetas(metas);
      if (config.paused) {
        return;
      }
      const itemMeta = { ...item.meta };
      if (itemMeta.session?.id === previousSessionId && meta.session?.id !== previousSessionId) {
        if (meta.session === undefined) {
          delete itemMeta.session;
        } else {
          itemMeta.session = meta.session;
        }
      }
      item = {
        ...item,
        meta: markMetaCaptured(itemMeta),
      };
    }

    getInternalMetas(metas).intercept(item, (nextItem) => {
      // Interceptors may defer an item until well after it entered the SDK.
      // Do not let a release during a paused interval bypass pause().
      if (config.paused) {
        return;
      }
      if (config.batching?.enabled) {
        batchExecutor?.addItem(nextItem);
      }

      instantSend(nextItem);
    });
  };

  const getBeforeSendHooks: Transports['getBeforeSendHooks'] = () => [...beforeSendHooks];

  const isPaused: Transports['isPaused'] = () => config.paused;

  const pause: Transports['pause'] = () => {
    internalLogger.debug('Pausing transports');
    batchExecutor?.pause();

    config.paused = true;
  };

  const remove: Transports['remove'] = (...transportsToRemove) => {
    internalLogger.debug('Removing transports');
    let changed = false;

    transportsToRemove.forEach((transportToRemove) => {
      internalLogger.debug(`Removing "${transportToRemove.name}" transport`);

      const existingTransportIndex = transports.indexOf(transportToRemove);

      if (existingTransportIndex === -1) {
        internalLogger.warn(`Transport "${transportToRemove.name}" is not added`);

        return;
      }

      transports.splice(existingTransportIndex, 1);
      changed = true;
    });
    if (changed) {
      notifyChange();
    }
  };

  const removeBeforeSendHooks: Transports['removeBeforeSendHooks'] = (...beforeSendHooksToRemove) => {
    internalLogger.debug('Removing beforeSendHooks');

    beforeSendHooks = beforeSendHooks.filter((beforeSendHook) => !beforeSendHooksToRemove.includes(beforeSendHook));
  };

  const unpause: Transports['unpause'] = () => {
    internalLogger.debug('Unpausing transports');
    batchExecutor?.start();

    config.paused = false;
  };

  return {
    onChange,
    add,
    addBeforeSendHooks,
    getBeforeSendHooks,
    execute,
    isPaused,
    pause,
    remove,
    removeBeforeSendHooks,
    get transports() {
      return [...transports];
    },
    unpause,
  };
}
/**
 * Removes the `payload.originalError` property from the provided `TransportItem[]` parameter.
 */
function sanitizeItems(filteredItems: Array<TransportItem<APIEvent>>, config: Config<APIEvent>) {
  if (config.preserveOriginalError) {
    for (const item of filteredItems) {
      if (item.type === TransportItemType.EXCEPTION) {
        delete (item as TransportItem<ExceptionEvent<true>>).payload.originalError;
      }
    }
  }

  return filteredItems;
}
