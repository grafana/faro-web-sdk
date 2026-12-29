import { isEmpty, isNull, isObject, isSyntheticEvent } from './is';

describe('Meta API', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    jest.restoreAllMocks();
  });

  it('isEmpty() determines the empty state of a given  value', () => {
    expect(isEmpty(null)).toBe(true);
    expect(isEmpty(undefined)).toBe(true);
    expect(isEmpty('')).toBe(true);
    expect(isEmpty([])).toBe(true);
    expect(isEmpty({})).toBe(true);

    expect(isEmpty(0)).toBe(false);
    expect(isEmpty('0')).toBe(false);
    expect(isEmpty([0])).toBe(false);
    expect(isEmpty({ key: 'value' })).toBe(false);
  });

  it('isNull() is true only for null', () => {
    expect(isNull(null)).toBe(true);

    expect(isNull(undefined)).toBe(false);
    expect(isNull('null')).toBe(false);
    expect(isNull(0)).toBe(false);
    expect(isNull({})).toBe(false);
  });

  it('isObject() does not treat null as an object', () => {
    expect(isObject(null)).toBe(false);

    expect(isObject({})).toBe(true);
    expect(isObject([])).toBe(true);
  });

  it('isSyntheticEvent() returns false for null', () => {
    expect(isSyntheticEvent(null)).toBe(false);
  });
});
