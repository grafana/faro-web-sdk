import type { Span } from '@opentelemetry/api';
import { XMLHttpRequestInstrumentation } from '@opentelemetry/instrumentation-xml-http-request';
import type { XMLHttpRequestInstrumentationConfig } from '@opentelemetry/instrumentation-xml-http-request';

import { faro, getUrlFromResource, type UserActionInternalInterface, UserActionState } from '@grafana/faro-web-sdk';

type OpenFunction = (method: string, url: string, async?: boolean, user?: string | null, pass?: string | null) => void;

type Parent = {
  _createSpan: (xhr: XMLHttpRequest, url: string, method: string) => Span | undefined;
  _cleanPreviousSpanInformation?: (xhr: XMLHttpRequest) => void;
};

export class FaroXhrInstrumentation extends XMLHttpRequestInstrumentation {
  private parentCreateSpan: Parent['_createSpan'];
  private parentCleanPreviousSpanInformation?: (xhr: XMLHttpRequest) => void;

  constructor(
    config: XMLHttpRequestInstrumentationConfig = {},
    private readonly routingCallbacks: {
      shouldRunFaroDefaults?: (span: Span) => boolean;
      resolveUserAction?: (span: Span) => ReturnType<typeof faro.api.getActiveUserAction>;
    } = {}
  ) {
    super(config);

    const self = this as any as Parent;
    this.parentCreateSpan = self._createSpan.bind(this);
    this.parentCleanPreviousSpanInformation = self._cleanPreviousSpanInformation?.bind(this);
  }

  clearRequestState(xhr: XMLHttpRequest): void {
    this.parentCleanPreviousSpanInformation?.(xhr);
  }

  // Patching the parent's private method to handle url type string or URL
  protected override _patchOpen() {
    return (original: OpenFunction): OpenFunction => {
      const plugin = this;
      return function patchOpen(this: XMLHttpRequest, ...args): void {
        const flags = plugin as unknown as { _isEnabled?: boolean; _enabled?: boolean };
        if ((flags._isEnabled ?? flags._enabled) === false) {
          return original.apply(this, args);
        }

        let span: Span | undefined;
        try {
          const method: string = args[0];
          let url: string | URL = getUrlFromResource(args[1])!;

          span = plugin.parentCreateSpan(this, url, method);
        } catch (error) {
          faro.internalLogger.error(error);
        }

        const shouldRunFaroDefaults = span && plugin.routingCallbacks.shouldRunFaroDefaults?.(span) !== false;
        const currentAction =
          span && shouldRunFaroDefaults
            ? plugin.routingCallbacks.resolveUserAction
              ? plugin.routingCallbacks.resolveUserAction(span)
              : faro.api.getActiveUserAction()
            : undefined;
        if (
          span &&
          currentAction &&
          (currentAction as unknown as UserActionInternalInterface)?.getState() === UserActionState.Started
        ) {
          span.setAttribute('faro.action.user.name', currentAction.name);
          span.setAttribute('faro.action.user.parentId', currentAction.parentId);
        }

        return original.apply(this, args);
      };
    };
  }
}
