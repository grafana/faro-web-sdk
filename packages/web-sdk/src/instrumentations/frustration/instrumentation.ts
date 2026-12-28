import { BaseInstrumentation, dateNow, monoNow, Observable, shouldIgnoreEvent, VERSION } from '@grafana/faro-core';
import type { Subscription } from '@grafana/faro-core';

import { monitorDomMutations } from '../_internal/monitors/domMutationMonitor';
import { monitorHttpRequests } from '../_internal/monitors/httpRequestMonitor';
import { monitorPerformanceEntries } from '../_internal/monitors/performanceEntriesMonitor';
import { monitorUrlChanges } from '../_internal/monitors/urlChangeMonitor';
import { userActionDataAttribute } from '../userActions/const';
import { isRequestEndMessage, normalizeDataAttributeName } from '../userActions/util';

import {
  belongsToBurst,
  defaultFrustrationThresholds,
  detectFrustrationSignals,
  resolveFrustrationThresholds,
} from './clickBurst';
import type { FrustrationSignal, FrustrationThresholds, TrackedClick } from './clickBurst';

const listenerOptions: AddEventListenerOptions = { capture: true, passive: true };
const MAX_ELEMENT_PATH_DEPTH = 8;
const MAX_ELEMENT_PATH_LENGTH = 120;
const MAX_ELEMENT_PATH_SIBLINGS = 100;
const TRUNCATED_PATH_PREFIX = '... > ';

/**
 * Reports rage clicks, dead clicks and error clicks as events. Ordinary clicks are not reported.
 */
export class FrustrationInstrumentation extends BaseInstrumentation {
  readonly name = '@grafana/faro-web-sdk:instrumentation-frustration';
  readonly version: string = VERSION;

  private thresholds: FrustrationThresholds = defaultFrustrationThresholds;
  private responseSub?: Subscription;
  private pointerDown?: { time: number; selection: string };
  private lastResponseTime?: number;
  private lastScrollTime?: number;
  // Clicks that can still be credited with a page response
  private clicksAwaitingResponse: TrackedClick[] = [];
  private burst: TrackedClick[] = [];
  private burstTid?: number;
  private expandedControlIds = new WeakMap<Element, number>();
  private nextExpandedControlId = 0;
  private stopExpandedObservation?: () => void;
  private readonly flushTids = new Set<number>();

  private readonly onPointerDown = (): void => {
    this.pointerDown = { time: monoNow(), selection: getSelectionText() };
  };

  private readonly onClick = (event: MouseEvent): void => {
    const target = resolveClickTarget(event);
    if (!target) {
      return;
    }

    this.stopExpandedObservation?.();
    const now = monoNow();
    // Handlers that react on pointerdown, like many dropdowns, change the page before the click event fires
    const start = this.pointerDown?.time ?? now;
    const click: TrackedClick = {
      target,
      elementPath: getElementPath(target),
      ...this.getUserActionName(target),
      clientX: event.clientX,
      clientY: event.clientY,
      time: now,
      timestamp: dateNow(),
      gotResponse: this.lastResponseTime !== undefined && this.lastResponseTime >= start,
      threwError: false,
      changedSelection: this.pointerDown !== undefined && getSelectionText() !== this.pointerDown.selection,
      scrolled: false,
    };
    this.pointerDown = undefined;
    this.observeExpandedChange(event, target, click);

    const previous = this.burst[this.burst.length - 1];
    if (previous && !belongsToBurst(previous, click, this.thresholds)) {
      // The previous burst's last click may still get its page response
      this.flushBurst(this.thresholds.responseWindowMs);
    } else if (previous && this.lastScrollTime !== undefined && this.lastScrollTime >= previous.time) {
      click.scrolled = true;
    }

    this.burst.push(click);
    this.pruneClicksAwaitingResponse(now);
    this.clicksAwaitingResponse.push(click);

    // The last click may still get its page response if the response window outlasts the burst gap
    const { burstMaxGapMs, responseWindowMs } = this.thresholds;
    window.clearTimeout(this.burstTid);
    this.burstTid = window.setTimeout(
      () => this.flushBurst(Math.max(0, responseWindowMs - burstMaxGapMs)),
      burstMaxGapMs
    );
  };

  private readonly onPageResponse = (): void => {
    this.markResponse((click) => {
      click.gotResponse = true;
    });
  };

  private readonly onScroll = (): void => {
    this.lastScrollTime = monoNow();
    this.markResponse((click) => {
      click.gotResponse = true;
      click.scrolled = true;
    });
  };

  private readonly onError = (event: ErrorEvent): void => {
    const error = event.error instanceof Error ? event.error : undefined;
    this.markError(error ? `${error.message} ${error.name} ${error.stack}` : event.message);
  };

