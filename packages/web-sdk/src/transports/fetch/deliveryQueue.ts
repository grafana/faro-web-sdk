export type DeliveryClass = 'default' | 'replay';

export interface RetryPolicy {
  maxAttempts: number;
  initialBackoffMs: number;
  maxBackoffMs: number;
  backoffMultiplier: number;
}

export interface ReplayDeliveryPolicy extends RetryPolicy {
  maxRequests: number;
  maxBytes: number;
  maxRetryDurationMs: number;
}

export interface ReplayBufferStats {
  bufferedRequests: number;
  bufferedBytes: number;
  maxRequests: number;
  maxBytes: number;
}

export interface DeliveryFailure {
  error?: unknown;
  status?: number;
}

export type AttemptOutcome =
  | { kind: 'success'; attemptsMade: number }
  | { kind: 'retry'; failure: DeliveryFailure; attemptsMade: number; retryAfterMs?: number; rateLimited?: boolean }
  | { kind: 'terminal'; failure: DeliveryFailure; attemptsMade: number };

export type DeliveryOutcomeReason = 'retries-exhausted' | 'retry-after-too-long' | 'retry-horizon-exceeded';

export interface DeliveryOutcome {
  kind: 'success' | 'terminal' | 'exhausted';
  attempts: number;
  elapsedTimeMs: number;
  failure?: DeliveryFailure;
  reason?: DeliveryOutcomeReason;
}

export type PerformAttempt = (attemptsRemaining: number, unloading: boolean) => Promise<AttemptOutcome>;

export interface DeliveryQueueOptions {
  bufferSize: number;
  concurrency: number;
  retry: RetryPolicy;
  replay?: ReplayDeliveryPolicy;
  getNow: () => number;
  getRandom: () => number;
  onRetry?: (delayMs: number, nextAttempt: number) => void;
}

interface WaitingDelivery {
  sequence: number;
  readyAt: number;
  resolve: (unloading: boolean) => void;
}

interface QueuedAttempt {
  run: () => void;
  isRedelivery: boolean;
}

export interface DeliveryReservation {
  reserveBytes: (bytes: number) => boolean;
  deliver: (performAttempt: PerformAttempt) => Promise<DeliveryOutcome>;
  release: () => void;
}

/**
 * Bounded delivery admission, retry scheduling, and throttling.
 *
 * Ordinary reservations count against `bufferSize` for their full delivery lifecycle, including
 * backoff and redelivery. Replay-critical reservations use dedicated deterministic request and
 * byte bounds plus a bounded retry horizon so extended collector rate limits or outages do not
 * silently discard replay batches or let ordinary telemetry starve replay capacity.
 *
 * The caller owns the reservation and must release it in a `finally` block after preparation and
 * delivery finish. Release is idempotent so cleanup remains safe on every exit path. This module
 * deliberately has no dependency on Fetch so another transport can supply its own single-attempt
 * callback.
 */
export class ReliableDeliveryQueue {
  private admitted = 0;
  private replayAdmitted = 0;
  private replayBytes = 0;
  private inProgress = 0;
  private sequence = 0;
  private nextSendAt = 0;
  private replayBackoffUntil = 0;
  private lastReplayBackoffFailure?: DeliveryFailure;
  private readonly attemptQueue: QueuedAttempt[] = [];
  private readonly waiting: WaitingDelivery[] = [];
  private redeliveryTimer?: ReturnType<typeof setTimeout>;
  private waitingTimer?: ReturnType<typeof setTimeout>;
  private unloading = false;

  constructor(private readonly options: DeliveryQueueOptions) {}

  reserve(deliveryClass: DeliveryClass = 'default'): DeliveryReservation | undefined {
    if (deliveryClass === 'replay') {
      return this.reserveReplay();
    }

    if (this.admitted >= this.options.bufferSize) {
      return undefined;
    }

    this.admitted++;
    const sequence = this.sequence++;
    let released = false;

    const release = () => {
      if (released) {
        return;
      }
      released = true;
      this.admitted--;
    };

    return {
      reserveBytes: () => true,
      deliver: (performAttempt) => this.deliverDefault(sequence, performAttempt),
      release,
    };
  }

