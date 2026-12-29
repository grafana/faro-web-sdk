export interface FetchTransportRequestOptions extends Omit<RequestInit, 'body' | 'headers'> {
  /** Headers resolved once for a batch and reused by every attempt. */
  headers?: Record<string, string | (() => string | Promise<string>)>;
}

export interface RetryOptions {
  /** Total attempts, including the initial request. Default: 3. */
  maxAttempts?: number;
  /** Delay before the first retry. Default: 1000 ms. */
  initialBackoffMs?: number;
  /** Maximum retry delay and collector wait interval. Default: 30000 ms. */
  maxBackoffMs?: number;
  /** Exponential backoff multiplier. Default: 2. */
  backoffMultiplier?: number;
}

export type ReplayExhaustionReason =
  | 'replay-buffer-full'
  | 'replay-byte-limit-exceeded'
  | 'retry-after-too-long'
  | 'retry-horizon-exceeded'
  | 'retries-exhausted';

export interface ReplayDeliveryExhaustion {
  /** Explicit reason why replay-critical delivery exhausted its retention or retry horizon. */
  reason: ReplayExhaustionReason;
  /** Number of Fetch attempts made before exhaustion. */
  attempts: number;
  /** Elapsed time from delivery admission to exhaustion in milliseconds. */
  elapsedTimeMs: number;
  /** Last HTTP status code observed, if any. */
  status?: number;
  /** Last error observed, if any. */
  error?: unknown;
  /** Transmitted byte size of the exhausted batch when known. */
  batchBytes?: number;
  /** Currently retained replay-critical batches after accounting for this outcome. */
  bufferedRequests: number;
  /** Currently retained replay-critical bytes after accounting for this outcome. */
  bufferedBytes: number;
  /** Configured maximum retained replay-critical batches. */
  maxRequests: number;
  /** Configured maximum retained replay-critical bytes. */
  maxBytes: number;
}

export interface ReplayRetentionOptions {
  /** Maximum replay-critical batches retained in memory (in-flight and waiting). Default: 50. */
  maxRequests?: number;
  /** Maximum total transmitted bytes across retained replay-critical batches. Default: 5242880 (5 MiB). */
  maxBytes?: number;
  /** Maximum elapsed retry horizon for replay-critical batches. Default: 120000 ms. */
  maxRetryDurationMs?: number;
  /** Maximum total attempts for a replay-critical batch within its retry horizon. Default: 15. */
  maxAttempts?: number;
  /** Delay before the first retry for a replay-critical batch. Defaults to retry.initialBackoffMs. */
  initialBackoffMs?: number;
  /** Maximum exponential backoff delay between retries when no Retry-After header is present. Defaults to retry.maxBackoffMs. */
  maxBackoffMs?: number;
  /** Exponential backoff multiplier for replay-critical batches. Defaults to retry.backoffMultiplier. */
  backoffMultiplier?: number;
  /** Called with payload-free metadata when a replay-critical batch exhausts its retention or retry horizon. */
  onExhausted?: (outcome: ReplayDeliveryExhaustion) => void;
}

export interface FetchTransportOptions {
  url: string;
  apiKey?: string;
  bufferSize?: number;
  concurrency?: number;
  /** @deprecated Use retry.initialBackoffMs. This sets retry backoff, not a transport-wide cooldown. */
  defaultRateLimitBackoffMs?: number;
  retry?: RetryOptions;
  /** Retention bounds and retry horizon for batches containing session recording events. */
  replayRetention?: ReplayRetentionOptions;
  /** Maximum duration of one logical request attempt. Default: 10000 ms. */
  requestTimeoutMs?: number;
  getNow?: ClockFn;
  getRandom?: RandomFn;
  requestOptions?: FetchTransportRequestOptions;
  requestCompression?: boolean;
}

export type ClockFn = () => number;
export type RandomFn = () => number;
