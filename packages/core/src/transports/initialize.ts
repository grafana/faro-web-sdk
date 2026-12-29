import { type Config, defaultBatchingConfig } from '../config';
import { getInternalMetas } from '../internal';
import type { InternalLogger } from '../internalLogger';
import type { Metas } from '../metas';
import { captureMetas, isMetaCaptured, markMetaCaptured } from '../metas/capture';
import type { UnpatchedConsole } from '../unpatchedConsole';

import { BatchExecutor } from './batchExecutor';
import { TransportItemType } from './const';
import type { BeforeSendHook, Transport, TransportItem, Transports } from './types';

const hasOwn = Object.prototype.hasOwnProperty;
const fnToString = Function.prototype.toString;
const objToString = Object.prototype.toString;
const propertyIsEnumerable = Object.prototype.propertyIsEnumerable;
const nativeHasOwnPropertySource = fnToString.call(hasOwn);
const nativeFunctionCallSource = fnToString.call(Function.prototype.call);

const numberValueOf = Number.prototype.valueOf;
const numberToString = Number.prototype.toString;
const stringValueOf = String.prototype.valueOf;
const stringToString = String.prototype.toString;
const booleanValueOf = Boolean.prototype.valueOf;
const bigIntValueOf = typeof BigInt === 'function' ? BigInt.prototype.valueOf : undefined;
const symbolValueOf = typeof Symbol === 'function' ? Symbol.prototype.valueOf : undefined;
const nativeValueOfSource = fnToString.call(numberValueOf);
const nativeToStringSource = fnToString.call(stringToString);

const MAX_ACTIVE_TO_JSON_DEPTH = 64;

function getGetter<T>(proto: object | undefined, key: PropertyKey): (() => T) | undefined {
  return proto ? (Object.getOwnPropertyDescriptor(proto, key)?.get as (() => T) | undefined) : undefined;
}

const arrayBufferByteLength = getGetter<number>(ArrayBuffer.prototype, 'byteLength');
const sharedArrayBufferByteLength =
  typeof SharedArrayBuffer === 'function' ? getGetter<number>(SharedArrayBuffer.prototype, 'byteLength') : undefined;

const dataViewBuffer = getGetter<ArrayBufferLike>(DataView.prototype, 'buffer');
const dataViewByteOffset = getGetter<number>(DataView.prototype, 'byteOffset');
const dataViewByteLength = getGetter<number>(DataView.prototype, 'byteLength');

const typedArrayProto = Object.getPrototypeOf(Uint8Array.prototype) as object;
const typedArrayToStringTag = getGetter<string | undefined>(typedArrayProto, Symbol.toStringTag);
const typedArrayBuffer = getGetter<ArrayBufferLike>(typedArrayProto, 'buffer');
const typedArrayByteOffset = getGetter<number>(typedArrayProto, 'byteOffset');
const typedArrayByteLength = getGetter<number>(typedArrayProto, 'byteLength');
const typedArrayLength = getGetter<number>(typedArrayProto, 'length');

const dateGetTime = Date.prototype.getTime;
const nativeDateToJsonSource = fnToString.call(Date.prototype.toJSON);

const urlProto = typeof URL === 'function' ? URL.prototype : undefined;
const urlHref = getGetter<string>(urlProto, 'href');
const nativeUrlToJsonSource =
  urlProto && typeof urlProto.toJSON === 'function' ? fnToString.call(urlProto.toJSON) : undefined;

const regExpGlobal = getGetter<boolean | undefined>(RegExp.prototype, 'global');
const regExpSource = getGetter<string>(RegExp.prototype, 'source');
const regExpFlagGetters: Array<[string, (() => boolean | undefined) | undefined]> = [
  ['d', getGetter<boolean | undefined>(RegExp.prototype, 'hasIndices')],
  ['g', regExpGlobal],
  ['i', getGetter<boolean | undefined>(RegExp.prototype, 'ignoreCase')],
  ['m', getGetter<boolean | undefined>(RegExp.prototype, 'multiline')],
  ['s', getGetter<boolean | undefined>(RegExp.prototype, 'dotAll')],
  ['u', getGetter<boolean | undefined>(RegExp.prototype, 'unicode')],
  ['v', getGetter<boolean | undefined>(RegExp.prototype, 'unicodeSets')],
  ['y', getGetter<boolean | undefined>(RegExp.prototype, 'sticky')],
];

const mapSize = getGetter<number>(Map.prototype, 'size');
const mapForEach = Map.prototype.forEach;
const mapSet = Map.prototype.set;

const setSize = getGetter<number>(Set.prototype, 'size');
const setForEach = Set.prototype.forEach;
const setAdd = Set.prototype.add;

const domExceptionProto = typeof DOMException === 'function' ? DOMException.prototype : undefined;
const domExceptionName = getGetter<string>(domExceptionProto, 'name');
const domExceptionMessage = getGetter<string>(domExceptionProto, 'message');

type TypedArrayConstructor = new (buffer: ArrayBufferLike, byteOffset?: number, length?: number) => ArrayBufferView;

const typedArrayConstructors: Record<string, TypedArrayConstructor | undefined> = {
  Int8Array: typeof Int8Array === 'function' ? Int8Array : undefined,
  Uint8Array: typeof Uint8Array === 'function' ? Uint8Array : undefined,
  Uint8ClampedArray: typeof Uint8ClampedArray === 'function' ? Uint8ClampedArray : undefined,
  Int16Array: typeof Int16Array === 'function' ? Int16Array : undefined,
  Uint16Array: typeof Uint16Array === 'function' ? Uint16Array : undefined,
  Int32Array: typeof Int32Array === 'function' ? Int32Array : undefined,
  Uint32Array: typeof Uint32Array === 'function' ? Uint32Array : undefined,
  Float32Array: typeof Float32Array === 'function' ? Float32Array : undefined,
  Float64Array: typeof Float64Array === 'function' ? Float64Array : undefined,
  BigInt64Array: typeof BigInt64Array === 'function' ? BigInt64Array : undefined,
  BigUint64Array: typeof BigUint64Array === 'function' ? BigUint64Array : undefined,
};

const builtinPrototypes = new Set<object>(
  [
    Object.prototype,
    Array.prototype,
    Function.prototype,
    Date.prototype,
    RegExp.prototype,
    Map.prototype,
    Set.prototype,
    Error.prototype,
    TypeError.prototype,
    RangeError.prototype,
    SyntaxError.prototype,
    ReferenceError.prototype,
    URIError.prototype,
    EvalError.prototype,
    typeof AggregateError === 'function' ? AggregateError.prototype : undefined,
    domExceptionProto,
    urlProto,
    ArrayBuffer.prototype,
    typeof SharedArrayBuffer === 'function' ? SharedArrayBuffer.prototype : undefined,
    DataView.prototype,
    typedArrayProto,
    Number.prototype,
    String.prototype,
    Boolean.prototype,
    typeof BigInt === 'function' ? BigInt.prototype : undefined,
    typeof Symbol === 'function' ? Symbol.prototype : undefined,
    ...Object.values(typedArrayConstructors).map((ctor) => ctor?.prototype),
    (globalThis as { Float16Array?: { prototype: object } }).Float16Array?.prototype,
  ].filter((proto): proto is object => Boolean(proto))
);

