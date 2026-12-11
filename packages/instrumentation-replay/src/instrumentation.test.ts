import {
  BaseTransport,
  genShortID,
  getTransportBody,
  initializeFaro,
  type TransportBody,
  type TransportItem,
} from '@grafana/faro-core';
import { mockConfig } from '@grafana/faro-core/src/testUtils';
import { EventType } from '@grafana/rrweb-types';

import { defaultMaskInputFn } from './const';
import { ReplayInstrumentation } from './instrumentation';
import { replayRecordingCheckpointKeyPrefix } from './recordingState';
import { MaskInputFn, ReplayInstrumentationOptions } from './types';

// Mock rrweb
jest.mock('@grafana/rrweb', () => {
  const record = Object.assign(jest.fn(), { takeFullSnapshot: jest.fn() });
  return { record };
});

class BatchedBodyTransport extends BaseTransport {
  readonly name = '@grafana/transport-batched-body-mock';
  readonly version = 'test';

  sentBodies: TransportBody[] = [];

  send(items: TransportItem | TransportItem[]): void {
    this.sentBodies.push(getTransportBody(Array.isArray(items) ? items : [items]));
  }

  override isBatched(): boolean {
    return true;
  }
}

function createSeededRandom(seed: number): () => number {
  let current = seed >>> 0;

  return () => {
    current = (Math.imul(current, 1_664_525) + 1_013_904_223) >>> 0;
    return current / 0x1_0000_0000;
  };
}

