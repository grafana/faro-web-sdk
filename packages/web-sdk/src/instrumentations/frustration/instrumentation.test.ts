import { initializeFaro, Observable } from '@grafana/faro-core';
import type { EventEvent, TransportItem } from '@grafana/faro-core';
import { mockConfig, MockTransport } from '@grafana/faro-core/src/testUtils';

import { MESSAGE_TYPE_DOM_MUTATION, MESSAGE_TYPE_HTTP_REQUEST_END } from '../_internal/monitors/const';
import { __resetUrlChangeMonitorForTests } from '../_internal/monitors/urlChangeMonitor';

import { FrustrationInstrumentation } from './instrumentation';

let http$: Observable<any>;
let dom$: Observable<any>;
let perf$: Observable<any>;

jest.useFakeTimers();

jest.mock('../_internal/monitors/domMutationMonitor', () => ({
  monitorDomMutations: () => dom$,
}));

jest.mock('../_internal/monitors/httpRequestMonitor', () => ({
  monitorHttpRequests: () => http$,
}));

jest.mock('../_internal/monitors/performanceEntriesMonitor', () => ({
  monitorPerformanceEntries: () => perf$,
}));

describe('FrustrationInstrumentation', () => {
  let instrumentation: FrustrationInstrumentation;
  let transport: MockTransport;
  let button: HTMLButtonElement;

  function setup(config: Parameters<typeof mockConfig>[0] = {}) {
    transport = new MockTransport();
    instrumentation = new FrustrationInstrumentation();
    initializeFaro(mockConfig({ transports: [transport], instrumentations: [instrumentation], ...config }));
  }

  function events() {
    return (transport.items as Array<TransportItem<EventEvent>>).map((item) => item.payload);
  }

  function click(target: Element = button, { clientX = 10, clientY = 10 } = {}) {
    target.dispatchEvent(new Event('pointerdown', { bubbles: true, composed: true }));
    target.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true, clientX, clientY }));
  }

  function domMutation() {
    dom$.notify({ type: MESSAGE_TYPE_DOM_MUTATION });
  }

  beforeEach(() => {
    http$ = new Observable();
    dom$ = new Observable();
    perf$ = new Observable();

    button = document.createElement('button');
    button.id = 'save';
    button.className = 'btn primary';
    document.body.appendChild(button);
  });

  afterEach(() => {
    instrumentation?.destroy();
    __resetUrlChangeMonitorForTests();
    window.history.replaceState({}, '', '/');
    jest.clearAllTimers();
    jest.restoreAllMocks();
    document.body.innerHTML = '';
  });

  it('does not report clicks that cause page activity', () => {
    setup();

    click();
    domMutation();
    jest.advanceTimersByTime(2000);

    expect(events()).toEqual([]);
  });

  it('counts a URL change within the response window as a response', () => {
    setup();

    click();
    jest.advanceTimersByTime(50);
    window.history.pushState({}, '', '/destination');
    jest.advanceTimersByTime(2000);

    expect(events()).toEqual([]);
  });

  it('does not count a late URL change as a response', () => {
    setup();

    click();
    jest.advanceTimersByTime(150);
    window.history.pushState({}, '', '/destination');
    jest.advanceTimersByTime(2000);

    expect(events().map(({ name }) => name)).toEqual(['faro.frustration.dead_click']);
  });

  it('does not count a history update that leaves the URL unchanged as a response', () => {
    setup();

    click();
    window.history.pushState({}, '', window.location.href);
    jest.advanceTimersByTime(2000);

    expect(events().map(({ name }) => name)).toEqual(['faro.frustration.dead_click']);
  });

  it('reports a click without page activity as a dead click', () => {
    setup();

    click();
    jest.advanceTimersByTime(2000);

    expect(events()).toEqual([
      expect.objectContaining({
        name: 'faro.frustration.dead_click',
        attributes: {
          target: 'button',
          elementPath: 'html > body > button',
          clickCount: '1',
          clientX: '10',
          clientY: '10',
        },
      }),
    ]);
  });

  it('reports repeated dead clicks on the same element separately', () => {
    setup();

    click();
    jest.advanceTimersByTime(2000);
    click();
    jest.advanceTimersByTime(2000);

    expect(events().map(({ name }) => name)).toEqual(['faro.frustration.dead_click', 'faro.frustration.dead_click']);
  });

  it('timestamps a signal with the time of the click instead of the time it is reported', () => {
    setup();
    const clickedAt = Date.now();

    click();
    jest.advanceTimersByTime(2000);

    expect(events()[0]?.timestamp).toBe(new Date(clickedAt).toISOString());
  });

  it('reports a click as dead when the page activity starts too late', () => {
    setup();

    click();
    jest.advanceTimersByTime(150);
    domMutation();
    jest.advanceTimersByTime(2000);

    expect(events().map(({ name }) => name)).toEqual(['faro.frustration.dead_click']);
  });

  it('does not count ending http requests as page activity', () => {
    setup();

    click();
    http$.notify({ type: MESSAGE_TYPE_HTTP_REQUEST_END, request: { requestId: '1' } });
    jest.advanceTimersByTime(2000);

    expect(events().map(({ name }) => name)).toEqual(['faro.frustration.dead_click']);
  });

  it('does not report a dead click when the page reacts on pointerdown', () => {
    setup();

    button.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    domMutation();
    button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    jest.advanceTimersByTime(2000);

    expect(events()).toEqual([]);
  });

  it.each([
    ['a text input', '<input type="text" />', 'input'],
    ['a link', '<a href="#foo"><span>link</span></a>', 'span'],
    ['a label of a text input', '<label for="name">Name</label><input id="name" />', 'label'],
    [
      'the content of a label of a text input',
      '<label for="name"><span>Name</span></label><input id="name" />',
      'span',
    ],
    ['the content of a label wrapping a text input', '<label><span>Name</span><input /></label>', 'span'],
  ])('does not report dead clicks on %s', (_, html, selector) => {
    setup();
    document.body.innerHTML = html;

    click(document.querySelector(selector)!);
    jest.advanceTimersByTime(2000);

    expect(events()).toEqual([]);
  });

  it('does not report dead clicks that change the text selection', () => {
    setup();
    let selection = '';
    jest.spyOn(window, 'getSelection').mockImplementation(() => ({ toString: () => selection }) as Selection);

    button.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    selection = 'selected text';
    button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    jest.advanceTimersByTime(2000);

    expect(events()).toEqual([]);
  });

  it('does not report successful repeated disclosure toggles as frustration', () => {
    setup();
    button.setAttribute('aria-expanded', 'false');
    button.innerHTML = '<span>Details</span>';
    button.addEventListener('click', () => {
      button.setAttribute('aria-expanded', String(button.getAttribute('aria-expanded') === 'false'));
      domMutation();
    });

    for (let i = 0; i < 3; i++) {
      click(button.querySelector('span')!);
      jest.advanceTimersByTime(250);
    }
    jest.advanceTimersByTime(2000);

    expect(events()).toEqual([]);
  });

  it.each(['stops responding', 'throws an error', 'changes too late', 'changes another attribute'])(
    'reports rage when a disclosure %s',
    (scenario) => {
      setup();
      button.setAttribute('aria-expanded', 'false');
      let count = 0;
      button.addEventListener('click', () => {
        count++;
        const toggle = () =>
          button.setAttribute('aria-expanded', String(button.getAttribute('aria-expanded') === 'false'));
        if (scenario === 'changes another attribute') {
          button.setAttribute('aria-label', String(count));
        } else if (scenario === 'changes too late') {
          window.setTimeout(toggle, 150);
        } else if (scenario !== 'stops responding' || count < 3) {
          toggle();
        }
        if (scenario === 'throws an error' && count === 3) {
          window.dispatchEvent(new ErrorEvent('error', { message: 'synthetic error' }));
        }
        domMutation();
      });
      for (let i = 0; i < 3; i++) {
        click();
        jest.advanceTimersByTime(250);
      }
      jest.advanceTimersByTime(2000);
      expect(events().map(({ name }) => name)).toEqual(['faro.frustration.rage_click']);
    }
  );

  it.each([false, true])('handles observer callbacks with multiple transitions: %s', async (multiple) => {
    setup();
    button.setAttribute('aria-expanded', 'false');
    for (let i = 0; i < 3; i++) {
      click();
      button.setAttribute('aria-expanded', String(button.getAttribute('aria-expanded') === 'false'));
      await Promise.resolve();
      if (multiple) {
        button.setAttribute('aria-expanded', String(button.getAttribute('aria-expanded') === 'false'));
        await Promise.resolve();
      }
      jest.advanceTimersByTime(250);
    }
    jest.advanceTimersByTime(2000);
    expect(events().map(({ name }) => name)).toEqual(multiple ? ['faro.frustration.rage_click'] : []);
  });

  it.each([false, true])('distinguishes redundant writes from real transitions: %s', async (multiple) => {
    setup();
    button.setAttribute('aria-expanded', 'false');
    button.addEventListener('click', () => {
      const next = String(button.getAttribute('aria-expanded') === 'false');
      button.setAttribute('aria-expanded', next);
      if (multiple) {
        button.setAttribute('aria-expanded', String(next === 'false'));
      }
      button.setAttribute('aria-expanded', next);
    });
    for (let i = 0; i < 3; i++) {
      click();
      await Promise.resolve();
      jest.advanceTimersByTime(250);
    }
    jest.advanceTimersByTime(2000);
    expect(events().map(({ name }) => name)).toEqual(multiple ? ['faro.frustration.rage_click'] : []);
  });

  it('observes a disclosure on the host of a clicked shadow element', async () => {
    setup();
    const host = document.createElement('div');
    host.setAttribute('aria-expanded', 'false');
    const inner = document.createElement('span');
    host.attachShadow({ mode: 'open' }).appendChild(inner);
    document.body.appendChild(host);
    host.addEventListener('click', () => {
      host.setAttribute('aria-expanded', String(host.getAttribute('aria-expanded') === 'false'));
    });
    for (let i = 0; i < 3; i++) {
      inner.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true }));
      await Promise.resolve();
      jest.advanceTimersByTime(250);
    }
    jest.advanceTimersByTime(2000);
    expect(events()).toEqual([]);
  });

  it('reports rage when a disclosure resets between clicks', () => {
    setup();
    button.setAttribute('aria-expanded', 'false');
    button.addEventListener('click', () => {
      button.setAttribute('aria-expanded', 'true');
      window.setTimeout(() => button.setAttribute('aria-expanded', 'false'), 130);
    });
    for (let i = 0; i < 3; i++) {
      click();
      jest.advanceTimersByTime(190);
    }
    jest.advanceTimersByTime(2000);
    expect(events().map(({ name }) => name)).toEqual(['faro.frustration.rage_click']);
  });

  it('does not credit changes observed after a blocked response window', () => {
    setup();
    let now = 0;
    jest.spyOn(performance, 'now').mockImplementation(() => now);
    button.setAttribute('aria-expanded', 'false');
    button.addEventListener('click', () => {
      now += 140;
      button.setAttribute('aria-expanded', String(button.getAttribute('aria-expanded') === 'false'));
    });
    for (let i = 0; i < 3; i++) {
      click();
      jest.advanceTimersByTime(250);
      now += 110;
    }
    jest.advanceTimersByTime(2000);
    expect(events().map(({ name }) => name)).toEqual(['faro.frustration.rage_click']);
  });

  it('does not credit a disclosure change after the next click', () => {
    setup({ frustrationInstrumentation: { responseWindowMs: 300 } });
    button.setAttribute('aria-expanded', 'false');
    button.addEventListener('click', () => {
      window.setTimeout(() => {
        button.setAttribute('aria-expanded', String(button.getAttribute('aria-expanded') === 'false'));
      }, 180);
    });
    for (let i = 0; i < 3; i++) {
      click();
      jest.advanceTimersByTime(120);
    }
    jest.advanceTimersByTime(2000);
    expect(events().map(({ name }) => name)).toEqual(['faro.frustration.rage_click']);
  });

  it('accepts asynchronous disclosure toggles within a configured response window over a long burst', () => {
    setup({ frustrationInstrumentation: { responseWindowMs: 300 } });
    button.setAttribute('aria-expanded', 'false');
    button.addEventListener('click', () => {
      window.setTimeout(() => {
        button.setAttribute('aria-expanded', String(button.getAttribute('aria-expanded') === 'false'));
      }, 150);
    });
    for (let i = 0; i < 5; i++) {
      click();
      jest.advanceTimersByTime(250);
    }
    jest.advanceTimersByTime(2000);
    expect(events()).toEqual([]);
  });

  it('reports a burst of clicks as a single rage click', () => {
    setup();

    for (let i = 0; i < 5; i++) {
      click();
      domMutation();
      jest.advanceTimersByTime(200);
    }
    jest.advanceTimersByTime(2000);

    expect(events()).toEqual([
      expect.objectContaining({
        name: 'faro.frustration.rage_click',
        attributes: {
          target: 'button',
          elementPath: 'html > body > button',
          clickCount: '5',
          clientX: '10',
          clientY: '10',
          durationMs: '800',
        },
      }),
    ]);
  });

  it('reports a burst of clicks without page activity only as a rage click', () => {
    setup();

    click();
    click();
    click();
    jest.advanceTimersByTime(2000);

    expect(events().map(({ name }) => name)).toEqual(['faro.frustration.rage_click']);
  });

  it('does not report slow repeated clicks as a rage click', () => {
    setup();

    for (let i = 0; i < 3; i++) {
      click();
      domMutation();
      jest.advanceTimersByTime(600);
    }
    jest.advanceTimersByTime(2000);

    expect(events()).toEqual([]);
  });

  it('does not report clicks on different targets as a rage click', () => {
    setup();
    const other = document.createElement('div');
    document.body.appendChild(other);

    [button, other, button].forEach((target) => {
      click(target);
      domMutation();
    });
    jest.advanceTimersByTime(2000);

    expect(events()).toEqual([]);
  });

  it('does not report clicks far apart as a rage click', () => {
    setup();

    [0, 150, 300].forEach((clientX) => {
      click(button, { clientX });
      domMutation();
    });
    jest.advanceTimersByTime(2000);

    expect(events()).toEqual([]);
  });

  it('does not report a rage click while the user scrolls', () => {
    setup();

    click();
    window.dispatchEvent(new Event('scroll'));
    click();
    click();
    jest.advanceTimersByTime(2000);

    expect(events()).toEqual([]);
  });

  it('does not report a rage click when the user scrolls between clicks', () => {
    setup();

    click();
    domMutation();
    jest.advanceTimersByTime(200);
    window.dispatchEvent(new Event('scroll'));
    jest.advanceTimersByTime(100);
    click();
    domMutation();
    jest.advanceTimersByTime(100);
    click();
    domMutation();
    jest.advanceTimersByTime(2000);

    expect(events()).toEqual([]);
  });

  it('describes sibling elements without sending their ids, classes, text, or labels', () => {
    setup();
    const second = document.createElement('button');
    second.id = 'account-123';
    second.className = 'private-class';
    second.textContent = 'Private button text';
    second.setAttribute('aria-label', 'Private label');
    document.body.appendChild(second);

    click(second);
    jest.advanceTimersByTime(2000);

    expect(events()[0]?.attributes?.['elementPath']).toBe('html > body > button:nth-of-type(2)');
    expect(JSON.stringify(events())).not.toMatch(/save|btn|primary|account-123|private-class|Private/);
  });

  it('captures the element path before the DOM changes', () => {
    setup();
    const second = document.createElement('button');
    second.setAttribute('data-faro-user-action-name', 'save-settings');
    document.body.appendChild(second);

    click(second);
    second.remove();
    jest.advanceTimersByTime(2000);

    expect(events()[0]?.attributes?.['elementPath']).toBe('html > body > button:nth-of-type(2)');
    expect(events()[0]?.attributes?.['userActionName']).toBe('save-settings');
  });

  it('describes a click inside a shadow root', () => {
    setup();
    const host = document.createElement('div');
    const shadowButton = document.createElement('button');
    host.attachShadow({ mode: 'open' }).appendChild(shadowButton);
    document.body.appendChild(host);

    click(shadowButton);
    jest.advanceTimersByTime(2000);

    expect(events()[0]?.attributes?.['elementPath']).toBe('html > body > div > ::shadow > button');
  });

  it.each([false, true])('bounds sibling inspection and snapshots the fallback (shadow: %s)', (shadow) => {
    setup();
    const host = document.createElement('div');
    const parent = shadow ? host.attachShadow({ mode: 'open' }) : host;
    document.body.appendChild(host);
    const siblings = Array.from({ length: 1000 }, () => document.createElement('button'));
    siblings.forEach((sibling) => parent.appendChild(sibling));
    const children = jest.spyOn(parent, 'children', 'get');
    const beyondCap = jest.spyOn(siblings[99]!, 'nextElementSibling', 'get');
    const target = siblings[100]!;

    click(target);
    target.remove();
    jest.advanceTimersByTime(2000);

    expect(events()[0]?.attributes?.['elementPath']).toBe(`html > body > div > ${shadow ? '::shadow > ' : ''}button`);
    expect(children).not.toHaveBeenCalled();
    expect(beyondCap).not.toHaveBeenCalled();
  });

  it.each([false, true])('keeps exact same-tag ordinals at the scan boundary (shadow: %s)', (shadow) => {
    setup();
    const host = document.createElement('div');
    const parent = shadow ? host.attachShadow({ mode: 'open' }) : host;
    document.body.appendChild(host);
    for (let index = 0; index < 99; index++) {
      parent.appendChild(document.createElement(index % 2 === 0 ? 'span' : 'button'));
    }
    const target = document.createElement('button');
    parent.appendChild(target);
    parent.appendChild(document.createElement('button'));

    click(target);
    target.remove();
    jest.advanceTimersByTime(2000);

    expect(events()[0]?.attributes?.['elementPath']).toBe(
      `html > body > div > ${shadow ? '::shadow > ' : ''}button:nth-of-type(50)`
    );
  });

  it('keeps the closest eight elements in a deeply nested tree', () => {
    setup();
    const root = document.createElement('div');
    let parent = root;
    for (let index = 0; index < 11; index++) {
      const child = document.createElement('div');
      parent.appendChild(child);
      parent = child;
    }
    const nestedButton = document.createElement('button');
    parent.appendChild(nestedButton);
    document.body.appendChild(root);

    click(nestedButton);
    jest.advanceTimersByTime(2000);

    expect(events()[0]?.attributes?.['elementPath']).toBe(`... > ${'div > '.repeat(7)}button`);
  });

  it('limits the element path to 120 characters', () => {
    setup();
    const root = document.createElement('long-custom-element-name');
    let parent = root;
    for (let index = 0; index < 6; index++) {
      const child = document.createElement('long-custom-element-name');
      parent.appendChild(child);
      parent = child;
    }
    const nestedButton = document.createElement('button');
    parent.appendChild(nestedButton);
    document.body.appendChild(root);

    click(nestedButton);
    jest.advanceTimersByTime(2000);

    const elementPath = events()[0]?.attributes?.['elementPath'];
    expect(elementPath).toMatch(/^\.\.\. > .* > button$/);
    expect(elementPath!.length).toBeLessThanOrEqual(120);
  });

  it('limits a path even when the clicked tag alone exceeds 120 characters', () => {
    setup();
    const longTag = document.createElement(`x-${'a'.repeat(130)}`);
    document.body.appendChild(longTag);

    click(longTag);
    jest.advanceTimersByTime(2000);

    const elementPath = events()[0]?.attributes?.['elementPath'];
    expect(elementPath).toMatch(/^\.\.\. > x-a+\.\.\.$/);
    expect(elementPath!.length).toBe(120);
  });

  it('names the element by the closest user action name', () => {
    setup();
    button.innerHTML = '<span>Save</span>';
    button.setAttribute('data-faro-user-action-name', 'save-settings');

    click(button.querySelector('span')!);
    jest.advanceTimersByTime(2000);

    expect(events()[0]?.attributes).toEqual(
      expect.objectContaining({
        target: 'span',
        elementPath: 'html > body > button > span',
        userActionName: 'save-settings',
      })
    );
  });

  it('uses the configured user action data attribute', () => {
    setup({ userActionsInstrumentation: { dataAttributeName: 'data-track' } });
    button.setAttribute('data-track', 'save-settings');

    click();
    jest.advanceTimersByTime(2000);

    expect(events()[0]?.attributes).toEqual(expect.objectContaining({ userActionName: 'save-settings' }));
  });

  it('reports a click followed by an error as an error click', () => {
    setup();

    click();
    domMutation();
    window.dispatchEvent(new ErrorEvent('error', { error: new Error('boom'), message: 'boom' }));
    jest.advanceTimersByTime(2000);

    expect(events()).toEqual([
      expect.objectContaining({
        name: 'faro.frustration.error_click',
        attributes: {
          target: 'button',
          elementPath: 'html > body > button',
          clickCount: '1',
          clientX: '10',
          clientY: '10',
        },
      }),
    ]);
  });

  it('reports a click followed by an unhandled rejection as an error click', () => {
    setup();

    click();
    domMutation();
    const event = new Event('unhandledrejection') as PromiseRejectionEvent;
    Object.defineProperty(event, 'reason', { value: new Error('boom') });
    window.dispatchEvent(event);
    jest.advanceTimersByTime(2000);

    expect(events().map(({ name }) => name)).toEqual(['faro.frustration.error_click']);
  });

  it('does not report error clicks for ignored errors', () => {
    setup({ ignoreErrors: ['ResizeObserver loop'] });

    click();
    domMutation();
    window.dispatchEvent(new ErrorEvent('error', { message: 'ResizeObserver loop completed' }));
    jest.advanceTimersByTime(2000);

    expect(events()).toEqual([]);
  });

  it('does not report errors that happen long after a click', () => {
    setup();

    click();
    domMutation();
    jest.advanceTimersByTime(2000);
    window.dispatchEvent(new ErrorEvent('error', { error: new Error('boom'), message: 'boom' }));
    jest.advanceTimersByTime(2000);

    expect(events()).toEqual([]);
  });

  it('reports the previous click as soon as the user clicks somewhere else', () => {
    setup();
    const other = document.createElement('div');
    document.body.appendChild(other);

    click();
    jest.advanceTimersByTime(150);
    click(other);
    domMutation();
    jest.advanceTimersByTime(100);

    expect(events()).toEqual([
      expect.objectContaining({
        name: 'faro.frustration.dead_click',
        attributes: expect.objectContaining({ target: 'button' }),
      }),
    ]);
  });

  describe('configured thresholds', () => {
    it('reports slower clicks as a rage click with a larger burst gap', () => {
      setup({ frustrationInstrumentation: { burstMaxGapMs: 1500 } });

      for (let i = 0; i < 3; i++) {
        click();
        domMutation();
        jest.advanceTimersByTime(600);
      }
      jest.advanceTimersByTime(2000);

      expect(events().map(({ name }) => name)).toEqual(['faro.frustration.rage_click']);
    });

    it('reports clicks further apart as a rage click with a larger burst radius', () => {
      setup({ frustrationInstrumentation: { burstMaxRadiusPx: 200 } });

      [0, 150, 300].forEach((clientX) => {
        click(button, { clientX });
        domMutation();
      });
      jest.advanceTimersByTime(2000);

      expect(events().map(({ name }) => name)).toEqual(['faro.frustration.rage_click']);
    });

    it('needs more clicks for a rage click with a higher rage click threshold', () => {
      setup({ frustrationInstrumentation: { rageClickThreshold: 4 } });

      for (let i = 0; i < 3; i++) {
        click();
        domMutation();
      }
      jest.advanceTimersByTime(2000);
      expect(events()).toEqual([]);

      for (let i = 0; i < 4; i++) {
        click();
        domMutation();
      }
      jest.advanceTimersByTime(2000);
      expect(events()).toEqual([
        expect.objectContaining({
          name: 'faro.frustration.rage_click',
          attributes: expect.objectContaining({ clickCount: '4' }),
        }),
      ]);
    });

    it('accepts later page activity as a response with a longer response window', () => {
      setup({ frustrationInstrumentation: { responseWindowMs: 300 } });

      click();
      jest.advanceTimersByTime(150);
      domMutation();
      jest.advanceTimersByTime(2000);

      expect(events()).toEqual([]);
    });

    it('waits for the response window when it is longer than the burst gap', () => {
      setup({ frustrationInstrumentation: { responseWindowMs: 500, burstMaxGapMs: 100 } });

      click();
      jest.advanceTimersByTime(150);
      domMutation();
      jest.advanceTimersByTime(2000);

      expect(events()).toEqual([]);
    });

    it.each([
      { burstMaxGapMs: 0 },
      { burstMaxRadiusPx: -1 },
      { responseWindowMs: Number.NaN },
      { burstMaxGapMs: Number.POSITIVE_INFINITY },
      { rageClickThreshold: 1 },
      { rageClickThreshold: 2.5 },
    ])('falls back to the default for invalid option %o', (options) => {
      const warn = jest.spyOn(FrustrationInstrumentation.prototype, 'logWarn');
      setup({ frustrationInstrumentation: options });

      click();
      jest.advanceTimersByTime(150);
      domMutation();
      jest.advanceTimersByTime(2000);

      expect(warn).toHaveBeenCalledTimes(1);
      expect(events().map(({ name }) => name)).toEqual(['faro.frustration.dead_click']);
    });
  });

  it('subscribes to the shared page monitors on initialize and unsubscribes on destroy', () => {
    const subscriberCount = () =>
      [dom$, http$, perf$].map(
        (observable) => (observable as unknown as { subscribers: unknown[] }).subscribers.length
      );

    setup();
    expect(subscriberCount()).toEqual([1, 1, 1]);

    instrumentation.destroy();
    expect(subscriberCount()).toEqual([0, 0, 0]);
  });

  it('stops listening after destroy', () => {
    setup();

    instrumentation.destroy();
    click();
    jest.advanceTimersByTime(2000);

    expect(events()).toEqual([]);
  });
});