  private readonly onUnhandledRejection = (event: PromiseRejectionEvent): void => {
    const reason = event.reason;
    this.markError(reason instanceof Error ? `${reason.message} ${reason.name} ${reason.stack}` : String(reason));
  };

  initialize(): void {
    this.thresholds = resolveFrustrationThresholds(this.config.frustrationInstrumentation, (message) =>
      this.logWarn(message)
    );

    this.responseSub = new Observable()
      .merge(monitorDomMutations(), monitorHttpRequests(), monitorPerformanceEntries(), monitorUrlChanges())
      .filter((msg) => !isRequestEndMessage(msg))
      .subscribe(this.onPageResponse);

    window.addEventListener('pointerdown', this.onPointerDown, listenerOptions);
    window.addEventListener('click', this.onClick, listenerOptions);
    window.addEventListener('input', this.onPageResponse, listenerOptions);
    window.addEventListener('scroll', this.onScroll, listenerOptions);
    window.addEventListener('error', this.onError);
    window.addEventListener('unhandledrejection', this.onUnhandledRejection);
  }

  destroy(): void {
    this.responseSub?.unsubscribe();
    this.stopExpandedObservation?.();

    window.removeEventListener('pointerdown', this.onPointerDown, listenerOptions);
    window.removeEventListener('click', this.onClick, listenerOptions);
    window.removeEventListener('input', this.onPageResponse, listenerOptions);
    window.removeEventListener('scroll', this.onScroll, listenerOptions);
    window.removeEventListener('error', this.onError);
    window.removeEventListener('unhandledrejection', this.onUnhandledRejection);

    window.clearTimeout(this.burstTid);
    this.flushTids.forEach((tid) => window.clearTimeout(tid));
    this.flushTids.clear();
    this.burst = [];
    this.clicksAwaitingResponse = [];
    this.pointerDown = undefined;
  }

  // Observe only the nearest disclosure control, and only until the next click or response deadline.
  // Changes before click capture, multiple transitions, and changes after the deadline are ambiguous.
  private observeExpandedChange(event: Event, target: Element, click: TrackedClick): void {
    const control =
      event
        .composedPath?.()
        .find((node): node is Element => node instanceof Element && node.hasAttribute('aria-expanded')) ??
      target.closest('[aria-expanded]');
    const initial = control?.getAttribute('aria-expanded');
    if (!control || (initial !== 'true' && initial !== 'false')) {
      return;
    }

    let id = this.expandedControlIds.get(control);
    if (id === undefined) {
      id = this.nextExpandedControlId++;
      this.expandedControlIds.set(control, id);
    }
    click.expandedControlId = id;
    click.expandedInitial = initial === 'true';
    let changes = 0;
    let valid = true;
    const process = (records: MutationRecord[]) => {
      if (records.length === 0) {
        return;
      }
      if (monoNow() - click.time > this.thresholds.responseWindowMs) {
        valid = false;
      }
      const values = [...records.map((record) => record.oldValue), control.getAttribute('aria-expanded')];
      for (let i = 0; i < records.length; i++) {
        const before = values[i];
        const after = values[i + 1];
        if ((before !== 'true' && before !== 'false') || (after !== 'true' && after !== 'false')) {
          valid = false;
        } else if (before !== after) {
          changes++;
        }
      }
      click.expandedChanged = valid && changes === 1 && values[values.length - 1] !== initial;
    };
    const observer = new MutationObserver(process);
    observer.observe(control, { attributes: true, attributeFilter: ['aria-expanded'], attributeOldValue: true });
    const stop = () => {
      process(observer.takeRecords());
      if (click.expandedChanged) {
        click.gotResponse = true;
      }
      observer.disconnect();
      window.clearTimeout(tid);
      this.stopExpandedObservation = undefined;
    };
    const tid = window.setTimeout(stop, this.thresholds.responseWindowMs);
    this.stopExpandedObservation = stop;
  }

  private markResponse(mark: (click: TrackedClick) => void): void {
    const now = monoNow();
    this.lastResponseTime = now;
    this.pruneClicksAwaitingResponse(now);
    this.clicksAwaitingResponse.forEach(mark);
  }

  private pruneClicksAwaitingResponse(now: number): void {
    const { responseWindowMs } = this.thresholds;
    this.clicksAwaitingResponse = this.clicksAwaitingResponse.filter((click) => now - click.time <= responseWindowMs);
  }

  private markError(message: string): void {
    const click = this.burst[this.burst.length - 1];
    if (click && !shouldIgnoreEvent(this.config.ignoreErrors ?? [], message)) {
      click.threwError = true;
    }
  }

