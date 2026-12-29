import { expect, test } from './fixtures';

test.describe('Smoke / pushError', () => {
  test('pushes an exception via the faro.api.pushError API', async ({ page, collector }) => {
    await page.goto('/');
    await page.locator('[data-cy="btn-push-error"]').click();

    const exception = await collector.waitForMatch((b) =>
      b.exceptions?.find((e) => e.value === 'smoke harness pushError')
    );

    expect(exception.type).toBe('Error');
    expect(exception.category).toBe('handled_error');
    expect(exception.fatal).toBeUndefined();
  });

  test('sends unhandled_error category for uncaught window.onerror exceptions', async ({ page, collector }) => {
    await page.goto('/');
    await page.evaluate(() => {
      setTimeout(() => {
        throw new Error('smoke harness uncaught error');
      }, 0);
    });

    const exception = await collector.waitForMatch((b) =>
      b.exceptions?.find((e) => e.value === 'smoke harness uncaught error')
    );

    expect(exception.category).toBe('unhandled_error');
    expect(exception.fatal).toBeUndefined();
  });

  test('sends unhandled_error category for unhandled promise rejections', async ({ page, collector }) => {
    await page.goto('/');
    await page.evaluate(() => {
      void Promise.reject(new Error('smoke harness unhandled rejection'));
    });

    const exception = await collector.waitForMatch((b) =>
      b.exceptions?.find((e) => e.value === 'smoke harness unhandled rejection')
    );

    expect(exception.category).toBe('unhandled_error');
    expect(exception.fatal).toBeUndefined();
  });
});
