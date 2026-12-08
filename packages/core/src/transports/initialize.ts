import type { APIEvent, ExceptionEvent } from '../api';
import type { Config } from '../config';
import { getInternalMetas } from '../internal';
import type { InternalLogger } from '../internalLogger';
import type { Metas } from '../metas';
import { captureMetas, isMetaCaptured, markMetaCaptured } from '../metas/capture';
import type { UnpatchedConsole } from '../unpatchedConsole';
import { isThenable } from '../utils/is';

import { BatchExecutor } from './batchExecutor';
import { TransportItemType } from './const';
import {
  createFlushDeliveryError,
  createFlushTimeoutError,
  isFlushError,
  raceWithFlushTimeout,
  validateFlushTimeout,
} from './flush';
import type { FlushFailureDetail, FlushResult, TransportFlushResult } from './flush';
import type { BeforeSendHook, Transport, TransportItem, Transports } from './types';

export function initializeTransports(
  unpatchedConsole: UnpatchedConsole,
  internalLogger: InternalLogger,
  config: Config,
  metas: Metas
): Transports {
  internalLogger.debug('Initializing transports');

  const transports: Transport[] = [];
  const pendingTransportSends = new WeakMap<Transport, Set<Promise<{ ok: boolean; error?: unknown }>>>();
  const warnedNonFlushableTransports = new WeakSet<Transport>();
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
      const modified = filteredItems.map(hook).filter(Boolean) as TransportItem[];

      if (modified.length === 0) {
        return [];
      }

      filteredItems = sanitizeItems(modified, config);
    }
    return filteredItems;
  };

  const invokeTransportSend = (transport: Transport, payload: TransportItem | TransportItem[]) => {
    const result = transport.send(payload);
    if (typeof transport.flush !== 'function' && isThenable(result)) {
      let pending = pendingTransportSends.get(transport);
      if (!pending) {
        pending = new Set();
        pendingTransportSends.set(transport, pending);
      }

      const tracked: Promise<{ ok: boolean; error?: unknown }> = Promise.resolve(result).then(
        () => ({ ok: true }),
        (error: unknown) => ({ ok: false, error })
      );

      pending.add(tracked);
      void tracked.then(() => {
        pending?.delete(tracked);
      });
    }
  };

  const batchedSend = (items: TransportItem[]) => {
    const filteredItems = applyBeforeSendHooks(items);

    if (filteredItems.length === 0) {
      return;
    }

    for (const transport of transports) {
      internalLogger.debug(`Transporting item using ${transport.name}\n`, filteredItems);
      if (transport.isBatched()) {
        invokeTransportSend(transport, filteredItems);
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
        invokeTransportSend(transport, filteredItem);
      } else if (!config.batching?.enabled) {
        invokeTransportSend(transport, [filteredItem]);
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

    if (config.batching?.enabled) {
      batchExecutor?.addItem(item);
    }

    instantSend(item);
  };

  const flush: NonNullable<Transports['flush']> = async (options): Promise<FlushResult> => {
    const timeoutMs = validateFlushTimeout(options?.timeoutMs);

    const dispatchFailures: FlushFailureDetail[] = [];
    try {
      batchExecutor?.flush();
    } catch (error) {
      dispatchFailures.push({
        reason: 'dispatch-failed',
        error,
      });
    }

    const snapshotTransports = [...transports];
    const drainTasks: Array<
      Promise<{
        result: TransportFlushResult;
        failures: FlushFailureDetail[];
        timedOut: boolean;
        timeoutMs?: number;
      }>
    > = [];

    for (const transport of snapshotTransports) {
      if (typeof transport.flush === 'function') {
        let transportFlushPromise: Promise<void>;
        try {
          transportFlushPromise = Promise.resolve(transport.flush(options));
        } catch (error) {
          transportFlushPromise = Promise.reject(error);
        }

        drainTasks.push(
          transportFlushPromise.then(
            () => ({
              result: { name: transport.name, status: 'confirmed' as const },
              failures: [] as FlushFailureDetail[],
              timedOut: false,
            }),
            (error: unknown) => {
              if (isFlushError(error)) {
                if (error.code === 'timeout') {
                  return {
                    result: { name: transport.name, status: 'confirmed' as const },
                    failures: error.failures,
                    timedOut: true,
                    timeoutMs: error.timeoutMs,
                  };
                }

                return {
                  result: { name: transport.name, status: 'confirmed' as const },
                  failures:
                    error.failures.length > 0
                      ? error.failures.map((failure) => ({
                          ...failure,
                          transport: failure.transport ?? transport.name,
                        }))
                      : [{ transport: transport.name, reason: 'permanent-failure', error }],
                  timedOut: false,
                };
              }

              return {
                result: { name: transport.name, status: 'confirmed' as const },
                failures: [{ transport: transport.name, reason: 'permanent-failure', error }],
                timedOut: false,
              };
            }
          )
        );
      } else {
        if (!warnedNonFlushableTransports.has(transport)) {
          warnedNonFlushableTransports.add(transport);
          internalLogger.warn(
            `Transport "${transport.name}" does not implement flush(). ` +
              'Faro can only wait for send() invocation or returned Promise settlement and cannot confirm downstream delivery acknowledgement.'
          );
        }

        const pending = Array.from(pendingTransportSends.get(transport) ?? []);
        drainTasks.push(
          Promise.all(pending).then((outcomes) => {
            const failures: FlushFailureDetail[] = [];
            for (const outcome of outcomes) {
              if (!outcome.ok) {
                failures.push({
                  transport: transport.name,
                  reason: 'permanent-failure',
                  error: outcome.error,
                });
              }
            }
            return {
              result: { name: transport.name, status: 'unverified' as const },
              failures,
              timedOut: false,
            };
          })
        );
      }
    }

    const drainAll = Promise.all(drainTasks).then((entries) => {
      const results: TransportFlushResult[] = [];
      const failures: FlushFailureDetail[] = [...dispatchFailures];
      let timedOut = false;
      let observedTimeoutMs = timeoutMs;

      for (const entry of entries) {
        results.push(entry.result);
        failures.push(...entry.failures);
        if (entry.timedOut) {
          timedOut = true;
          observedTimeoutMs ??= entry.timeoutMs;
        }
      }

      if (timedOut) {
        throw createFlushTimeoutError(observedTimeoutMs ?? 0, failures);
      }

      if (failures.length > 0) {
        throw createFlushDeliveryError(failures);
      }

      return { transports: results };
    });

    return raceWithFlushTimeout(drainAll, timeoutMs);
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
    flush,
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
