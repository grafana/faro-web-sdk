import { type Config, defaultBatchingConfig } from '@grafana/faro-core';

// The merged live config cannot distinguish an explicit limit of 50 from the
// default. Keep that distinction off the public config and across SDK bundles.
const defaultItemLimit = Symbol.for('@grafana/faro-web-sdk/internal/default-item-limit');

export function makeBatchingConfig(options: Config['batching']): NonNullable<Config['batching']> {
  const batching = { ...defaultBatchingConfig, ...options };
  if (options?.itemLimit === undefined) {
    Object.defineProperty(batching, defaultItemLimit, { value: true });
  }
  return batching;
}

export function getReleaseItemLimit(batching: Config['batching']): number {
  if (!batching?.enabled) {
    return 1;
  }
  if (defaultItemLimit in batching || batching.itemLimit === undefined) {
    return Infinity;
  }
  return Number.isSafeInteger(batching.itemLimit) && batching.itemLimit > 0 ? batching.itemLimit : 1;
}
