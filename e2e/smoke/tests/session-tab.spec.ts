import type { BrowserContext, Page } from '@playwright/test';

import type { TransportBody, TransportItemType } from '@grafana/faro-core';

import { expect, test } from './fixtures';

async function setup(context: BrowserContext, { withReplay = true, batching = false } = {}) {
  const bodies = new Map<Page, TransportBody[]>();
  await context.route('**/collect', async (route) => {
    const owner = route.request().frame().page();
    const received = bodies.get(owner) ?? [];
    received.push(route.request().postDataJSON() as TransportBody);
    bodies.set(owner, received);
    await route.fulfill({ status: 201, body: '{}' });
  });
  await context.route('**/session-tab.html*', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: `<!doctype html>
        <script src="/bundles/faro-web-sdk.iife.js"></script>
        ${withReplay ? '<script src="/bundles/faro-instrumentation-replay.iife.js"></script>' : ''}
        <script>
          const { initializeFaro, SessionInstrumentation } = GrafanaFaroWebSdk;
          const instrumentations = [new SessionInstrumentation()];
          if (${withReplay}) {
            instrumentations.push(new GrafanaFaroInstrumentationReplay.ReplayInstrumentation());
          }
          const start = () => initializeFaro({
            url: '/collect',
            app: { name: 'session-tab' },
            batching: { enabled: ${batching} },
            instrumentations,
            sessionTracking: { persistent: true, trackTabId: true }
          });
          if (location.search === '?delay') {
            window.addEventListener('start-faro', () => start().api.pushEvent('purchase'), { once: true });
          } else {
            const sdk = start();
            window.addEventListener('pageshow', () => sdk.api.pushEvent('checkout'));
          }
        </script>`,
    })
  );

  async function attribution(owner: Page, eventName = 'checkout') {
    const find = (name: string) =>
      bodies
        .get(owner)
        ?.find((body) => body.meta.page?.url === owner.url() && body.events?.some((event) => event.name === name));
    const replay = 'faro.session_recording.event';
    await expect.poll(() => !!find(eventName) && (!withReplay || !!find(replay))).toBe(true);
    const session = find(eventName)!.meta.session!;
    const recording = find(replay);
    const tabId = session.attributes?.['tab_id'];
    const recordingId = recording?.events?.find((event) => event.name === replay)?.attributes?.['recording_id'];
    expect(session.id).toBeTruthy();
    expect(tabId).toBeTruthy();
    if (withReplay) {
      expect(recordingId).toBeTruthy();
      expect(recording?.meta.session?.id).toBe(session.id);
      expect(recording?.meta.session?.attributes?.['tab_id']).toBe(tabId);
    }
    return { sessionId: session.id, tabId, recordingId };
  }
  return { attribution, bodies };
}

test('events identify their own recording even when a new window copies sessionStorage', async ({ page, context }) => {
  const { attribution, bodies } = await setup(context, { batching: true });
  await page.goto('/session-tab.html');
  const first = await attribution(page);
  const opened = page.waitForEvent('popup');
  await page.evaluate(() => {
    window.sessionStorage.setItem('copy-check', 'yes');
    window.open(location.href);
  });
  const popup = await opened;
  const second = await attribution(popup);
  expect(await popup.evaluate(() => window.sessionStorage.getItem('copy-check'))).toBe('yes');
  expect(second.sessionId).toBe(first.sessionId);
  expect(second.tabId).not.toBe(first.tabId);
  expect(second.recordingId).not.toBe(first.recordingId);

  // Model Duplicate Tab: a copy of the active tab's storage without an opener.
  const snapshot = await page.evaluate(() => Object.entries(window.sessionStorage));
  const duplicate = await context.newPage();
  await duplicate.addInitScript((entries) => {
    for (const [key, value] of entries) {
      window.sessionStorage.setItem(key, value);
    }
  }, snapshot);
  await duplicate.goto('/session-tab.html');
  const third = await attribution(duplicate);
  expect(third.sessionId).toBe(first.sessionId);
  expect(new Set([first.tabId, second.tabId, third.tabId]).size).toBe(3);
  expect(new Set([first.recordingId, second.recordingId, third.recordingId]).size).toBe(3);

  bodies.delete(page);
  await page.reload();
  expect(await attribution(page)).toEqual(first);
  bodies.delete(page);
  await page.goto('/session-tab.html?next');
  expect(await attribution(page)).toEqual(first);
  bodies.delete(page);
  await page.goBack();
  expect(await attribution(page)).toEqual(first);
  bodies.delete(page);
  await page.goForward();
  expect(await attribution(page)).toEqual(first);
});

for (const withReplay of [true, false]) {
  for (const source of ['popup', 'openerless copy']) {
    test(`${source} starts before its parent consumes the handoff, replay=${withReplay}`, async ({ page, context }) => {
      const { attribution } = await setup(context, { withReplay });
      await page.goto('/session-tab.html');
      const first = await attribution(page);
      await page.goto('/session-tab.html?delay');
      const snapshot = await page.evaluate(() => Object.entries(window.sessionStorage));
      const handoff = snapshot.find(([key]) => key.startsWith('com.grafana.faro.tab:'))!;
      expect(JSON.parse(handoff[1]).tabId).toBe(first.tabId);

      let child: Page;
      if (source === 'popup') {
        const opened = page.waitForEvent('popup');
        await page.evaluate(() => {
          window.open(location.href);
        });
        child = await opened;
        await child.waitForLoadState();
      } else {
        child = await context.newPage();
        await child.goto(page.url());
        await child.evaluate((entries) => {
          for (const [key, value] of entries) {
            window.sessionStorage.setItem(key, value);
          }
        }, snapshot);
        expect(await child.opener()).toBeNull();
      }
      expect(await child.evaluate((key) => window.sessionStorage.getItem(key), handoff[0])).toBe(handoff[1]);
      await child.evaluate(() => window.dispatchEvent(new Event('start-faro')));
      const childEvent = await attribution(child, 'purchase');
      await page.evaluate(() => window.dispatchEvent(new Event('start-faro')));
      const parentEvent = await attribution(page, 'purchase');
      await test.info().attach('purchase-owners', {
        contentType: 'application/json',
        body: JSON.stringify({ first, childEvent, parentEvent }),
      });
      expect(parentEvent.sessionId).toBe(first.sessionId);
      expect(parentEvent.tabId).toBe(first.tabId);
      expect(childEvent.sessionId).toBe(first.sessionId);
      expect(childEvent.tabId).not.toBe(parentEvent.tabId);
      if (withReplay) {
        expect(childEvent.recordingId).not.toBe(parentEvent.recordingId);
      }
    });
  }
}

test('a legacy extension gets the same tab ID as adjacent API events', async ({ page, context }) => {
  const { attribution } = await setup(context, { withReplay: false });
  await page.goto('/session-tab.html');
  const first = await attribution(page);
  await page.evaluate(() => {
    const sdk = window.faro;
    sdk.transports.execute({
      type: 'event' as TransportItemType.EVENT,
      meta: sdk.metas.value,
      payload: { name: 'legacy', timestamp: new Date().toISOString() },
    });
    sdk.api.pushEvent('after');
  });
  expect(await attribution(page, 'legacy')).toEqual(first);
  expect(await attribution(page, 'after')).toEqual(first);
});
