import type { Faro } from '../sdk';

export function registerInitialInstrumentations(
  { config, instrumentations: registry }: Faro,
  stopBatching: () => void
): void {
  try {
    registry.add(...config.instrumentations);
  } catch (error) {
    // Batches run beforeSend hooks at flush time. Discard them before cleanup removes those hooks.
    stopBatching();

    // Registration precedes initialize(), so this includes the partially initialized extension.
    for (const instrumentation of registry.instrumentations.reverse()) {
      try {
        registry.remove(instrumentation);
      } catch {
        // Keep unwinding earlier registrations and preserve the original error.
      }
    }
    throw error;
  }
}
