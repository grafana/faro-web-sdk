import { isObject } from './is';

export function getCircularDependencyReplacer() {
  const valueSeen = new WeakSet<object>();
  const parents: Array<{ value: object; hasCycle: boolean }> = [];

  return function (this: unknown, _key: string | Symbol, value: unknown): unknown {
    if (!isObject(value) || value === null) {
      return value;
    }

    // `this` is the object that holds `value`, so the entries above it are complete. A wrapper around this replacer can
    // pass another `this`. Then nothing is released, because that would let a circular reference through.
    while (valueSeen.has(this as object) && parents.length > 0 && parents[parents.length - 1]!.value !== this) {
      const completed = parents.pop()!;

      // Only cycle-free objects may be written again: repeating cyclic ones grows exponentially (e.g. React fibers).
      if (!completed.hasCycle) {
        valueSeen.delete(completed.value);
      } else if (parents.length > 0) {
        parents[parents.length - 1]!.hasCycle = true;
      }
    }

    if (valueSeen.has(value)) {
      if (parents.length > 0) {
        parents[parents.length - 1]!.hasCycle = true;
      }
      return null;
    }

    valueSeen.add(value);
    parents.push({ value, hasCycle: false });
    return value;
  };
}

type JSONObject = {
  [key: string]: JSONValue;
};
type JSONArray = JSONValue[] & {};
type JSONValue = string | number | boolean | null | JSONObject | JSONArray;

export function stringifyExternalJson(json: any = {}): string {
  return JSON.stringify(json ?? {}, getCircularDependencyReplacer());
}

export function stringifyObjectValues(obj: Record<string, unknown> = {}): Record<string, string> {
  const o: Record<string, string> = {};

  for (const [key, value] of Object.entries(obj)) {
    o[key] = isObject(value) && value !== null ? stringifyExternalJson(value) : String(value);
  }

  return o;
}
