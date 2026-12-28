import type { Config } from '../../config';
import { getInternalMetas } from '../../internal';
import { claimTraceItem } from '../../internal/trace';
import type { InternalLogger } from '../../internalLogger';
import { captureMetas, type Metas } from '../../metas';
import { markMetaCaptured } from '../../metas/capture';
import { TransportItemType } from '../../transports';
import type { TransportItem, Transports } from '../../transports';
import type { UnpatchedConsole } from '../../unpatchedConsole';
import { deepEqual, getCurrentTimestamp, isEmpty, isNull, stringifyObjectValues } from '../../utils';
import { timestampToIsoString } from '../../utils/date';
import type { TracesAPI } from '../traces';
import type { UserActionsAPI } from '../userActions';
import { addItemToUserActionBuffer } from '../userActions/initialize';

import type { EventEvent, EventsAPI } from './types';

export function initializeEventsAPI({
  internalLogger,
  config,
  metas,
  transports,
  tracesApi,
  userActionsApi,
}: {
  unpatchedConsole: UnpatchedConsole;
  internalLogger: InternalLogger;
  config: Config;
  metas: Metas;
  transports: Transports;
  tracesApi: TracesAPI;
  userActionsApi: UserActionsAPI;
}): EventsAPI {
  let lastPayload: Pick<EventEvent, 'name' | 'domain' | 'attributes'> | null = null;

  const pushEvent: EventsAPI['pushEvent'] = (
    name,
    attributes,
    domain,
    { skipDedupe, spanContext, timestampOverwriteMs, customPayloadTransformer = (payload: EventEvent) => payload } = {}
  ) => {
    try {
      const internal = getInternalMetas(metas);
      if (!internal.shouldCapture()) {
        return;
      }
      const attrs = stringifyObjectValues(attributes);

      const payload = customPayloadTransformer({
        name,
        domain: domain ?? config.eventDomain,
        attributes: isEmpty(attrs) ? undefined : attrs,
        timestamp: timestampOverwriteMs ? timestampToIsoString(timestampOverwriteMs) : getCurrentTimestamp(),
        trace: spanContext
          ? {
              trace_id: spanContext.traceId,
              span_id: spanContext.spanId,
            }
          : tracesApi.getTraceContext(),
      });

      const testingPayload = {
        name: payload.name,
        attributes: payload.attributes,
        domain: payload.domain,
      };

      if (!skipDedupe && config.dedupe && !isNull(lastPayload) && deepEqual(testingPayload, lastPayload)) {
        internalLogger.debug('Skipping event push because it is the same as the last one\n', payload);

        return;
      }

      const previousPayload = lastPayload;
      const captured = spanContext && internal.traceMetas?.get(spanContext);
      const meta = captured ? markMetaCaptured(captured.meta) : captureMetas(metas);
      // Capture can emit a nested event. Preserve dedupe without committing a failed capture.
      if (lastPayload !== previousPayload && !skipDedupe && config.dedupe && deepEqual(testingPayload, lastPayload)) {
        return;
      }
      const item: TransportItem<EventEvent> = {
        meta,
        payload,
        type: TransportItemType.EVENT,
      };

      if (captured && !claimTraceItem(internal, spanContext!, captured, item)) {
        return;
      }
      lastPayload = testingPayload;
      internalLogger.debug('Pushing event\n', item);

      // A delayed HTTP event must not join an action in a subsequent session.
      const crossedSession =
        captured && (captured.meta.session?.id !== metas.value.session?.id || captured.owner !== internal.traceOwner);
      if (crossedSession || !addItemToUserActionBuffer(userActionsApi.getActiveUserAction(), item)) {
        transports.execute(item);
      }
    } catch (err) {
      internalLogger.error('Error pushing event', err);
    }
  };

  return {
    pushEvent,
  };
}
