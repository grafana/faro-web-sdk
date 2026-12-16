import { isObject, stringifyExternalJson } from '../../utils';

import type { ExceptionCategory } from './types';

export const defaultExceptionType = 'Error';
export const defaultExceptionCategory: ExceptionCategory = 'handled_error';

export const defaultErrorArgsSerializer: (args: [any?, ...any[]]) => string = (args: [any?, ...any[]]) => {
  return args
    .map((arg) => {
      if (isObject(arg)) {
        return stringifyExternalJson(arg);
      }

      return String(arg);
    })
    .join(' ');
};