describe('ReplayInstrumentation', () => {
  let instrumentation: ReplayInstrumentation;
  let mockRecord: jest.Mock & { takeFullSnapshot: jest.Mock };
  let mockGetSession: jest.Mock;
  let mockAddListener: jest.Mock;
  let mockPushEvent: jest.Mock;
  const mockCapture = (callback?: () => void) => {
    const meta = { session: mockGetSession() };
    callback?.();
    return meta;
  };

  beforeEach(() => {
    jest.clearAllMocks();
    window.sessionStorage.clear();
    window.localStorage.clear();
    mockRecord = require('@grafana/rrweb').record;
    mockRecord.mockReturnValue(jest.fn());

    // Mock API and metas
    mockGetSession = jest.fn();
    mockAddListener = jest.fn();
    mockPushEvent = jest.fn();
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    if (instrumentation) {
      instrumentation.destroy();
    }
  });
  function initSampled(
    options?: ReplayInstrumentationOptions,
    sessionId: string = 'test-session'
  ): ReplayInstrumentation {
    const inst = new ReplayInstrumentation(options);
    mockGetSession.mockReturnValue({ id: sessionId, attributes: { isSampled: 'true' } });
    inst['api'] = { getSession: mockGetSession, pushEvent: mockPushEvent } as any;
    inst['metas'] = { addListener: mockAddListener, capture: mockCapture } as any;
    inst.initialize();
    return inst;
  }

  describe('replay limit response', () => {
    it('keeps the latch active across bounded timer rechecks and clears it after the UTC month changes', () => {
      jest.useFakeTimers({ now: new Date('2026-01-01T00:00:00Z') });
      const inst = initSampled();
      instrumentation = inst;
      inst['applyReplayLimit']();

      jest.advanceTimersByTime(2_147_000_000);
      expect(inst['replayLimitActive']).toBe(true);

      jest.setSystemTime(new Date('2026-02-01T00:00:00Z'));
      jest.advanceTimersByTime(2_147_000_000);
      expect(inst['replayLimitActive']).toBe(false);
    });

    it('keeps a newer month latch when an older expiry timer runs late', () => {
      jest.useFakeTimers({ now: new Date('2026-01-01T00:00:00Z') });
      const inst = initSampled();
      instrumentation = inst;
      inst['applyReplayLimit']();
      const key = inst['replayLimitStorageKey'];

      jest.advanceTimersByTime(2_147_000_000);
      jest.setSystemTime(new Date('2026-02-01T00:00:00Z'));
      inst['applyReplayLimit']();
      jest.advanceTimersByTime(2_147_000_000);

      expect(inst['replayLimitActive']).toBe(true);
      expect(window.localStorage.getItem(key)).toContain('2026-2');
    });

    it('clears an expired in-memory latch when localStorage reads fail', () => {
      jest.useFakeTimers({ now: new Date('2026-01-31T23:59:00Z') });
      const inst = initSampled();
      instrumentation = inst;
      inst['applyReplayLimit']();
      jest.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
        throw new Error('storage unavailable');
      });

      jest.setSystemTime(new Date('2026-02-01T00:00:00Z'));
      jest.advanceTimersByTime(60_001);

      expect(inst['replayLimitActive']).toBe(false);
      expect(inst['isRecording']).toBe(true);
      expect(mockRecord).toHaveBeenCalledTimes(2);
    });

    it('restores a current-month latch on reload and propagates storage events across instances', () => {
      const first = initSampled();
      first['applyReplayLimit']();
      const key = first['replayLimitStorageKey'];
      const storedValue = window.localStorage.getItem(key);
      first.destroy();

      mockRecord.mockClear();
      const reloaded = initSampled();
      expect(reloaded['replayLimitActive']).toBe(true);
      expect(mockRecord).not.toHaveBeenCalled();
      window.localStorage.removeItem(key);

      const sibling = initSampled();
      expect(sibling['replayLimitActive']).toBe(false);
      const storageEvent = new Event('storage') as StorageEvent;
      Object.defineProperties(storageEvent, { key: { value: key }, newValue: { value: storedValue } });
      window.dispatchEvent(storageEvent);
      expect(sibling['replayLimitActive']).toBe(true);
      expect(mockRecord).toHaveBeenCalledTimes(1);
      expect(mockPushEvent.mock.calls.filter(([name]) => name === 'faro.session_recording.limited')).toHaveLength(1);

      reloaded.destroy();
      instrumentation = sibling;
    });

    it('ignores stale peer notifications from a previous UTC month', () => {
      jest.useFakeTimers({ now: new Date('2026-02-01T00:00:00Z') });
      const inst = initSampled();
      instrumentation = inst;
      const key = inst['replayLimitStorageKey'];
      const staleState = { limitedAt: Date.parse('2026-01-01T00:00:00Z'), monthKey: '2026-1' };
      const storageEvent = new Event('storage') as StorageEvent;
      Object.defineProperties(storageEvent, { key: { value: key }, newValue: { value: JSON.stringify(staleState) } });
      window.dispatchEvent(storageEvent);
      inst['replayLimitMessageListener']({ data: staleState } as MessageEvent);

      expect(inst['replayLimitActive']).toBe(false);
      expect(mockRecord).toHaveBeenCalledTimes(1);
      expect(mockPushEvent.mock.calls.filter(([name]) => name === 'faro.session_recording.limited')).toHaveLength(0);
    });

    it('rechecks the persisted latch before restarting from BFCache and starts a fresh recording after rollover', async () => {
      jest.useFakeTimers({ now: new Date('2026-01-31T23:59:00Z') });
      const inst = initSampled();
      instrumentation = inst;
      const key = inst['replayLimitStorageKey'];
      const originalRecordingId = inst['recordingState']!.recordingId;
      const stop = mockRecord.mock.results[0]!.value as jest.Mock;
      inst['pageHideListener']();
      window.localStorage.setItem(
        key,
        JSON.stringify({
          limitedAt: Date.now(),
          monthKey: '2026-1',
        })
      );
      inst['pageShowListener']({ persisted: true } as PageTransitionEvent);

      expect(stop).toHaveBeenCalledTimes(1);
      expect(inst['replayLimitActive']).toBe(true);
      expect(mockRecord).toHaveBeenCalledTimes(1);
      expect(mockPushEvent.mock.calls.filter(([name]) => name === 'faro.session_recording.started')).toHaveLength(1);

      jest.setSystemTime(new Date('2026-02-01T00:00:00Z'));
      await jest.advanceTimersByTimeAsync(60_001);

      expect(inst['recordingState']!.recordingId).not.toBe(originalRecordingId);
    });

    it('stops capture and emits one Faro event when the replay limit is reached', () => {
      let onLimit: ((limited: boolean) => void) | undefined;
      const addBeforeSendHooks = jest.fn();
      const transport = {
        addReplayLimitStateListener: (listener: (limited: boolean) => void) => {
          onLimit = listener;
          return jest.fn();
        },
        getReplayLimitScope: () => 'https://collector.example/collect',
      };
      const inst = new ReplayInstrumentation();
      mockGetSession.mockReturnValue({ id: 'limit-session', attributes: { isSampled: 'true' } });
      inst['api'] = { getSession: mockGetSession, pushEvent: mockPushEvent } as any;
      inst['metas'] = { addListener: mockAddListener, capture: mockCapture } as any;
      inst['transports'] = {
        transports: [transport],
        addBeforeSendHooks,
      } as any;
      inst.initialize();
      const stop = mockRecord.mock.results[0]!.value as jest.Mock;
      onLimit!(true);
      onLimit!(true);
      expect(stop).toHaveBeenCalledTimes(1);
      expect(addBeforeSendHooks).not.toHaveBeenCalled();
      const limitEventIndexes = mockPushEvent.mock.calls.flatMap(([name], index) =>
        name === 'faro.session_recording.limited' ? [index] : []
      );
      expect(limitEventIndexes).toHaveLength(1);
      expect(mockPushEvent.mock.calls[limitEventIndexes[0]!]).toEqual([
        'faro.session_recording.limited',
        { reason: 'usage_limit' },
      ]);
      expect(stop.mock.invocationCallOrder[0]).toBeLessThan(
        mockPushEvent.mock.invocationCallOrder[limitEventIndexes[0]!]!
      );
      instrumentation = inst;
    });

    it('does not resume capture after month rollover when the app had manually paused replay', async () => {
      jest.useFakeTimers({ now: new Date('2026-01-31T23:59:00Z') });
      mockRecord.mockReturnValue(jest.fn());
      const inst = initSampled();
      instrumentation = inst;
      inst.pauseRecording();

      inst['applyReplayLimit']();
      jest.setSystemTime(new Date('2026-02-01T00:00:00Z'));
      await jest.advanceTimersByTimeAsync(60_001);

      expect(mockRecord).toHaveBeenCalledTimes(1);
      expect(inst['isRecording']).toBe(false);
      inst.resumeRecording();
      expect(mockRecord).toHaveBeenCalledTimes(2);
      expect(inst['isRecording']).toBe(true);
    });

    it('does not carry an in-memory limit to a different collector after reinitialization', () => {
      const createReplayTransport = (scope: string) => ({
        addReplayLimitStateListener: () => jest.fn(),
        getReplayLimitScope: () => scope,
      });
      const transports = {
        transports: [createReplayTransport('https://collector.example/first')],
      };
      const inst = new ReplayInstrumentation();
      mockGetSession.mockReturnValue({ id: 'limit-session', attributes: { isSampled: 'true' } });
      inst['api'] = { getSession: mockGetSession, pushEvent: mockPushEvent } as any;
      inst['metas'] = { addListener: mockAddListener, capture: mockCapture } as any;
      inst['transports'] = transports as any;
      inst.initialize();
      inst['applyReplayLimit']();
      inst.destroy();

      transports.transports = [createReplayTransport('https://collector.example/second')];
      inst.initialize();

      expect(inst['replayLimitActive']).toBe(false);
      expect(mockRecord).toHaveBeenCalledTimes(2);
      instrumentation = inst;
    });

    it('rebinds response listeners and latch scope when transports change', async () => {
      const createReplayTransport = (scope: string) => {
        const listeners = new Set<(limited: boolean) => void>();
        return {
          addReplayLimitStateListener: (listener: (limited: boolean) => void) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
          getReplayLimitScope: () => scope,
          signalLimit: () => listeners.forEach((listener) => listener(true)),
        };
      };
      let onChange: (() => void) | undefined;
      const firstTransport = createReplayTransport('https://collector.example/first');
      const secondTransport = createReplayTransport('https://collector.example/second');
      const transports = {
        transports: [firstTransport],
        onChange: (listener: () => void) => {
          onChange = listener;
          return jest.fn();
        },
      };
      const inst = new ReplayInstrumentation();
      mockGetSession.mockReturnValue({ id: 'limit-session', attributes: { isSampled: 'true' } });
      inst['api'] = { getSession: mockGetSession, pushEvent: mockPushEvent } as any;
      inst['metas'] = { addListener: mockAddListener, capture: mockCapture } as any;
      inst['transports'] = transports as any;
      inst.initialize();
      firstTransport.signalLimit();

      transports.transports = [firstTransport, secondTransport];
      onChange!();
      expect(inst['replayLimitActive']).toBe(true);
      expect(mockRecord).toHaveBeenCalledTimes(1);
      expect(mockPushEvent.mock.calls.filter(([name]) => name === 'faro.session_recording.limited')).toHaveLength(1);

      transports.transports = [secondTransport];
      onChange!();
      await Promise.resolve();
      firstTransport.signalLimit();
      secondTransport.signalLimit();

      expect(inst['replayLimitActive']).toBe(true);
      expect(mockRecord).toHaveBeenCalledTimes(2);
      expect(mockPushEvent.mock.calls.filter(([name]) => name === 'faro.session_recording.limited')).toHaveLength(2);
      instrumentation = inst;
    });

    it('clears a peer-restored limit when the collector set changes without reporter identity', async () => {
      const createReplayTransport = (scope: string) => ({
        addReplayLimitStateListener: () => jest.fn(),
        getReplayLimitScope: () => scope,
      });
      const transports = {
        transports: [
          createReplayTransport('https://collector.example/first'),
          createReplayTransport('https://collector.example/second'),
        ],
      };
      const inst = new ReplayInstrumentation();
      mockGetSession.mockReturnValue({ id: 'limit-session', attributes: { isSampled: 'true' } });
      inst['api'] = { getSession: mockGetSession, pushEvent: mockPushEvent } as any;
      inst['metas'] = { addListener: mockAddListener, capture: mockCapture } as any;
      inst['transports'] = transports as any;
      inst.initialize();
      // A peer or a reload restores only month/timestamp, not the reporting scope.
      inst['applyReplayLimit'](false);

      transports.transports = [transports.transports[0]!];
      inst['handleReplayLimitTransportChange']();

      await Promise.resolve();

      expect(inst['replayLimitActive']).toBe(false);
      expect(mockRecord).toHaveBeenCalledTimes(2);
      instrumentation = inst;
    });

    it('reconciles capture when a pending transport is replaced at the same scope', async () => {
      let onChange: (() => void) | undefined;
      let pending = false;
      const createReplayTransport = () => ({
        addReplayLimitStateListener: () => jest.fn(),
        getReplayLimitScope: () => 'https://collector.example/collect',
        isReplayLimitPending: () => pending,
      });
      const transports = {
        transports: [createReplayTransport()],
        onChange: (listener: () => void) => {
          onChange = listener;
          return jest.fn();
        },
      };
      const inst = new ReplayInstrumentation();
      mockGetSession.mockReturnValue({ id: 'limit-session', attributes: { isSampled: 'true' } });
      inst['api'] = { getSession: mockGetSession, pushEvent: mockPushEvent } as any;
      inst['metas'] = { addListener: mockAddListener, capture: mockCapture } as any;
      inst['transports'] = transports as any;
      inst.initialize();
      pending = true;
      mockAddListener.mock.calls[0]![0]();
      expect(inst['isRecording']).toBe(false);

      pending = false;
      transports.transports = [createReplayTransport()];
      onChange!();
      await Promise.resolve();

      expect(inst['isRecording']).toBe(true);
      expect(mockRecord).toHaveBeenCalledTimes(2);
      instrumentation = inst;
    });

    it('does not carry a limit into the next month when transports change', async () => {
      jest.useFakeTimers({ now: new Date('2026-01-31T23:59:00Z') });
      const createReplayTransport = (scope: string) => ({
        addReplayLimitStateListener: () => jest.fn(),
        getReplayLimitScope: () => scope,
      });
      const transports = { transports: [createReplayTransport('https://collector.example/first')] };
      const inst = new ReplayInstrumentation();
      mockGetSession.mockReturnValue({ id: 'limit-session', attributes: { isSampled: 'true' } });
      inst['api'] = { getSession: mockGetSession, pushEvent: mockPushEvent } as any;
      inst['metas'] = { addListener: mockAddListener, capture: mockCapture } as any;
      inst['transports'] = transports as any;
      inst.initialize();
      inst['applyReplayLimit']();

      jest.setSystemTime(new Date('2026-02-01T00:00:00Z'));
      transports.transports = [transports.transports[0]!, createReplayTransport('https://collector.example/second')];
      inst['handleReplayLimitTransportChange']();
      await Promise.resolve();

      expect(inst['replayLimitActive']).toBe(false);
      expect(mockRecord).toHaveBeenCalledTimes(2);
      instrumentation = inst;
    });

    it('does not resume capture while a replay-limit response is pending', () => {
      const inst = initSampled();
      const transport = { isReplayLimitPending: () => true };
      inst['transports'] = { transports: [transport] } as any;
      inst.pauseRecording();

      inst.resumeRecording();

      expect(inst['isRecording']).toBe(false);
      expect(inst['isPaused']).toBe(false);
      expect(mockRecord).toHaveBeenCalledTimes(1);
      expect(mockPushEvent).not.toHaveBeenCalledWith('faro.session_recording.resumed', expect.anything());
      instrumentation = inst;
    });

    it('does not recreate the expiry timer when the limit event destroys the instrumentation', () => {
      let onLimit: ((limited: boolean) => void) | undefined;
      const transport = {
        addReplayLimitStateListener: (listener: (limited: boolean) => void) => {
          onLimit = listener;
          return jest.fn();
        },
        getReplayLimitScope: () => 'https://collector.example/collect',
      };
      const inst = new ReplayInstrumentation();
      const pushEvent = jest.fn((name: string) => {
        if (name === 'faro.session_recording.limited') inst.destroy();
      });
      mockGetSession.mockReturnValue({ id: 'limit-session', attributes: { isSampled: 'true' } });
      inst['api'] = { getSession: mockGetSession, pushEvent } as any;
      inst['metas'] = { addListener: mockAddListener, capture: mockCapture } as any;
      inst['transports'] = { transports: [transport] } as any;
      inst.initialize();
      const stop = mockRecord.mock.results[0]!.value as jest.Mock;

      onLimit!(true);

      expect(stop).toHaveBeenCalledTimes(1);
      expect(inst['destroyed']).toBe(true);
      expect(inst['replayLimitTimer']).toBeUndefined();
      expect(pushEvent).toHaveBeenCalledWith('faro.session_recording.limited', { reason: 'usage_limit' });
      instrumentation = inst;
    });
  });

  describe('constructor', () => {
    it('should have correct name and version', () => {
      instrumentation = new ReplayInstrumentation();

      expect(instrumentation.name).toBe('@grafana/faro-instrumentation-replay');
      expect(instrumentation.version).toBeDefined();
    });

    describe('privacy defaults in recorded output', () => {
      let fixture: HTMLDivElement;

      beforeEach(() => {
        mockRecord.mockImplementation(jest.requireActual('@grafana/rrweb').record);
        fixture = document.createElement('div');
        fixture.innerHTML =
          '<p>Private text</p><input value="private-input"><input type="password" value="private-password">' +
          '<section class="private-section"><span id="blocked-content">Hidden content</span></section>';
        document.body.appendChild(fixture);
      });

      afterEach(() => {
        instrumentation.destroy();
        fixture.remove();
        mockRecord.mockReset();
      });

      function recordSnapshot(options?: ReplayInstrumentationOptions): string {
        instrumentation = initSampled(options, 'privacy-session');
        window.dispatchEvent(new Event('load'));

        const snapshots = mockPushEvent.mock.calls
          .filter(([name]) => name === 'faro.session_recording.event')
          .map(([, attributes]) => JSON.parse(attributes.event))
          .filter((event) => event.type === EventType.FullSnapshot);
        expect(snapshots).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ data: expect.objectContaining({ node: expect.any(Object) }) }),
          ])
        );
        return JSON.stringify(snapshots);
      }

      it('masks text and input values when constructed without options', () => {
        const snapshot = recordSnapshot();

        expect(snapshot).toContain('"textContent":"******* ****"');
        expect(snapshot).toContain('"value":"******"');
        expect(snapshot).not.toContain('Private text');
        expect(snapshot).not.toContain('private-input');
        expect(snapshot).not.toContain('private-password');
      });

      it('preserves default masking when only a block selector is supplied', () => {
        const snapshot = recordSnapshot({ blockSelector: '.private-section' });

        expect(snapshot).toContain('"textContent":"******* ****"');
        expect(snapshot).toContain('"value":"******"');
        expect(snapshot).not.toContain('private-input');
        expect(snapshot).not.toContain('private-password');
        expect(snapshot).not.toContain('blocked-content');
      });

      it('honors input masking overrides while retaining password and text masking defaults', () => {
        const snapshot = recordSnapshot({ maskAllInputs: false });

        expect(snapshot).toContain('"value":"private-input"');
        expect(snapshot).toContain('"value":"******"');
        expect(snapshot).not.toContain('private-password');
        expect(snapshot).toContain('"textContent":"******* ****"');
        expect(snapshot).not.toContain('Private text');
      });

      it('uses a custom text mask with the live element in full snapshots', () => {
        const maskTextFn = jest.fn((text: string, element: HTMLElement | null) =>
          element?.tagName === 'P' ? '[redacted text]' : text.replace(/\S/g, '*')
        );
        const snapshot = recordSnapshot({ maskTextFn });

        expect(maskTextFn).toHaveBeenCalledWith('Private text', fixture.querySelector('p'));
        expect(snapshot).toContain('"textContent":"[redacted text]"');
        expect(snapshot).not.toContain('Private text');
        expect(snapshot).not.toContain('private-input');
        expect(snapshot).not.toContain('private-password');
      });

      it('uses a custom text mask for added nodes and text changes', async () => {
        const maskTextFn = jest.fn(() => '[redacted text]');
        recordSnapshot({ maskTextFn });
        mockPushEvent.mockClear();
        maskTextFn.mockClear();

        const paragraph = fixture.querySelector('p')!;
        paragraph.firstChild!.textContent = 'Changed private text';
        const added = document.createElement('span');
        added.textContent = 'Added private text';
        fixture.appendChild(added);
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(maskTextFn).toHaveBeenCalledWith('Changed private text', paragraph);
        expect(maskTextFn).toHaveBeenCalledWith('Added private text', added);
        const events = mockPushEvent.mock.calls
          .filter(([name]) => name === 'faro.session_recording.event')
          .map(([, attributes]) => JSON.parse(attributes.event))
          .filter((event) => event.type === EventType.IncrementalSnapshot);
        const mutations = JSON.stringify(events);
        expect(mutations).toContain('"texts":[{"id":');
        expect(mutations).toContain('"value":"[redacted text]"');
        expect(mutations).toContain('"textContent":"[redacted text]"');
        expect(mutations).not.toContain('Changed private text');
        expect(mutations).not.toContain('Added private text');
      });
    });
  });

  describe('maskInputFn', () => {
    it('should produce identical-length output for inputs of different lengths', () => {
      const short = defaultMaskInputFn('1234', document.createElement('input'));
      const long = defaultMaskInputFn('4111111111111111card', document.createElement('input'));

      expect(short).toBe('******');
      expect(long).toBe('******');
      expect(short.length).toBe(long.length);
    });

    it('should return an empty string for empty input', () => {
      const empty = defaultMaskInputFn('', document.createElement('input'));
      expect(empty).toBe('');
    });

    it('should use the default fixed-length maskInputFn when none is provided', () => {
      instrumentation = new ReplayInstrumentation();

      mockGetSession.mockReturnValue({ id: 'test-session', attributes: { isSampled: 'true' } });
      instrumentation['api'] = { getSession: mockGetSession, pushEvent: mockPushEvent } as any;
      instrumentation['metas'] = { addListener: mockAddListener, capture: mockCapture } as any;

      instrumentation.initialize();

      expect(mockRecord).toHaveBeenCalledWith(
        expect.objectContaining({
          maskInputFn: defaultMaskInputFn,
        })
      );
    });

    it('should allow a custom maskInputFn to override the default', () => {
      const customMaskFn: MaskInputFn = () => 'CUSTOM_MASK';

      instrumentation = new ReplayInstrumentation({ maskInputFn: customMaskFn });

      mockGetSession.mockReturnValue({ id: 'test-session', attributes: { isSampled: 'true' } });
      instrumentation['api'] = { getSession: mockGetSession, pushEvent: mockPushEvent } as any;
      instrumentation['metas'] = { addListener: mockAddListener, capture: mockCapture } as any;

      instrumentation.initialize();

      expect(mockRecord).toHaveBeenCalledWith(
        expect.objectContaining({
          maskInputFn: customMaskFn,
        })
      );
      expect(instrumentation['options'].maskInputFn).not.toBe(defaultMaskInputFn);
    });

    it('should fall back to the secure default when maskInputFn is explicitly undefined', () => {
      instrumentation = new ReplayInstrumentation({ maskInputFn: undefined });

      expect(instrumentation['options'].maskInputFn).toBe(defaultMaskInputFn);
    });
  });

  describe('initialize', () => {
    it('should start recording when session is sampled', () => {
      instrumentation = new ReplayInstrumentation();

      // Mock sampled session
      mockGetSession.mockReturnValue({
        id: 'test-session',
        attributes: { isSampled: 'true' },
      });
      instrumentation['api'] = { getSession: mockGetSession, pushEvent: mockPushEvent } as any;
      instrumentation['metas'] = { addListener: mockAddListener, capture: mockCapture } as any;

      instrumentation.initialize();

      expect(mockGetSession).toHaveBeenCalled();
      expect(mockAddListener).toHaveBeenCalled();
      expect(mockRecord).toHaveBeenCalled();
      expect(instrumentation['isRecording']).toBe(true);
    });

    it('should not start recording when session is not sampled', () => {
      instrumentation = new ReplayInstrumentation();

      // Mock unsampled session
      mockGetSession.mockReturnValue({
        id: 'test-session',
        attributes: { isSampled: 'false' },
      });
      instrumentation['api'] = { getSession: mockGetSession, pushEvent: mockPushEvent } as any;
      instrumentation['metas'] = { addListener: mockAddListener, capture: mockCapture } as any;

      instrumentation.initialize();

      expect(mockGetSession).toHaveBeenCalled();
      expect(mockAddListener).toHaveBeenCalled();
      expect(mockRecord).not.toHaveBeenCalled();
      expect(instrumentation['isRecording']).toBe(false);
    });

    it('should pass default recordAfter option to rrweb record', () => {
      instrumentation = new ReplayInstrumentation();

      // Mock sampled session
      mockGetSession.mockReturnValue({
        id: 'test-session',
        attributes: { isSampled: 'true' },
      });
      instrumentation['api'] = { getSession: mockGetSession, pushEvent: mockPushEvent } as any;
      instrumentation['metas'] = { addListener: mockAddListener, capture: mockCapture } as any;

      instrumentation.initialize();

      expect(mockRecord).toHaveBeenCalledWith(
        expect.objectContaining({
          recordAfter: 'load',
          maskAllInputs: true,
          maskTextSelector: '*',
        })
      );
    });

    it('should push a faro.session_recording.started event when recording begins', () => {
      instrumentation = new ReplayInstrumentation();

      mockGetSession.mockReturnValue({
        id: 'test-session',
        attributes: { isSampled: 'true' },
      });
      instrumentation['api'] = { getSession: mockGetSession, pushEvent: mockPushEvent } as any;
      instrumentation['metas'] = { addListener: mockAddListener, capture: mockCapture } as any;

      instrumentation.initialize();

      expect(mockPushEvent).toHaveBeenCalledWith('faro.session_recording.started', {
        recording_id: expect.any(String),
      });
    });

    it('should not push a faro.session_recording.started event when session is not sampled', () => {
      instrumentation = new ReplayInstrumentation();

      mockGetSession.mockReturnValue({
        id: 'test-session',
        attributes: { isSampled: 'false' },
      });
      instrumentation['api'] = { getSession: mockGetSession, pushEvent: mockPushEvent } as any;
      instrumentation['metas'] = { addListener: mockAddListener, capture: mockCapture } as any;

      instrumentation.initialize();

      expect(mockPushEvent).not.toHaveBeenCalled();
    });

    it('should handle errors during recording start gracefully', () => {
      mockRecord.mockImplementation(() => {
        throw new Error('rrweb init failed');
      });

      instrumentation = new ReplayInstrumentation();

      // Mock sampled session
      mockGetSession.mockReturnValue({
        id: 'test-session',
        attributes: { isSampled: 'true' },
      });
      instrumentation['api'] = { getSession: mockGetSession, pushEvent: mockPushEvent } as any;
      instrumentation['metas'] = { addListener: mockAddListener, capture: mockCapture } as any;

      const logWarnSpy = jest.spyOn(instrumentation as any, 'logWarn');

      expect(() => instrumentation.initialize()).not.toThrow();
      expect(logWarnSpy).toHaveBeenCalledWith('Failed to start session replay', expect.any(Error));
    });
  });

  describe('rrweb errorHandler', () => {
    let errorHandler: (err: unknown) => unknown;
    let logWarnSpy: jest.SpyInstance;
    let logErrorSpy: jest.SpyInstance;

    beforeEach(() => {
      // Capture the handler rrweb is given, before initialize() starts recording.
      mockRecord.mockImplementation((opts) => {
        errorHandler = opts.errorHandler;
        return jest.fn();
      });

      instrumentation = initSampled();
      logWarnSpy = jest.spyOn(instrumentation as any, 'logWarn');
      logErrorSpy = jest.spyOn(instrumentation as any, 'logError');
    });

    it('logs page-thrown errors at warn level, not error level', () => {
      errorHandler(new SyntaxError("Failed to execute 'insertRule' on 'CSSStyleSheet'"));

      expect(logErrorSpy).not.toHaveBeenCalled();
      expect(logWarnSpy).toHaveBeenCalledTimes(1);
      expect(logWarnSpy).toHaveBeenCalledWith(
        'Session replay caught an error thrown by the page. Recording continues, but this event may not have been captured.',
        expect.any(SyntaxError)
      );
    });

    it('does not claim session replay itself errored', () => {
      errorHandler(new Error('boom'));

      expect(logWarnSpy.mock.calls[0]![0]).not.toContain('Error occurred during session replay');
    });

    it('logs a repeated error only once', () => {
      for (let i = 0; i < 10; i++) {
        errorHandler(new SyntaxError('Failed to parse the rule .dpnMSS:-ms-input-placeholder'));
      }

      expect(logWarnSpy).toHaveBeenCalledTimes(1);
    });

    it('logs distinct errors separately', () => {
      errorHandler(new SyntaxError('rule a is invalid'));
      errorHandler(new SyntaxError('rule b is invalid'));
      errorHandler(new TypeError('rule a is invalid'));

      expect(logWarnSpy).toHaveBeenCalledTimes(3);
    });

    it('caps the number of distinct errors it logs', () => {
      for (let i = 0; i < 200; i++) {
        errorHandler(new Error(`unique error ${i}`));
      }

      expect(logWarnSpy).toHaveBeenCalledTimes(50);
    });

    // insertRule throws a DOMException whose `name` is 'SyntaxError' — it is not
    // `instanceof SyntaxError`. It does inherit from Error, so the signature still
    // comes from name + message rather than falling back to String(err).
    it('dedupes DOMExceptions, which is what insertRule actually throws', () => {
      const domException = () =>
        new DOMException(
          "Failed to execute 'insertRule' on 'CSSStyleSheet': Failed to parse the rule '.dpnMSS:-ms-input-placeholder{}'.",
          'SyntaxError'
        );

      expect(domException()).toBeInstanceOf(Error);
      expect(domException()).not.toBeInstanceOf(SyntaxError);

      for (let i = 0; i < 10; i++) {
        errorHandler(domException());
      }

      expect(logWarnSpy).toHaveBeenCalledTimes(1);
    });

    it('handles non-Error values without throwing', () => {
      expect(() => {
        errorHandler('a string failure');
        errorHandler('a string failure');
        errorHandler(undefined);
      }).not.toThrow();

      expect(logWarnSpy).toHaveBeenCalledTimes(2);
    });

    it('does not return true, so rrweb rethrows and the page keeps its own behaviour', () => {
      expect(errorHandler(new Error('boom'))).not.toBe(true);
    });

    it('allows the same error to be logged again in a new session', () => {
      errorHandler(new Error('boom'));
      expect(logWarnSpy).toHaveBeenCalledTimes(1);

      // Session becomes unsampled -> recording stops, then a new sampled session starts.
      mockGetSession.mockReturnValue({ id: 'test-session', attributes: { isSampled: 'false' } });
      instrumentation['checkAndUpdateRecording'](false);

      mockGetSession.mockReturnValue({ id: 'new-session', attributes: { isSampled: 'true' } });
      instrumentation['checkAndUpdateRecording'](false);

      errorHandler(new Error('boom'));
      expect(logWarnSpy).toHaveBeenCalledTimes(2);
    });
  });

  describe('handleEvent', () => {
    let emitCallback: (event: any, isCheckout?: boolean) => void;

    beforeEach(() => {
      mockRecord.mockImplementation((opts) => {
        emitCallback = opts.emit;
        return jest.fn();
      });
    });

    it('should push events to the API', () => {
      instrumentation = new ReplayInstrumentation();

      // Mock sampled session
      mockGetSession.mockReturnValue({
        id: 'test-session',
        attributes: { isSampled: 'true' },
      });
      instrumentation['api'] = { pushEvent: mockPushEvent, getSession: mockGetSession } as any;
      instrumentation['metas'] = { addListener: mockAddListener, capture: mockCapture } as any;

      instrumentation.initialize();

      const testEvent = { type: 1, data: {}, timestamp: Date.now() };
      emitCallback(testEvent);

      expect(mockPushEvent).toHaveBeenCalledWith('faro.session_recording.event', {
        event: JSON.stringify(testEvent),
        recording_id: expect.any(String),
        gen: '0',
        seq: '0',
      });
    });

    it('should apply beforeSend transformation to events', () => {
      const beforeSend = jest.fn((event) => ({ ...event, modified: true }));

      instrumentation = new ReplayInstrumentation({ beforeSend });

      // Mock sampled session
      mockGetSession.mockReturnValue({
        id: 'test-session',
        attributes: { isSampled: 'true' },
      });
      instrumentation['api'] = { pushEvent: mockPushEvent, getSession: mockGetSession } as any;
      instrumentation['metas'] = { addListener: mockAddListener, capture: mockCapture } as any;

      instrumentation.initialize();

      const testEvent = { type: 1, data: {}, timestamp: Date.now() };
      emitCallback(testEvent);

      expect(beforeSend).toHaveBeenCalledWith(testEvent);
      expect(mockPushEvent).toHaveBeenCalledWith('faro.session_recording.event', {
        event: JSON.stringify({ ...testEvent, modified: true }),
        recording_id: expect.any(String),
        gen: '0',
        seq: '0',
      });
    });

    it('should skip sending event if beforeSend returns null', () => {
      const beforeSend = jest.fn(() => null);

      instrumentation = new ReplayInstrumentation({ beforeSend });

      // Mock sampled session
      mockGetSession.mockReturnValue({
        id: 'test-session',
        attributes: { isSampled: 'true' },
      });
      instrumentation['api'] = { pushEvent: mockPushEvent, getSession: mockGetSession } as any;
      instrumentation['metas'] = { addListener: mockAddListener, capture: mockCapture } as any;

      instrumentation.initialize();

      emitCallback({ type: 1, data: {}, timestamp: Date.now() });

      expect(beforeSend).toHaveBeenCalled();
      expect(mockPushEvent).not.toHaveBeenCalledWith('faro.session_recording.event', expect.anything());
    });

    it('should skip sending event if beforeSend returns undefined', () => {
      const beforeSend = jest.fn(() => undefined);

      instrumentation = new ReplayInstrumentation({ beforeSend });

      // Mock sampled session
      mockGetSession.mockReturnValue({
        id: 'test-session',
        attributes: { isSampled: 'true' },
      });
      instrumentation['api'] = { pushEvent: mockPushEvent, getSession: mockGetSession } as any;
      instrumentation['metas'] = { addListener: mockAddListener, capture: mockCapture } as any;

      instrumentation.initialize();

      emitCallback({ type: 1, data: {}, timestamp: Date.now() });

      expect(beforeSend).toHaveBeenCalled();
      expect(mockPushEvent).not.toHaveBeenCalledWith('faro.session_recording.event', expect.anything());
    });

    it('should strip query string and fragment from Meta event href by default', () => {
      instrumentation = new ReplayInstrumentation();

      mockGetSession.mockReturnValue({
        id: 'test-session',
        attributes: { isSampled: 'true' },
      });
      instrumentation['api'] = { pushEvent: mockPushEvent, getSession: mockGetSession } as any;
      instrumentation['metas'] = { addListener: mockAddListener, capture: mockCapture } as any;

      instrumentation.initialize();

      const metaEvent = {
        type: EventType.Meta,
        data: { href: 'https://example.com/app/dashboard?code=abc&token=xyz#fragment', width: 1920, height: 1080 },
        timestamp: Date.now(),
      };
      emitCallback(metaEvent);

      const pushed = mockPushEvent.mock.calls.find((c: any[]) => c[0] === 'faro.session_recording.event');
      const parsed = JSON.parse(pushed![1].event);
      expect(parsed.data.href).toBe('https://example.com/app/dashboard');
    });

    it('should not modify non-Meta events', () => {
      instrumentation = new ReplayInstrumentation();

      mockGetSession.mockReturnValue({
        id: 'test-session',
        attributes: { isSampled: 'true' },
      });
      instrumentation['api'] = { pushEvent: mockPushEvent, getSession: mockGetSession } as any;
      instrumentation['metas'] = { addListener: mockAddListener, capture: mockCapture } as any;

      instrumentation.initialize();

      const nonMetaEvent = {
        type: 3,
        data: { href: 'https://example.com/page?secret=value' },
        timestamp: Date.now(),
      };
      emitCallback(nonMetaEvent);

      const pushed = mockPushEvent.mock.calls.find((c: any[]) => c[0] === 'faro.session_recording.event');
      const parsed = JSON.parse(pushed![1].event);
      expect(parsed.data.href).toBe('https://example.com/page?secret=value');
    });

    it('should preserve Meta event href when sanitizeMetaHref is false', () => {
      instrumentation = new ReplayInstrumentation({ sanitizeMetaHref: false });

      mockGetSession.mockReturnValue({
        id: 'test-session',
        attributes: { isSampled: 'true' },
      });
      instrumentation['api'] = { pushEvent: mockPushEvent, getSession: mockGetSession } as any;
      instrumentation['metas'] = { addListener: mockAddListener, capture: mockCapture } as any;

      instrumentation.initialize();

      const metaEvent = {
        type: EventType.Meta,
        data: { href: 'https://example.com/app?keep=this#and-this', width: 1920, height: 1080 },
        timestamp: Date.now(),
      };
      emitCallback(metaEvent);

      const pushed = mockPushEvent.mock.calls.find((c: any[]) => c[0] === 'faro.session_recording.event');
      const parsed = JSON.parse(pushed![1].event);
      expect(parsed.data.href).toBe('https://example.com/app?keep=this#and-this');
    });

    it('should strip Meta event href before beforeSend sees the event', () => {
      const beforeSend = jest.fn((event) => event);

      instrumentation = new ReplayInstrumentation({ beforeSend });

      mockGetSession.mockReturnValue({
        id: 'test-session',
        attributes: { isSampled: 'true' },
      });
      instrumentation['api'] = { pushEvent: mockPushEvent, getSession: mockGetSession } as any;
      instrumentation['metas'] = { addListener: mockAddListener, capture: mockCapture } as any;

      instrumentation.initialize();

      const metaEvent = {
        type: EventType.Meta,
        data: { href: 'https://example.com/path?token=secret', width: 1920, height: 1080 },
        timestamp: Date.now(),
      };
      emitCallback(metaEvent);

      expect(beforeSend).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ href: 'https://example.com/path' }),
        })
      );
    });

    it('should strip Meta event href again after beforeSend returns a replacement event', () => {
      const beforeSend: ReplayInstrumentationOptions['beforeSend'] = jest.fn(() => ({
        type: EventType.Meta,
        data: { href: 'https://example.com/reintroduced?token=secret#hash', width: 1920, height: 1080 },
        timestamp: Date.now(),
      })) as ReplayInstrumentationOptions['beforeSend'];

      instrumentation = new ReplayInstrumentation({ beforeSend });

      mockGetSession.mockReturnValue({
        id: 'test-session',
        attributes: { isSampled: 'true' },
      });
      instrumentation['api'] = { pushEvent: mockPushEvent, getSession: mockGetSession } as any;
      instrumentation['metas'] = { addListener: mockAddListener, capture: mockCapture } as any;

      instrumentation.initialize();

      const metaEvent = {
        type: EventType.Meta,
        data: { href: 'https://example.com/path?token=secret', width: 1920, height: 1080 },
        timestamp: Date.now(),
      };
      emitCallback(metaEvent);

      const pushed = mockPushEvent.mock.calls.find((c: any[]) => c[0] === 'faro.session_recording.event');
      const parsed = JSON.parse(pushed![1].event);
      expect(parsed.data.href).toBe('https://example.com/reintroduced');
    });

    it('should strip credentials from Meta event href', () => {
      instrumentation = new ReplayInstrumentation();
      const hrefWithCredentials = new URL('https://example.com/app?token=secret#hash');
      hrefWithCredentials.username = 'user';
      hrefWithCredentials.password = 'password';

      mockGetSession.mockReturnValue({
        id: 'test-session',
        attributes: { isSampled: 'true' },
      });
      instrumentation['api'] = { pushEvent: mockPushEvent, getSession: mockGetSession } as any;
      instrumentation['metas'] = { addListener: mockAddListener, capture: mockCapture } as any;

      instrumentation.initialize();

      const metaEvent = {
        type: EventType.Meta,
        data: { href: hrefWithCredentials.href, width: 1920, height: 1080 },
        timestamp: Date.now(),
      };
      emitCallback(metaEvent);

      const pushed = mockPushEvent.mock.calls.find((c: any[]) => c[0] === 'faro.session_recording.event');
      const parsed = JSON.parse(pushed![1].event);
      expect(parsed.data.href).toBe('https://example.com/app');
    });

    it('should leave malformed href untouched on Meta events', () => {
      instrumentation = new ReplayInstrumentation();

      mockGetSession.mockReturnValue({
        id: 'test-session',
        attributes: { isSampled: 'true' },
      });
      instrumentation['api'] = { pushEvent: mockPushEvent, getSession: mockGetSession } as any;
      instrumentation['metas'] = { addListener: mockAddListener, capture: mockCapture } as any;

      instrumentation.initialize();

      const metaEvent = {
        type: EventType.Meta,
        data: { href: 'not-a-valid-url', width: 1920, height: 1080 },
        timestamp: Date.now(),
      };
      emitCallback(metaEvent);

      const pushed = mockPushEvent.mock.calls.find((c: any[]) => c[0] === 'faro.session_recording.event');
      const parsed = JSON.parse(pushed![1].event);
      expect(parsed.data.href).toBe('not-a-valid-url');
    });

    it('should handle Meta event with missing href', () => {
      instrumentation = new ReplayInstrumentation();

      mockGetSession.mockReturnValue({
        id: 'test-session',
        attributes: { isSampled: 'true' },
      });
      instrumentation['api'] = { pushEvent: mockPushEvent, getSession: mockGetSession } as any;
      instrumentation['metas'] = { addListener: mockAddListener, capture: mockCapture } as any;

      instrumentation.initialize();

      const metaEvent = {
        type: EventType.Meta,
        data: { width: 1920, height: 1080 },
        timestamp: Date.now(),
      };
      emitCallback(metaEvent);

      const pushed = mockPushEvent.mock.calls.find((c: any[]) => c[0] === 'faro.session_recording.event');
      const parsed = JSON.parse(pushed![1].event);
      expect(parsed.data.href).toBeUndefined();
    });

    it('should leave malformed Meta event without data untouched', () => {
      instrumentation = new ReplayInstrumentation();

      mockGetSession.mockReturnValue({
        id: 'test-session',
        attributes: { isSampled: 'true' },
      });
      instrumentation['api'] = { pushEvent: mockPushEvent, getSession: mockGetSession } as any;
      instrumentation['metas'] = { addListener: mockAddListener, capture: mockCapture } as any;

      instrumentation.initialize();

      const metaEvent = {
        type: EventType.Meta,
        timestamp: Date.now(),
      };
      emitCallback(metaEvent);

      const pushed = mockPushEvent.mock.calls.find((c: any[]) => c[0] === 'faro.session_recording.event');
      const parsed = JSON.parse(pushed![1].event);
      expect(parsed).toEqual(metaEvent);
    });

    it('should handle file:// URLs without corrupting them', () => {
      instrumentation = new ReplayInstrumentation();

      mockGetSession.mockReturnValue({
        id: 'test-session',
        attributes: { isSampled: 'true' },
      });
      instrumentation['api'] = { pushEvent: mockPushEvent, getSession: mockGetSession } as any;
      instrumentation['metas'] = { addListener: mockAddListener, capture: mockCapture } as any;

      instrumentation.initialize();

      const metaEvent = {
        type: EventType.Meta,
        data: { href: 'file:///android_asset/www/index.html?token=secret#hash', width: 1920, height: 1080 },
        timestamp: Date.now(),
      };
      emitCallback(metaEvent);

      const pushed = mockPushEvent.mock.calls.find((c: any[]) => c[0] === 'faro.session_recording.event');
      const parsed = JSON.parse(pushed![1].event);
      expect(parsed.data.href).toBe('file:///android_asset/www/index.html');
    });

    it('should keep Meta event href sanitized when batched after a non-replay event', async () => {
      jest.useFakeTimers();
      try {
        const transport = new BatchedBodyTransport();
        instrumentation = new ReplayInstrumentation();
        const { api } = initializeFaro(
          mockConfig({
            instrumentations: [instrumentation],
            transports: [transport],
            metas: [{ page: { url: 'https://example.com/callback?code=abc#fragment' } }],
            batching: {
              enabled: true,
              sendTimeout: 1,
              itemLimit: 10,
            },
          })
        );

        api.setSession({ id: 'test-session', attributes: { isSampled: 'true' } });
        // Listener-triggered starts are deferred by a microtask.
        await Promise.resolve();
        jest.advanceTimersByTime(1);
        transport.sentBodies = [];

        api.pushEvent('custom.event');
        emitCallback({
          type: EventType.Meta,
          data: { href: 'https://example.com/app/dashboard?token=secret#hash', width: 1920, height: 1080 },
          timestamp: Date.now(),
        });
        jest.advanceTimersByTime(1);

        expect(transport.sentBodies).toHaveLength(1);
        expect(transport.sentBodies[0]!.meta.page?.url).toBe('https://example.com/callback?code=abc#fragment');

        const replayEvent = transport.sentBodies[0]!.events?.find(
          (event) => event.name === 'faro.session_recording.event'
        );
        expect(replayEvent).toBeDefined();

        const replayEventPayload = replayEvent!.attributes!['event'];
        expect(replayEventPayload).toBeDefined();

        const rrwebEvent = JSON.parse(replayEventPayload!);
        expect(rrwebEvent.data.href).toBe('https://example.com/app/dashboard');
      } finally {
        jest.useRealTimers();
      }
    });

    it('should handle errors when pushing events gracefully', () => {
      mockPushEvent.mockImplementation((eventName: string) => {
        if (eventName === 'faro.session_recording.event') {
          throw new Error('Push failed');
        }
      });

      instrumentation = new ReplayInstrumentation();

      // Mock sampled session
      mockGetSession.mockReturnValue({
        id: 'test-session',
        attributes: { isSampled: 'true' },
      });
      instrumentation['api'] = { pushEvent: mockPushEvent, getSession: mockGetSession } as any;
      instrumentation['metas'] = { addListener: mockAddListener, capture: mockCapture } as any;

      const logWarnSpy = jest.spyOn(instrumentation as any, 'logWarn');
      instrumentation.initialize();

      expect(() => emitCallback({ type: 1, data: {}, timestamp: Date.now() })).not.toThrow();
      expect(logWarnSpy).toHaveBeenCalledWith('Failed to push faro.session_recording.event event', expect.any(Error));
    });
  });

  describe('delivery identity', () => {
    let emitCallback: (event: any, isCheckout?: boolean) => void;
    let metaListener: (() => void) | undefined;

    beforeEach(() => {
      mockRecord.mockImplementation((opts: any) => {
        emitCallback = opts.emit;
        return jest.fn();
      });
      metaListener = undefined;
      mockAddListener.mockImplementation((cb: () => void) => {
        metaListener = cb;
      });
    });

    function replayAttributes(): Array<Record<string, string>> {
      return mockPushEvent.mock.calls
        .filter((call: any[]) => call[0] === 'faro.session_recording.event')
        .map((call: any[]) => call[1]);
    }

    function lifecycleAttributes(eventName: string): Array<Record<string, string>> {
      return mockPushEvent.mock.calls.filter((call: any[]) => call[0] === eventName).map((call: any[]) => call[1]);
    }

    function metaEvent() {
      return {
        type: EventType.Meta,
        data: { href: 'https://example.com/', width: 1, height: 1 },
        timestamp: Date.now(),
      };
    }

    function fullSnapshotEvent() {
      return { type: EventType.FullSnapshot, data: {}, timestamp: Date.now() };
    }

    function incrementalEvent(data: Record<string, unknown> = {}) {
      return { type: EventType.IncrementalSnapshot, data, timestamp: Date.now() };
    }

    it.each([
      ['session-b', 'true'],
      ['test-session', 'false'],
    ])('discards an event invalidated inside beforeSend (%s, %s)', async (id, isSampled) => {
      let rotate = false;
      instrumentation = initSampled({
        beforeSend: (event) => {
          if (rotate) {
            mockGetSession.mockReturnValue({ id, attributes: { isSampled } });
            metaListener!();
          }
          return event;
        },
      });
      emitCallback(metaEvent());
      const original = replayAttributes()[0]!;
      rotate = true;
      emitCallback(metaEvent());
      expect(replayAttributes()).toEqual([original]);
      rotate = false;
      await Promise.resolve();
      if (isSampled === 'true') {
        emitCallback(metaEvent());
        expect(replayAttributes()[1]).toMatchObject({ seq: '0', gen: '0' });
        expect(replayAttributes()[1]!['recording_id']).not.toBe(original['recording_id']);
      }
    });

    it('exposes an unserializable accepted Meta as a gap in the new generation', () => {
      instrumentation = initSampled();
      emitCallback(metaEvent());
      emitCallback(fullSnapshotEvent());
      const circular: Record<string, unknown> = {};
      circular['self'] = circular;
      emitCallback({ ...metaEvent(), data: circular });
      emitCallback(fullSnapshotEvent());
      expect(replayAttributes().map((attrs) => [attrs['seq'], attrs['gen']])).toEqual([
        ['0', '0'],
        ['1', '0'],
        ['3', '1'],
      ]);
    });

    it('stamps an event with the gen captured before serialization re-enters with a later Meta', () => {
      instrumentation = initSampled({
        beforeSend: (event: any) =>
          event.data?.['reenter'] === true
            ? {
                ...event,
                data: {
                  toJSON: () => {
                    emitCallback(metaEvent());
                    return { reentered: true };
                  },
                },
              }
            : event,
      });

      emitCallback(metaEvent());
      emitCallback(incrementalEvent({ reenter: true }));

      // The nested Meta is pushed before the outer event finishes, but the outer event was
      // accepted first and must keep the generation that was open when it reserved its seq.
      expect(replayAttributes().map((attrs) => [JSON.parse(attrs['event']!).type, attrs['seq'], attrs['gen']])).toEqual(
        [
          [EventType.Meta, '0', '0'],
          [EventType.Meta, '2', '1'],
          [EventType.IncrementalSnapshot, '1', '0'],
        ]
      );
    });

    it('should stamp events with a stable recording_id, gen 0, and a contiguous seq', () => {
      instrumentation = initSampled();

      emitCallback(metaEvent());
      emitCallback(fullSnapshotEvent());
      emitCallback(incrementalEvent());
      emitCallback(incrementalEvent());

      const attrs = replayAttributes();
      expect(attrs).toHaveLength(4);

      const recordingId = attrs[0]!['recording_id'];
      expect(recordingId).toEqual(expect.any(String));
      expect(recordingId!.length).toBeGreaterThan(0);
      expect(attrs.every((a) => a['recording_id'] === recordingId)).toBe(true);

      expect(attrs.map((a) => a['gen'])).toEqual(['0', '0', '0', '0']);
      expect(attrs.map((a) => a['seq'])).toEqual(['0', '1', '2', '3']);
    });

    it('should advance gen on each emitted Meta and keep seq contiguous across the checkout', () => {
      instrumentation = initSampled();

      emitCallback(metaEvent());
      emitCallback(fullSnapshotEvent());
      emitCallback(incrementalEvent());

      // A scheduled checkout emits Meta and FullSnapshot, both flagged isCheckout=true.
      // The flag must be irrelevant: only the Meta event advances gen.
      emitCallback(metaEvent(), true);
      emitCallback(fullSnapshotEvent(), true);
      emitCallback(incrementalEvent());

      const attrs = replayAttributes();
      expect(attrs.map((a) => a['gen'])).toEqual(['0', '0', '0', '1', '1', '1']);
      expect(attrs.map((a) => a['seq'])).toEqual(['0', '1', '2', '3', '4', '5']);
    });

    it('should not advance gen or consume seq for events dropped by beforeSend', () => {
      instrumentation = initSampled({
        beforeSend: (event: any) => (event.data?.['drop'] === true ? null : event),
      });

      emitCallback(metaEvent());
      emitCallback(incrementalEvent({ drop: true }));
      emitCallback(incrementalEvent());
      emitCallback({ ...metaEvent(), data: { drop: true } });
      emitCallback(incrementalEvent());

      const attrs = replayAttributes();
      expect(attrs.map((a) => a['gen'])).toEqual(['0', '0', '0']);
      expect(attrs.map((a) => a['seq'])).toEqual(['0', '1', '2']);
    });

    it('should keep identity attributes intact when beforeSend mutates the event', () => {
      instrumentation = initSampled({
        beforeSend: (event: any) => ({ ...event, data: { mutated: true } }),
      });

      emitCallback(incrementalEvent({ original: true }));

      const attrs = replayAttributes();
      expect(attrs).toHaveLength(1);
      expect(JSON.parse(attrs[0]!['event']!).data).toEqual({ mutated: true });
      expect(attrs[0]!['recording_id']).toEqual(expect.any(String));
      expect(attrs[0]!['gen']).toBe('0');
      expect(attrs[0]!['seq']).toBe('0');
    });

    it('should increment gen with no seq gap across an inactivity pause and resume', () => {
      jest.useFakeTimers();
      try {
        instrumentation = initSampled({ inactivityThresholdMs: 5_000 });

        emitCallback(metaEvent());
        emitCallback(fullSnapshotEvent());

        jest.advanceTimersByTime(5_000);
        expect(instrumentation['isPaused']).toBe(true);

        document.dispatchEvent(new Event('pointerdown'));
        expect(instrumentation['isPaused']).toBe(false);

        // The resume restarted rrweb; drive its fresh snapshot through the new emit.
        emitCallback(metaEvent());
        emitCallback(fullSnapshotEvent());

        const attrs = replayAttributes();
        expect(attrs.map((a) => a['gen'])).toEqual(['0', '0', '1', '1']);
        expect(attrs.map((a) => a['seq'])).toEqual(['0', '1', '2', '3']);
        expect(new Set(attrs.map((a) => a['recording_id'])).size).toBe(1);
      } finally {
        jest.useRealTimers();
      }
    });

    it('should stamp lifecycle events with recording_id and no gen or seq', () => {
      jest.useFakeTimers();
      try {
        instrumentation = initSampled({ inactivityThresholdMs: 5_000 });

        jest.advanceTimersByTime(5_000);
        document.dispatchEvent(new Event('pointerdown'));

        for (const eventName of [
          'faro.session_recording.started',
          'faro.session_recording.paused',
          'faro.session_recording.resumed',
        ]) {
          const attrs = lifecycleAttributes(eventName);
          expect(attrs.length).toBeGreaterThan(0);
          for (const a of attrs) {
            expect(a['recording_id']).toEqual(expect.any(String));
            expect(a).not.toHaveProperty('gen');
            expect(a).not.toHaveProperty('seq');
          }
        }
      } finally {
        jest.useRealTimers();
      }
    });

    it('should mint a new recording_id and reset gen and seq when the session rotates', async () => {
      instrumentation = initSampled({}, 'session-a');

      emitCallback(metaEvent());
      const firstRecordingId = replayAttributes()[0]!['recording_id'];

      mockGetSession.mockReturnValue({ id: 'session-b', attributes: { isSampled: 'true' } });
      metaListener!();

      // The stop is synchronous; the restart is deferred out of the listener call stack.
      expect(instrumentation['isRecording']).toBe(false);
      expect(mockRecord).toHaveBeenCalledTimes(1);

      await Promise.resolve();

      expect(mockRecord).toHaveBeenCalledTimes(2);
      expect(instrumentation['isRecording']).toBe(true);

      const startedAttrs = lifecycleAttributes('faro.session_recording.started');
      expect(startedAttrs).toHaveLength(2);
      expect(startedAttrs[1]!['recording_id']).not.toBe(startedAttrs[0]!['recording_id']);

      emitCallback(metaEvent());
      const attrs = replayAttributes();
      const rotatedEvent = attrs[attrs.length - 1]!;
      expect(rotatedEvent['recording_id']).not.toBe(firstRecordingId);
      expect(rotatedEvent['gen']).toBe('0');
      expect(rotatedEvent['seq']).toBe('0');
    });

    it('should ignore the transient no-session notification from setSession', async () => {
      instrumentation = initSampled();
      expect(mockRecord).toHaveBeenCalledTimes(1);

      // Core setSession removes the session meta before re-adding it, so listeners
      // transiently observe a state with no session.
      mockGetSession.mockReturnValue(undefined);
      metaListener!();

      expect(instrumentation['isRecording']).toBe(true);

      mockGetSession.mockReturnValue({ id: 'test-session', attributes: { isSampled: 'true' } });
      metaListener!();
      await Promise.resolve();

      expect(mockRecord).toHaveBeenCalledTimes(1);
      expect(lifecycleAttributes('faro.session_recording.started')).toHaveLength(1);
    });

    it('should not restart recording when a session notification carries an unchanged id', async () => {
      instrumentation = initSampled();

      metaListener!();
      await Promise.resolve();

      expect(mockRecord).toHaveBeenCalledTimes(1);
      expect(lifecycleAttributes('faro.session_recording.started')).toHaveLength(1);
    });

    it('should coalesce a burst of rotations into one restart bound to the latest session', async () => {
      instrumentation = initSampled({}, 'session-a');

      mockGetSession.mockReturnValue({ id: 'session-b', attributes: { isSampled: 'true' } });
      metaListener!();
      mockGetSession.mockReturnValue({ id: 'session-c', attributes: { isSampled: 'true' } });
      metaListener!();

      await Promise.resolve();

      expect(mockRecord).toHaveBeenCalledTimes(2);
      expect(lifecycleAttributes('faro.session_recording.started')).toHaveLength(2);

      // The recording is bound to the latest session: another session-c notification
      // is a no-op.
      metaListener!();
      await Promise.resolve();
      expect(mockRecord).toHaveBeenCalledTimes(2);
      expect(lifecycleAttributes('faro.session_recording.started')).toHaveLength(2);
    });

    it('should keep recording identity when sampling flips off and back on for the same session', async () => {
      instrumentation = initSampled();
      const firstStarted = lifecycleAttributes('faro.session_recording.started')[0]!;
      emitCallback(metaEvent());

      mockGetSession.mockReturnValue({ id: 'test-session', attributes: { isSampled: 'false' } });
      metaListener!();
      expect(instrumentation['isRecording']).toBe(false);

      mockGetSession.mockReturnValue({ id: 'test-session', attributes: { isSampled: 'true' } });
      metaListener!();
      await Promise.resolve();

      const started = lifecycleAttributes('faro.session_recording.started');
      expect(started).toHaveLength(2);
      expect(started[1]!['recording_id']).toBe(firstStarted['recording_id']);

      emitCallback(metaEvent());
      const attrs = replayAttributes();
      const latest = attrs[attrs.length - 1]!;
      expect(latest['recording_id']).toBe(started[1]!['recording_id']);
      expect(latest['gen']).toBe('1');
      expect(latest['seq']).toBe('1');
    });

    it('should stop a deferred start when sampling flips off while it is starting', async () => {
      const initialStop = jest.fn();
      const restartedStop = jest.fn();
      mockRecord.mockReturnValueOnce(initialStop).mockReturnValueOnce(restartedStop);
      instrumentation = initSampled({}, 'session-a');

      mockGetSession.mockReturnValue({ id: 'session-b', attributes: { isSampled: 'true' } });
      metaListener!();
      expect(initialStop).toHaveBeenCalledTimes(1);

      let samplingFlipTriggered = false;
      mockPushEvent.mockImplementation((eventName: string) => {
        if (eventName === 'faro.session_recording.started' && !samplingFlipTriggered) {
          samplingFlipTriggered = true;
          mockGetSession.mockReturnValue({ id: 'session-b', attributes: { isSampled: 'false' } });
          metaListener!();
        }
      });

      await Promise.resolve();
      await Promise.resolve();

      expect(mockRecord).toHaveBeenCalledTimes(2);
      expect(restartedStop).toHaveBeenCalledTimes(1);
    });

    it('should clear recording state when the rrweb stop function throws', () => {
      const stopError = new Error('rrweb stop failed');
      mockRecord.mockReturnValueOnce(
        jest.fn(() => {
          throw stopError;
        })
      );
      instrumentation = initSampled();
      const logWarnSpy = jest.spyOn(instrumentation as any, 'logWarn');

      mockGetSession.mockReturnValue({ id: 'session-b', attributes: { isSampled: 'false' } });

      expect(() => metaListener!()).not.toThrow();
      expect(instrumentation['isRecording']).toBe(false);
      expect(instrumentation['stopFn']).toBeNull();
      expect(logWarnSpy).toHaveBeenCalledWith('Failed to stop session replay', stopError);
    });

    it.each([
      ['a sampled new session', 'session-b', 'true', 2],
      ['an unsampled new session', 'session-b', 'false', 1],
      ['the same session becoming unsampled', 'session-a', 'false', 1],
    ])(
      'should reconcile an initial started-event rotation to %s',
      async (_scenario, nextSessionId, isSampled, expectedStarts) => {
        const stops: jest.Mock[] = [];
        mockRecord.mockImplementation(() => {
          const stop = jest.fn();
          stops.push(stop);
          return stop;
        });

        let rotationTriggered = false;
        mockPushEvent.mockImplementation((eventName: string) => {
          if (eventName === 'faro.session_recording.started' && !rotationTriggered) {
            rotationTriggered = true;
            mockGetSession.mockReturnValue({ id: nextSessionId, attributes: { isSampled } });
            metaListener!();
          }
        });

        instrumentation = initSampled({}, 'session-a');
        await Promise.resolve();
        await Promise.resolve();

        expect(stops[0]).toHaveBeenCalledTimes(1);
        expect(mockRecord).toHaveBeenCalledTimes(expectedStarts);
        if (expectedStarts === 2) {
          expect(stops[1]).not.toHaveBeenCalled();
        }
      }
    );

    it('should restart with a new recording id when the session rotates while paused', async () => {
      jest.useFakeTimers();
      try {
        instrumentation = initSampled({ inactivityThresholdMs: 5_000 }, 'session-a');
        emitCallback(metaEvent());

        jest.advanceTimersByTime(5_000);
        expect(instrumentation['isPaused']).toBe(true);

        mockGetSession.mockReturnValue({ id: 'session-b', attributes: { isSampled: 'true' } });
        metaListener!();
        await Promise.resolve();

        expect(instrumentation['isPaused']).toBe(false);
        const started = lifecycleAttributes('faro.session_recording.started');
        expect(started).toHaveLength(2);
        expect(started[1]!['recording_id']).not.toBe(started[0]!['recording_id']);

        emitCallback(metaEvent());
        const attrs = replayAttributes();
        expect(attrs[attrs.length - 1]!['recording_id']).toBe(started[1]!['recording_id']);
      } finally {
        jest.useRealTimers();
      }
    });

    it('should stop recording when the session is deliberately cleared', () => {
      instrumentation = initSampled();
      expect(instrumentation['isRecording']).toBe(true);

      // resetSession()/setSession(undefined) re-adds a session meta WITHOUT an id —
      // unlike the transient mid-rotation state, where no session meta exists at all.
      mockGetSession.mockReturnValue({});
      metaListener!();

      expect(instrumentation['isRecording']).toBe(false);
    });

    it('should not restart recording after destroy even with a pending start', async () => {
      instrumentation = initSampled({}, 'session-a');

      mockGetSession.mockReturnValue({ id: 'session-b', attributes: { isSampled: 'true' } });
      metaListener!();
      instrumentation.destroy();

      await Promise.resolve();

      expect(mockRecord).toHaveBeenCalledTimes(1);
      expect(instrumentation['isRecording']).toBe(false);
    });

    it('should emit no started marker for a declined start and one ordered marker when retry succeeds', async () => {
      const successfulStop = jest.fn();
      mockRecord
        .mockImplementationOnce(() => undefined)
        .mockImplementationOnce((opts: any) => {
          emitCallback = opts.emit;
          opts.emit(metaEvent());
          return successfulStop;
        });

      instrumentation = initSampled();

      expect(lifecycleAttributes('faro.session_recording.started')).toHaveLength(0);
      expect(replayAttributes()).toHaveLength(0);

      metaListener!();
      await Promise.resolve();

      const names = mockPushEvent.mock.calls.map((call: any[]) => call[0]);
      expect(names).toEqual(['faro.session_recording.started', 'faro.session_recording.event']);
      expect(successfulStop).not.toHaveBeenCalled();
    });

    it.each([0, 2])(
      'should emit one resumed marker before the fresh snapshot after %s declined attempts',
      (declinedAttempts) => {
        jest.useFakeTimers();
        try {
          instrumentation = initSampled({ inactivityThresholdMs: 5_000 });
          jest.advanceTimersByTime(5_000);
          mockPushEvent.mockClear();

          for (let attempt = 0; attempt < declinedAttempts; attempt++) {
            mockRecord.mockReturnValueOnce(undefined);
            document.dispatchEvent(new Event('pointerdown'));
            expect(mockPushEvent).not.toHaveBeenCalled();
          }
          mockRecord.mockImplementationOnce((opts: { emit: (event: unknown) => void }) => {
            // rrweb can emit its fresh snapshot synchronously inside record().
            opts.emit(metaEvent());
            return jest.fn();
          });
          document.dispatchEvent(new Event('pointerdown'));

          expect(mockPushEvent.mock.calls.map((call) => call[0])).toEqual([
            'faro.session_recording.resumed',
            'faro.session_recording.event',
          ]);
        } finally {
          jest.useRealTimers();
        }
      }
    );

    it('should mint distinct recording ids for two concurrent instances', () => {
      const emits: Array<(event: any, isCheckout?: boolean) => void> = [];
      mockRecord.mockImplementation((opts: any) => {
        emits.push(opts.emit);
        return jest.fn();
      });

      instrumentation = initSampled();
      const secondInstrumentation = initSampled();

      try {
        emits[0]!(metaEvent());
        emits[1]!(metaEvent());

        const attrs = replayAttributes();
        expect(attrs).toHaveLength(2);
        expect(attrs[0]!['recording_id']).not.toBe(attrs[1]!['recording_id']);
        expect(attrs.map((a) => a['seq'])).toEqual(['0', '0']);
      } finally {
        secondInstrumentation.destroy();
      }
    });

    it('should deliver the new recording events when a rotation is detected mid-flush', async () => {
      jest.useFakeTimers();
      try {
        const transport = new BatchedBodyTransport();
        instrumentation = new ReplayInstrumentation();

        let rotated = false;
        const { api } = initializeFaro(
          mockConfig({
            instrumentations: [instrumentation],
            transports: [transport],
            batching: {
              enabled: true,
              sendTimeout: 1,
              itemLimit: 10,
            },
            // Simulates the session instrumentation's transport hook rotating the
            // session while the batch executor is flushing: items pushed synchronously
            // during a flush are discarded by the executor's buffer reset.
            beforeSend: (item) => {
              if (!rotated) {
                rotated = true;
                api.setSession({ id: 'rotated-session', attributes: { isSampled: 'true' } });
              }
              return item;
            },
          })
        );

        api.setSession({ id: 'first-session', attributes: { isSampled: 'true' } });
        await Promise.resolve();
        expect(mockRecord).toHaveBeenCalledTimes(1);

        // First flush: sends the first recording's started event and triggers the
        // rotation from inside the flush.
        jest.advanceTimersByTime(1);
        const firstStarted = transport.sentBodies
          .flatMap((body) => body.events ?? [])
          .find((event) => event.name === 'faro.session_recording.started');
        expect(firstStarted).toBeDefined();
        transport.sentBodies = [];

        // The restart is deferred out of the flush call stack, so the new recording's
        // events land in the next batch instead of being wiped.
        await Promise.resolve();
        expect(mockRecord).toHaveBeenCalledTimes(2);

        emitCallback({
          type: EventType.Meta,
          data: { href: 'https://example.com/', width: 1, height: 1 },
          timestamp: Date.now(),
        });
        emitCallback({ type: EventType.FullSnapshot, data: {}, timestamp: Date.now() });
        jest.advanceTimersByTime(1);

        const sentEvents = transport.sentBodies.flatMap((body) => body.events ?? []);
        const started = sentEvents.find((event) => event.name === 'faro.session_recording.started');
        const replayEvents = sentEvents.filter((event) => event.name === 'faro.session_recording.event');

        expect(started).toBeDefined();
        expect(started!.attributes!['recording_id']).not.toBe(firstStarted!.attributes!['recording_id']);
        expect(replayEvents).toHaveLength(2);
        expect(
          replayEvents.every((event) => event.attributes!['recording_id'] === started!.attributes!['recording_id'])
        ).toBe(true);
        expect(replayEvents.map((event) => event.attributes!['gen'])).toEqual(['0', '0']);
        expect(replayEvents.map((event) => event.attributes!['seq'])).toEqual(['0', '1']);
      } finally {
        jest.useRealTimers();
      }
    });

    it('should continue recording identity across a clean full-page navigation', () => {
      window.sessionStorage.clear();
      const firstInstrumentation = initSampled({}, 'session-a');

      emitCallback(metaEvent());
      emitCallback(incrementalEvent());
      const firstPageEvents = replayAttributes();
      const recordingId = firstPageEvents[0]!['recording_id'];

      window.dispatchEvent(new Event('pagehide'));
      firstInstrumentation.destroy();
      mockPushEvent.mockClear();

      instrumentation = initSampled({}, 'session-a');
      expect(lifecycleAttributes('faro.session_recording.started')).toEqual([
        expect.objectContaining({ recording_id: recordingId }),
      ]);
      emitCallback(metaEvent());

      expect(replayAttributes()).toEqual([expect.objectContaining({ recording_id: recordingId, gen: '1', seq: '2' })]);
    });

    it('should mint a recovery recording instead of reusing an active handoff', () => {
      const firstDocument = initSampled({}, 'session-a');
      emitCallback(metaEvent());
      const firstRecordingId = replayAttributes()[0]!['recording_id'];
      mockPushEvent.mockClear();

      instrumentation = initSampled({}, 'session-a');
      try {
        emitCallback(metaEvent());

        expect(replayAttributes()).toEqual([expect.objectContaining({ gen: '0', seq: '0' })]);
        expect(replayAttributes()[0]!['recording_id']).not.toBe(firstRecordingId);
      } finally {
        firstDocument.destroy();
      }
    });

    it('should not write recording state while assigning replay event identity', () => {
      window.sessionStorage.clear();
      const storageSpy = jest.spyOn(Storage.prototype, 'setItem');
      instrumentation = initSampled({}, 'session-a');
      storageSpy.mockClear();

      emitCallback(metaEvent());
      for (let i = 0; i < 100; i++) {
        emitCallback(incrementalEvent());
      }

      expect(storageSpy).not.toHaveBeenCalled();
    });

    it('should rehydrate the latest clean handoff when restored from BFCache', () => {
      window.sessionStorage.clear();
      const firstDocument = initSampled({}, 'session-a');
      emitCallback(metaEvent());
      const recordingId = replayAttributes()[0]!['recording_id'];
      window.dispatchEvent(new Event('pagehide'));

      const secondDocument = initSampled({}, 'session-a');
      emitCallback(metaEvent());
      emitCallback(incrementalEvent());
      window.dispatchEvent(new Event('pagehide'));
      secondDocument.destroy();

      instrumentation = firstDocument;
      mockPushEvent.mockClear();
      const pageShowEvent = new Event('pageshow');
      Object.defineProperty(pageShowEvent, 'persisted', { value: true });
      window.dispatchEvent(pageShowEvent);
      emitCallback(metaEvent());

      expect(replayAttributes()).toEqual([expect.objectContaining({ recording_id: recordingId, gen: '2', seq: '3' })]);
    });

    it('should not run a pending session restart after pagehide seals the recording', async () => {
      window.sessionStorage.clear();
      instrumentation = initSampled({}, 'session-a');
      emitCallback(metaEvent());

      mockGetSession.mockReturnValue({ id: 'session-b', attributes: { isSampled: 'true' } });
      metaListener!();
      window.dispatchEvent(new Event('pagehide'));
      await Promise.resolve();

      expect(mockRecord).toHaveBeenCalledTimes(1);
    });

    it('should not run a pending initial start after pagehide', async () => {
      mockGetSession.mockReturnValue({ id: 'session-a', attributes: { isSampled: 'false' } });
      instrumentation = new ReplayInstrumentation();
      instrumentation['api'] = { getSession: mockGetSession, pushEvent: mockPushEvent } as any;
      instrumentation['metas'] = { addListener: mockAddListener, capture: mockCapture } as any;
      instrumentation.initialize();

      mockGetSession.mockReturnValue({ id: 'session-a', attributes: { isSampled: 'true' } });
      instrumentation['metasListener']();
      window.dispatchEvent(new Event('pagehide'));
      await Promise.resolve();

      expect(mockRecord).not.toHaveBeenCalled();
    });

    it('should not force an rrweb checkpoint for SPA navigation', () => {
      instrumentation = initSampled({}, 'session-a');
      emitCallback(metaEvent());
      emitCallback(fullSnapshotEvent());

      window.history.pushState({}, '', '/spa-navigation');

      expect(mockRecord.takeFullSnapshot).not.toHaveBeenCalled();
      const attrs = replayAttributes();
      expect(attrs.map((event) => event['gen'])).toEqual(['0', '0']);
      expect(attrs.map((event) => event['seq'])).toEqual(['0', '1']);
    });

    it('should reconcile rotations after the same instance is removed and re-added', async () => {
      instrumentation = new ReplayInstrumentation();
      const faro = initializeFaro(
        mockConfig({
          instrumentations: [instrumentation],
          batching: { enabled: false },
        })
      );

      try {
        faro.api.setSession({ id: 'session-a', attributes: { isSampled: 'true' } });
        await Promise.resolve();
        expect(mockRecord).toHaveBeenCalledTimes(1);

        faro.instrumentations.remove(instrumentation);
        faro.instrumentations.add(instrumentation);
        expect(mockRecord).toHaveBeenCalledTimes(2);

        faro.api.setSession({ id: 'session-b', attributes: { isSampled: 'true' } });
        await Promise.resolve();
        await Promise.resolve();

        expect(mockRecord).toHaveBeenCalledTimes(3);
      } finally {
        faro.instrumentations.remove(instrumentation);
      }
    });

    it('should continue recording identity when the instance is replaced in the same document', () => {
      window.sessionStorage.clear();
      const firstInstrumentation = initSampled({}, 'session-a');
      emitCallback(metaEvent());
      emitCallback(incrementalEvent());
      const recordingId = replayAttributes()[0]!['recording_id'];

      firstInstrumentation.destroy();
      mockPushEvent.mockClear();
      instrumentation = initSampled({}, 'session-a');
      emitCallback(metaEvent());

      expect(replayAttributes()).toEqual([expect.objectContaining({ recording_id: recordingId, gen: '1', seq: '2' })]);
    });

    it('should continue recording identity across a same-document replacement when localStorage writes fail', () => {
      window.sessionStorage.clear();
      const originalSetItem = Storage.prototype.setItem;
      jest.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
        if (this === window.localStorage) {
          throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
        }
        originalSetItem.call(this, key, value);
      });

      const firstInstrumentation = initSampled({}, 'session-a');
      emitCallback(metaEvent());
      emitCallback(incrementalEvent());
      const recordingId = replayAttributes()[0]!['recording_id'];
      firstInstrumentation.destroy();
      mockPushEvent.mockClear();

      instrumentation = initSampled({}, 'session-a');
      emitCallback(metaEvent());

      expect(replayAttributes()).toEqual([expect.objectContaining({ recording_id: recordingId, gen: '1', seq: '2' })]);
      expect(window.localStorage.length).toBe(0);
    });

    it.each([
      { handoff: 'active', pointerWrites: 'available' },
      { handoff: 'clean', pointerWrites: 'available' },
      { handoff: 'clean', pointerWrites: 'blocked' },
      { handoff: 'clean', pointerWrites: 'recover' },
    ])(
      'should abandon a foreign $handoff checkpoint across replacement (pointer writes: $pointerWrites)',
      ({ handoff, pointerWrites }) => {
        instrumentation = initSampled({}, 'session-a');
        const ownerNamespace = instrumentation['recordingOwnerNamespace'];
        emitCallback(metaEvent());
        emitCallback(incrementalEvent());
        emitCallback(metaEvent());
        emitCallback(fullSnapshotEvent());
        const recordingId = replayAttributes()[0]!['recording_id'];
        const key = `${replayRecordingCheckpointKeyPrefix}${ownerNamespace}:${recordingId}`;
        const foreignClaim = {
          ...JSON.parse(window.localStorage.getItem(key)!),
          documentId: 'other-document',
          handoff,
          nextSeq: 1,
          gen: 0,
        };
        window.localStorage.setItem(key, JSON.stringify(foreignClaim));
        let blockPointerWrites = pointerWrites !== 'available';
        if (blockPointerWrites) {
          const originalSetItem = Storage.prototype.setItem;
          jest.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key, value) {
            if (blockPointerWrites && this === window.sessionStorage) {
              throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
            }
            originalSetItem.call(this, key, value);
          });
        }
        mockPushEvent.mockClear();

        window.dispatchEvent(
          new StorageEvent('storage', { key, newValue: JSON.stringify(foreignClaim), storageArea: window.localStorage })
        );
        emitCallback(metaEvent());
        const recoveryRecordingId = replayAttributes()[0]!['recording_id'];
        expect(recoveryRecordingId).not.toBe(recordingId);
        expect(replayAttributes()).toEqual([
          expect.objectContaining({ recording_id: recoveryRecordingId, gen: '0', seq: '0' }),
        ]);
        expect(lifecycleAttributes('faro.session_recording.started')).toEqual([
          expect.objectContaining({ recording_id: recoveryRecordingId }),
        ]);
        expect(JSON.parse(window.localStorage.getItem(key)!)).toEqual(foreignClaim);

        instrumentation.destroy();
        blockPointerWrites = pointerWrites === 'blocked';
        mockPushEvent.mockClear();
        instrumentation = initSampled({}, 'session-a');
        emitCallback(metaEvent());
        expect(replayAttributes()).toEqual([
          expect.objectContaining({ recording_id: recoveryRecordingId, gen: '1', seq: '1' }),
        ]);
        window.dispatchEvent(new Event('pagehide'));
        if (!blockPointerWrites) {
          // Navigation has no same-document handoff: it must use the repaired pointer.
          instrumentation.destroy();
          mockPushEvent.mockClear();
          instrumentation = initSampled({}, 'session-a');
          emitCallback(metaEvent());
          expect(replayAttributes()).toEqual([
            expect.objectContaining({ recording_id: recoveryRecordingId, gen: '2', seq: '2' }),
          ]);
        }
        expect(JSON.parse(window.localStorage.getItem(key)!)).toEqual(foreignClaim);
      }
    );

    it.each([
      ['a removal of its checkpoint', (key: string) => ({ key, newValue: null })],
      ['another recording checkpoint', (key: string) => ({ key: `${key}-other`, newValue: '{"documentId":"x"}' })],
      ['a write under its own document', (key: string) => ({ key, newValue: window.localStorage.getItem(key) })],
    ])('should keep recording on a storage event for %s', (_scenario, makeEvent) => {
      window.sessionStorage.clear();
      instrumentation = initSampled({}, 'session-a');
      const ownerNamespace = instrumentation['recordingOwnerNamespace'];
      emitCallback(metaEvent());
      const recordingId = replayAttributes()[0]!['recording_id'];
      const key = `${replayRecordingCheckpointKeyPrefix}${ownerNamespace}:${recordingId}`;
      mockPushEvent.mockClear();

      window.dispatchEvent(new StorageEvent('storage', { ...makeEvent(key), storageArea: window.localStorage }));
      emitCallback(incrementalEvent());

      expect(lifecycleAttributes('faro.session_recording.started')).toEqual([]);
      expect(replayAttributes()).toEqual([expect.objectContaining({ recording_id: recordingId, gen: '0', seq: '1' })]);
    });
  });

  describe('destroy', () => {
    it('should stop recording and clean up when destroyed', () => {
      const stopFn = jest.fn();
      mockRecord.mockReturnValue(stopFn);

      instrumentation = new ReplayInstrumentation();

      // Mock sampled session
      mockGetSession.mockReturnValue({
        id: 'test-session',
        attributes: { isSampled: 'true' },
      });
      instrumentation['api'] = { getSession: mockGetSession, pushEvent: mockPushEvent } as any;
      instrumentation['metas'] = { addListener: mockAddListener, capture: mockCapture } as any;

      instrumentation.initialize();

      expect(instrumentation['isRecording']).toBe(true);

      instrumentation.destroy();

      expect(stopFn).toHaveBeenCalled();
      expect(instrumentation['isRecording']).toBe(false);
      expect(instrumentation['stopFn']).toBeNull();
    });

    it('should handle destroy when not recording', () => {
      instrumentation = new ReplayInstrumentation();

      expect(() => instrumentation.destroy()).not.toThrow();
      expect(instrumentation['isRecording']).toBe(false);
    });
  });

  describe('inactivity tracking', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it('should pause recording after inactivity threshold elapses', () => {
      const stopFn = jest.fn();
      mockRecord.mockReturnValue(stopFn);

      instrumentation = initSampled({ inactivityThresholdMs: 5_000 });
      expect(instrumentation['isPaused']).toBe(false);

      jest.advanceTimersByTime(5_000);

      expect(stopFn).toHaveBeenCalled();
      expect(instrumentation['isPaused']).toBe(true);
      expect(mockPushEvent).toHaveBeenCalledWith('faro.session_recording.paused', {
        recording_id: expect.any(String),
      });
    });

    it('should resume recording with a fresh checkpoint when user interacts after pause', () => {
      const stopFn = jest.fn();
      mockRecord.mockReturnValue(stopFn);

      instrumentation = initSampled({ inactivityThresholdMs: 5_000 });

      jest.advanceTimersByTime(5_000);
      expect(instrumentation['isPaused']).toBe(true);
      expect(mockRecord).toHaveBeenCalledTimes(1);

      mockRecord.mockReturnValue(jest.fn());
      document.dispatchEvent(new Event('pointerdown'));

      expect(instrumentation['isPaused']).toBe(false);
      expect(mockRecord).toHaveBeenCalledTimes(2);
      expect(mockPushEvent).toHaveBeenCalledWith('faro.session_recording.resumed', {
        recording_id: expect.any(String),
      });
    });

    it('should make an automatically paused recording stay paused when explicitly paused', () => {
      const stopFn = jest.fn();
      mockRecord.mockReturnValue(stopFn);

      instrumentation = initSampled({ inactivityThresholdMs: 5_000 });
      jest.advanceTimersByTime(5_000);
      instrumentation.pauseRecording();

      mockRecord.mockReturnValue(jest.fn());
      document.dispatchEvent(new Event('pointerdown'));

      expect(instrumentation['isPaused']).toBe(true);
      expect(mockRecord).toHaveBeenCalledTimes(1);
    });

    it('should not pause when inactivityThresholdMs is 0', () => {
      const stopFn = jest.fn();
      mockRecord.mockReturnValue(stopFn);

      instrumentation = initSampled({ inactivityThresholdMs: 0 });

      jest.advanceTimersByTime(120_000);

      expect(instrumentation['isPaused']).toBe(false);
      expect(stopFn).not.toHaveBeenCalled();
    });

    it('should not pause when inactivityThresholdMs is undefined', () => {
      const stopFn = jest.fn();
      mockRecord.mockReturnValue(stopFn);

      instrumentation = initSampled({ inactivityThresholdMs: undefined });

      jest.advanceTimersByTime(120_000);

      expect(instrumentation['isPaused']).toBe(false);
      expect(stopFn).not.toHaveBeenCalled();
    });

    it('should remove DOM listeners on stopRecording', () => {
      const removeSpy = jest.spyOn(document, 'removeEventListener');

      instrumentation = initSampled({ inactivityThresholdMs: 5_000 });
      instrumentation.destroy();

      const removedEvents = removeSpy.mock.calls.map((call) => call[0]);
      expect(removedEvents).toContain('pointermove');
      expect(removedEvents).toContain('pointerdown');
      expect(removedEvents).toContain('scroll');
      expect(removedEvents).toContain('keydown');
      expect(removedEvents).toContain('input');
    });

    it('should keep DOM listeners attached across pauseRecording', () => {
      const stopFn = jest.fn();
      mockRecord.mockReturnValue(stopFn);
      const removeSpy = jest.spyOn(document, 'removeEventListener');

      instrumentation = initSampled({ inactivityThresholdMs: 5_000 });

      jest.advanceTimersByTime(5_000);
      expect(instrumentation['isPaused']).toBe(true);

      const removedEvents = removeSpy.mock.calls.map((call) => call[0]);
      expect(removedEvents).not.toContain('pointermove');
      expect(removedEvents).not.toContain('pointerdown');

      mockRecord.mockReturnValue(jest.fn());
      document.dispatchEvent(new Event('scroll'));
      expect(instrumentation['isPaused']).toBe(false);
    });

    it('should reset the inactivity timer on user interaction', () => {
      const stopFn = jest.fn();
      mockRecord.mockReturnValue(stopFn);

      instrumentation = initSampled({ inactivityThresholdMs: 5_000 });

      jest.advanceTimersByTime(4_000);
      document.dispatchEvent(new Event('keydown'));

      jest.advanceTimersByTime(4_000);
      expect(instrumentation['isPaused']).toBe(false);

      jest.advanceTimersByTime(1_000);
      expect(instrumentation['isPaused']).toBe(true);
    });
  });

  describe('recording controls', () => {
    it('should expose controls to pause and resume recording', () => {
      const initialStopFn = jest.fn();
      const resumedStopFn = jest.fn();
      mockRecord.mockReturnValueOnce(initialStopFn).mockReturnValueOnce(resumedStopFn);

      instrumentation = new ReplayInstrumentation({ inactivityThresholdMs: 0 });
      mockGetSession.mockReturnValue({ id: 'test-session', attributes: { isSampled: 'true' } });
      instrumentation['api'] = { getSession: mockGetSession, pushEvent: mockPushEvent } as any;
      instrumentation['metas'] = { addListener: mockAddListener, capture: mockCapture } as any;
      instrumentation.initialize();

      instrumentation.pauseRecording();
      expect(initialStopFn).toHaveBeenCalledTimes(1);
      expect(instrumentation['isPaused']).toBe(true);

      instrumentation.resumeRecording();
      expect(mockRecord).toHaveBeenCalledTimes(2);
      expect(instrumentation['isPaused']).toBe(false);
      expect(mockPushEvent).toHaveBeenCalledWith('faro.session_recording.paused', {
        recording_id: expect.any(String),
      });
      expect(mockPushEvent).toHaveBeenCalledWith('faro.session_recording.resumed', {
        recording_id: expect.any(String),
      });
    });

    it('should make pause and resume idempotent', () => {
      mockRecord.mockReturnValue(jest.fn());

      instrumentation = new ReplayInstrumentation({ inactivityThresholdMs: 0 });
      mockGetSession.mockReturnValue({ id: 'test-session', attributes: { isSampled: 'true' } });
      instrumentation['api'] = { getSession: mockGetSession, pushEvent: mockPushEvent } as any;
      instrumentation['metas'] = { addListener: mockAddListener, capture: mockCapture } as any;
      instrumentation.initialize();

      instrumentation.pauseRecording();
      instrumentation.pauseRecording();
      instrumentation.resumeRecording();
      instrumentation.resumeRecording();

      expect(mockPushEvent).toHaveBeenCalledTimes(3);
      expect(mockPushEvent).toHaveBeenCalledWith('faro.session_recording.started', {
        recording_id: expect.any(String),
      });
      expect(mockPushEvent).toHaveBeenCalledWith('faro.session_recording.paused', {
        recording_id: expect.any(String),
      });
      expect(mockPushEvent).toHaveBeenCalledWith('faro.session_recording.resumed', {
        recording_id: expect.any(String),
      });
    });

    it('should keep an explicitly paused recording paused until resumed', () => {
      mockRecord.mockReturnValue(jest.fn());

      instrumentation = new ReplayInstrumentation({ inactivityThresholdMs: 5_000 });
      mockGetSession.mockReturnValue({ id: 'test-session', attributes: { isSampled: 'true' } });
      instrumentation['api'] = { getSession: mockGetSession, pushEvent: mockPushEvent } as any;
      instrumentation['metas'] = { addListener: mockAddListener, capture: mockCapture } as any;
      instrumentation.initialize();
      instrumentation.pauseRecording();
      document.dispatchEvent(new Event('pointerdown'));

      expect(instrumentation['isPaused']).toBe(true);
      expect(mockRecord).toHaveBeenCalledTimes(1);

      instrumentation.resumeRecording();
      expect(instrumentation['isPaused']).toBe(false);
      expect(mockRecord).toHaveBeenCalledTimes(2);
    });

    it('should keep an explicitly paused recording paused when resume fails', () => {
      mockRecord.mockReturnValueOnce(jest.fn()).mockImplementationOnce(() => {
        throw new Error('rrweb failed');
      });

      instrumentation = new ReplayInstrumentation({ inactivityThresholdMs: 5_000 });
      mockGetSession.mockReturnValue({ id: 'test-session', attributes: { isSampled: 'true' } });
      instrumentation['api'] = { getSession: mockGetSession, pushEvent: mockPushEvent } as any;
      instrumentation['metas'] = { addListener: mockAddListener, capture: mockCapture } as any;
      instrumentation.initialize();
      instrumentation.pauseRecording();
      instrumentation.resumeRecording();
      document.dispatchEvent(new Event('pointerdown'));

      expect(instrumentation['isPaused']).toBe(true);
      expect(mockPushEvent).not.toHaveBeenCalledWith('faro.session_recording.resumed', {
        recording_id: expect.any(String),
      });
      expect(mockRecord).toHaveBeenCalledTimes(2);
    });

    it('should keep an explicitly paused recording paused when rrweb returns no stop function', () => {
      mockRecord.mockReturnValueOnce(jest.fn()).mockReturnValueOnce(undefined);

      instrumentation = new ReplayInstrumentation({ inactivityThresholdMs: 5_000 });
      mockGetSession.mockReturnValue({ id: 'test-session', attributes: { isSampled: 'true' } });
      instrumentation['api'] = { getSession: mockGetSession, pushEvent: mockPushEvent } as any;
      instrumentation['metas'] = { addListener: mockAddListener, capture: mockCapture } as any;
      instrumentation.initialize();
      instrumentation.pauseRecording();
      instrumentation.resumeRecording();

      expect(instrumentation['isPaused']).toBe(true);
      expect(mockPushEvent).not.toHaveBeenCalledWith('faro.session_recording.resumed', {
        recording_id: expect.any(String),
      });
    });
  });

  describe('samplingRate', () => {
    // session-1 hashes to ≈ 0.142 — falls below 0.2 (included) and above 0.1 (excluded)
    // session-100 hashes to ≈ 0.827 — falls above 0.5 (excluded)
    // These values are derived from the djb2-style hash in hashSessionId().

    it('should record all sampled sessions when samplingRate is 1 (default)', () => {
      instrumentation = new ReplayInstrumentation({ samplingRate: 1 });

      mockGetSession.mockReturnValue({ id: 'session-1', attributes: { isSampled: 'true' } });
      instrumentation['api'] = { getSession: mockGetSession, pushEvent: mockPushEvent } as any;
      instrumentation['metas'] = { addListener: mockAddListener, capture: mockCapture } as any;

      instrumentation.initialize();

      expect(mockRecord).toHaveBeenCalled();
      expect(instrumentation['isRecording']).toBe(true);
    });

    it('should never record when samplingRate is 0', () => {
      instrumentation = new ReplayInstrumentation({ samplingRate: 0 });

      mockGetSession.mockReturnValue({ id: 'session-1', attributes: { isSampled: 'true' } });
      instrumentation['api'] = { getSession: mockGetSession, pushEvent: mockPushEvent } as any;
      instrumentation['metas'] = { addListener: mockAddListener, capture: mockCapture } as any;

      instrumentation.initialize();

      expect(mockRecord).not.toHaveBeenCalled();
      expect(instrumentation['isRecording']).toBe(false);
    });

    it('should record when session hash falls below samplingRate', () => {
      // session-1 hash ≈ 0.142 which is below 0.2
      instrumentation = new ReplayInstrumentation({ samplingRate: 0.2 });

      mockGetSession.mockReturnValue({ id: 'session-1', attributes: { isSampled: 'true' } });
      instrumentation['api'] = { getSession: mockGetSession, pushEvent: mockPushEvent } as any;
      instrumentation['metas'] = { addListener: mockAddListener, capture: mockCapture } as any;

      instrumentation.initialize();

      expect(mockRecord).toHaveBeenCalled();
      expect(instrumentation['isRecording']).toBe(true);
    });

    it('should not record when session hash falls above samplingRate', () => {
      // session-1 hash ≈ 0.142 which is above 0.1
      instrumentation = new ReplayInstrumentation({ samplingRate: 0.1 });

      mockGetSession.mockReturnValue({ id: 'session-1', attributes: { isSampled: 'true' } });
      instrumentation['api'] = { getSession: mockGetSession, pushEvent: mockPushEvent } as any;
      instrumentation['metas'] = { addListener: mockAddListener, capture: mockCapture } as any;

      instrumentation.initialize();

      expect(mockRecord).not.toHaveBeenCalled();
      expect(instrumentation['isRecording']).toBe(false);
    });

    it('should produce the same decision across page reloads for the same session ID', () => {
      // Simulates a page reload by creating a fresh instance with the same session ID.
      // The hash-based approach must produce the same outcome both times.
      mockGetSession.mockReturnValue({ id: 'session-1', attributes: { isSampled: 'true' } });

      instrumentation = new ReplayInstrumentation({ samplingRate: 0.2 });
      instrumentation['api'] = { getSession: mockGetSession, pushEvent: mockPushEvent } as any;
      instrumentation['metas'] = { addListener: mockAddListener, capture: mockCapture } as any;
      instrumentation.initialize();
      const firstDecision = instrumentation['isRecording'];

      const instrumentation2 = new ReplayInstrumentation({ samplingRate: 0.2 });
      instrumentation2['api'] = { getSession: mockGetSession, pushEvent: mockPushEvent } as any;
      instrumentation2['metas'] = { addListener: mockAddListener, capture: mockCapture } as any;
      instrumentation2.initialize();
      const secondDecision = instrumentation2['isRecording'];
      instrumentation2.destroy();

      expect(firstDecision).toBe(secondDecision);
    });

    it('should clamp negative samplingRate to 0 and log a warning', () => {
      instrumentation = new ReplayInstrumentation({ samplingRate: -0.5 });

      mockGetSession.mockReturnValue({ id: 'session-1', attributes: { isSampled: 'true' } });
      instrumentation['api'] = { getSession: mockGetSession, pushEvent: mockPushEvent } as any;
      instrumentation['metas'] = { addListener: mockAddListener, capture: mockCapture } as any;

      const logWarnSpy = jest.spyOn(instrumentation as any, 'logWarn');

      instrumentation.initialize();

      expect(logWarnSpy).toHaveBeenCalledWith(expect.stringContaining('clamping to'));
      expect(mockRecord).not.toHaveBeenCalled();
    });

    it('should clamp samplingRate > 1 to 1 and log a warning', () => {
      instrumentation = new ReplayInstrumentation({ samplingRate: 1.5 });

      mockGetSession.mockReturnValue({ id: 'session-1', attributes: { isSampled: 'true' } });
      instrumentation['api'] = { getSession: mockGetSession, pushEvent: mockPushEvent } as any;
      instrumentation['metas'] = { addListener: mockAddListener, capture: mockCapture } as any;

      const logWarnSpy = jest.spyOn(instrumentation as any, 'logWarn');

      instrumentation.initialize();

      expect(logWarnSpy).toHaveBeenCalledWith(expect.stringContaining('clamping to'));
      expect(mockRecord).toHaveBeenCalled();
      expect(instrumentation['isRecording']).toBe(true);
    });

    it('should re-evaluate the sampling decision when session ID changes', () => {
      // session-1 hash ≈ 0.142 → included at 0.5; session-100 hash ≈ 0.827 → excluded at 0.5
      let metaListener: () => void;
      mockAddListener.mockImplementation((cb: () => void) => {
        metaListener = cb;
      });

      instrumentation = new ReplayInstrumentation({ samplingRate: 0.5 });
      mockGetSession.mockReturnValue({ id: 'session-1', attributes: { isSampled: 'true' } });
      instrumentation['api'] = { getSession: mockGetSession, pushEvent: mockPushEvent } as any;
      instrumentation['metas'] = { addListener: mockAddListener, capture: mockCapture } as any;

      instrumentation.initialize();
      expect(instrumentation['isRecording']).toBe(true);

      mockGetSession.mockReturnValue({ id: 'session-100', attributes: { isSampled: 'true' } });
      metaListener!();

      expect(instrumentation['isRecording']).toBe(false);
    });

    it('should not record when both global sampling and samplingRate are inactive', () => {
      instrumentation = new ReplayInstrumentation({ samplingRate: 0 });

      mockGetSession.mockReturnValue({ id: 'session-1', attributes: { isSampled: 'false' } });
      instrumentation['api'] = { getSession: mockGetSession, pushEvent: mockPushEvent } as any;
      instrumentation['metas'] = { addListener: mockAddListener, capture: mockCapture } as any;

      instrumentation.initialize();

      expect(mockRecord).not.toHaveBeenCalled();
      expect(instrumentation['isRecording']).toBe(false);
    });

    it('should keep hash values evenly distributed across multiple genShortID seeds', () => {
      const numBuckets = 10;
      const seeds = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
      const samplesPerSeed = 10_000;
      const numSamples = seeds.length * samplesPerSeed;
      const buckets = new Array(numBuckets).fill(0);
      const maxAllowedChiSquared = 21.67;
      const originalCrypto = globalThis.crypto;
      Object.defineProperty(globalThis, 'crypto', {
        configurable: true,
        value: {},
      });
      const randomSpy = jest.spyOn(Math, 'random');

      try {
        const inst = new ReplayInstrumentation();
        for (const seed of seeds) {
          randomSpy.mockImplementation(createSeededRandom(seed));

          for (let i = 0; i < samplesPerSeed; i++) {
            const hash = inst['hashSessionId'](genShortID());
            const bucket = Math.min(Math.floor(hash * numBuckets), numBuckets - 1);
            buckets[bucket]++;
          }
        }

        // Seed Math.random with several fixed seeds so the real genShortID() exercises a broader,
        // deterministic corpus. This uses chi-squared as a regression score, not as a p-value-based test.
        const expected = numSamples / numBuckets;
        const chiSquared = buckets.reduce((sum, observed) => {
          return sum + (observed - expected) ** 2 / expected;
        }, 0);

        expect(randomSpy).toHaveBeenCalled();
        expect(chiSquared).toBeLessThan(maxAllowedChiSquared);
      } finally {
        randomSpy.mockRestore();
        Object.defineProperty(globalThis, 'crypto', {
          configurable: true,
          value: originalCrypto,
        });
      }
    });

    it('should not start recording when session ID is null', () => {
      instrumentation = new ReplayInstrumentation({ samplingRate: 1 });

      mockGetSession.mockReturnValue({ id: undefined, attributes: { isSampled: 'true' } });
      instrumentation['api'] = { getSession: mockGetSession, pushEvent: mockPushEvent } as any;
      instrumentation['metas'] = { addListener: mockAddListener, capture: mockCapture } as any;

      instrumentation.initialize();

      expect(mockRecord).not.toHaveBeenCalled();
      expect(instrumentation['isRecording']).toBe(false);
    });
  });
});
