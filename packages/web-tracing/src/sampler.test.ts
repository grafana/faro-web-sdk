import { SamplingDecision } from '@opentelemetry/sdk-trace-web';

import { initializeFaro } from '@grafana/faro-core/src/initialize';
import { getInternalMetas } from '@grafana/faro-core/src/internal';
import { mockConfig } from '@grafana/faro-core/src/testUtils';

import { getSamplingDecision, isSessionSampled } from './sampler';

describe('isSessionSampled', () => {
  it('is true when the session carries the sampled attribute', () => {
    expect(isSessionSampled({ attributes: { isSampled: 'true' } })).toBe(true);
  });

  it('is false when the session is not part of the sample', () => {
    expect(isSessionSampled({ attributes: { isSampled: 'false' } })).toBe(false);
  });

  it('is false when the session carries no attributes', () => {
    expect(isSessionSampled({ id: 'abc' })).toBe(false);
  });

  it('is false when there is no session at all', () => {
    expect(isSessionSampled()).toBe(false);
  });

  it.each([
    ['pending', { outcome: 'pending' }, false],
    ['kept', { outcome: 'kept' }, true],
    ['dropped', { outcome: 'dropped' }, false],
    ['legacy kept', { kept: true }, true],
  ] as const)('uses the %s state supplied by core', (_name, sampling, expected) => {
    const faro = initializeFaro(mockConfig());
    getInternalMetas(faro.metas).notifySessionCreated({ sessionId: 'sampled', sampling }, 'start');

    expect(isSessionSampled({ id: 'sampled' }, faro.metas)).toBe(expected);
  });
});

describe('Sampler', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('Set SamplingDecision to NOT_RECORD (0) if session is not part of the sample', () => {
    const samplingDecision = getSamplingDecision({
      attributes: {
        isSampled: 'false',
      },
    });

    expect(samplingDecision).toBe(SamplingDecision.NOT_RECORD);
  });

  it('Set SamplingDecision to RECORD_AND_SAMPLED (2) if session is part of the sample', () => {
    const samplingDecision = getSamplingDecision({
      attributes: {
        isSampled: 'true',
      },
    });

    expect(samplingDecision).toBe(SamplingDecision.RECORD_AND_SAMPLED);
  });
});
