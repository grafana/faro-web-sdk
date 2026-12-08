import { expect, test } from '@playwright/test';
import type { APIRequestContext } from '@playwright/test';
import { randomUUID } from 'node:crypto';

import type { TransportBody } from '@grafana/faro-core';

// rrweb EventType values (kept inline so the smoke harness does not depend on rrweb types directly).
const RRWEB_FULL_SNAPSHOT = 2;
const RRWEB_INCREMENTAL_SNAPSHOT = 3;
const RRWEB_META = 4;

interface CollectedAttempt {
  receivedAtMs: number;
  acknowledgedAtMs: number;
  status: number;
  idempotencyKey: string | null;
  body: TransportBody;
}

interface ParsedReplayEvent {
  type: number;
  recordingId: string;
  seq: number;
  pageUrl: string | undefined;
}

async function collectedAttempts(request: APIRequestContext, run: string): Promise<CollectedAttempt[]> {
  const response = await request.get(`/__replay-flush/collected/${run}`);
  return (await response.json()) as CollectedAttempt[];
}

function extractReplayEvents(attempts: CollectedAttempt[]): ParsedReplayEvent[] {
  const results: ParsedReplayEvent[] = [];
  for (const attempt of attempts) {
    const pageUrl = attempt.body.meta?.page?.url;
    for (const event of attempt.body.events ?? []) {
      if (event.name !== 'faro.session_recording.event') {
        continue;
      }
      const rawEvent = event.attributes?.['event'];
      if (!rawEvent) {
        continue;
      }
      const parsed = JSON.parse(rawEvent) as { type: number };
      results.push({
        type: parsed.type,
        recordingId: event.attributes?.['recording_id'] ?? '',
        seq: Number(event.attributes?.['seq'] ?? '-1'),
        pageUrl,
      });
    }
  }
  return results;
}