interface ActiveToJsonEntry {
  result: object;
  copy: object;
}

interface ActiveToJsonAlias {
  value: object;
  result: object;
}

interface CopyState {
  // Completed or in-progress clones of objects without custom toJSON().
  // Preserves ordinary shared references and breaks raw cycles.
  rawCopies: Map<object, object>;
  // Objects in rawCopies that are currently on the active recursion stack.
  activeRaw: Set<object>;
  // Objects whose custom toJSON() is currently executing/cloning on the active stack.
  // Tracks every active frame independently of property key so stateful conversions
  // terminate while genuine cycles stop at MAX_ACTIVE_TO_JSON_DEPTH.
  // Never persists after that conversion finishes so later fields re-run toJSON(key).
  activeToJson: Map<object, ActiveToJsonEntry[]>;
  // Immediate return values of custom toJSON() currently being cloned with toJSON suppressed.
  // Never persists after that clone finishes so later direct references still run toJSON(key).
  activeSuppressed: Map<object, object>;
  // Raw backing ArrayBuffer / SharedArrayBuffer clones kept separate from custom toJSON() outputs.
  bufferCopies: Map<object, ArrayBufferLike>;
  // Cloned custom prototypes that carry mutable own object properties (without accessors).
  protoCopies: Map<object, object>;
}

function createCopyState(): CopyState {
  return {
    rawCopies: new Map(),
    activeRaw: new Set(),
    activeToJson: new Map(),
    activeSuppressed: new Map(),
    bufferCopies: new Map(),
    protoCopies: new Map(),
  };
}

function tryCall<T>(value: object, fn: (() => T) | undefined): { ok: true; value: T } | { ok: false } {
  if (!fn) {
    return { ok: false };
  }
  try {
    return { ok: true, value: fn.call(value) };
  } catch {
    return { ok: false };
  }
}

function isTypedArrayIndex(key: string, length: number): boolean {
  if (key.length === 0) {
    return false;
  }
  const index = Number(key);
  return Number.isInteger(index) && index >= 0 && index < length && String(index) === key;
}

