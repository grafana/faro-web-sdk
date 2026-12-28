import { ReliableDeliveryQueue } from './deliveryQueue';

it('bounds producers separately and transfers one slot to the oldest waiter across producers', async () => {
  const queue = new ReliableDeliveryQueue({
    bufferSize: 1,
    concurrency: 1,
    retry: { maxAttempts: 1, initialBackoffMs: 0, maxBackoffMs: 0, backoffMultiplier: 1 },
    getNow: Date.now,
    getRandom: Math.random,
  });
  const first = queue.reserve()!;
  const waitForRelease = queue.createCapacityWaiter(1, 10000);
  const waitForTrace = queue.createCapacityWaiter(2, 10000);
  const release = waitForRelease();
  const trace = waitForTrace();
  const event = waitForTrace();
  expect(await waitForRelease()).toBeUndefined();
  expect(await waitForTrace()).toBeUndefined();

  first.release();
  expect(queue.reserve()).toBeUndefined();
  const slot = (await release)!;
  // The next release must go behind both the trace and its HTTP event.
  const next = waitForRelease();
  slot.release();
  (await trace)!.release();
  (await event)!.release();
  (await next)!.release();
  expect(queue.reserve()).toBeDefined();
});