test.describe('Awaitable flush for session replay across metadata groups', () => {
  test('delivers both retried checkpoint and post-navigation incremental events before immediate context teardown', async ({
    browser,
    request,
  }) => {
    const run = randomUUID().replaceAll('-', '');
    const context = await browser.newContext();
    let closed = false;

    try {
      const page = await context.newPage();
      await page.goto(`/replay-flush.html?run=${run}&checkpointFailOnce=1&checkpointDelayMs=150`);
      await page.waitForFunction(() => window.faroReplayFlush !== undefined);

      // Wait for rrweb to emit the opening Meta + FullSnapshot checkpoint on the initial route.
      await page.waitForFunction(
        ({ meta, fullSnapshot }) => {
          const types = window.faroReplayFlush?.capturedTypes() ?? [];
          return types.includes(meta) && types.includes(fullSnapshot);
        },
        { meta: RRWEB_META, fullSnapshot: RRWEB_FULL_SNAPSHOT }
      );

      // Nothing has been flushed by timer yet (sendTimeout is 60s).
      expect(await collectedAttempts(request, run)).toHaveLength(0);

      // Simulate client-side navigation (changing meta.page.url) followed by a DOM mutation.
      await page.evaluate(() => {
        window.faroReplayFlush!.navigateAndMutate('/replay-flush-step-2', 'post-navigation mutation');
      });

      await page.waitForFunction((incremental) => {
        const types = window.faroReplayFlush?.capturedTypes() ?? [];
        return types.includes(incremental);
      }, RRWEB_INCREMENTAL_SNAPSHOT);

      // Stop capturing new replay events, await flush, then tear down the browser context immediately.
      const outcome = await page.evaluate(async () => {
        window.faroReplayFlush!.pauseRecording();
        return window.faroReplayFlush!.flush(5_000);
      });

      expect(outcome).toEqual({
        ok: true,
        result: {
          transports: [{ name: '@grafana/faro-web-sdk:transport-fetch', status: 'confirmed' }],
        },
      });

      await context.close();
      closed = true;

      // Immediately inspect server-side receipts after context teardown (no polling/waits).
      const attempts = await collectedAttempts(request, run);
      const accepted = attempts.filter((attempt) => attempt.status === 202);
      const failedCheckpoint = attempts.filter((attempt) => attempt.status === 503);

      expect(failedCheckpoint).toHaveLength(1);
      expect(accepted.length).toBeGreaterThanOrEqual(2);

      // The retried checkpoint kept its exact Idempotency-Key and completed after the fast incremental batch.
      const retriedCheckpoint = accepted.find(
        (attempt) => attempt.idempotencyKey === failedCheckpoint[0]!.idempotencyKey
      );
      expect(retriedCheckpoint).toBeDefined();
      expect(retriedCheckpoint!.idempotencyKey).toBeTruthy();

      const incrementalBatch = accepted.find((attempt) =>
        extractReplayEvents([attempt]).some((event) => event.type === RRWEB_INCREMENTAL_SNAPSHOT)
      );
      expect(incrementalBatch).toBeDefined();
      expect(retriedCheckpoint!.acknowledgedAtMs).toBeGreaterThanOrEqual(incrementalBatch!.acknowledgedAtMs);

      // Both metadata groups arrived with distinct meta.page.url values and a coherent recording stream.
      const replayEvents = extractReplayEvents(accepted);
      const metaEvent = replayEvents.find((event) => event.type === RRWEB_META);
      const fullSnapshotEvent = replayEvents.find((event) => event.type === RRWEB_FULL_SNAPSHOT);
      const incrementalEvents = replayEvents.filter((event) => event.type === RRWEB_INCREMENTAL_SNAPSHOT);

      expect(metaEvent).toBeDefined();
      expect(fullSnapshotEvent).toBeDefined();
      expect(incrementalEvents.length).toBeGreaterThan(0);

      expect(metaEvent!.pageUrl).toContain('/replay-flush.html');
      expect(fullSnapshotEvent!.pageUrl).toContain('/replay-flush.html');
      expect(incrementalEvents.every((event) => event.pageUrl?.endsWith('/replay-flush-step-2'))).toBe(true);

      const recordingIds = new Set(replayEvents.map((event) => event.recordingId));
      expect(recordingIds.size).toBe(1);
      expect(fullSnapshotEvent!.seq).toBeGreaterThan(metaEvent!.seq);
      expect(incrementalEvents[0]!.seq).toBeGreaterThan(fullSnapshotEvent!.seq);
    } finally {
      if (!closed) {
        await context.close();
      }
    }
  });

  test('timeout rejects without discarding queued checkpoint so a follow-up flush still delivers it', async ({
    browser,
    request,
  }) => {
    const run = randomUUID().replaceAll('-', '');
    const context = await browser.newContext();
    let closed = false;

    try {
      const page = await context.newPage();
      await page.goto(`/replay-flush.html?run=${run}&checkpointDelayMs=600`);
      await page.waitForFunction(() => window.faroReplayFlush !== undefined);

      await page.waitForFunction(
        ({ meta, fullSnapshot }) => {
          const types = window.faroReplayFlush?.capturedTypes() ?? [];
          return types.includes(meta) && types.includes(fullSnapshot);
        },
        { meta: RRWEB_META, fullSnapshot: RRWEB_FULL_SNAPSHOT }
      );

      await page.evaluate(() => {
        window.faroReplayFlush!.navigateAndMutate('/replay-flush-timeout-step-2', 'after timeout');
      });

      await page.waitForFunction((incremental) => {
        const types = window.faroReplayFlush?.capturedTypes() ?? [];
        return types.includes(incremental);
      }, RRWEB_INCREMENTAL_SNAPSHOT);

      const timedOut = await page.evaluate(async () => {
        window.faroReplayFlush!.pauseRecording();
        return window.faroReplayFlush!.flush(100);
      });

      expect(timedOut).toMatchObject({
        ok: false,
        isFlushError: true,
        code: 'timeout',
        timeoutMs: 100,
      });

      const completed = await page.evaluate(() => window.faroReplayFlush!.flush(5_000));
      expect(completed).toEqual({
        ok: true,
        result: {
          transports: [{ name: '@grafana/faro-web-sdk:transport-fetch', status: 'confirmed' }],
        },
      });

      await context.close();
      closed = true;

      const attempts = await collectedAttempts(request, run);
      const accepted = attempts.filter((attempt) => attempt.status === 202);
      const replayEvents = extractReplayEvents(accepted);

      // Checkpoint was delivered exactly once (not discarded and not duplicated by the second flush).
      expect(replayEvents.filter((event) => event.type === RRWEB_META)).toHaveLength(1);
      expect(replayEvents.filter((event) => event.type === RRWEB_FULL_SNAPSHOT)).toHaveLength(1);
      expect(replayEvents.some((event) => event.type === RRWEB_INCREMENTAL_SNAPSHOT)).toBe(true);
    } finally {
      if (!closed) {
        await context.close();
      }
    }
  });

  test('rejects with FlushError when collector returns a permanent 4xx error', async ({ browser }) => {
    const run = randomUUID().replaceAll('-', '');
    const context = await browser.newContext();

    try {
      const page = await context.newPage();
      await page.goto(`/replay-flush.html?run=${run}&failStatus=400`);
      await page.waitForFunction(() => window.faroReplayFlush !== undefined);

      await page.waitForFunction((fullSnapshot) => {
        const types = window.faroReplayFlush?.capturedTypes() ?? [];
        return types.includes(fullSnapshot);
      }, RRWEB_FULL_SNAPSHOT);

      const outcome = await page.evaluate(async () => {
        window.faroReplayFlush!.pauseRecording();
        return window.faroReplayFlush!.flush(5_000);
      });

      expect(outcome).toMatchObject({
        ok: false,
        isFlushError: true,
        code: 'delivery-failed',
        failures: expect.arrayContaining([
          expect.objectContaining({
            transport: '@grafana/faro-web-sdk:transport-fetch',
            reason: 'permanent-failure',
            status: 400,
            attempts: 1,
          }),
        ]),
      });
    } finally {
      await context.close();
    }
  });
});