function isObjectOrFunction(value: unknown): value is object {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

function isCrossRealmObjectPrototype(proto: object): boolean {
  return (
    Object.getPrototypeOf(proto) === null &&
    hasOwn.call(proto, 'hasOwnProperty') &&
    isNativeMethod(Object.getOwnPropertyDescriptor(proto, 'hasOwnProperty')?.value, nativeHasOwnPropertySource)
  );
}

function isCrossRealmFunctionPrototype(proto: object): boolean {
  return (
    typeof proto === 'function' &&
    isRealmRootPrototype(proto) &&
    hasOwn.call(proto, 'call') &&
    hasOwn.call(proto, 'apply') &&
    hasOwn.call(proto, 'bind') &&
    isNativeMethod(Object.getOwnPropertyDescriptor(proto, 'call')?.value, nativeFunctionCallSource)
  );
}

function isSafeBuiltinPrototype(proto: object): boolean {
  return (
    builtinPrototypes.has(proto) ||
    isCrossRealmObjectPrototype(proto) ||
    isCrossRealmFunctionPrototype(proto) ||
    isDefaultErrorProto(proto) ||
    isDefaultDomExceptionProto(proto)
  );
}

function hasProtoChainAccessor(proto: object): boolean {
  let current: unknown = proto;
  while (isObjectOrFunction(current) && !isSafeBuiltinPrototype(current)) {
    for (const key of Reflect.ownKeys(current)) {
      const desc = Object.getOwnPropertyDescriptor(current, key);
      if (desc && ('get' in desc || 'set' in desc) && (desc.get || desc.set)) {
        return true;
      }
    }
    current = Object.getPrototypeOf(current);
  }
  return false;
}

function hasMutableProtoProperties(proto: object): boolean {
  let current: unknown = proto;
  while (isObjectOrFunction(current) && !isSafeBuiltinPrototype(current)) {
    for (const key of Reflect.ownKeys(current)) {
      const desc = Object.getOwnPropertyDescriptor(current, key);
      if (!desc) {
        continue;
      }
      if ('get' in desc || 'set' in desc) {
        if (desc.get || desc.set) {
          return true;
        }
        continue;
      }
      if (desc.value !== null && typeof desc.value === 'object') {
        return true;
      }
      if (typeof desc.value === 'function') {
        return true;
      }
    }
    current = Object.getPrototypeOf(current);
  }
  return false;
}

function clonePrototype(proto: object, state: CopyState, source: object): object {
  if (isSafeBuiltinPrototype(proto) || !hasMutableProtoProperties(proto)) {
    return proto;
  }
  const hasAccessor = hasProtoChainAccessor(proto);
  if (!hasAccessor) {
    const cached = state.protoCopies.get(proto);
    if (cached) {
      return cached;
    }
  }
  const parentProto: unknown = Object.getPrototypeOf(proto);
  const clonedParent = isObjectOrFunction(parentProto) ? clonePrototype(parentProto, state, source) : null;
  const protoCopy = Object.create(clonedParent) as object;

  const canShareRaw =
    !hasAccessor &&
    !getCustomToJson(proto) &&
    !state.activeRaw.has(proto) &&
    !state.activeSuppressed.has(proto) &&
    !state.activeToJson.has(proto) &&
    !state.rawCopies.has(proto);
  if (!hasAccessor) {
    state.protoCopies.set(proto, protoCopy);
  }
  if (canShareRaw) {
    state.rawCopies.set(proto, protoCopy);
    state.activeRaw.add(proto);
  }
  try {
    for (const key of Reflect.ownKeys(proto)) {
      const desc = Object.getOwnPropertyDescriptor(proto, key);
      if (!desc) {
        continue;
      }
      const keyString = typeof key === 'string' ? key : '';
      if ('value' in desc) {
        if (typeof desc.value === 'function' && (key === 'toJSON' || !getCustomToJson(desc.value))) {
          continue;
        }
        const value = desc.value === proto ? protoCopy : copyData(desc.value, state, keyString);
        Object.defineProperty(protoCopy, key, {
          value,
          enumerable: desc.enumerable,
          configurable: true,
          writable: true,
        });
      } else if (desc.get) {
        let getterValue: unknown;
        try {
          getterValue = desc.get.call(source);
        } catch {
          continue;
        }
        Object.defineProperty(protoCopy, key, {
          value: copyData(getterValue, state, keyString),
          enumerable: desc.enumerable,
          configurable: true,
          writable: true,
        });
      }
    }
  } finally {
    if (canShareRaw) {
      state.activeRaw.delete(proto);
    }
  }
  return protoCopy;
}

function getActiveToJsonCopy(value: object, state: CopyState): object | undefined {
  const active = state.activeToJson.get(value);
  if (!active || active.length < MAX_ACTIVE_TO_JSON_DEPTH) {
    return undefined;
  }
  return active[0]!.copy;
}

function getComparableKeys(value: object, isArray: boolean): string[] {
  if (!isArray) {
    return Object.keys(value);
  }
  const arrayLength = (value as unknown[]).length;
  return Object.getOwnPropertyNames(value).filter(
    (key) => key !== 'length' && (isTypedArrayIndex(key, arrayLength) || propertyIsEnumerable.call(value, key))
  );
}

function isShallowSamePlainResult(a: object, b: object): boolean {
  if (a === b) {
    return true;
  }
  const protoA: unknown = Object.getPrototypeOf(a);
  const protoB: unknown = Object.getPrototypeOf(b);
  if (protoA !== protoB) {
    return false;
  }
  const bothArrays = Array.isArray(a) && Array.isArray(b);
  if (Array.isArray(a) !== Array.isArray(b)) {
    return false;
  }
  const isPlain = protoA === null || (typeof protoA === 'object' && Object.getPrototypeOf(protoA) === null);
  if (!isPlain && !bothArrays) {
    return false;
  }
  if (bothArrays && a.length !== b.length) {
    return false;
  }
  const keysA = getComparableKeys(a, bothArrays);
  const keysB = getComparableKeys(b, bothArrays);
  if (keysA.length !== keysB.length) {
    return false;
  }
  for (let i = 0; i < keysA.length; i++) {
    const key = keysA[i]!;
    if (keysB[i] !== key) {
      return false;
    }
    const descA = Object.getOwnPropertyDescriptor(a, key);
    const descB = Object.getOwnPropertyDescriptor(b, key);
    if (!descA || !descB || !('value' in descA) || !('value' in descB)) {
      return false;
    }
    if (!Object.is(descA.value, descB.value)) {
      return false;
    }
  }
  return true;
}

function callGetter<T>(value: object, getter: (() => T) | undefined): T | undefined {
  if (!getter) {
    return undefined;
  }
  try {
    return getter.call(value);
  } catch {
    return undefined;
  }
}

function getDateTime(value: object): number | undefined {
  try {
    return dateGetTime.call(value);
  } catch {
    return undefined;
  }
}

function isRegExpObject(value: object): boolean {
  if (!regExpGlobal) {
    return false;
  }
  try {
    return typeof regExpGlobal.call(value) === 'boolean';
  } catch {
    return false;
  }
}

function getRegExpFlags(value: object): string {
  let flags = '';
  for (const [flag, getter] of regExpFlagGetters) {
    if (getter && getter.call(value)) {
      flags += flag;
    }
  }
  return flags;
}

function isMapObject(value: object): boolean {
  return callGetter(value, mapSize) !== undefined;
}

function isSetObject(value: object): boolean {
  return callGetter(value, setSize) !== undefined;
}

function getDomExceptionInit(value: object): { name: string; message: string } | undefined {
  const name = callGetter(value, domExceptionName);
  const message = callGetter(value, domExceptionMessage);
  if (name === undefined || message === undefined) {
    return undefined;
  }
  return { name, message };
}

function isErrorObject(value: object): boolean {
  const isError = (Error as { isError?: (candidate: unknown) => boolean }).isError;
  if (typeof isError === 'function') {
    return isError(value);
  }
  return objToString.call(value) === '[object Error]';
}

function findPropertyOwnerOrSelf(value: object, key: PropertyKey): object | null {
  let current: unknown = value;
  while (isObjectOrFunction(current)) {
    if (hasOwn.call(current, key)) {
      return current;
    }
    current = Object.getPrototypeOf(current);
  }
  return null;
}

function findPropertyOwner(value: object, key: string): object | null {
  let proto: unknown = Object.getPrototypeOf(value);
  while (isObjectOrFunction(proto)) {
    if (hasOwn.call(proto, key)) {
      return proto;
    }
    proto = Object.getPrototypeOf(proto);
  }
  return null;
}

function isDefaultBoxedMethod(value: object, kind: 'number' | 'string', key: 'valueOf' | 'toString'): boolean {
  const owner = findPropertyOwnerOrSelf(value, key);
  if (!owner) {
    return false;
  }
  const desc = Object.getOwnPropertyDescriptor(owner, key);
  if (!desc || !('value' in desc)) {
    return false;
  }
  const hostDefault =
    kind === 'number'
      ? key === 'valueOf'
        ? numberValueOf
        : numberToString
      : key === 'valueOf'
        ? stringValueOf
        : stringToString;
  if (desc.value === hostDefault) {
    return true;
  }
  if (!isRealmRootPrototype(owner)) {
    return false;
  }
  const hasKindShape =
    kind === 'number'
      ? hasOwn.call(owner, 'toFixed') && hasOwn.call(owner, 'toExponential')
      : hasOwn.call(owner, 'charAt') && hasOwn.call(owner, 'charCodeAt');
  const expectedSource = key === 'valueOf' ? nativeValueOfSource : nativeToStringSource;
  return hasKindShape && isNativeMethod(desc.value, expectedSource);
}

function hasCustomBoxedCoercion(source: object, kind: 'number' | 'string'): boolean {
  const toPrimitiveOwner = findPropertyOwnerOrSelf(source, Symbol.toPrimitive);
  if (toPrimitiveOwner) {
    const desc = Object.getOwnPropertyDescriptor(toPrimitiveOwner, Symbol.toPrimitive);
    if (!desc || 'get' in desc || (desc.value !== undefined && desc.value !== null)) {
      return true;
    }
  }
  return !isDefaultBoxedMethod(source, kind, 'valueOf') || !isDefaultBoxedMethod(source, kind, 'toString');
}

function isRealmRootPrototype(proto: object): boolean {
  const parent: unknown = Object.getPrototypeOf(proto);
  return parent !== null && typeof parent === 'object' && Object.getPrototypeOf(parent) === null;
}

function getFunctionSource(fn: unknown): string | undefined {
  if (typeof fn !== 'function') {
    return undefined;
  }
  try {
    return fnToString.call(fn);
  } catch {
    return undefined;
  }
}

function hasOnlyDefaultFunctionKeys(candidate: Function, host: Function, allowPrototypeMatch?: object): boolean {
  const candidateKeys = Reflect.ownKeys(candidate);
  const hostKeys = Reflect.ownKeys(host);
  if (candidateKeys.length !== hostKeys.length) {
    return false;
  }
  for (const fnKey of candidateKeys) {
    if (!hostKeys.includes(fnKey)) {
      return false;
    }
    const cDesc = Object.getOwnPropertyDescriptor(candidate, fnKey);
    const hDesc = Object.getOwnPropertyDescriptor(host, fnKey);
    if (!cDesc || !hDesc) {
      return false;
    }
    if ('get' in cDesc || 'set' in cDesc) {
      if (
        !('get' in hDesc || 'set' in hDesc) ||
        (cDesc.get && !isNativeMethod(cDesc.get, getFunctionSource(hDesc.get))) ||
        (cDesc.set && !isNativeMethod(cDesc.set, getFunctionSource(hDesc.set)))
      ) {
        return false;
      }
      continue;
    }
    if (fnKey === 'prototype' && allowPrototypeMatch && cDesc.value === allowPrototypeMatch) {
      continue;
    }
    if (typeof cDesc.value === 'function') {
      if (typeof hDesc.value !== 'function' || !isNativeMethod(cDesc.value, getFunctionSource(hDesc.value))) {
        return false;
      }
      continue;
    }
    if (cDesc.value !== null && typeof cDesc.value === 'object') {
      return false;
    }
    if (!Object.is(cDesc.value, hDesc.value)) {
      return false;
    }
  }
  return true;
}

function isCleanCrossRealmBuiltinProto(proto: object, hostProto: object): boolean {
  if (proto === hostProto) {
    return true;
  }
  if (!isRealmRootPrototype(proto)) {
    return false;
  }
  for (const key of Reflect.ownKeys(proto)) {
    const hostDesc = Object.getOwnPropertyDescriptor(hostProto, key);
    const desc = Object.getOwnPropertyDescriptor(proto, key);
    if (!hostDesc || !desc) {
      return false;
    }
    if ('get' in desc || 'set' in desc) {
      if (!('get' in hostDesc || 'set' in hostDesc)) {
        return false;
      }
      if (desc.get && !isNativeMethod(desc.get, getFunctionSource(hostDesc.get))) {
        return false;
      }
      if (desc.set && !isNativeMethod(desc.set, getFunctionSource(hostDesc.set))) {
        return false;
      }
      continue;
    }
    if (typeof desc.value === 'function') {
      if (typeof hostDesc.value !== 'function' || !isNativeMethod(desc.value, getFunctionSource(hostDesc.value))) {
        return false;
      }
      if (!hasOnlyDefaultFunctionKeys(desc.value, hostDesc.value, key === 'constructor' ? proto : undefined)) {
        return false;
      }
      continue;
    }
    if (desc.value !== null && typeof desc.value === 'object') {
      return false;
    }
    if (!Object.is(desc.value, hostDesc.value)) {
      return false;
    }
  }
  return true;
}

function isNativeMethod(fn: unknown, expectedSource: string | undefined): boolean {
  if (typeof fn !== 'function' || !expectedSource) {
    return false;
  }
  try {
    return fnToString.call(fn) === expectedSource;
  } catch {
    return false;
  }
}

function isDefaultDateToJson(value: object, toJson: unknown): boolean {
  if (toJson === Date.prototype.toJSON) {
    return true;
  }
  if (hasOwn.call(value, 'toJSON')) {
    return false;
  }
  const owner = findPropertyOwner(value, 'toJSON');
  if (!owner || !isRealmRootPrototype(owner)) {
    return false;
  }
  const desc = Object.getOwnPropertyDescriptor(owner, 'toJSON');
  return (
    desc?.value === toJson &&
    hasOwn.call(owner, 'getTime') &&
    hasOwn.call(owner, 'toISOString') &&
    isNativeMethod(toJson, nativeDateToJsonSource)
  );
}

function isDefaultUrlToJson(value: object, toJson: unknown): boolean {
  if (urlProto && toJson === urlProto.toJSON) {
    return true;
  }
  if (hasOwn.call(value, 'toJSON')) {
    return false;
  }
  const owner = findPropertyOwner(value, 'toJSON');
  if (!owner || !isRealmRootPrototype(owner)) {
    return false;
  }
  const desc = Object.getOwnPropertyDescriptor(owner, 'toJSON');
  return (
    desc?.value === toJson &&
    hasOwn.call(owner, 'href') &&
    hasOwn.call(owner, 'searchParams') &&
    isNativeMethod(toJson, nativeUrlToJsonSource)
  );
}

function isDefaultDomExceptionProto(proto: object): boolean {
  if (proto === domExceptionProto) {
    return true;
  }
  const parent: unknown = Object.getPrototypeOf(proto);
  return (
    parent !== null &&
    typeof parent === 'object' &&
    hasOwn.call(proto, 'INDEX_SIZE_ERR') &&
    isRealmRootPrototype(parent)
  );
}

function isDefaultErrorProto(proto: object): boolean {
  return (
    proto === Error.prototype ||
    (isRealmRootPrototype(proto) &&
      hasOwn.call(proto, 'name') &&
      Object.getOwnPropertyDescriptor(proto, 'name')?.value === 'Error')
  );
}

function copyRawBuffer(source: object): ArrayBufferLike | undefined {
  const abByteLength = callGetter(source, arrayBufferByteLength);
  if (abByteLength !== undefined) {
    const next = new ArrayBuffer(abByteLength);
    new Uint8Array(next).set(new Uint8Array(source as ArrayBuffer));
    return next;
  }
  const sabByteLength = callGetter(source, sharedArrayBufferByteLength);
  if (sabByteLength !== undefined) {
    const next = new SharedArrayBuffer(sabByteLength);
    new Uint8Array(next).set(new Uint8Array(source as SharedArrayBuffer));
    return next;
  }
  return undefined;
}

function copyBackingBuffer(source: object, state: CopyState): ArrayBufferLike {
  const existing = state.bufferCopies.get(source);
  if (existing) {
    return existing;
  }
  const next = copyRawBuffer(source);
  if (!next) {
    throw new TypeError('Invalid backing buffer');
  }
  state.bufferCopies.set(source, next);
  return next;
}

interface BufferConstructorLike {
  isBuffer: (value: unknown) => boolean;
  from: (arrayBuffer: ArrayBufferLike, byteOffset?: number, length?: number) => ArrayBufferView;
  prototype?: { toJSON?: unknown };
}

function getBufferConstructor(value: object): BufferConstructorLike | undefined {
  const proto = Object.getPrototypeOf(value) as { constructor?: unknown } | null;
  const ctor = proto?.constructor as Partial<BufferConstructorLike> | undefined;
  if (ctor && typeof ctor.isBuffer === 'function' && typeof ctor.from === 'function' && ctor.isBuffer(value)) {
    return ctor as BufferConstructorLike;
  }
  return undefined;
}

function getCustomToJson(value: object): ((key: string) => unknown) | undefined {
  if (!('toJSON' in value)) {
    return undefined;
  }
  const toJson: unknown = (value as { toJSON?: unknown }).toJSON;
  if (typeof toJson !== 'function') {
    return undefined;
  }
  if (getDateTime(value) !== undefined && isDefaultDateToJson(value, toJson)) {
    return undefined;
  }
  if (callGetter(value, urlHref) !== undefined && isDefaultUrlToJson(value, toJson)) {
    return undefined;
  }
  if (callGetter(value, typedArrayToStringTag) === 'Uint8Array') {
    const bufferCtor = getBufferConstructor(value);
    if (bufferCtor && toJson === bufferCtor.prototype?.toJSON && !hasOwn.call(value, 'toJSON')) {
      return undefined;
    }
  }
  return toJson as (key: string) => unknown;
}

function hasInheritedToJson(value: object): boolean {
  return findPropertyOwner(value, 'toJSON') !== null;
}

function isValidMeta(meta: unknown): boolean {
  return Boolean(meta) && typeof meta === 'object' && !Array.isArray(meta);
}

function cloneObject(
  source: object,
  state: CopyState,
  mode: 'raw' | 'suppressed',
  aliasKey?: ActiveToJsonAlias
): object {
  let copy: object;
  let copyNonEnumerable = false;
  let isArraySource = false;
  let skipOwnProperties = false;
  let skipTypedArrayIndicesLength: number | undefined;
  let pendingCustomProto: object | undefined;
  let boxedCoercion: { kind: 'number'; value: number } | { kind: 'string'; value: string } | undefined;
  let boxedCoercionFailed = false;
  let isRegExpSource = false;
  let isMapSource = false;
  let isSetSource = false;
  let aliasEntry: ActiveToJsonEntry | undefined;
  const suppressToJson = mode === 'suppressed';

  if (ArrayBuffer.isView(source)) {
    // Backing buffers must stay raw buffers and never run an attached toJSON.
    const dvByteLength = callGetter(source, dataViewByteLength);
    if (dvByteLength !== undefined) {
      const buffer = copyBackingBuffer(dataViewBuffer!.call(source), state);
      copy = new DataView(buffer, dataViewByteOffset!.call(source), dvByteLength);
    } else {
      const taTag = callGetter(source, typedArrayToStringTag);
      if (taTag !== undefined) {
        const buffer = copyBackingBuffer(typedArrayBuffer!.call(source), state);
        const byteOffset = typedArrayByteOffset!.call(source);
        const byteLength = typedArrayByteLength!.call(source);
        const length = typedArrayLength!.call(source);
        const bufferCtor = taTag === 'Uint8Array' ? getBufferConstructor(source) : undefined;
        if (bufferCtor) {
          copy = bufferCtor.from(buffer, byteOffset, byteLength);
        } else {
          const ctor = typedArrayConstructors[taTag];
          copy = ctor
            ? new ctor(buffer, byteOffset, length)
            : Reflect.construct((Object.getPrototypeOf(source) as { constructor: Function }).constructor, [
                buffer,
                byteOffset,
                length,
              ]);
        }
        skipTypedArrayIndicesLength = length;
      } else {
        const proto: unknown = Object.getPrototypeOf(source);
        if (isObjectOrFunction(proto) && !isSafeBuiltinPrototype(proto) && hasMutableProtoProperties(proto)) {
          copy = Object.create(null);
          pendingCustomProto = proto;
        } else {
          copy = Object.create(proto as object | null);
        }
      }
    }
  } else {
    const abByteLength = callGetter(source, arrayBufferByteLength);
    const sabByteLength = abByteLength === undefined ? callGetter(source, sharedArrayBufferByteLength) : undefined;
    if (abByteLength !== undefined || sabByteLength !== undefined) {
      const existing = suppressToJson ? undefined : state.bufferCopies.get(source);
      if (existing) {
        copy = existing;
      } else {
        const next = copyRawBuffer(source)!;
        if (!suppressToJson) {
          state.bufferCopies.set(source, next);
        }
        copy = next;
      }
    } else {
      const dateTime = getDateTime(source);
      const href = dateTime === undefined ? callGetter(source, urlHref) : undefined;
      if (dateTime !== undefined) {
        copy = new Date(dateTime);
      } else if (href !== undefined) {
        copy = new URL(href);
      } else if (isRegExpObject(source)) {
        copy = new RegExp(regExpSource!.call(source), getRegExpFlags(source));
        isRegExpSource = true;
      } else if (isMapObject(source)) {
        copy = new Map();
        isMapSource = true;
      } else if (isSetObject(source)) {
        copy = new Set();
        isSetSource = true;
      } else {
        const domExceptionInit = getDomExceptionInit(source);
        if (domExceptionInit !== undefined) {
          copy = new DOMException(domExceptionInit.message, domExceptionInit.name);
          const proto: unknown = Object.getPrototypeOf(source);
          if (isObjectOrFunction(proto) && !isDefaultDomExceptionProto(proto)) {
            pendingCustomProto = proto;
          }
          copyNonEnumerable = true;
        } else if (isErrorObject(source)) {
          const msgDesc = Object.getOwnPropertyDescriptor(source, 'message');
          const errorMessage =
            msgDesc && 'value' in msgDesc && typeof msgDesc.value === 'string' ? msgDesc.value : undefined;
          copy = new Error(errorMessage);
          const proto: unknown = Object.getPrototypeOf(source);
          if (isObjectOrFunction(proto) && !isDefaultErrorProto(proto)) {
            pendingCustomProto = proto;
          }
          copyNonEnumerable = true;
        } else {
          const boxedNumber = tryCall(source, numberValueOf);
          const boxedString = !boxedNumber.ok ? tryCall(source, stringValueOf) : undefined;
          const boxedBoolean = !boxedNumber.ok && !boxedString?.ok ? tryCall(source, booleanValueOf) : undefined;
          const boxedBigInt =
            !boxedNumber.ok && !boxedString?.ok && !boxedBoolean?.ok ? tryCall(source, bigIntValueOf) : undefined;
          const boxedSymbol =
            !boxedNumber.ok && !boxedString?.ok && !boxedBoolean?.ok && !boxedBigInt?.ok
              ? tryCall(source, symbolValueOf)
              : undefined;
          if (boxedNumber.ok) {
            copy = new Number(boxedNumber.value);
            if (hasCustomBoxedCoercion(source, 'number')) {
              try {
                boxedCoercion = { kind: 'number', value: Number(source) };
              } catch {
                boxedCoercionFailed = true;
              }
            }
            if (suppressToJson) {
              // Native JSON unboxes Number results without visiting unrelated own/prototype accessors.
              skipOwnProperties = true;
            } else {
              const proto: unknown = Object.getPrototypeOf(source);
              if (
                isObjectOrFunction(proto) &&
                !isCleanCrossRealmBuiltinProto(proto, Number.prototype) &&
                !isSafeBuiltinPrototype(proto) &&
                hasMutableProtoProperties(proto)
              ) {
                pendingCustomProto = proto;
                if (!boxedCoercion && !boxedCoercionFailed) {
                  boxedCoercion = { kind: 'number', value: boxedNumber.value };
                }
              }
            }
          } else if (boxedString?.ok) {
            copy = new String(boxedString.value);
            if (hasCustomBoxedCoercion(source, 'string')) {
              try {
                boxedCoercion = { kind: 'string', value: String(source) };
              } catch {
                boxedCoercionFailed = true;
              }
            }
            if (suppressToJson) {
              skipOwnProperties = true;
            } else {
              const proto: unknown = Object.getPrototypeOf(source);
              if (
                isObjectOrFunction(proto) &&
                !isCleanCrossRealmBuiltinProto(proto, String.prototype) &&
                !isSafeBuiltinPrototype(proto) &&
                hasMutableProtoProperties(proto)
              ) {
                pendingCustomProto = proto;
                if (!boxedCoercion && !boxedCoercionFailed) {
                  boxedCoercion = { kind: 'string', value: boxedString.value };
                }
              }
            }
          } else if (boxedBoolean?.ok) {
            copy = new Boolean(boxedBoolean.value);
            if (suppressToJson) {
              skipOwnProperties = true;
            } else {
              const proto: unknown = Object.getPrototypeOf(source);
              if (
                isObjectOrFunction(proto) &&
                !isCleanCrossRealmBuiltinProto(proto, Boolean.prototype) &&
                !isSafeBuiltinPrototype(proto) &&
                hasMutableProtoProperties(proto)
              ) {
                pendingCustomProto = proto;
              }
            }
          } else if (boxedBigInt?.ok) {
            copy = Object(boxedBigInt.value);
            const proto: unknown = Object.getPrototypeOf(source);
            if (
              isObjectOrFunction(proto) &&
              typeof BigInt === 'function' &&
              !isCleanCrossRealmBuiltinProto(proto, BigInt.prototype) &&
              !isSafeBuiltinPrototype(proto) &&
              hasMutableProtoProperties(proto)
            ) {
              pendingCustomProto = proto;
            }
          } else if (boxedSymbol?.ok) {
            copy = Object(boxedSymbol.value);
            const proto: unknown = Object.getPrototypeOf(source);
            if (
              isObjectOrFunction(proto) &&
              typeof Symbol === 'function' &&
              !isCleanCrossRealmBuiltinProto(proto, Symbol.prototype) &&
              !isSafeBuiltinPrototype(proto) &&
              hasMutableProtoProperties(proto)
            ) {
              pendingCustomProto = proto;
            }
          } else if (Array.isArray(source)) {
            copy = new Array(source.length);
            isArraySource = true;
          } else {
            const proto: unknown = Object.getPrototypeOf(source);
            if (isObjectOrFunction(proto) && !isSafeBuiltinPrototype(proto) && hasMutableProtoProperties(proto)) {
              copy = Object.create(null);
              pendingCustomProto = proto;
            } else {
              copy = Object.create(proto as object | null);
            }
          }
        }
      }
    }
  }

  // Register active targets before recursing so self/mutual cycles resolve to
  // the copy without persisting key-specific or suppressed toJSON entries.
  if (suppressToJson) {
    state.activeSuppressed.set(source, copy);
  } else {
    state.rawCopies.set(source, copy);
    state.activeRaw.add(source);
  }
  if (aliasKey) {
    let entries = state.activeToJson.get(aliasKey.value);
    if (!entries) {
      entries = [];
      state.activeToJson.set(aliasKey.value, entries);
    }
    aliasEntry = { result: aliasKey.result, copy };
    entries.push(aliasEntry);
  }

  try {
    if (pendingCustomProto) {
      Object.setPrototypeOf(copy, clonePrototype(pendingCustomProto, state, source));
    }

    if (isRegExpSource) {
      (copy as RegExp).lastIndex = copyData(Reflect.get(source, 'lastIndex'), state, 'lastIndex') as number;
    } else if (isMapSource) {
      mapForEach.call(source, (entryValue, entryKey) => {
        mapSet.call(copy, copyData(entryKey, state, ''), copyData(entryValue, state, ''));
      });
    } else if (isSetSource) {
      setForEach.call(source, (entryValue) => {
        setAdd.call(copy, copyData(entryValue, state, ''));
      });
    }

    if (!skipOwnProperties) {
      const arrayLength = isArraySource ? (source as unknown[]).length : undefined;
      const keys = copyNonEnumerable || isArraySource ? Object.getOwnPropertyNames(source) : Object.keys(source);
      for (const property of keys) {
        if (arrayLength !== undefined) {
          if (property === 'length') {
            continue;
          }
          if (!isTypedArrayIndex(property, arrayLength) && !propertyIsEnumerable.call(source, property)) {
            continue;
          }
        }
        if (skipTypedArrayIndicesLength !== undefined && isTypedArrayIndex(property, skipTypedArrayIndicesLength)) {
          continue;
        }
        if ((boxedCoercion || boxedCoercionFailed) && (property === 'valueOf' || property === 'toString')) {
          const ownPropDesc = Object.getOwnPropertyDescriptor(source, property);
          if (
            ownPropDesc &&
            ('get' in ownPropDesc || 'set' in ownPropDesc || typeof ownPropDesc.value === 'function')
          ) {
            continue;
          }
        }
        const descriptor = Object.getOwnPropertyDescriptor(copy, property);
        if (descriptor && !descriptor.configurable) {
          continue;
        }
        const propertyValue: unknown = Reflect.get(source, property);
        const copiedValue = copyData(propertyValue, state, property);
        if (
          suppressToJson &&
          property === 'toJSON' &&
          typeof propertyValue === 'function' &&
          copiedValue === undefined
        ) {
          continue;
        }
        Object.defineProperty(copy, property, {
          value: copiedValue,
          enumerable: propertyIsEnumerable.call(source, property),
          configurable: true,
          writable: true,
        });
      }
      if (arrayLength !== undefined) {
        let proto: unknown = Object.getPrototypeOf(source);
        while (isObjectOrFunction(proto)) {
          for (const protoKey of Object.getOwnPropertyNames(proto)) {
            if (
              isTypedArrayIndex(protoKey, arrayLength) &&
              !hasOwn.call(source, protoKey) &&
              !hasOwn.call(copy, protoKey)
            ) {
              const inheritedValue: unknown = Reflect.get(source, protoKey);
              Object.defineProperty(copy, protoKey, {
                value: copyData(inheritedValue, state, protoKey),
                enumerable: true,
                configurable: true,
                writable: true,
              });
            }
          }
          proto = Object.getPrototypeOf(proto);
        }
      }
    }

    if (boxedCoercion) {
      if (findPropertyOwnerOrSelf(copy, Symbol.toPrimitive) !== null) {
        Object.defineProperty(copy, Symbol.toPrimitive, {
          value: undefined,
          enumerable: false,
          configurable: true,
          writable: true,
        });
      }
      if (boxedCoercion.kind === 'number') {
        const coercedValue = boxedCoercion.value;
        Object.defineProperty(copy, 'valueOf', {
          value: () => coercedValue,
          enumerable: false,
          configurable: true,
          writable: true,
        });
      } else {
        const coercedValue = boxedCoercion.value;
        Object.defineProperty(copy, 'toString', {
          value: () => coercedValue,
          enumerable: false,
          configurable: true,
          writable: true,
        });
      }
    } else if (boxedCoercionFailed) {
      if (findPropertyOwnerOrSelf(copy, Symbol.toPrimitive) !== null) {
        Object.defineProperty(copy, Symbol.toPrimitive, {
          value: undefined,
          enumerable: false,
          configurable: true,
          writable: true,
        });
      }
      Object.defineProperty(copy, 'valueOf', {
        value: undefined,
        enumerable: false,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(copy, 'toString', {
        value: undefined,
        enumerable: false,
        configurable: true,
        writable: true,
      });
    }

    const shouldShadowToJson = suppressToJson || hasOwn.call(source, 'toJSON');
    if (shouldShadowToJson && !hasOwn.call(copy, 'toJSON') && hasInheritedToJson(copy)) {
      Object.defineProperty(copy, 'toJSON', {
        value: undefined,
        enumerable: false,
        configurable: true,
        writable: true,
      });
    }
  } finally {
    if (aliasKey && aliasEntry) {
      const entries = state.activeToJson.get(aliasKey.value);
      if (entries) {
        const index = entries.lastIndexOf(aliasEntry);
        if (index !== -1) {
          entries.splice(index, 1);
        }
        if (entries.length === 0) {
          state.activeToJson.delete(aliasKey.value);
        }
      }
    }
    if (suppressToJson) {
      state.activeSuppressed.delete(source);
    } else {
      state.activeRaw.delete(source);
    }
  }

  return copy;
}

function copyWithToJson(value: object, toJson: (key: string) => unknown, state: CopyState, key: string): unknown {
  const serialized = toJson.call(value, key);
  if (typeof serialized === 'function') {
    return undefined;
  }
  if (!serialized || typeof serialized !== 'object') {
    return serialized;
  }
  if (state.activeSuppressed.has(serialized)) {
    return state.activeSuppressed.get(serialized);
  }
  if (state.activeRaw.has(serialized)) {
    return state.rawCopies.get(serialized);
  }
  if (serialized === value) {
    return cloneObject(value, state, 'suppressed');
  }
  const activeSameValue = state.activeToJson.get(value);
  if (activeSameValue) {
    for (const entry of activeSameValue) {
      if (isShallowSamePlainResult(entry.result, serialized)) {
        return entry.copy;
      }
    }
  }
  // Match JSON.stringify: invoke toJSON once per value, never recursively on its result.
  return cloneObject(serialized, state, 'suppressed', { value, result: serialized });
}

// Hooks and pending transports need independent graphs. JSON round-tripping
// would change non-finite numbers, dates, typed arrays and shared references.
function copyData(value: unknown, state: CopyState = createCopyState(), key = ''): unknown {
  // Functions can carry mutable own properties and closure state, so only honor callable toJSON.
  if (typeof value === 'function') {
    const activeCopy = getActiveToJsonCopy(value, state);
    if (activeCopy) {
      return activeCopy;
    }
    const toJson = getCustomToJson(value);
    return toJson ? copyWithToJson(value, toJson, state, key) : undefined;
  }
  if (!value || typeof value !== 'object') {
    return value;
  }
  const activeCopy = getActiveToJsonCopy(value, state);
  if (activeCopy) {
    return activeCopy;
  }
  const toJson = getCustomToJson(value);
  if (toJson) {
    return copyWithToJson(value, toJson, state, key);
  }
  if (state.activeSuppressed.has(value)) {
    return state.activeSuppressed.get(value);
  }
  if (state.rawCopies.has(value)) {
    return state.rawCopies.get(value);
  }
  return cloneObject(value, state, 'raw');
}

export function initializeTransports(
  unpatchedConsole: UnpatchedConsole,
  internalLogger: InternalLogger,
  config: Config,
  metas: Metas
): { transports: Transports; stopBatching: () => void } {
  internalLogger.debug('Initializing transports');

  const internal = getInternalMetas(metas);
  const transports: Transport[] = [];
  const changeListeners = new Set<() => void>();
  const onChange: NonNullable<Transports['onChange']> = (listener) => {
    changeListeners.add(listener);
    return () => {
      changeListeners.delete(listener);
    };
  };
  const notifyChange = () => {
    for (const listener of changeListeners) {
      try {
        listener();
      } catch (error) {
        internalLogger.error('Transport change listener failed', error);
      }
    }
  };

  // `config.paused` is the single source of truth so that the paused state stays
  // observable through `faro.config.paused` after `faro.pause()` / `faro.unpause()`
  let beforeSendHooks: BeforeSendHook[] = [];

  const add: Transports['add'] = (...newTransports) => {
    internalLogger.debug('Adding transports');
    let changed = false;

    newTransports.forEach((newTransport) => {
      internalLogger.debug(`Adding "${newTransport.name}" transport`);

      const exists = transports.some((existingTransport) => existingTransport === newTransport);

      if (exists) {
        internalLogger.warn(`Transport ${newTransport.name} is already added`);

        return;
      }

      newTransport.unpatchedConsole = unpatchedConsole;
      newTransport.internalLogger = internalLogger;
      newTransport.config = config;
      newTransport.metas = metas;

      transports.push(newTransport);
      changed = true;
    });
    if (changed) {
      notifyChange();
    }
  };

  const addBeforeSendHooks: Transports['addBeforeSendHooks'] = (...newBeforeSendHooks) => {
    internalLogger.debug('Adding beforeSendHooks\n', beforeSendHooks);

    newBeforeSendHooks.forEach((beforeSendHook) => {
      if (beforeSendHook) {
        beforeSendHooks.push(beforeSendHook);
      }
    });
  };

  const snapshot = (item: TransportItem, phase: 'input' | 'intermediate' | 'output'): TransportItem | null => {
    try {
      // Keep the original out of the deep copy. A thrown value can be falsy or even undefined.
      let payload = item.payload;
      let original: { originalError: unknown } | undefined;
      if (config.preserveOriginalError && item.type === TransportItemType.EXCEPTION && 'originalError' in payload) {
        const { originalError, ...rest } = payload;
        if (phase === 'input') {
          original = { originalError };
        }
        payload = rest;
      }
      const copy = copyData({ ...item, payload }) as TransportItem;
      if (!isValidMeta(copy?.meta)) {
        internalLogger.error('Skipping item with invalid metadata');
        return null;
      }
      if (original) {
        Object.assign(copy.payload, original);
      }
      return copy;
    } catch {
      internalLogger.error('Skipping item with unserializable metadata or payload');
      return null;
    }
  };

  const normalizeMeta = (item: TransportItem): TransportItem | null => {
    const meta = item.meta;
    if (!isValidMeta(meta)) {
      internalLogger.error('Skipping item with invalid metadata');
      return null;
    }
    try {
      const toJson = getCustomToJson(meta);
      if (!toJson) {
        return item;
      }
      const nextMeta = copyWithToJson(meta, toJson, createCopyState(), 'meta');
      if (!isValidMeta(nextMeta)) {
        internalLogger.error('Skipping item with invalid metadata');
        return null;
      }
      return { ...item, meta: nextMeta as TransportItem['meta'] };
    } catch {
      internalLogger.error('Skipping item with unserializable metadata or payload');
      return null;
    }
  };

  const applyBeforeSendHooks = (items: TransportItem[]): TransportItem[] => {
    if (!beforeSendHooks.length) {
      return items.map(normalizeMeta).filter((item): item is TransportItem => !!item);
    }

    const sampling = internal.sessionSamplingHook;
    // Captures can share metadata, caller values and the payload used for deduplication.
    let filteredItems = items.map((item) => snapshot(item, 'input'));

    for (const [hookIndex, hook] of beforeSendHooks.entries()) {
      // Keep the indexes aligned with the captured items until all hooks have run.
      filteredItems = filteredItems.map((item, index) => {
        if (!item) {
          return null;
        }
        const result = hook === sampling?.filter ? sampling.filter(item, items[index]?.meta.session) : hook(item);
        // A hook can attach shared objects, even to a fresh item. Isolate its result
        // before the hook runs again for the next item or passes it to a later hook.
        return result ? snapshot(result, hookIndex === beforeSendHooks.length - 1 ? 'output' : 'intermediate') : null;
      });
    }
    return filteredItems.filter((item): item is TransportItem => !!item);
  };

  const prepareBatch = (items: TransportItem[]) => {
    // With only immediate transports the hooks have already run for these items.
    return transports.some((transport) => transport.isBatched()) ? applyBeforeSendHooks(items) : [];
  };

  // One flush can split into more requests than a transport has free slots.
  // Keep at most one batch worth of prepared items per blocked transport.
  type PendingGroup = { items: TransportItem[]; batch?: object };
  const pending = new Map<Transport, { groups: PendingGroup[]; size: number; waiting: boolean }>();
  const itemLimit = config.batching?.itemLimit ?? defaultBatchingConfig.itemLimit;

  const drain = (transport: Transport, ready?: Promise<void>) => {
    const queue = pending.get(transport);
    if (!queue || queue.waiting || config.paused) {
      return;
    }
    while (queue.groups.length) {
      ready ??= transport.waitForCapacity?.();
      if (ready) {
        queue.waiting = true;
        ready.then(() => {
          queue.waiting = false;
          drain(transport);
        });
        return;
      }
      const { items, batch } = queue.groups.shift()!;
      queue.size -= items.length;
      transport.send(items, batch);
    }
    pending.delete(transport);
  };

  const copyItems = (items: TransportItem[]) => {
    const owned: TransportItem[] = [];
    for (const item of items) {
      try {
        owned.push(copyData(item) as TransportItem);
      } catch {
        internalLogger.error('Skipping item that could not be copied');
      }
    }
    return owned;
  };

  const batchedSend = (groupItems: TransportItem[], batch?: object) => {
    // A synchronous transform can mutate its input before the next receiver
    // even checks capacity. Prepare all receivers before the first send.
    const deliveries = transports
      .filter((transport) => transport.isBatched())
      .map((transport) => ({
        transport,
        items: transports.length > 1 ? copyItems(groupItems) : groupItems,
      }));
    for (const { transport, items } of deliveries) {
      if (!items.length) {
        continue;
      }
      internalLogger.debug(`Transporting item using ${transport.name}\n`, items);
      if (!transport.waitForCapacity) {
        transport.send(items);
        continue;
      }

      const queue = pending.get(transport);
      const ready = queue ? undefined : transport.waitForCapacity();
      if (!queue && !ready && !config.paused) {
        transport.send(items, batch);
        continue;
      }
      if (queue && queue.size + items.length > itemLimit) {
        internalLogger.error(`Pending batch full for ${transport.name}`);
        continue;
      }

      const owned = items === groupItems ? copyItems(items) : items;
      if (!owned.length) {
        continue;
      }
      const group = { items: owned, batch };
      if (queue) {
        queue.groups.push(group);
        queue.size += owned.length;
      } else {
        pending.set(transport, { groups: [group], size: owned.length, waiting: false });
        drain(transport, ready);
      }
    }
  };

  const instantSend = (item: TransportItem) => {
    // prevent all beforeSend hooks being executed twice if batching is enabled.
    if (config.batching?.enabled && transports.every((transport) => transport.isBatched())) {
      return;
    }

    const [filteredItem] = applyBeforeSendHooks([item]);

    if (filteredItem === undefined) {
      return;
    }

    const deliveries = transports
      .filter((transport) => !config.batching?.enabled || !transport.isBatched())
      .map((transport) => ({ transport, item: transports.length > 1 ? copyItems([filteredItem])[0] : filteredItem }));
    for (const { transport, item } of deliveries) {
      if (item) {
        internalLogger.debug(`Transporting item using ${transport.name}\n`, item);
        transport.send(transport.isBatched() ? [item] : item);
      }
    }
  };

  let batchExecutor: BatchExecutor | undefined;

  if (config.batching?.enabled) {
    batchExecutor = new BatchExecutor(
      batchedSend,
      { sendTimeout: config.batching.sendTimeout, itemLimit: config.batching.itemLimit, paused: config.paused },
      prepareBatch,
      internalLogger
    );
  }

  // Send a signal to the appropriate transports
  //
  // 1. If SDK is paused, early return
  // 2. If batching is not enabled send the signal to all transports
  //    instantly.
  // 3i. If batching is enabled, enqueue the signal
  // 3ii. Send the signal instantly to all un-batched transports
  const execute: Transports['execute'] = (item) => {
    if (config.paused || !internal.shouldCapture()) {
      return;
    }

    // Older extensions submit fresh items using metas.value. Reconcile those at
    // entry, while previously captured items (including delayed user actions)
    // retain their ownership. Explicitly supplied different sessions stay intact.
    if (!isMetaCaptured(item.meta)) {
      const previousSessionId = metas.value.session?.id;
      const meta = captureMetas(metas);
      if (config.paused) {
        return;
      }
      const itemMeta = { ...item.meta };
      const matchesSession = itemMeta.session?.id === previousSessionId;
      if (matchesSession && meta.session?.id !== previousSessionId) {
        if (meta.session === undefined) {
          delete itemMeta.session;
        } else {
          itemMeta.session = meta.session;
        }
      } else if (matchesSession && itemMeta.session && internal.captureSession) {
        // Keep the extension's own attributes and overrides when the session hasn't rotated.
        itemMeta.session = internal.captureSession(itemMeta.session);
      }
      item = {
        ...item,
        meta: markMetaCaptured(itemMeta),
      };
    }

    internal.intercept(item, (nextItem) => {
      // Interceptors may defer an item until well after it entered the SDK.
      // Do not let a release during a paused interval bypass pause().
      if (config.paused) {
        return;
      }
      if (config.batching?.enabled) {
        batchExecutor?.addItem(nextItem);
      }

      instantSend(nextItem);
    });
  };

  const getBeforeSendHooks: Transports['getBeforeSendHooks'] = () => [...beforeSendHooks];

  const isPaused: Transports['isPaused'] = () => config.paused;

  const pause: Transports['pause'] = () => {
    internalLogger.debug('Pausing transports');
    batchExecutor?.pause();

    config.paused = true;
  };

  const remove: Transports['remove'] = (...transportsToRemove) => {
    internalLogger.debug('Removing transports');
    let changed = false;

    transportsToRemove.forEach((transportToRemove) => {
      internalLogger.debug(`Removing "${transportToRemove.name}" transport`);

      const existingTransportIndex = transports.indexOf(transportToRemove);

      if (existingTransportIndex === -1) {
        internalLogger.warn(`Transport "${transportToRemove.name}" is not added`);

        return;
      }

      transports.splice(existingTransportIndex, 1);
      pending.delete(transportToRemove);
      changed = true;
    });
    if (changed) {
      notifyChange();
    }
  };

  const removeBeforeSendHooks: Transports['removeBeforeSendHooks'] = (...beforeSendHooksToRemove) => {
    internalLogger.debug('Removing beforeSendHooks');

    beforeSendHooks = beforeSendHooks.filter((beforeSendHook) => !beforeSendHooksToRemove.includes(beforeSendHook));
  };

  const unpause: Transports['unpause'] = () => {
    internalLogger.debug('Unpausing transports');
    batchExecutor?.start();

    config.paused = false;
    for (const transport of pending.keys()) {
      drain(transport);
    }
  };

  const registry: Transports = {
    onChange,
    add,
    addBeforeSendHooks,
    getBeforeSendHooks,
    execute,
    isPaused,
    pause,
    remove,
    removeBeforeSendHooks,
    get transports() {
      return [...transports];
    },
    unpause,
  };

  const stopBatching = () => {
    pending.clear();
    batchExecutor?.destroy();
    batchExecutor = undefined;
  };

  return { transports: registry, stopBatching };
}
