// Private entry point for coordination between Faro SDK packages.
// Not part of the supported public API; may change without notice.
export { getInternalMetas } from './metas';
export type { InternalMetas, SessionMetaUpdate } from './metas';
export {
  createFlushDeliveryError,
  createFlushTimeoutError,
  isFlushError,
  raceWithFlushTimeout,
  validateFlushTimeout,
} from '../transports/flush';
