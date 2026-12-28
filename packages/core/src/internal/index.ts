// Private entry point for coordination between Faro SDK packages.
// Not part of the supported public API; may change without notice.
export { getInternalMetas } from './metas';
export type {
  InternalMetas,
  SessionMetaUpdate,
  TransportInterceptor,
  SessionCreatedEvent,
  SessionCreatedReason,
  SessionSamplingState,
  SessionSamplingView,
  SamplingOutcome,
} from './metas';
