import type { Context } from '@opentelemetry/api';
import type { ReadableSpan, Span, SpanProcessor } from '@opentelemetry/sdk-trace-web';

// eslint-disable-next-line no-restricted-imports -- Private coordination with Core for delayed span exports.
import { getInternalMetas, type InternalMetas } from '@grafana/faro-core/internal';
import type { Meta, Metas } from '@grafana/faro-web-sdk';

import { ATTR_SESSION_ID } from './semconv';

export interface SpanOwner {
  meta: Meta;
  traceMetas: NonNullable<InternalMetas['traceMetas']>;
  owner?: InternalMetas['traceOwner'];
}

// The batch processor retains the span until export. No separate session cache is needed.
export const spanOwners: WeakMap<object, SpanOwner> = new WeakMap();

// Meta getters can return caller-owned objects that change while a span is in flight.
function snapshotMeta(meta: Meta): Meta {
  const snapshot = { ...meta };
  for (const key of Object.keys(meta) as Array<keyof Meta>) {
    const value = meta[key];
    if (value && typeof value === 'object') {
      Object.assign(snapshot, { [key]: { ...value } });
    }
  }
  for (const entry of [snapshot.user, snapshot.page, snapshot.session]) {
    if (entry?.attributes) {
      entry.attributes = { ...entry.attributes };
    }
  }
  if (snapshot.session?.overrides) {
    snapshot.session.overrides = { ...snapshot.session.overrides };
  }
  if (snapshot.sdk?.integrations) {
    snapshot.sdk.integrations = snapshot.sdk.integrations.map((integration) => ({ ...integration }));
  }
  if (Array.isArray(snapshot.browser?.brands)) {
    snapshot.browser.brands = snapshot.browser.brands.map((brand) => ({ ...brand }));
  }
  return snapshot;
}

// A hook may edit nested fields on the trace. Each derived HTTP event must still
// see the original snapshot, even when batching is disabled.
export function bindTraceMeta(key: object, span: SpanOwner | undefined, split: boolean): void {
  if (span) {
    span.traceMetas.set(key, { meta: snapshotMeta(span.meta), owner: span.owner, split });
  }
}

// The built-in sampler reconciles the session before deciding to record the span.
// A processor used with an external provider must do that itself.
const sampledByFaro = new WeakSet<SpanProcessor>();

export function markSampledByFaro(processor: FaroMetaAttributesSpanProcessor): FaroMetaAttributesSpanProcessor {
  sampledByFaro.add(processor);
  return processor;
}

export class FaroMetaAttributesSpanProcessor implements SpanProcessor {
  constructor(
    private processor: SpanProcessor,
    private metas: Metas
  ) {}

  forceFlush(): Promise<void> {
    return this.processor.forceFlush();
  }

  onStart(span: Span, parentContext: Context): void {
    const meta = sampledByFaro.has(this) ? this.metas.value : (this.metas.capture?.() ?? this.metas.value);
    const { traceMetas, traceOwner } = getInternalMetas(this.metas);
    if (traceMetas) {
      spanOwners.set(span, { meta: snapshotMeta(meta), traceMetas, owner: traceOwner });
    }
    const session = meta.session;

    if (session?.id) {
      span.attributes[ATTR_SESSION_ID] = session.id;
    }

    const user = meta.user ?? {};

    if (user.email) {
      span.attributes['user.email'] = user.email;
    }

    if (user.id) {
      span.attributes['user.id'] = user.id;
    }

    if (user.username) {
      span.attributes['user.name'] = user.username;
    }

    if (user.fullName) {
      span.attributes['user.full_name'] = user.fullName;
    }

    if (user.roles) {
      span.attributes['user.roles'] = user.roles.split(',').map((role) => role.trim());
    }

    if (user.hash) {
      span.attributes['user.hash'] = user.hash;
    }

    this.processor.onStart(span, parentContext);
  }

  onEnd(span: ReadableSpan): void {
    this.processor.onEnd(span);
  }

  shutdown(): Promise<void> {
    return this.processor.shutdown();
  }
}
