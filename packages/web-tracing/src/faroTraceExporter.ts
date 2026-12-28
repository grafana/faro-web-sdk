import { ExportResultCode } from '@opentelemetry/core';
import type { ExportResult } from '@opentelemetry/core';
import { JSON_ENCODER } from '@opentelemetry/otlp-transformer/build/src/common/utils';
import { createExportTraceServiceRequest } from '@opentelemetry/otlp-transformer/build/src/trace/internal';
import type { ReadableSpan, SpanExporter } from '@opentelemetry/sdk-trace-web';

import { deepEqual } from '@grafana/faro-web-sdk';

import { bindTraceMeta, spanOwners } from './faroMetaAttributesSpanProcessor';
import { sendFaroEvents } from './faroTraceExporter.utils';
import type { FaroTraceExporterConfig } from './types';

export class FaroTraceExporter implements SpanExporter {
  constructor(private config: FaroTraceExporterConfig) {}

  export(spans: ReadableSpan[], resultCallback: (result: ExportResult) => void): void {
    // Group consecutive spans so interleaving sessions never changes their export order.
    let start = 0;
    while (start < spans.length) {
      const owner = spanOwners.get(spans[start]!);
      let end = start + 1;
      while (end < spans.length) {
        const next = spanOwners.get(spans[end]!);
        if (
          next?.traceMetas !== owner?.traceMetas ||
          next?.owner !== owner?.owner ||
          !deepEqual(next?.meta, owner?.meta)
        ) {
          break;
        }
        end++;
      }
      const traceEvent = createExportTraceServiceRequest(spans.slice(start, end), JSON_ENCODER);
      const split = start > 0 || end < spans.length;
      bindTraceMeta(traceEvent, owner, split);
      this.config.api.pushTraces(traceEvent);
      sendFaroEvents(traceEvent.resourceSpans, this.config.api, owner, split);
      start = end;
    }

    resultCallback({ code: ExportResultCode.SUCCESS });
  }

  shutdown(): Promise<void> {
    return Promise.resolve(undefined);
  }
}
