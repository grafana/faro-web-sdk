import type { TransportInterceptor } from '../internal';

import type { TransportItem, Transports } from './types';

// Link actions to their own transport pipeline without extending the public Transports API.
type ActionCapture = (item: TransportItem) => ((completed: TransportItem) => void) | undefined;
export const actionCaptures: WeakMap<Transports, ActionCapture> = new WeakMap();

/**
 * Action completion and sampling approval can arrive in either order. The closure
 * belongs to a single capture, even when both the action and the interceptor copy it.
 * A session boundary completes still-open items without inventing an action outcome.
 */
export function interceptActionItem(
  item: TransportItem,
  send: (item: TransportItem) => void,
  intercept: TransportInterceptor,
  pending: Set<() => void>
): (completed: TransportItem) => void {
  let completed: TransportItem | undefined;
  let approved: TransportItem | undefined;

  const deliver = () => {
    if (!approved || !completed) {
      return;
    }
    if (completed !== item && 'action' in completed.payload) {
      send({ ...approved, payload: { ...approved.payload, action: completed.payload.action } } as TransportItem);
    } else {
      send(approved);
    }
  };

  const flush = () => complete(item);
  const complete = (final: TransportItem) => {
    if (pending.delete(flush)) {
      completed = final;
      deliver();
    }
  };
  pending.add(flush);
  try {
    intercept(item, (release) => {
      if (!approved) {
        approved = release;
        deliver();
      }
    });
  } catch (error) {
    pending.delete(flush);
    throw error;
  }
  return complete;
}
