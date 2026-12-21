import type { TransportItem } from '@grafana/faro-core';

import type { FetchTransport } from './transport';

type Result = 'drained' | 'paused' | 'busy' | 'timeout' | 'cancelled' | 'unsupported';
type Drain = (groups: TransportItem[][], paused: () => boolean, signal: AbortSignal) => Promise<Result>;

// Keep the adaptive handoff out of the public transport API.
export const adaptiveDelivery: WeakMap<FetchTransport, Drain> = new WeakMap();