  private flushBurst(delay: number): void {
    const clicks = this.burst;
    this.burst = [];
    window.clearTimeout(this.burstTid);

    const tid = window.setTimeout(() => {
      this.flushTids.delete(tid);
      detectFrustrationSignals(clicks, this.thresholds).forEach((signal) => this.report(signal));
    }, delay);
    this.flushTids.add(tid);
  }

  // Ids and classes can hold user data, so the element is only named by the user action name a developer gave it
  private getUserActionName(element: Element): { userActionName?: string } {
    const attributeName = normalizeDataAttributeName(
      this.config.userActionsInstrumentation?.dataAttributeName ?? userActionDataAttribute
    );
    const userActionName = element.closest(`[${attributeName}]`)?.getAttribute(attributeName);

    return userActionName ? { userActionName } : {};
  }

  private report({ type, click, clickCount, durationMs }: FrustrationSignal): void {
    this.api.pushEvent(
      `faro.frustration.${type}`,
      {
        target: click.target.tagName.toLowerCase(),
        elementPath: click.elementPath,
        ...(click.userActionName ? { userActionName: click.userActionName } : {}),
        clickCount: String(clickCount),
        clientX: String(click.clientX),
        clientY: String(click.clientY),
        ...(type === 'rage_click' ? { durationMs: String(Math.round(durationMs)) } : {}),
      },
      undefined,
      // Signals are reported after the burst ends, so the timestamp is set to the click. Repeated signals on the
      // same element are separate frustrations and must not be deduplicated.
      { timestampOverwriteMs: click.timestamp, skipDedupe: true }
    );
  }
}

function resolveClickTarget(event: Event): Element | undefined {
  // Clicks inside an open shadow root are retargeted to the host element
  const target = event.composedPath?.()[0] ?? event.target;
  return target instanceof Element ? target : undefined;
}

function getSelectionText(): string {
  return window.getSelection?.()?.toString() ?? '';
}

// Describe the click location without collecting text, IDs, classes, or attribute values.
// Capture this on click because the DOM may change before the signal is reported.
function getElementPath(target: Element): string {
  const parts: string[] = [];
  let element: Element | null = target;
  let depth = 0;
  let crossedShadowRoot = false;

  while (element && depth < MAX_ELEMENT_PATH_DEPTH) {
    if (crossedShadowRoot) {
      parts.push('::shadow');
    }

    const root: Node = element.getRootNode();
    const shadowRoot: ShadowRoot | null = typeof ShadowRoot !== 'undefined' && root instanceof ShadowRoot ? root : null;
    const parent: Element | ShadowRoot | null = element.parentElement ?? shadowRoot;
    const tagName = element.tagName;
    const position = getSiblingPosition(element, parent);
    parts.push(`${tagName.toLowerCase()}${position}`);
    depth++;

    crossedShadowRoot = shadowRoot !== null && parent === shadowRoot;
    if (shadowRoot && crossedShadowRoot) {
      element = shadowRoot.host;
    } else {
      element = element.parentElement;
    }
  }

  let truncated = element !== null;
  const path = () => [...parts].reverse().join(' > ');

  while (parts.length > 1 && (truncated ? TRUNCATED_PATH_PREFIX.length : 0) + path().length > MAX_ELEMENT_PATH_LENGTH) {
    parts.pop();
    if (parts[parts.length - 1] === '::shadow') {
      parts.pop();
    }
    truncated = true;
  }

  if (path().length + (truncated ? TRUNCATED_PATH_PREFIX.length : 0) > MAX_ELEMENT_PATH_LENGTH) {
    parts[0] = `${parts[0]!.slice(0, MAX_ELEMENT_PATH_LENGTH - TRUNCATED_PATH_PREFIX.length - 3)}...`;
    truncated = true;
  }

  return `${truncated ? TRUNCATED_PATH_PREFIX : ''}${path()}`;
}

function getSiblingPosition(element: Element, parent: Element | ShadowRoot | null): string {
  let sibling = parent?.firstElementChild ?? null;
  let scanned = 0;
  let sameTagCount = 0;
  let position = 0;

  while (sibling && scanned < MAX_ELEMENT_PATH_SIBLINGS) {
    if (sibling.tagName === element.tagName) {
      sameTagCount++;
    }
    if (sibling === element) {
      position = sameTagCount;
    }
    scanned++;
    if (scanned === MAX_ELEMENT_PATH_SIBLINGS) {
      break;
    }
    sibling = sibling.nextElementSibling;
  }

  // Beyond the scan budget, omit the ordinal instead of guessing. At the boundary,
  // retain a known ordinal even if we cannot establish whether the tag is unique.
  return position > 0 && (sameTagCount > 1 || scanned === MAX_ELEMENT_PATH_SIBLINGS) ? `:nth-of-type(${position})` : '';
}
