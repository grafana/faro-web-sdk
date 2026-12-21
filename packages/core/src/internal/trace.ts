import type { TransportItem } from '../transports/types';

import type { InternalMetas, TraceCapture } from './metas';

/** Consume the private binding once. An application resubmitting the payload cannot reuse it. */
export function claimTraceItem(
  internal: InternalMetas,
  key: object,
  captured: TraceCapture,
  item: TransportItem
): boolean {
  internal.traceMetas?.delete(key);
  if (captured.owner && !captured.owner.claim(item)) {
    return false;
  }
  if (captured.split) {
    internal.splitTraceItems?.add(item);
  }
  return true;
}
