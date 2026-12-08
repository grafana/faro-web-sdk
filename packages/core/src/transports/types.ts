import type { APIEvent, EventEvent, ExceptionEvent, LogEvent, MeasurementEvent, TraceEvent } from '../api';
import type { Patterns } from '../config';
import type { Extension } from '../extensions';
import type { Meta } from '../metas';

import type { TransportItemType } from './const';
import type { FlushOptions, FlushResult } from './flush';

export type TransportItemPayload<P = APIEvent> = P;

export type SendFn<P = APIEvent> = (items: Array<TransportItem<P>>) => void;
export type BeforeSendHook<P = APIEvent> = (item: TransportItem<P>) => TransportItem<P> | null;

export interface TransportItem<P = APIEvent> {
  type: TransportItemType;
  payload: TransportItemPayload<P>;
  meta: Meta;
}

export interface Transport extends Extension {
  send(items: TransportItem | TransportItem[]): void | Promise<void>;

  // returns URLs to be ignored by tracing, to not cause a feedback loop
  getIgnoreUrls(): Patterns;
  // returns whether the transport supports processing batches of items
  isBatched(): boolean;
  /**
   * Optional drain hook for transports with asynchronous delivery pipelines.
   *
   * When implemented, `flush` should establish a boundary over work already accepted by this
   * transport when `flush` is called, resolve only after covered work completes according to
   * the transport's delivery contract, and reject if any covered delivery fails terminally.
   */
  flush?(options?: FlushOptions): Promise<void>;
}

export type BodyKey = 'exceptions' | 'logs' | 'measurements' | 'traces' | 'events';

export interface TransportBody {
  meta: Meta;

  exceptions?: ExceptionEvent[];
  logs?: LogEvent[];
  measurements?: MeasurementEvent[];
  traces?: TraceEvent;
  events?: EventEvent[];
}

export interface Transports {
  /** Observe transport additions/removals. Returns a function that removes the listener. */
  onChange?: (listener: () => void) => () => void;
  add: (...transports: Transport[]) => void;
  addBeforeSendHooks: (...hooks: Array<BeforeSendHook | undefined>) => void;
  execute: (transportItem: TransportItem) => void;
  flush?: (options?: FlushOptions) => Promise<FlushResult>;
  getBeforeSendHooks: () => BeforeSendHook[];
  isPaused: () => boolean;
  remove: (...transports: Transport[]) => void;
  removeBeforeSendHooks: (...hooks: Array<BeforeSendHook | undefined>) => void;
  transports: Transport[];
  pause: () => void;
  unpause: () => void;
}

export interface BatchExecutorOptions {
  readonly enabled?: boolean;
  // If no new signal arrives after "sendTimeout" ms, send the payload. If set to 0, timeout is disabled
  readonly sendTimeout?: number;
  // Buffer "itemLimit" is the number of signals before sending the payload
  readonly itemLimit?: number;
  readonly paused?: boolean;
}
