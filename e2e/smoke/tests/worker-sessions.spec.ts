import { expect, type Page, test } from '@playwright/test';

import type { TransportBody } from '@grafana/faro-core';

type Reply = { id?: string; error?: string };
type CollectorRequest = { body: TransportBody; traceparent?: string };

async function startWorker(page: Page): Promise<(message: Record<string, unknown>) => Promise<Reply>> {
  await page.goto('/worker-host');
  await page.evaluate(() => {
    const worker = new Worker('/src/workerSessions.ts', { type: 'module' });
    const channel = new MessageChannel();
    worker.postMessage({}, [channel.port2]);
    channel.port1.start();
    Object.assign(window, { worker, workerPort: channel.port1 });
  });

  return (message) =>
    page.evaluate(
      (message) =>
        new Promise<Reply>((resolve) => {
          const { workerPort } = window as unknown as { workerPort: MessagePort };
          workerPort.onmessage = ({ data }) => resolve(data);
          workerPort.postMessage(message);
        }),
      message
    );
}

async function routeCollector(page: Page, respond: (count: number) => Record<string, string> = () => ({})) {
  const requests: CollectorRequest[] = [];
  await page
    .context()
    .route('**/worker-host', (route) => route.fulfill({ contentType: 'text/html', body: '<html></html>' }));
  await page.context().route('**/telemetry', async (route) => {
    const request = route.request();
    requests.push({
      body: request.postDataJSON(),
      traceparent: (await request.headerValue('traceparent')) ?? undefined,
    });
    await route.fulfill({ status: 202, headers: respond(requests.length), body: '{}' });
  });

  return requests;
}

const sessionIds = (requests: CollectorRequest[]) => [...new Set(requests.map(({ body }) => body.meta.session?.id))];

test('a worker does not trace its own requests to a relative collector URL', async ({ page }) => {
  const requests = await routeCollector(page);
  const send = await startWorker(page);
  await send({ command: 'init', collector: '/telemetry' });
  for (let index = 0; index < 4; index++) {
    await send({ command: 'emit', index });
    await page.waitForTimeout(50);
  }

  await expect.poll(() => requests.length).toBeGreaterThanOrEqual(4);
  const collectorSpans = requests
    .flatMap(({ body }) => body.traces?.resourceSpans ?? [])
    .flatMap((resource) => resource.scopeSpans ?? [])
    .flatMap((scope) => scope.spans ?? [])
    .filter((span) => JSON.stringify(span.attributes).includes('/telemetry'));
  expect(requests.filter(({ traceparent }) => traceparent)).toHaveLength(0);
  expect(collectorSpans).toHaveLength(0);
});

test('a worker rotates its session when the collector reports it as invalid', async ({ page }) => {
  const requests = await routeCollector(page, (count): Record<string, string> =>
    count === 1 ? { 'X-Faro-Session-Status': 'invalid' } : {}
  );
  const send = await startWorker(page);
  const { id: firstSessionId } = await send({ command: 'init', collector: '/telemetry' });

  await expect.poll(() => requests.length).toBeGreaterThanOrEqual(1);
  await send({ command: 'emit', index: 1 });

  await expect.poll(async () => (await send({})).id).not.toBe(firstSessionId);
  await expect.poll(() => sessionIds(requests).length).toBeGreaterThanOrEqual(2);
});

test('a worker resets and replaces a session configured through metas', async ({ page }) => {
  await routeCollector(page);
  const send = await startWorker(page);
  expect(await send({ command: 'init', collector: '/telemetry', metaSessionId: 'from-meta' })).not.toHaveProperty(
    'error'
  );

  const reset = await send({ command: 'reset' });
  expect(reset.error).toBeUndefined();
  expect(reset.id).not.toBe('from-meta');

  const replaced = await send({ command: 'set', sessionId: 'replaced' });
  expect(replaced).toEqual({ id: 'replaced' });
});
