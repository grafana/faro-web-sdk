import type { Faro } from '@grafana/faro-core';

import { expect, test } from './fixtures';

declare global {
  interface Window {
    faro: Faro;
  }
}

test.describe('Smoke / transport', () => {
  test('retries with stable request identity using the default transport', async ({ page }) => {
    const attempts: Array<{ body: string; key: string; session: string }> = [];
    await page.route('**/collect', async (route) => {
      const request = route.request();
      const body = request.postDataJSON();
      if (body.logs?.some((log: { message: string }) => log.message === 'smoke harness log')) {
        attempts.push({
          body: request.postData()!,
          key: request.headers()['idempotency-key']!,
          session: request.headers()['x-faro-session-id']!,
        });
        await route.fulfill({ status: attempts.length === 1 ? 503 : 202, body: '{}' });
        return;
      }
      await route.fulfill({ status: 202, body: '{}' });
    });

    await page.goto('/');
    await page.locator('[data-cy="btn-push-log"]').click();
    await expect.poll(() => attempts.length).toBe(2);
    expect(attempts[0]!.key).toBeTruthy();
    expect(attempts[1]).toEqual(attempts[0]);
    expect(attempts[0]!.session).toBe(JSON.parse(attempts[0]!.body).meta.session.id);
  });

  test('retains replay batches during a 429 Retry-After window while keeping ordinary logs moving', async ({
    page,
  }) => {
    const replayRequests: Array<{ seq: string; body: string; key: string; status: number }> = [];
    let ordinaryLogDelivered = false;
    let firstReplaySeen = false;

    await page.route('**/collect', async (route) => {
      const request = route.request();
      const body = request.postDataJSON();
      const replayEvents: Array<{ name: string; attributes?: Record<string, string> }> =
        body.events?.filter((event: { name: string }) => event.name === 'faro.session_recording.event') ?? [];

      if (replayEvents.length > 0) {
        const seq = replayEvents[0]!.attributes?.['seq'] ?? '';
        const shouldRateLimit = seq === '0' && !firstReplaySeen;
        firstReplaySeen = true;
        const status = shouldRateLimit ? 429 : 202;
        replayRequests.push({
          seq,
          body: request.postData()!,
          key: request.headers()['idempotency-key']!,
          status,
        });
        await route.fulfill({
          status,
          headers: shouldRateLimit ? { 'Retry-After': '2' } : {},
          body: '{}',
        });
        return;
      }

      if (body.logs?.some((log: { message: string }) => log.message === 'smoke harness log')) {
        ordinaryLogDelivered = true;
      }

      await route.fulfill({ status: 202, body: '{}' });
    });

    await page.goto('/');

    // Push first replay batch and wait until it receives 429 Retry-After: 2.
    await page.evaluate(() => {
      window.faro.api.pushEvent('faro.session_recording.event', {
        recording_id: 'smoke-rec',
        gen: '1',
        seq: '0',
        event: '{"type":2}',
      });
    });
    await expect.poll(() => replayRequests.length).toBe(1);
    expect(replayRequests[0]!.status).toBe(429);

    // During the 2s rate-limit window, an ordinary log in its own batch still delivers
    // immediately without waiting for the parked replay backoff window.
    await page.locator('[data-cy="btn-push-log"]').click();
    await expect.poll(() => ordinaryLogDelivered).toBe(true);
    expect(replayRequests).toHaveLength(1);

    // Push a second replay batch while the 2s rate-limit window is still active;
    // it should be retained rather than dropped and delivered alongside the retry.
    await page.evaluate(() => {
      window.faro.api.pushEvent('faro.session_recording.event', {
        recording_id: 'smoke-rec',
        gen: '1',
        seq: '1',
        event: '{"type":3}',
      });
    });

    await expect.poll(() => replayRequests.length, { timeout: 6_000 }).toBe(3);

    const firstAttempt = replayRequests[0]!;
    const retriedFirst = replayRequests.find((entry, idx) => idx > 0 && entry.seq === '0');
    const secondDelivered = replayRequests.find((entry) => entry.seq === '1');

    expect(retriedFirst).toBeDefined();
    expect(retriedFirst!.status).toBe(202);
    expect(retriedFirst!.body).toBe(firstAttempt.body);
    expect(retriedFirst!.key).toBe(firstAttempt.key);

    expect(secondDelivered).toBeDefined();
    expect(secondDelivered!.status).toBe(202);
  });

  test('pushes a log entry with the expected payload shape', async ({ page, collector }) => {
    await page.goto('/');
    await page.locator('[data-cy="btn-push-log"]').click();

    const log = await collector.waitForMatch((b) => b.logs?.find((l) => l.message === 'smoke harness log'));

    expect(log.level).toBe('info');
  });
});
