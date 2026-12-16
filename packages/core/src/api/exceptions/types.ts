import type { SpanContext } from '@opentelemetry/api';

import type { TraceContext } from '../traces';
import type { UserAction } from '../types';

export type StacktraceParser = (err: ExtendedError) => Stacktrace;

export interface ExceptionStackFrame {
  filename: string;
  function: string;

  colno?: number;
  lineno?: number;

  bundleid?: string;
}

export interface ExtendedError extends Error {
  columnNumber?: number;
  stacktrace?: Error['stack'];
}

export interface Stacktrace {
  frames: ExceptionStackFrame[];
}

export type ExceptionContext = Record<string, string>;

/**
 * How the exception happened:
 * - `crash`: the process ended; reported on the next launch.
 * - `hang`: the app did not respond.
 * - `os_kill`: the OS ended the app (for example, for memory).
 * - `handled_error`: the app caught the error and reported it.
 * - `unhandled_error`: the error reached a global handler and the app kept running.
 */
export type ExceptionCategory = 'crash' | 'hang' | 'os_kill' | 'handled_error' | 'unhandled_error';

export interface ExceptionEventDefault {
  timestamp: string;
  type: string;
  value: string;

  category?: ExceptionCategory;
  /** @deprecated Use `category` instead. No longer sent in exception payloads. */
  fatal?: boolean;
  fingerprint?: string;
  stacktrace?: Stacktrace;
  trace?: TraceContext;
  context?: ExceptionContext;

  action?: UserAction;
}

/**
 * The ExceptionEventExtended type is used to represent an exception event with an additional error
 * property and is only meant for client side use. The additional property is removed by Faro before
 * sending the event to the transport.
 */
export type ExceptionEventExtended = ExceptionEventDefault & {
  originalError?: Error;
};

export type ExceptionEvent<EXTENDED = ExceptionEventDefault> = EXTENDED extends boolean
  ? ExceptionEventExtended
  : ExceptionEventDefault;

export interface PushErrorOptions {
  category?: ExceptionCategory;
  /** @deprecated Use `category` instead. No longer sent in exception payloads. */
  fatal?: boolean;
  fingerprint?: string;
  skipDedupe?: boolean;
  stackFrames?: ExceptionStackFrame[];
  type?: string;
  context?: ExceptionContext;
  spanContext?: Pick<SpanContext, 'traceId' | 'spanId'>;
  timestampOverwriteMs?: number;
  /**
   * Retains the original error object in the payload after parsing.
   * This is primarily for internal, advanced use cases.
   * Faro users should not need to use this option.
   */
  originalError?: Error;
}

// ts type is missing the cause property
export type ErrorWithIndexProperties = Error & {
  cause?: any;
};

export interface ExceptionsAPI {
  changeStacktraceParser: (stacktraceParser: StacktraceParser) => void;
  getStacktraceParser: () => StacktraceParser | undefined;
  pushError: (value: ErrorWithIndexProperties, options?: PushErrorOptions) => void;
}