  getReplayBufferStats(): ReplayBufferStats {
    const policy = this.getReplayPolicy();
    return {
      bufferedRequests: this.replayAdmitted,
      bufferedBytes: this.replayBytes,
      maxRequests: policy.maxRequests,
      maxBytes: policy.maxBytes,
    };
  }

  flush(): void {
    this.unloading = true;
    this.nextSendAt = 0;
    this.replayBackoffUntil = 0;
    this.lastReplayBackoffFailure = undefined;
    const waiting = this.waiting.splice(0);
    if (this.redeliveryTimer != null) {
      clearTimeout(this.redeliveryTimer);
      this.redeliveryTimer = undefined;
    }
    if (this.waitingTimer != null) {
      clearTimeout(this.waitingTimer);
      this.waitingTimer = undefined;
    }
    for (const delivery of waiting) {
      delivery.resolve(true);
    }
    this.runNextAttempt();
  }

  resume(): void {
    this.unloading = false;
  }

  private getReplayPolicy(): ReplayDeliveryPolicy {
    if (this.options.replay) {
      return this.options.replay;
    }
    return {
      ...this.options.retry,
      maxRequests: this.options.bufferSize,
      maxBytes: Number.POSITIVE_INFINITY,
      maxRetryDurationMs: this.options.retry.maxBackoffMs,
    };
  }

  private reserveReplay(): DeliveryReservation | undefined {
    const policy = this.getReplayPolicy();
    if (this.replayAdmitted >= policy.maxRequests) {
      return undefined;
    }

    this.replayAdmitted++;
    const sequence = this.sequence++;
    let reservedBytes = 0;
    let released = false;

    const reserveBytes = (bytes: number): boolean => {
      if (released) {
        return false;
      }
      const safeBytes = Math.max(0, bytes);
      const delta = safeBytes - reservedBytes;
      if (safeBytes > policy.maxBytes || this.replayBytes + delta > policy.maxBytes) {
        return false;
      }
      this.replayBytes += delta;
      reservedBytes = safeBytes;
      return true;
    };

    const release = () => {
      if (released) {
        return;
      }
      released = true;
      this.replayAdmitted--;
      this.replayBytes -= reservedBytes;
      reservedBytes = 0;
    };

    return {
      reserveBytes,
      deliver: (performAttempt) => this.deliverReplay(sequence, performAttempt, policy),
      release,
    };
  }

  private async deliverDefault(sequence: number, performAttempt: PerformAttempt): Promise<DeliveryOutcome> {
    const startedAt = this.options.getNow();
    let attempts = 0;
    let failure: DeliveryFailure | undefined;

    for (;;) {
      const attemptsRemaining = this.options.retry.maxAttempts - attempts;
      const outcome = await this.runAttempt(() => performAttempt(attemptsRemaining, this.unloading), attempts > 0);
      attempts += outcome.attemptsMade;

      if (outcome.kind === 'success') {
        return { kind: 'success', attempts, elapsedTimeMs: this.options.getNow() - startedAt };
      }
      failure = outcome.failure;
      if (outcome.kind === 'terminal' || this.unloading) {
        return {
          kind: 'terminal',
          attempts,
          elapsedTimeMs: this.options.getNow() - startedAt,
          failure,
        };
      }
      if (attempts >= this.options.retry.maxAttempts) {
        return {
          kind: 'terminal',
          attempts,
          elapsedTimeMs: this.options.getNow() - startedAt,
          failure,
          reason: 'retries-exhausted',
        };
      }
      if (outcome.retryAfterMs != null && outcome.retryAfterMs > this.options.retry.maxBackoffMs) {
        return {
          kind: 'terminal',
          attempts,
          elapsedTimeMs: this.options.getNow() - startedAt,
          failure,
          reason: 'retry-after-too-long',
        };
      }

      const backoff = Math.min(
        outcome.retryAfterMs ??
          this.options.retry.initialBackoffMs * this.options.retry.backoffMultiplier ** (attempts - 1),
        this.options.retry.maxBackoffMs
      );
      this.options.onRetry?.(backoff, attempts + 1);
      const unloading = await this.waitForTurn(sequence, backoff);
      if (unloading) {
        const unloadAttemptsRemaining = this.options.retry.maxAttempts - attempts;
        const flushOutcome = await this.runAttempt(() => performAttempt(unloadAttemptsRemaining, true));
        attempts += flushOutcome.attemptsMade;
        return {
          kind: flushOutcome.kind === 'success' ? 'success' : 'terminal',
          attempts,
          elapsedTimeMs: this.options.getNow() - startedAt,
          failure: flushOutcome.kind === 'success' ? undefined : flushOutcome.failure,
        };
      }
    }
  }

