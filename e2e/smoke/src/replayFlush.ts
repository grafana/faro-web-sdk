import { FlushError } from '@grafana/faro-core';
import type { FlushFailureDetail, FlushResult } from '@grafana/faro-core';
import { ReplayInstrumentation } from '@grafana/faro-instrumentation-replay';
import { FetchTransport, initializeFaro, SessionInstrumentation } from '@grafana/faro-web-sdk';

export type FlushOutcome =
  | { ok: true; result: FlushResult }
  | {
      ok: false;
      isFlushError: boolean;
      code?: string;
      timeoutMs?: number;
      failures?: Array<Pick<FlushFailureDetail, 'transport' | 'reason' | 'status' | 'attempts'>>;
      message: string;
    };

declare global {
  interface Window {
    faroReplayFlush?: {
      capturedTypes: () => number[];
      navigateAndMutate: (nextPath: string, text: string) => void;
      pauseRecording: () => void;
      flush: (timeoutMs?: number) => Promise<FlushOutcome>;
    };
  }
}

const params = new URLSearchParams(window.location.search);
const run = params.get('run') ?? 'manual';
const sendTimeoutMs = Number(params.get('sendTimeoutMs') ?? '60000') || 60000;
const retryBackoffMs = Number(params.get('retryBackoffMs') ?? '100') || 100;

const collectorQuery = new URLSearchParams();
for (const key of ['checkpointFailOnce', 'checkpointDelayMs', 'failStatus']) {
  const value = params.get(key);
  if (value !== null) {
    collectorQuery.set(key, value);
  }
}
const collectorSuffix = collectorQuery.toString();
const collectorUrl = `/collect-replay/${run}${collectorSuffix ? `?${collectorSuffix}` : ''}`;

const capturedTypes: number[] = [];

const replay = new ReplayInstrumentation({
  recordAfter: 'DOMContentLoaded',
  samplingRate: 1,
  maskTextSelector: '',
  beforeSend: (event) => {
    capturedTypes.push(event.type);
    return event;
  },
});

const faro = initializeFaro({
  app: { name: 'faro-replay-flush', version: '0.0.0', environment: 'test' },
  batching: {
    enabled: true,
    sendTimeout: sendTimeoutMs,
    itemLimit: 50,
  },
  transports: [
    new FetchTransport({
      url: collectorUrl,
      getRandom: () => 0,
      retry: {
        maxAttempts: 3,
        initialBackoffMs: retryBackoffMs,
        maxBackoffMs: 5_000,
        backoffMultiplier: 2,
      },
    }),
  ],
  instrumentations: [new SessionInstrumentation(), replay],
});

window.faroReplayFlush = {
  capturedTypes: () => [...capturedTypes],
  navigateAndMutate: (nextPath: string, text: string) => {
    window.history.pushState({}, '', nextPath);
    faro.api.setPage({ url: window.location.href });

    const app = document.getElementById('app');
    const paragraph = document.createElement('p');
    paragraph.dataset['step'] = 'post-navigation';
    paragraph.textContent = text;
    app?.appendChild(paragraph);
  },
  pauseRecording: () => {
    replay.pauseRecording();
  },
  flush: async (timeoutMs?: number): Promise<FlushOutcome> => {
    try {
      const result = await faro.api.flush(timeoutMs === undefined ? undefined : { timeoutMs });
      return { ok: true, result };
    } catch (error) {
      if (error instanceof FlushError) {
        return {
          ok: false,
          isFlushError: true,
          code: error.code,
          timeoutMs: error.timeoutMs,
          failures: error.failures?.map(({ transport, reason, status, attempts }) => ({
            transport,
            reason,
            status,
            attempts,
          })),
          message: error.message,
        };
      }
      return {
        ok: false,
        isFlushError: false,
        message: error instanceof Error ? error.message : String(error),
      };
    }
  },
};
