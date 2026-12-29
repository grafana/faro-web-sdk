import { getCircularDependencyReplacer, stringifyExternalJson, stringifyObjectValues } from './json';

describe('json', () => {
  it('replace circular references with null value', () => {
    const replacer = getCircularDependencyReplacer();

    const obj = { a: 1 };
    (obj as any).circular = obj;

    expect(JSON.stringify(obj, replacer)).toBe('{"a":1,"circular":null}');
  });

  it('stringifyExternalJson function replaces circular references with null value', () => {
    const obj = { a: 1 };
    (obj as any).circular = obj;

    expect(stringifyExternalJson(obj)).toBe('{"a":1,"circular":null}');
  });

  it('writes an object that is referenced twice in full both times', () => {
    const address = { city: 'Oslo', geo: { lat: 59 } };

    expect(stringifyExternalJson({ billing: address, shipping: address, all: [address, address.geo] })).toBe(
      '{"billing":{"city":"Oslo","geo":{"lat":59}},"shipping":{"city":"Oslo","geo":{"lat":59}},"all":[{"city":"Oslo","geo":{"lat":59}},{"lat":59}]}'
    );
  });

  it('writes shared references in full next to a circular reference', () => {
    const address = { city: 'Oslo' };
    const order: Record<string, unknown> = { billing: address, shipping: address };
    order['self'] = order;
    order['last'] = address;

    expect(stringifyExternalJson(order)).toBe(
      '{"billing":{"city":"Oslo"},"shipping":{"city":"Oslo"},"self":null,"last":{"city":"Oslo"}}'
    );
  });

  it('writes an object that contains a circular reference only once', () => {
    const parent: Record<string, unknown> = { name: 'parent' };
    parent['child'] = { parent };

    expect(stringifyExternalJson({ first: parent, second: parent })).toBe(
      '{"first":{"name":"parent","child":{"parent":null}},"second":null}'
    );
  });

  it('replaces circular references when the replacer is called without its holder', () => {
    const wrapper = { replacer: getCircularDependencyReplacer() };
    const replacer = getCircularDependencyReplacer();
    const obj: Record<string, unknown> = { a: 1 };
    obj['circular'] = obj;

    expect(JSON.stringify(obj, (key, value) => replacer(key, value))).toBe('{"a":1,"circular":null}');
    expect(JSON.stringify(obj, (key, value) => wrapper.replacer(key, value))).toBe('{"a":1,"circular":null}');
  });

  it('stringifyObjectValues function stringifies object values', () => {
    const obj = { a: 1, b: { c: 2 }, d: 'foo', e: true, f: [true, 'a', 1], g: null };

    const objectWithStringifiedValues = stringifyObjectValues(obj);
    expect(objectWithStringifiedValues).toStrictEqual({
      a: '1',
      b: '{"c":2}',
      d: 'foo',
      e: 'true',
      f: '[true,\"a\",1]',
      g: 'null',
    });

    Object.values(objectWithStringifiedValues).forEach((key) => {
      expect(typeof key).toBe('string');
    });
  });

  it('stringifyObjectValues function return an empty object if parameter is undefined', () => {
    expect(stringifyObjectValues()).toStrictEqual({});
  });
});
