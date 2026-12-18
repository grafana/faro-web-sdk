import type { UserActionInternalInterface } from '../api';
import * as publicAPI from '../index';
import { initializeFaro } from '../initialize';
import type { Metas } from '../metas';
import { mockConfig, MockTransport } from '../testUtils';
import { TransportItemType } from '../transports';

import { getInternalMetas, type InternalMetas } from './metas';

describe('internal metas', () => {
  it('keeps coordination hooks off the public Metas type and object', () => {
    const { metas } = initializeFaro(mockConfig());
    getInternalMetas(metas);
    const internalKeys: Array<Exclude<keyof InternalMetas, keyof Metas>> = [
      'addSessionUpdateListener',
      'removeSessionUpdateListener',
      'notifySessionUpdate',
      'shouldCapture',
      'addCaptureFilter',
      'removeCaptureFilter',
      'setInterceptor',
      'intercept',
      'addSessionCreatedListener',
      'notifySessionCreated',
      'getSessionSamplingState',
      'getSessionSamplingView',
      'setSessionSamplingView',
      'addSessionSamplingListener',
      'captureActionItem',
      'flushActionItems',
    ];

    for (const key of internalKeys) {
      expect(key in metas).toBe(false);
    }
    expect(publicAPI).not.toHaveProperty('getInternalMetas');
  });

  it.each([false, true])('allows a deferred interceptor with batching %s', async (enabled) => {
    const transport = new MockTransport();
    const { api, metas } = initializeFaro(
      mockConfig({ transports: [transport], batching: { enabled, sendTimeout: 0, itemLimit: 1 } })
    );
    const held: Array<() => void> = [];
    const release = getInternalMetas(metas).setInterceptor((item, next) => held.push(() => next(item)));

    api.pushEvent('held');
    expect(transport.items).toHaveLength(0);
    await new Promise((resolve) => setTimeout(resolve, 0));
    held[0]?.();
    expect(transport.items).toHaveLength(1);

    release();
    const drop = getInternalMetas(metas).setInterceptor(() => undefined);
    api.pushEvent('dropped');
    expect(transport.items).toHaveLength(1);

    drop();
    api.pushEvent('plain');
    expect(transport.items).toHaveLength(2);
  });

  it('enriches a copied item after approval and does not send twice', () => {
    const transport = new MockTransport();
    const { api, metas } = initializeFaro(mockConfig({ transports: [transport] }));
    const internal = getInternalMetas(metas);
    internal.setInterceptor(
      (item, next) => {
        next({ ...item, payload: { ...item.payload } });
        next(item);
      },
      { interceptUserActions: true }
    );
    const action = api.startUserAction('submit') as UserActionInternalInterface;
    api.pushEvent('clicked');
    expect(transport.items).toHaveLength(0);
    action.end();
    internal.flushActionItems();
    const clicked = transport.items.filter((item) => 'name' in item.payload && item.payload.name === 'clicked');
    expect(clicked).toHaveLength(1);
    expect(clicked[0]?.payload).toMatchObject({ action: { name: 'submit' } });
  });

  it('notifies session creation listeners and removes them', () => {
    const { metas } = initializeFaro(mockConfig());
    const listener = jest.fn();
    const internal = getInternalMetas(metas);
    const remove = internal.addSessionCreatedListener(listener);
    internal.notifySessionCreated({ sessionId: 'one' }, 'start');
    expect(internal.getSessionSamplingState('one')).toBeUndefined();
    remove();
    internal.notifySessionCreated({ sessionId: 'two' }, 'rotate');
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith({ session: { sessionId: 'one' }, reason: 'start' });
  });

  it('normalizes legacy and adaptive session sampling states', () => {
    const { metas } = initializeFaro(mockConfig());
    const internal = getInternalMetas(metas);

    internal.notifySessionCreated({ sessionId: 'legacy-kept', sampling: { kept: true } }, 'start');
    expect(internal.getSessionSamplingState('legacy-kept')).toEqual({ outcome: 'kept' });

    internal.notifySessionCreated(
      { sessionId: 'pending', sampling: { outcome: 'pending', replay: 'dropped' } },
      'start'
    );
    expect(internal.getSessionSamplingState('pending')).toEqual({ outcome: 'pending', replay: 'dropped' });

    internal.notifySessionCreated({ sessionId: 'invalid', sampling: { kept: 'yes' } }, 'start');
    expect(internal.getSessionSamplingState('invalid')).toBeUndefined();

    internal.addSessionCreatedListener(({ session }) => {
      session.sampling = { outcome: 'dropped' };
    });
    internal.notifySessionCreated({ sessionId: 'listener-updated', sampling: { outcome: 'pending' } }, 'start');
    expect(internal.getSessionSamplingState('listener-updated')).toEqual({ outcome: 'dropped' });
  });

  it('allows one interceptor owner at a time and cleanup only releases its own interceptor', () => {
    const { metas } = initializeFaro(mockConfig());
    const internal = getInternalMetas(metas);
    const first = () => undefined;
    const release = internal.setInterceptor(first);

    expect(() => internal.setInterceptor(() => undefined)).toThrow('A transport interceptor is already installed');
    release();
    expect(() => internal.setInterceptor(() => undefined)).not.toThrow();
  });

  it.each([false, true])('does not deliver a held item released while paused with batching %s', async (enabled) => {
    const transport = new MockTransport();
    const faro = initializeFaro(
      mockConfig({ transports: [transport], batching: { enabled, sendTimeout: 0, itemLimit: 1 } })
    );
    let release: (() => void) | undefined;
    getInternalMetas(faro.metas).setInterceptor((_item, next) => {
      release = () => next(_item);
    });

    faro.api.pushEvent('held');
    faro.pause();
    release?.();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(transport.items).toEqual([]);
  });

  it('isolates capture filters and session update listeners between SDK instances', () => {
    const firstTransport = new MockTransport();
    const secondTransport = new MockTransport();
    const first = initializeFaro(mockConfig({ transports: [firstTransport] }));
    const second = initializeFaro(mockConfig({ transports: [secondTransport] }));
    const firstListener = jest.fn();
    const secondListener = jest.fn();
    getInternalMetas(first.metas).addCaptureFilter(() => false);
    getInternalMetas(first.metas).addSessionUpdateListener(firstListener);
    getInternalMetas(second.metas).addSessionUpdateListener(secondListener);

    first.api.setSession({ id: 'first' });
    first.api.pushEvent('first-event');
    second.api.setSession({ id: 'second' });
    second.api.pushEvent('second-event');

    expect(firstListener.mock.calls).toEqual([[{ type: 'replace', session: { id: 'first' }, overrides: undefined }]]);
    expect(secondListener.mock.calls).toEqual([[{ type: 'replace', session: { id: 'second' }, overrides: undefined }]]);
    expect(firstTransport.items).toEqual([]);
    expect(secondTransport.items).toHaveLength(1);
    expect(secondTransport.items[0]?.meta.session?.id).toBe('second');
  });

  it('filters signals before deduplication and buffering while allowing metadata updates', () => {
    const transport = new MockTransport();
    const { api, metas, transports } = initializeFaro(mockConfig({ transports: [transport] }));
    const filter = () => false;
    const secondFilter = () => false;
    const error = new Error('same error');
    const pushSignals = () => {
      api.pushEvent('same event');
      api.pushLog(['same log']);
      api.pushMeasurement({ type: 'same measurement', values: { count: 1 } });
      api.pushError(error);
      api.pushTraces({ resourceSpans: [] });
      // Extensions can bypass the public push APIs.
      transports.execute({ type: TransportItemType.TRACE, payload: { resourceSpans: [] }, meta: metas.value });
    };
    getInternalMetas(metas).addCaptureFilter(filter);
    getInternalMetas(metas).addCaptureFilter(secondFilter);
    api.setSession({ id: 'updated-while-filtered' });
    pushSignals();
    expect(api.getSession()?.id).toBe('updated-while-filtered');
    expect(transport.items).toEqual([]);

    getInternalMetas(metas).removeCaptureFilter(filter);
    pushSignals();
    expect(transport.items).toEqual([]);

    getInternalMetas(metas).removeCaptureFilter(secondFilter);
    pushSignals();
    expect(transport.items).toHaveLength(6);
    expect(transport.items.every((item) => item.meta.session?.id === 'updated-while-filtered')).toBe(true);
    pushSignals();
    // Traces are not deduplicated. The four other signals still are.
    expect(transport.items).toHaveLength(8);
  });
});
