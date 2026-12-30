import { InternalLoggerLevel } from './const';
import { createInternalLogger } from './createInternalLogger';

describe('createInternalLogger', () => {
  it('keeps logging off after creating an enabled logger', () => {
    const unpatchedConsole = { ...console, error: jest.fn() };
    createInternalLogger(unpatchedConsole, InternalLoggerLevel.ERROR);
    const silent = createInternalLogger(unpatchedConsole, InternalLoggerLevel.OFF);

    silent.error('ignored');

    expect(unpatchedConsole.error).not.toHaveBeenCalled();
  });

  it('preserves the level and console of an existing logger', () => {
    const firstConsole = { ...console, error: jest.fn(), warn: jest.fn() };
    const secondConsole = { ...console, error: jest.fn(), warn: jest.fn() };
    const first = createInternalLogger(firstConsole, InternalLoggerLevel.ERROR);
    const second = createInternalLogger(secondConsole, InternalLoggerLevel.WARN);

    first.error('first');
    first.warn('ignored');
    second.warn('second');

    expect(firstConsole.error).toHaveBeenCalledWith('Faro\n', 'first');
    expect(firstConsole.warn).not.toHaveBeenCalled();
    expect(secondConsole.error).not.toHaveBeenCalled();
    expect(secondConsole.warn).toHaveBeenCalledTimes(1);
    expect(secondConsole.warn).toHaveBeenCalledWith('Faro\n', 'second');
  });
});
