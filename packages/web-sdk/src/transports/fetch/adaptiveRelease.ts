import type { Faro, Transport, TransportItem } from '@grafana/faro-core';
import { getInternalMetas } from '@grafana/faro-core/internal';

import { getReleaseItemLimit } from '../../config/batching';

/**
 * Release one approved backlog, including items restored without a saved next().
 * The adapter supplies the owning session and release verdict on the captured
 * metadata. Never recapture, re-enter the interceptor or refresh activity here.
 * Each destination owns a bounded FIFO, including while paused or out of slots.
 */
export function releaseAdaptiveItems(
  { config, transports, internalLogger, metas }: Pick<Faro, 'config' | 'transports' | 'internalLogger' | 'metas'>,
  items: TransportItem[],
  enqueue: (transport: Transport, group: TransportItem[]) => void
): void {
  const { prepareForRelease } = getInternalMetas(metas);
  if (!prepareForRelease) {
    throw new Error('Adaptive release requires compatible Core transports');
  }
  const limit = getReleaseItemLimit(config.batching);
  const groups: TransportItem[][] = [];
  const byMeta = new Map<string, TransportItem[]>();
  const approved: TransportItem[] = [];

  for (const item of items) {
    try {
      // Hooks can mutate the verdict. Isolate it from the owner and other items,
      // but retain the original Error until Core has run its hook sanitization.
      const filtered = prepareForRelease({
        ...item,
        meta: JSON.parse(JSON.stringify(item.meta)),
        payload: { ...item.payload },
      });
      if (!filtered) {
        continue;
      }

      // Keep the original owner separate even if a hook removes the session.
      // Snapshot the wire values so a later mutation (including a hook-owned
      // object) cannot change the approved backlog or a split request.
      const snapshot: TransportItem = JSON.parse(JSON.stringify(filtered));
      const key = JSON.stringify([item.meta.session?.id, snapshot.meta]);
      let group = byMeta.get(key);
      if (!group || group.length >= limit) {
        group = [];
        groups.push(group);
        byMeta.set(key, group);
      }
      group.push(snapshot);
      approved.push(snapshot);
    } catch (error) {
      internalLogger.error('Failed to prepare adaptive item', error);
    }
  }

  // Hand off even the last partial group now. Waiting for the live batching
  // timer could strand it after drain completion or a pagehide decision.
  for (const destination of transports.transports) {
    if (destination.isBatched()) {
      for (const group of groups) {
        enqueue(destination, group);
      }
    } else {
      for (const item of approved) {
        enqueue(destination, [item]);
      }
    }
  }
}
