export interface FlushOptions {
  /**
   * Maximum time in milliseconds to wait for covered telemetry to finish delivering.
   * When omitted or `Infinity`, flush waits until all covered delivery work succeeds or
   * reaches a terminal failure. Passing `0` dispatches buffered items and rejects if any
   * covered asynchronous delivery work remains pending.
   *
   * Expiring the deadline rejects the returned promise without cancelling or discarding
   * queued payloads.
   */
  timeoutMs?: number;
}

export type FlushErrorCode = 'timeout' | 'delivery-failed';

export interface FlushFailureDetail {
  transport?: string;
  reason?: string;
  status?: number;
  attempts?: number;
  elapsedTimeMs?: number;
  error?: unknown;
}

export type TransportFlushStatus = 'confirmed' | 'unverified';

export interface TransportFlushResult {
  name: string;
  status: TransportFlushStatus;
}

export interface FlushResult {
  transports: TransportFlushResult[];
}

export interface FlushErrorOptions {
  failures?: FlushFailureDetail[];
  timeoutMs?: number;
}

export class FlushError extends Error {
  readonly code: FlushErrorCode;
  readonly failures: FlushFailureDetail[];
  readonly timeoutMs?: number;

  constructor(code: FlushErrorCode, message: string, options?: FlushErrorOptions) {
    super(message);
    this.name = 'FlushError';
    this.code = code;
    this.failures = options?.failures ?? [];
    if (options?.timeoutMs !== undefined) {
      this.timeoutMs = options.timeoutMs;
    }
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export function isFlushError(error: unknown): error is FlushError {
  if (error instanceof FlushError) {
    return true;
  }

  return (
    error instanceof Error &&
    error.name === 'FlushError' &&
    'code' in error &&
    (error.code === 'timeout' || error.code === 'delivery-failed') &&
    'failures' in error &&
    Array.isArray(error.failures)
  );
}

export function validateFlushTimeout(timeoutMs?: number): number | undefined {
  if (timeoutMs === undefined || timeoutMs === Number.POSITIVE_INFINITY) {
    return undefined;
  }

  if (typeof timeoutMs !== 'number' || Number.isNaN(timeoutMs) || timeoutMs < 0) {
    throw new RangeError('flush timeoutMs must be a non-negative number');
  }

  return timeoutMs;
}

export function createFlushTimeoutError(timeoutMs: number, failures?: FlushFailureDetail[]): FlushError {
  return new FlushError('timeout', `Faro flush timed out after ${timeoutMs}ms`, {
    timeoutMs,
    failures,
  });
}

function formatFailureSummary(failure: FlushFailureDetail): string {
  const details: string[] = [];

  if (failure.transport) {
    details.push(`transport: ${failure.transport}`);
  }
  if (failure.status !== undefined) {
    details.push(`status: ${failure.status}`);
  }
  if (failure.attempts !== undefined) {
    details.push(`attempts: ${failure.attempts}`);
  }
  if (failure.reason) {
    details.push(`reason: ${failure.reason}`);
  }

  if (details.length > 0) {
    return details.join(', ');
  }

  if (failure.error instanceof Error && failure.error.message) {
    return failure.error.message;
  }

  return 'delivery failed';
}

export function createFlushDeliveryError(failures: FlushFailureDetail[]): FlushError {
  const first = failures[0];
  const message =
    failures.length <= 1
      ? `Faro flush failed (${first ? formatFailureSummary(first) : 'delivery failed'})`
      : `Faro flush failed with ${failures.length} delivery failures (${formatFailureSummary(first!)})`;

  return new FlushError('delivery-failed', message, { failures });
}

export function raceWithFlushTimeout<T>(work: Promise<T>, timeoutMs: number | undefined): Promise<T> {
  if (timeoutMs === undefined) {
    return work;
  }

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      reject(createFlushTimeoutError(timeoutMs));
    }, timeoutMs);

    work.then(
      (value) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}