  private async deliverReplay(
    sequence: number,
    performAttempt: PerformAttempt,
    policy: ReplayDeliveryPolicy
  ): Promise<DeliveryOutcome> {
    const startedAt = this.options.getNow();
    const deadline = startedAt + policy.maxRetryDurationMs;
    let attempts = 0;
    let failure: DeliveryFailure | undefined;
    let waitedForBackoff = false;
    let waitedUntil = 0;

    for (;;) {
      while (!this.unloading) {
        const targetUntil = this.replayBackoffUntil;
        const now = this.options.getNow();
        const effectiveNow = Math.max(now, waitedUntil);
        if (effectiveNow >= targetUntil) {
          break;
        }

        if (targetUntil > deadline) {
          return {
            kind: 'exhausted',
            attempts,
            elapsedTimeMs: now - startedAt,
            failure: failure ?? this.lastReplayBackoffFailure,
            reason: 'retry-horizon-exceeded',
          };
        }

        const gateDelayMs = targetUntil - effectiveNow;
        waitedForBackoff = true;
        const unloading = await this.waitForTurn(sequence, gateDelayMs, false);
        if (unloading) {
          break;
        }
        waitedUntil = targetUntil;
      }

      const attemptsRemaining = policy.maxAttempts - attempts;
      const outcome = await this.runAttempt<AttemptOutcome | { kind: 'gated' }>(
        async () => {
          if (!this.unloading && Math.max(this.options.getNow(), waitedUntil) < this.replayBackoffUntil) {
            return { kind: 'gated' };
          }
          return performAttempt(attemptsRemaining, this.unloading);
        },
        attempts > 0 || waitedForBackoff
      );
      if (outcome.kind === 'gated') {
        continue;
      }
      attempts += outcome.attemptsMade;

      if (outcome.kind === 'success') {
        return { kind: 'success', attempts, elapsedTimeMs: this.options.getNow() - startedAt };
      }

      failure = outcome.failure;
      if (outcome.kind === 'terminal' || this.unloading) {
        return {
          kind: 'terminal',
          attempts,
          elapsedTimeMs: this.options.getNow() - startedAt,
          failure,
        };
      }

      const now = this.options.getNow();
      if (attempts >= policy.maxAttempts) {
        return {
          kind: 'exhausted',
          attempts,
          elapsedTimeMs: now - startedAt,
          failure,
          reason: 'retries-exhausted',
        };
      }

      const remainingHorizonMs = deadline - now;
      let delayMs: number;

      if (outcome.retryAfterMs != null) {
        if (outcome.retryAfterMs > policy.maxRetryDurationMs) {
          return {
            kind: 'exhausted',
            attempts,
            elapsedTimeMs: now - startedAt,
            failure,
            reason: 'retry-after-too-long',
          };
        }

        if (remainingHorizonMs <= 0 || outcome.retryAfterMs > remainingHorizonMs) {
          if (outcome.retryAfterMs > 0) {
            this.extendReplayBackoff(now + outcome.retryAfterMs, failure);
          }
          return {
            kind: 'exhausted',
            attempts,
            elapsedTimeMs: now - startedAt,
            failure,
            reason: 'retry-horizon-exceeded',
          };
        }

        delayMs = Math.min(Math.round(outcome.retryAfterMs * (1 + this.options.getRandom() * 0.2)), remainingHorizonMs);
        if (delayMs > 0) {
          this.extendReplayBackoff(now + delayMs, failure);
        }
      } else {
        if (remainingHorizonMs <= 0 || remainingHorizonMs < policy.initialBackoffMs) {
          return {
            kind: 'exhausted',
            attempts,
            elapsedTimeMs: now - startedAt,
            failure,
            reason: 'retry-horizon-exceeded',
          };
        }

        const rawBackoff = Math.min(
          policy.initialBackoffMs * policy.backoffMultiplier ** (attempts - 1),
          policy.maxBackoffMs
        );
        const jitteredBackoff = Math.min(
          Math.round(rawBackoff * (1 + this.options.getRandom() * 0.2)),
          policy.maxBackoffMs
        );
        delayMs = Math.min(jitteredBackoff, remainingHorizonMs);

        if (outcome.rateLimited && delayMs > 0) {
          this.extendReplayBackoff(now + delayMs, failure);
        }
      }

      this.options.onRetry?.(delayMs, attempts + 1);
      waitedForBackoff = true;
      const targetUntil = now + delayMs;
      const unloading = await this.waitForTurn(sequence, delayMs, false);
      if (unloading) {
        const unloadAttemptsRemaining = policy.maxAttempts - attempts;
        const flushOutcome = await this.runAttempt(() => performAttempt(unloadAttemptsRemaining, true));
        attempts += flushOutcome.attemptsMade;
        return {
          kind: flushOutcome.kind === 'success' ? 'success' : 'terminal',
          attempts,
          elapsedTimeMs: this.options.getNow() - startedAt,
          failure: flushOutcome.kind === 'success' ? undefined : flushOutcome.failure,
        };
      }
      waitedUntil = Math.max(waitedUntil, targetUntil);
    }
  }

