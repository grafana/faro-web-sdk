import type { TransportItem } from '../';
import { defaultInternalLogger, type InternalLogger } from '../internalLogger';

import type { BatchExecutorOptions, SendFn } from './types';

const DEFAULT_SEND_TIMEOUT_MS = 250;
const DEFAULT_BATCH_ITEM_LIMIT = 50;

export class BatchExecutor {
  private readonly itemLimit: number;
  private readonly sendTimeout: number;

  private signalBuffer: TransportItem[] = [];
  private paused: boolean;
  private flushInterval?: ReturnType<typeof setInterval>;
  private removeVisibilityListeners?: () => void;

  constructor(
    private readonly sendFn: SendFn,
    options?: BatchExecutorOptions,
    private readonly prepareItems?: (items: TransportItem[]) => TransportItem[],
    private readonly logger: InternalLogger = defaultInternalLogger
  ) {
    this.itemLimit = options?.itemLimit ?? DEFAULT_BATCH_ITEM_LIMIT;
    this.sendTimeout = options?.sendTimeout ?? DEFAULT_SEND_TIMEOUT_MS;
    this.paused = options?.paused || false;

    if (!this.paused) {
      this.start();
    }

    // Send batched/buffered data when user navigates to new page, switches or closes the tab, minimizes or closes the browser.
    // If on mobile, it also sends data if user switches from the browser to a different app.
    if (typeof document !== 'undefined') {
      const flushWhenHidden = () => {
        if (document.visibilityState === 'hidden') {
          this.flush();
        }
      };

      document.addEventListener('visibilitychange', flushWhenHidden);
      // Document listeners added after this one can push items during the same event, as
      // OpenTelemetry's BatchSpanProcessor does when it exports on hide. The event bubbles to the
      // window once every document listener has run, so flush again there before the page unloads.
      document.defaultView?.addEventListener('visibilitychange', flushWhenHidden);
      this.removeVisibilityListeners = () => {
        document.removeEventListener('visibilitychange', flushWhenHidden);
        document.defaultView?.removeEventListener('visibilitychange', flushWhenHidden);
      };
    }
  }

  addItem(item: TransportItem): void {
    if (this.paused) {
      return;
    }

    this.signalBuffer.push(item);

    if (this.signalBuffer.length >= this.itemLimit) {
      this.flush();
    }
  }

  start(): void {
    this.paused = false;
    if (this.sendTimeout > 0) {
      this.flushInterval = setInterval(() => this.flush(), this.sendTimeout);
    }
  }

  pause(): void {
    this.paused = true;
    clearInterval(this.flushInterval);
  }

  destroy(): void {
    this.pause();
    this.signalBuffer = [];
    this.removeVisibilityListeners?.();
  }

  groupItems(items: TransportItem[]): TransportItem[][] {
    const groups: TransportItem[][] = [];
    let group: TransportItem[] | undefined;
    let previousKey: string | undefined;

    // A request carries only its first item's metadata. Group adjacent matches to preserve order.
    for (const item of items) {
      let metaKey: string;
      try {
        metaKey = JSON.stringify(item.meta);
      } catch {
        // Retrying the snapshot for a cycle or BigInt would block later flushes too.
        this.logger.error('Skipping item with unserializable metadata');
        continue;
      }
      if (!group || metaKey !== previousKey) {
        group = [];
        groups.push(group);
        previousKey = metaKey;
      }
      group.push(item);
    }

    return groups;
  }

  private flush() {
    if (this.paused || this.signalBuffer.length === 0) {
      return;
    }

    const snapshot = this.signalBuffer;
    this.signalBuffer = [];

    try {
      // Hooks can remove items or change their metadata, even within a single session.
      const items = this.prepareItems ? this.prepareItems(snapshot) : snapshot;
      const groups = this.groupItems(items);
      const batch = groups.length > 1 ? {} : undefined;
      for (const group of groups) {
        this.sendFn(group, batch);
      }
    } catch (error) {
      this.signalBuffer = [...snapshot, ...this.signalBuffer];
      this.trimBufferToLimit();
      throw error;
    }
  }

  private trimBufferToLimit(): void {
    if (this.signalBuffer.length > this.itemLimit) {
      this.signalBuffer = this.signalBuffer.slice(0, this.itemLimit);
    }
  }
}
