import { noop } from '../utils/noop';

/** Prepare requests concurrently, but start them in order. Never wait for the response or a retry. */
export class RequestOrder {
  private readonly previous = new WeakMap<object, Promise<void>>();

  waitForTurn<T>(batch: object | undefined, preparation: Promise<T>): Promise<T> {
    if (!batch) {
      return preparation;
    }
    const previous = this.previous.get(batch);
    // Preparation may reject before its turn. Surface the error to its own caller in sequence.
    preparation.catch(noop);
    const result = previous ? previous.then(() => preparation) : preparation;
    this.previous.set(batch, result.then(noop, noop));
    return result;
  }
}