  private extendReplayBackoff(until: number, failure: DeliveryFailure): void {
    if (until > this.replayBackoffUntil) {
      this.replayBackoffUntil = until;
      this.lastReplayBackoffFailure = failure;
    }
  }

  private runAttempt<T>(perform: () => Promise<T>, isRedelivery = false): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const run = () => {
        this.inProgress++;
        const onSettled = () => {
          this.inProgress--;
          this.runNextAttempt();
        };
        perform().then(
          (value) => {
            onSettled();
            resolve(value);
          },
          (error) => {
            onSettled();
            reject(error);
          }
        );
      };
      this.attemptQueue.push({ run, isRedelivery });
      this.runNextAttempt();
    });
  }

  private runNextAttempt(): void {
    if (this.redeliveryTimer != null) {
      clearTimeout(this.redeliveryTimer);
      this.redeliveryTimer = undefined;
    }

    while (this.inProgress < this.options.concurrency && this.attemptQueue.length > 0) {
      const now = this.options.getNow();
      const runnableIndex = this.attemptQueue.findIndex(
        ({ isRedelivery }) => this.unloading || !isRedelivery || now >= this.nextSendAt
      );
      if (runnableIndex < 0) {
        this.redeliveryTimer = setTimeout(
          () => {
            this.redeliveryTimer = undefined;
            this.runNextAttempt();
          },
          Math.max(0, this.nextSendAt - now)
        );
        return;
      }

      const [attempt] = this.attemptQueue.splice(runnableIndex, 1);
      if (attempt!.isRedelivery && !this.unloading) {
        this.nextSendAt = now + 1;
      }
      attempt!.run();
    }
  }

  private waitForTurn(sequence: number, delayMs: number, applyJitter = true): Promise<boolean> {
    const effectiveDelay = applyJitter
      ? Math.min(delayMs * (1 + this.options.getRandom() * 0.2), this.options.retry.maxBackoffMs)
      : delayMs;
    return new Promise<boolean>((resolve) => {
      this.waiting.push({ sequence, readyAt: this.options.getNow() + effectiveDelay, resolve });
      this.waiting.sort((left, right) =>
        left.readyAt === right.readyAt ? left.sequence - right.sequence : left.readyAt - right.readyAt
      );
      if (this.waitingTimer != null) {
        clearTimeout(this.waitingTimer);
        this.waitingTimer = undefined;
      }
      this.scheduleNext();
    });
  }

  private scheduleNext(): void {
    if (this.waitingTimer != null || this.waiting.length === 0) {
      return;
    }

    const next = this.waiting[0]!;
    const releaseAt = next.readyAt;
    this.waitingTimer = setTimeout(
      () => {
        this.waitingTimer = undefined;
        const waitingIndex = this.waiting.indexOf(next);
        if (waitingIndex >= 0) {
          this.waiting.splice(waitingIndex, 1);
        }
        next.resolve(false);
        this.scheduleNext();
      },
      Math.max(0, releaseAt - this.options.getNow())
    );
  }
}
