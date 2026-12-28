import { runInNewContext } from 'node:vm';

import rulesHashVectors from './__vectors__/rules-hash.json';
import { keyFraction, keyU32, triggerKeyFraction } from './key';
import {
  type Attributes,
  canonicalize,
  createSession,
  decide,
  globMatch,
  matchScope,
  matchTrigger,
  normalizeDocument,
  parse,
  restoreSession,
  RuleDocumentError,
  SCHEMA,
} from './rules';

// The design doc's example: one exclusion, one base rate, three triggers (one of them
// scoped, one with a triggerRate).
const DOC = {
  schema: SCHEMA,
  rules: [
    { id: 'no-bots', scope: { 'browser.userAgent': '*HeadlessChrome*' }, action: 'drop' },
    { id: 'default-base', action: 'keep_session', baseRate: 0.05 },
    { id: 'errors', trigger: { type: 'error' }, scope: {}, action: 'keep_session_and_replay' },
    {
      id: 'vip-checkout',
      trigger: { type: 'page_view', match: { view: '/checkout/*' } },
      scope: { 'session.attributes.FI': 'acme' },
      action: 'keep_session',
    },
    {
      id: 'checkout-failed',
      trigger: { type: 'custom_event', match: { name: 'checkout_failed' } },
      scope: {},
      action: 'keep_session_and_replay',
      triggerRate: 0.5,
    },
  ],
};

const chrome: Attributes = { 'browser.userAgent': 'Mozilla/5.0 Chrome/128', 'browser.name': 'Chrome' };
const acme: Attributes = { ...chrome, 'session.attributes.FI': 'acme' };
const other: Attributes = { ...chrome, 'session.attributes.FI': 'other' };
const bot: Attributes = { ...chrome, 'browser.userAgent': 'Mozilla/5.0 HeadlessChrome/128' };

/** First session id (from a fixed sequence) whose key satisfies the predicate. */
function sidWhere(pred: (k: number) => boolean): string {
  for (let i = 0; i < 100_000; i++) {
    const s = `t${i}`;
    if (pred(keyFraction(s))) {
      return s;
    }
  }
  throw new Error('no id found');
}
const SID_IN_5 = sidWhere((k) => k < 0.05); // in the base sample at 0.05
const SID_OUT = sidWhere((k) => k >= 0.5); // out at 0.05

const doc = (rules: unknown[]) => ({ schema: SCHEMA, rules });
const rejects = (rules: unknown[], re: RegExp) => expect(() => parse(doc(rules))).toThrow(re);

function withInheritedIndex<T>(index: number, value: unknown, run: () => T): T {
  const previous = Object.getOwnPropertyDescriptor(Object.prototype, index);
  Object.defineProperty(Object.prototype, index, { configurable: true, writable: true, value });
  try {
    return run();
  } finally {
    if (previous) {
      Object.defineProperty(Object.prototype, index, previous);
    } else {
      Reflect.deleteProperty(Object.prototype, index);
    }
  }
}

describe('parse', () => {
  it('ignores inherited array entries when there is no base rule or catch-all', () => {
    const input = doc([{ id: 'bots', action: 'drop', scope: { role: 'bot' } }]);
    const expected = parse(input);
    expect(withInheritedIndex(0, 'unrelated', () => parse(input))).toEqual(expected);
    const absent = { kind: 'exclusion', rule: { id: 'absent' } };
    expect(withInheritedIndex(-1, absent, () => parse(input)).warnings).toEqual([]);
  });

  it('uses only own JSON fields in scopes and matches from a realm with inherited strings', () => {
    const foreign = (input: unknown) =>
      runInNewContext('Object.prototype.sdkVersion = "1"; Object.prototype.role = "bot"; JSON.parse(input)', {
        input: JSON.stringify(input),
      });
    const drop = { id: 'bots', action: 'drop' };
    const input = doc([
      { ...drop, scope: { role: 'bot' } },
      { id: 'errors', action: 'keep_session', trigger: { type: 'error', match: { code: '5*' } } },
      { id: 'views', action: 'keep_session', trigger: { type: 'page_view', match: {} } },
    ]);
    const parsed = parse(foreign(input));
    expect(parsed.rulesHash).toBe(parse(input).rulesHash);
    expect(decide(parsed, { role: 'bot' }, SID_OUT).dropped).toBe(true);
    const s = createSession(parsed, SID_OUT);
    expect(s.decide({}).decision.dropped).toBe(false);
    expect(s.observe({ type: 'error', fields: { code: '400' } }).fired).toHaveLength(0);
    expect(s.observe({ type: 'error', fields: { code: '500' } }).fired).toHaveLength(1);
    expect(s.observe({ type: 'page_view', fields: {} }).fired).toHaveLength(1);

    const empty = parse(foreign(doc([{ ...drop, scope: {} }])));
    expect(empty.rulesHash).toBe(parse(doc([drop])).rulesHash);
    expect(decide(empty, {}, SID_OUT).dropped).toBe(true);
    expect(empty.warnings).toEqual([expect.stringMatching(/drops every session/)]);
    expect(canonicalize(foreign({ extension: { scope: {} } }))).toBe('{"extension":{"scope":{}}}');
  });

  it('ignores enumerable helpers on the host and foreign Object prototypes', () => {
    const expected = parse(DOC);
    const s = createSession(expected, SID_OUT);
    s.decide(other);
    const state = s.serialize();
    const foreign = runInNewContext('Object.prototype.helper = () => 1; JSON.parse(input)', {
      input: JSON.stringify({ document: DOC, state }),
    });
    expect(parse(foreign.document).rulesHash).toBe(expected.rulesHash);
    expect(restoreSession(expected, foreign.state)?.serialize()).toEqual(state);
    Object.defineProperty(Object.prototype, 'samplingTestHelper', {
      configurable: true,
      enumerable: true,
      value: () => 1,
    });
    try {
      const parsed = parse(DOC);
      expect(parsed.rulesHash).toBe(expected.rulesHash);
      expect(decide(parsed, bot, SID_OUT).dropped).toBe(true);
      expect(restoreSession(parsed, state)?.serialize()).toEqual(state);
    } finally {
      Reflect.deleteProperty(Object.prototype, 'samplingTestHelper');
    }
  });

  it('keeps frozen rules independent of prototype changes after parsing', () => {
    const drop = parse(doc([{ id: 'all', action: 'drop' }]));
    const errors = parse(doc([{ id: 'errors', action: 'keep_session', trigger: { type: 'error' } }]));
    const s = createSession(errors, SID_OUT);
    s.decide({});
    try {
      Object.defineProperty(Object.prototype, 'scope', { configurable: true, value: { role: 'bot' } });
      Object.defineProperty(Object.prototype, 'triggerRate', { configurable: true, writable: true, value: 0 });
      Object.defineProperty(Object.prototype, 'match', { configurable: true, value: { value: 'never' } });
      expect(decide(drop, {}, SID_OUT).dropped).toBe(true);
      expect(s.observe({ type: 'error', fields: {} }).fired).toEqual([
        { ruleId: 'errors', action: 'keep_session', triggerRate: null },
      ]);
      expect(s.verdict?.rulesHash).toBe(errors.rulesHash);
    } finally {
      Reflect.deleteProperty(Object.prototype, 'scope');
      Reflect.deleteProperty(Object.prototype, 'triggerRate');
      Reflect.deleteProperty(Object.prototype, 'match');
    }
  });

  it('rejects scopes and matches that would become catch-alls when copied', () => {
    const drop = { id: 'bots', action: 'drop' };
    const parent = Object.assign(Object.create(null), { scope: { role: 'bot' } });
    for (const scope of [
      new Map([['role', 'bot']]),
      new Set(),
      new Date(),
      Object.create({ role: 'bot' }),
      Object.create(parent),
      { role: undefined },
    ]) {
      expect(() => parse(doc([{ ...drop, scope }]))).toThrow(RuleDocumentError);
    }
    expect(() => parse(doc([Object.assign(Object.create(parent), drop)]))).toThrow(RuleDocumentError);
    const trigger = { type: 'error', match: /payment/ };
    expect(() => parse(doc([{ id: 'payment', action: 'keep_session', trigger }]))).toThrow(RuleDocumentError);
  });

  it('accepts dictionaries from another realm and dictionaries without a prototype', () => {
    const scope = { 'custom.😀': 'bot' };
    const input = doc([{ id: 'bots', action: 'drop', scope }]);
    const foreign = runInNewContext('(' + JSON.stringify(input) + ')');
    expect(Object.getPrototypeOf(foreign)).not.toBe(Object.prototype);
    for (const parsed of [
      parse(foreign),
      parse(doc([{ id: 'bots', action: 'drop', scope: Object.assign(Object.create(null), scope) }])),
    ]) {
      expect(parsed.rulesHash).toBe(parse(input).rulesHash);
      expect(parsed.warnings).toEqual([]);
      expect(decide(parsed, scope, SID_OUT).dropped).toBe(true);
      expect(decide(parsed, {}, SID_OUT).dropped).toBe(false);
    }
  });

  it('rejects invalid canonical JSON in the parser and the standalone canonicalizer', () => {
    const sparse = new Array(2);
    sparse[1] = DOC.rules[0];
    const cycle: unknown[] = [];
    cycle.push(cycle);
    for (const invalid of [
      doc(new Array(1)),
      doc(sparse),
      { ...doc([]), ['\ud800']: 'x' },
      doc([{ id: 'bots', action: 'drop', scope: { role: '\udead' } }]),
      ...[cycle, [undefined], () => 1, Symbol('x'), BigInt(1), NaN, Infinity, -Infinity, new Map()].map((extra) => ({
        ...doc([]),
        extra,
      })),
    ]) {
      expect(() => parse(invalid)).toThrow(RuleDocumentError);
      expect(() => canonicalize(invalid)).toThrow(RuleDocumentError);
    }
    expect(() => canonicalize(undefined)).toThrow(RuleDocumentError);
  });

  it('omits undefined object properties and allows shared subobjects', () => {
    const scope = { plan: 'free' };
    const rule = { id: 'free', action: 'drop', scope };
    const rules = doc([rule, { ...rule, id: 'other' }]);
    expect(parse({ ...rules, extra: undefined }).rulesHash).toBe(parse(rules).rulesHash);
    expect(canonicalize({ ...rule, trigger: undefined })).toBe(canonicalize(rule));
  });

  it('warns on unknown document, rule and trigger keys, leaving custom fields open', () => {
    const parsed = parse({
      ...doc([
        { id: 'bots', action: 'drop', scopes: { role: 'bot' } },
        {
          id: 'pay',
          action: 'keep_session',
          trigger_rate: 0.1,
          trigger: { type: 'error', matches: {}, match: { custom: '*' } },
        },
      ]),
      revision: 1,
    });
    const messages = parsed.warnings.join('\n');
    expect(messages).toMatch(/revision/);
    expect(messages).toMatch(/bots.*scopes/);
    expect(messages).toMatch(/pay.*trigger_rate/);
    expect(messages).toMatch(/pay.*matches/);
    expect(messages).not.toMatch(/custom/);
    expect(messages).toMatch(/drops every session/);
  });

  it('warns when a drop excludes everyone even if it is the only rule', () => {
    const parsed = parse(doc([{ id: 'off', action: 'drop' }]));
    expect(parsed.warnings.join()).toMatch(/off.*drops every session/);
    expect(decide(parsed, {}, SID_OUT).dropped).toBe(true);
  });

  it('classifies rules and hashes the document', () => {
    const parsed = parse(DOC);
    expect(parsed.rules.map((r) => r.kind)).toEqual(['exclusion', 'base_rate', 'trigger', 'trigger', 'trigger']);
    expect(parsed.warnings).toEqual([]);
    expect(parsed.rulesHash).toMatch(/^[0-9a-f]{16}$/);
  });

  it('rulesHash ignores key order and whitespace but not content', () => {
    const a = parse(DOC).rulesHash;
    const reordered = JSON.parse(JSON.stringify(DOC));
    reordered.rules = reordered.rules.map((r: Record<string, unknown>) =>
      Object.fromEntries(Object.entries(r).reverse())
    );
    expect(parse(reordered).rulesHash).toBe(a);
    const changed = JSON.parse(JSON.stringify(DOC));
    changed.rules[1].baseRate = 0.1;
    expect(parse(changed).rulesHash).not.toBe(a);
    expect(canonicalize({ b: 1, a: [true, null, 'x'] })).toBe('{"a":[true,null,"x"],"b":1}');
  });

  it('reproduces the canonical form and rulesHash of every document in spec/sampling/rules-hash.json', () => {
    for (const v of rulesHashVectors) {
      expect(canonicalize(normalizeDocument(v.document as Record<string, unknown>))).toBe(v.canonical);
      expect(parse(v.document).rulesHash).toBe(v.rulesHash);
    }
  });

  it('canonicalize follows RFC 8785 where JSON serializers usually disagree', () => {
    // No HTML escaping, non-ASCII literal, control characters as \u00xx lowercase.
    expect(canonicalize({ v: '<a&b> "q" \\ \u0001 ünï' })).toBe('{"v":"<a&b> \\"q\\" \\\\ \\u0001 ünï"}');
    // ES6 number formatting: no exponent down to 1e-6, exponent without zero padding below.
    expect(canonicalize({ r: [0, 1, 0.5, 0.000001, 1e-7, 0.1] })).toBe('{"r":[0,1,0.5,0.000001,1e-7,0.1]}');
    // Keys sort by UTF-16 code units: U+1F600 (surrogates D83D DE00) sorts before U+FF01.
    expect(canonicalize({ '！': 1, '\u{1f600}': 2, a: 3 })).toBe('{"a":3,"\u{1f600}":2,"！":1}');
    // Integer-like keys sort as strings. A JS object would put them in numeric order.
    expect(canonicalize({ '10': 1, '2': 2, '1': 3, b: 4 })).toBe('{"1":3,"10":1,"2":2,"b":4}');
  });

  it('unknown trigger types are inert with a warning, not errors', () => {
    const parsed = parse({
      ...DOC,
      rules: [
        ...DOC.rules,
        { id: 'journey', trigger: { type: 'journey', match: { id: 'transfer' } }, action: 'keep_session' },
      ],
    });
    const j = parsed.rules.find((r) => r.rule.id === 'journey')!;
    expect(j.inert).toBe(true);
    expect(parsed.warnings).toHaveLength(1);
    expect(parsed.warnings[0]).toMatch(/journey.*inert/);
  });

  it('rejects malformed documents', () => {
    expect(() => parse({ schema: { toString: 'v1' }, rules: [] })).toThrow(RuleDocumentError);
    expect(() => parse({ schema: 'faro.sampling.rules/v2', rules: [] })).toThrow(RuleDocumentError);
    rejects([{ id: 'has space', action: 'keep_session', baseRate: 0.1 }], /1 to 64 characters/);
    rejects([{ id: 'x'.repeat(65), action: 'keep_session', baseRate: 0.1 }], /1 to 64 characters/);
    rejects([{ id: 'dots.not.ok', action: 'keep_session', baseRate: 0.1 }], /1 to 64 characters/);
    rejects([{ id: 'a', trigger: null, action: 'keep_session' }], /must carry baseRate/);
    rejects([{ id: 'a', trigger: null, action: 'drop', baseRate: 0.1 }], /cannot carry baseRate/);
    rejects([{ id: 'a', trigger: { type: 'error' }, action: 'drop' }], /drop rules cannot have a trigger/);
    rejects(
      [{ id: 'a', trigger: { type: 'error' }, action: 'keep_session', baseRate: 0.1 }],
      /trigger rule cannot carry baseRate/
    );
    rejects([{ id: 'a', trigger: null, action: 'keep_session', baseRate: -0.1 }], /baseRate must be/);
    rejects([{ id: 'a', trigger: null, action: 'keep_session', baseRate: 1.5 }], /baseRate must be/);
    rejects(
      [{ id: 'a', trigger: null, action: 'keep_session', baseRate: 0.1, triggerRate: 0.5 }],
      /triggerRate requires a trigger/
    );
    rejects(
      [
        { id: 'a', trigger: null, action: 'keep_session', baseRate: 0.1 },
        { id: 'a', trigger: null, action: 'drop' },
      ],
      /duplicate id/
    );
    rejects([{ trigger: null, action: 'drop' }], /id is required/);
    rejects([{ id: 'a', trigger: null, action: 'explode' }], /action must be/);
    rejects([{ id: 'a', action: 'keep_session_and_replay', baseRate: 0.1, replayRate: 1.5 }], /replayRate must be/);
    rejects([{ id: 'a', action: 'keep_session', baseRate: 0.1, replayRate: 0.5 }], /replayRate is only allowed/);
    rejects(
      [{ id: 'a', trigger: { type: 'error' }, action: 'keep_session_and_replay', replayRate: 0.5 }],
      /replayRate is only allowed/
    );
    rejects([{ id: 'x', priority: 10, action: 'keep_session', baseRate: 0.1 }], /no priority field/);
  });

  it('rejects a web_vital_threshold whose threshold is not a number', () => {
    // Number('200ms') is NaN, and `value < NaN` is false, so without this check the rule
    // would fire on every web vital and keep every session.
    const vital = (threshold: string) => [
      {
        id: 'slow',
        trigger: { type: 'web_vital_threshold', match: { metric: 'INP', threshold } },
        action: 'keep_session',
      },
    ];
    rejects(vital('200ms'), /trigger\.match\.threshold must be a number, got "200ms"/);
    rejects(vital(''), /must be a number/);
    rejects(vital('NaN'), /must be a number/);
    rejects(vital('Infinity'), /must be a number/);
    expect(() => parse(doc(vital('200')))).not.toThrow();
    expect(() => parse(doc(vital(' 200.5 ')))).not.toThrow();
    // No threshold at all means any web vital of that metric fires; that stays allowed.
    expect(() =>
      parse(
        doc([{ id: 'any', trigger: { type: 'web_vital_threshold', match: { metric: 'INP' } }, action: 'keep_session' }])
      )
    ).not.toThrow();
  });

  it('allows one base rate rule per document, and it cannot be scoped', () => {
    rejects(
      [
        { id: 'vip-base', scope: { 'session.attributes.FI': 'acme' }, action: 'keep_session', baseRate: 0.5 },
        { id: 'default-base', action: 'keep_session', baseRate: 0.05 },
      ],
      /at most one base rate rule; found 2: "vip-base", "default-base"/
    );
    rejects(
      [
        { id: 'b1', action: 'keep_session', baseRate: 0.1 },
        { id: 'b2', action: 'keep_session', baseRate: 0.1 },
      ],
      /at most one base rate rule/
    );
    rejects(
      [{ id: 'acme-base', scope: { 'session.attributes.FI': 'acme' }, action: 'keep_session', baseRate: 0.5 }],
      /"acme-base": the base rate rule cannot have a scope/
    );
    // An empty scope is the same as no scope.
    expect(() => parse(doc([{ id: 'base', scope: {}, action: 'keep_session', baseRate: 0.5 }]))).not.toThrow();
    // Drop rules and trigger rules keep their scopes.
    expect(() =>
      parse(
        doc([
          { id: 'no-internal', scope: { 'session.attributes.FI': 'internal' }, action: 'drop' },
          { id: 'base', action: 'keep_session', baseRate: 0.05 },
          {
            id: 'vip-errors',
            trigger: { type: 'error' },
            scope: { 'session.attributes.FI': 'acme' },
            action: 'keep_session_and_replay',
          },
        ])
      )
    ).not.toThrow();
  });

  it('lint: a scope-less rule without a trigger makes later rules without a trigger unreachable, and says so', () => {
    const parsed = parse(
      doc([
        { id: 'default-base', action: 'keep_session', baseRate: 0.05 },
        { id: 'no-bots', scope: { 'browser.userAgent': '*HeadlessChrome*' }, action: 'drop' },
        { id: 'errors', trigger: { type: 'error' }, action: 'keep_session_and_replay' },
      ])
    );
    expect(parsed.warnings).toHaveLength(1);
    expect(parsed.warnings[0]).toMatch(/"default-base" matches every session.*"no-bots"/);
    expect(decide(parsed, bot, SID_OUT).dropped).toBe(false); // and it really is shadowed
  });

  it('rulesHash is the same for the explicit and shorthand spellings of no trigger / every session', () => {
    const explicit = parse(
      doc([
        { id: 'base', trigger: null, scope: {}, action: 'keep_session', baseRate: 0.05 },
        { id: 'errors', trigger: { type: 'error' }, scope: {}, action: 'keep_session_and_replay' },
      ])
    );
    const shorthand = parse(
      doc([
        { id: 'base', action: 'keep_session', baseRate: 0.05 },
        { id: 'errors', trigger: { type: 'error' }, action: 'keep_session_and_replay' },
      ])
    );
    expect(explicit.rulesHash).toBe(shorthand.rulesHash);
    // and a real scope still changes it
    const scoped = parse(
      doc([
        { id: 'base', action: 'keep_session', baseRate: 0.05 },
        { id: 'errors', trigger: { type: 'error' }, scope: { 'app.name': 'x' }, action: 'keep_session_and_replay' },
      ])
    );
    expect(scoped.rulesHash).not.toBe(shorthand.rulesHash);
  });

  it("works on a private copy: editing the caller's document after parse() changes nothing", () => {
    const base = { id: 'base', action: 'keep_session', baseRate: 0.05 };
    const vip = {
      id: 'vip',
      trigger: { type: 'page_view', match: { view: '/checkout/*' } },
      scope: { 'session.attributes.FI': 'acme' },
      action: 'keep_session',
    };
    const input = { schema: SCHEMA, rules: [base, vip] };
    const parsed = parse(input);
    const hash = parsed.rulesHash;

    // The caller keeps its object and edits it: the rate, a nested scope, a nested match, the list.
    base.baseRate = 1;
    vip.scope['session.attributes.FI'] = 'other';
    vip.trigger.match.view = '*';
    input.rules.push({ id: 'late', action: 'drop' } as never);

    expect(parsed.rules.map((r) => r.rule.id)).toEqual(['base', 'vip']);
    expect(parsed.rulesHash).toBe(hash);
    const decision = decide(parsed, acme, SID_OUT);
    expect(decision.verdict).toMatchObject({ inBaseSample: false, baseRate: 0.05, rulesHash: hash });
    expect(decision.armed.map((r) => r.rule.id)).toEqual(['vip']);
    expect(matchTrigger(decision.armed[0]!.rule.trigger!, { type: 'page_view', fields: { view: '/cart' } })).toBe(
      false
    );

    // What parse() returned cannot be edited either: not a rule's fields, not the entry
    // around it, not the list, not the hash.
    expect(() => {
      (parsed.rules[0]!.rule as { baseRate?: number }).baseRate = 1;
    }).toThrow(TypeError);
    expect(() => {
      (parsed.rules[0] as { rule: unknown }).rule = { id: 'base', action: 'keep_session', baseRate: 1 };
    }).toThrow(TypeError);
    expect(() => {
      (parsed.rules as unknown[])[0] = parsed.rules[1];
    }).toThrow(TypeError);
    expect(() => {
      (parsed.rules as unknown[]).push(parsed.rules[1]);
    }).toThrow(TypeError);
    expect(() => {
      (parsed as { rulesHash: string }).rulesHash = 'something-else';
    }).toThrow(TypeError);
    expect(decide(parsed, acme, SID_OUT).verdict).toMatchObject({
      inBaseSample: false,
      baseRate: 0.05,
      rulesHash: hash,
    });

    // Parsing again picks the edits up, as a different document.
    expect(parse(input).rulesHash).not.toBe(hash);
  });
});

describe('matching', () => {
  it('globMatch: * is the only metacharacter and matches the whole string', () => {
    expect(globMatch('*', '')).toBe(true);
    expect(globMatch('*HeadlessChrome*', 'Mozilla HeadlessChrome/1')).toBe(true);
    expect(globMatch('/checkout/*', '/checkout/cart')).toBe(true);
    expect(globMatch('/checkout/*', '/x/checkout/cart')).toBe(false);
    expect(globMatch('*payment*', 'the payment failed')).toBe(true);
    expect(globMatch('a*b*c', 'aXXbYYc')).toBe(true);
    expect(globMatch('a*b*c', 'aXXbYY')).toBe(false);
    expect(globMatch('exact', 'exact')).toBe(true);
    expect(globMatch('exact', 'exactly')).toBe(false);
  });

  it('matchScope: empty scope matches everything; missing attribute fails', () => {
    expect(matchScope(undefined, {})).toBe(true);
    expect(matchScope({}, {})).toBe(true);
    expect(matchScope({ 'session.attributes.FI': 'acme' }, acme)).toBe(true);
    expect(matchScope({ 'session.attributes.FI': 'acme' }, other)).toBe(false);
    expect(matchScope({ 'session.attributes.FI': 'acme' }, chrome)).toBe(false);
  });

  it('matchTrigger: type, field globs, numeric threshold', () => {
    expect(matchTrigger({ type: 'error' }, { type: 'error', fields: { value: 'x' } })).toBe(true);
    expect(matchTrigger({ type: 'error' }, { type: 'custom_event', fields: {} })).toBe(false);
    expect(
      matchTrigger(
        { type: 'error', match: { value: '*payment*' } },
        { type: 'error', fields: { value: 'payment declined' } }
      )
    ).toBe(true);
    expect(
      matchTrigger({ type: 'error', match: { value: '*payment*' } }, { type: 'error', fields: { value: 'oops' } })
    ).toBe(false);
    const inp = { type: 'web_vital_threshold', match: { metric: 'INP', threshold: '200' } };
    expect(matchTrigger(inp, { type: 'web_vital_threshold', fields: { metric: 'INP', value: '350' } })).toBe(true);
    expect(matchTrigger(inp, { type: 'web_vital_threshold', fields: { metric: 'INP', value: '120' } })).toBe(false);
    expect(matchTrigger(inp, { type: 'web_vital_threshold', fields: { metric: 'LCP', value: '9000' } })).toBe(false);
    // A hand-built trigger with a bad threshold never fires, rather than always firing.
    const bad = { type: 'web_vital_threshold', match: { metric: 'INP', threshold: '200ms' } };
    expect(matchTrigger(bad, { type: 'web_vital_threshold', fields: { metric: 'INP', value: '1' } })).toBe(false);
    expect(matchTrigger(bad, { type: 'web_vital_threshold', fields: { metric: 'INP', value: '99999' } })).toBe(false);
    expect(matchTrigger(inp, { type: 'web_vital_threshold', fields: { metric: 'INP', value: 'fast' } })).toBe(false);
  });

  it('matchTrigger: a blank or missing measurement never fires, a real zero does', () => {
    const zero = { type: 'web_vital_threshold', match: { metric: 'CLS', threshold: '0' } };
    const measured = (value: string) => ({ type: 'web_vital_threshold', fields: { metric: 'CLS', value } });
    expect(matchTrigger(zero, measured('0'))).toBe(true);
    expect(matchTrigger(zero, measured('0.25'))).toBe(true);
    // Number('') and Number(' ') are both 0, which would pass a threshold of 0.
    expect(matchTrigger(zero, measured(''))).toBe(false);
    expect(matchTrigger(zero, measured('  '))).toBe(false);
    expect(matchTrigger(zero, { type: 'web_vital_threshold', fields: { metric: 'CLS' } })).toBe(false);
  });

  it('matchers only read fields the map really has', () => {
    // Every object inherits constructor and toString. They are not fields.
    const event = { type: 'custom_event', fields: {} };
    expect(matchTrigger({ type: 'custom_event', match: { constructor: '*' } }, event)).toBe(false);
    expect(matchTrigger({ type: 'custom_event', match: { constructor: 'abc*' } }, event)).toBe(false);
    expect(matchTrigger({ type: 'custom_event', match: { toString: '*' } }, event)).toBe(false);
    expect(matchScope({ constructor: '*' }, {})).toBe(false);
    expect(matchScope({ constructor: 'abc*' }, {})).toBe(false);
    // A field that really has one of those names still matches.
    expect(
      matchTrigger(
        { type: 'custom_event', match: { constructor: 'abc*' } },
        { type: 'custom_event', fields: { constructor: 'abcdef' } }
      )
    ).toBe(true);
    expect(matchScope({ constructor: 'x' }, { constructor: 'x' })).toBe(true);
    // An event without a fields map matches nothing, instead of throwing.
    expect(matchTrigger({ type: 'custom_event', match: { name: '*' } }, { type: 'custom_event' } as never)).toBe(false);
  });
});

describe('session ids', () => {
  const parsed = parse(doc([]));

  it.each(['a', 'A09_.@:-', 'x'.repeat(128)])('accepts a valid Faro session id %j', (id) => {
    const s = createSession(parsed, id);
    expect(restoreSession(parsed, s.serialize())?.sessionId).toBe(id);
    expect(s.decide({}).decision).toEqual(decide(parsed, {}, id));
    expect(restoreSession(parsed, s.serialize())?.verdict).toEqual(s.verdict);
  });

  it.each(['', 'a b', 'a\n', 'a\0replay\0', 'a\0trigger\0rule', 'é', 'x'.repeat(129), 42 as never])(
    'rejects invalid Faro session id %j at all entry points',
    (id) => {
      expect(() => createSession(parsed, id)).toThrow(TypeError);
      expect(() => decide(parsed, {}, id)).toThrow(TypeError);
      const s = createSession(parsed, 'valid');
      expect(restoreSession(parsed, { ...s.serialize(), sessionId: id })).toBeNull();
      if (typeof id === 'string') {
        s.decide({});
        const state = s.serialize();
        state.sessionId = id;
        state.decision!.verdict.sessionId = id;
        state.decision!.verdict.keyU32 = keyU32(id);
        expect(restoreSession(parsed, state)).toBeNull();
      }
    }
  );
});

describe('decide', () => {
  it.each([
    { id: 'zero', action: 'keep_session', baseRate: 0 },
    { id: 'one', action: 'keep_session', baseRate: 1 },
    { id: 'drop', action: 'drop' },
  ])('ignores an inherited first element when no rules fire ($id)', (rule) => {
    const parsed = parse(doc([rule]));
    const expected = decide(parsed, {}, SID_OUT);
    const session = createSession(parsed, SID_OUT);
    const result = withInheritedIndex(0, 'unrelated', () => session.decide({}));
    expect(result).toEqual({ decision: expected, fired: [] });
    const event = withInheritedIndex(0, 'unrelated', () => session.observe({ type: 'error', fields: {} }));
    expect(event).toEqual({ changed: false, fired: [] });
    expect(restoreSession(parsed, session.serialize())?.decision).toEqual(expected);
  });

  it('session A: acme, in base sample, armed set includes the scoped vip-checkout trigger; page_view upgrades to both', () => {
    const s = createSession(parse(DOC), SID_IN_5);
    const { decision } = s.decide(acme);
    expect(decision.dropped).toBe(false);
    expect(decision.baseRuleId).toBe('default-base'); // the one base rate applies to every tenant
    expect(decision.verdict.baseRate).toBe(0.05);
    expect(decision.verdict.inBaseSample).toBe(true);
    expect(decision.verdict.keptBy).toBe('sample');
    expect(decision.armed.map((r) => r.rule.id)).toEqual(['errors', 'vip-checkout', 'checkout-failed']);

    const r = s.observe({ type: 'page_view', fields: { view: '/checkout/cart' } });
    expect(r.fired.map((f) => f.ruleId)).toEqual(['vip-checkout']);
    expect(r.changed).toBe(true);
    expect(s.verdict!.keptBy).toBe('both');
    expect(s.verdict!.keptByRule).toBe('vip-checkout');
    expect(s.verdict!.replayKept).toBe(false); // keep_session does not keep replay
  });

  it('session B: other tenant, out of base sample, vip-checkout not armed; error keeps with replay', () => {
    const s = createSession(parse(DOC), SID_OUT);
    const { decision } = s.decide(other);
    expect(decision.baseRuleId).toBe('default-base');
    expect(decision.verdict.baseRate).toBe(0.05);
    expect(decision.verdict.inBaseSample).toBe(false);
    expect(decision.verdict.keptBy).toBeNull(); // pending: nothing sent yet
    expect(decision.armed.map((r) => r.rule.id)).toEqual(['errors', 'checkout-failed']);

    expect(s.observe({ type: 'page_view', fields: { view: '/checkout/cart' } }).changed).toBe(false); // scope failed at D
    const r = s.observe({ type: 'error', fields: { value: 'TypeError: rates is undefined' } });
    expect(r.fired.map((f) => f.ruleId)).toEqual(['errors']);
    expect(s.verdict!.keptBy).toBe('trigger');
    expect(s.verdict!.keptByRule).toBe('errors');
    expect(s.verdict!.replayKept).toBe(true);
    expect(s.verdict!.inBaseSample).toBe(false); // base membership recorded independently of why it was kept

    // A second error does not re-fire or change anything.
    const again = s.observe({ type: 'error', fields: { value: 'again' } });
    expect(again.fired).toEqual([]);
    expect(again.changed).toBe(false);
  });

  it('session C: HeadlessChrome is dropped at D; nothing armed, later events are ignored', () => {
    const s = createSession(parse(DOC), SID_IN_5);
    const { decision } = s.decide(bot);
    expect(decision.dropped).toBe(true);
    expect(decision.dropRuleId).toBe('no-bots');
    expect(decision.armed).toEqual([]);
    expect(s.verdict!.keptBy).toBeNull();
    expect(s.observe({ type: 'error', fields: {} }).changed).toBe(false);
  });

  it('a base-sampled session that also triggers reads both, with the trigger rule named', () => {
    const s = createSession(parse(DOC), SID_IN_5);
    s.decide(other);
    expect(s.verdict!.keptBy).toBe('sample');
    s.observe({ type: 'error', fields: {} });
    expect(s.verdict!.keptBy).toBe('both');
    expect(s.verdict!.keptByRule).toBe('errors');
  });

  it('pending: a trigger seen before D is queued and resolved at D, not evaluated early', () => {
    const s = createSession(parse(DOC), SID_OUT);
    const early = s.observe({ type: 'error', fields: { value: 'early' } });
    expect(early.fired).toEqual([]);
    expect(s.decision).toBeNull();
    expect(s.pending).toHaveLength(1);
    const { fired } = s.decide(other);
    expect(fired.map((f) => f.ruleId)).toEqual(['errors']);
    expect(s.verdict!.keptBy).toBe('trigger');
    expect(s.pending).toHaveLength(0);
  });

  it('pending events are discarded when D drops the session', () => {
    const s = createSession(parse(DOC), SID_OUT);
    s.observe({ type: 'error', fields: {} });
    const { fired } = s.decide(bot);
    expect(fired).toEqual([]);
    expect(s.verdict!.keptBy).toBeNull();
  });

  it('no base rate rule means rate 1.0 and no rule id', () => {
    const parsed = parse(doc([{ id: 'errors', trigger: { type: 'error' }, action: 'keep_session' }]));
    const d = decide(parsed, other, SID_OUT);
    expect(d.baseRuleId).toBeNull();
    expect(d.verdict.baseRate).toBe(1);
    expect(d.verdict.inBaseSample).toBe(true); // key < 1.0 always
  });

  it('precedence: rules without a trigger are evaluated in document order; the first match decides', () => {
    const dropFirst = parse(
      doc([
        { id: 'drop-internal', scope: { 'session.attributes.FI': 'acme' }, action: 'drop' },
        { id: 'base', action: 'keep_session', baseRate: 0.5 },
      ])
    );
    expect(decide(dropFirst, acme, SID_IN_5).dropped).toBe(true);
    expect(decide(dropFirst, other, SID_IN_5).dropped).toBe(false); // drop scope did not match
    expect(decide(dropFirst, other, SID_IN_5).baseRuleId).toBe('base');
    const baseFirst = parse(
      doc([
        { id: 'base', action: 'keep_session', baseRate: 0.5 },
        { id: 'drop-internal', scope: { 'session.attributes.FI': 'acme' }, action: 'drop' },
      ])
    );
    const d = decide(baseFirst, acme, SID_IN_5);
    expect(d.dropped).toBe(false); // the base rate came first, so it decides and the drop is unreachable
    expect(d.baseRuleId).toBe('base');
    expect(baseFirst.warnings).toHaveLength(1);
  });

  it('precedence: a drop is final; no trigger is armed for a dropped session', () => {
    const parsed = parse(
      doc([
        { id: 'no-bots', scope: { 'browser.userAgent': '*HeadlessChrome*' }, action: 'drop' },
        {
          id: 'bot-errors',
          trigger: { type: 'error' },
          scope: { 'browser.userAgent': '*HeadlessChrome*' },
          action: 'keep_session',
        },
        { id: 'default-base', action: 'keep_session', baseRate: 0.05 },
      ])
    );
    const d = decide(parsed, bot, SID_OUT);
    expect(d.dropped).toBe(true);
    expect(d.armed).toEqual([]);
    // A non-bot is not touched by the drop and gets the default rate.
    expect(decide(parsed, other, SID_OUT).baseRuleId).toBe('default-base');
  });

  it('the one base rate applies to every session that no drop rule excluded', () => {
    const parsed = parse(
      doc([
        { id: 'no-internal', scope: { 'session.attributes.FI': 'internal' }, action: 'drop' },
        { id: 'base', action: 'keep_session', baseRate: 0.3 },
      ])
    );
    for (const attrs of [acme, other, { 'browser.name': 'Firefox' }, {}]) {
      const d = decide(parsed, attrs, SID_OUT);
      expect(d.dropped).toBe(false);
      expect(d.baseRuleId).toBe('base');
      expect(d.verdict.baseRate).toBe(0.3);
    }
    expect(decide(parsed, { ...chrome, 'session.attributes.FI': 'internal' }, SID_OUT).dropped).toBe(true);
  });

  it('decide runs once', () => {
    const s = createSession(parse(DOC), SID_OUT);
    s.decide(other);
    expect(() => s.decide(acme)).toThrow(/only run once/);
  });

  it('verdict carries schema version, rules hash and key', () => {
    const parsed = parse(DOC);
    const s = createSession(parsed, SID_OUT);
    s.decide(other);
    expect(s.verdict!.schema).toBe(1);
    expect(s.verdict!.rulesHash).toBe(parsed.rulesHash);
    expect(s.verdict!.keyU32 / 4294967296).toBe(keyFraction(SID_OUT));
    // The id at D is the identity, and it is stamped verbatim (no hash, no normalisation).
    expect(s.verdict!.sessionId).toBe(SID_OUT);
  });
});

describe('rates', () => {
  it('triggerRate: deterministic per (session, rule); a miss does not re-roll on repeats', () => {
    const parsed = parse(DOC);
    const find = (want: boolean) => {
      for (let i = 0; i < 100_000; i++) {
        const s = `t${i}`;
        if (keyFraction(s) >= 0.5 && triggerKeyFraction(s, 'checkout-failed') < 0.5 === want) {
          return s;
        }
      }
      throw new Error('no id found');
    };
    const hit = find(true);
    const miss = find(false);
    const ev = { type: 'custom_event', fields: { name: 'checkout_failed' } };

    const sHit = createSession(parsed, hit);
    sHit.decide(other);
    const r1 = sHit.observe(ev);
    expect(r1.fired.map((f) => f.ruleId)).toEqual(['checkout-failed']);
    expect(sHit.verdict!.triggerRate).toBe(0.5);
    expect(sHit.verdict!.replayKept).toBe(true);

    const sMiss = createSession(parsed, miss);
    sMiss.decide(other);
    expect(sMiss.observe(ev).fired).toEqual([]);
    expect(sMiss.observe(ev).fired).toEqual([]); // no re-roll
    expect(sMiss.verdict!.keptBy).toBeNull();
  });

  it('triggerRate realised rate matches configured across many sessions', () => {
    const parsed = parse(DOC);
    let fired = 0;
    const n = 20_000;
    for (let i = 0; i < n; i++) {
      const s = createSession(parsed, `tr${i}`);
      s.decide(other);
      if (s.observe({ type: 'custom_event', fields: { name: 'checkout_failed' } }).fired.length) {
        fired++;
      }
    }
    expect(Math.abs(fired / n - 0.5)).toBeLessThan(0.02);
  });

  it('replayRate: a base-sampled keep_session_and_replay session records replay at replayRate, on its own roll', () => {
    const parsed = parse(doc([{ id: 'base', action: 'keep_session_and_replay', baseRate: 0.1, replayRate: 0.5 }]));
    let inBase = 0;
    let replay = 0;
    const n = 40_000;
    for (let i = 0; i < n; i++) {
      const d = decide(parsed, other, `rr${i}`);
      if (d.verdict.inBaseSample) {
        inBase++;
      }
      if (d.verdict.replayKept) {
        expect(d.verdict.inBaseSample).toBe(true); // replay never kept outside the base sample without a trigger
        replay++;
      }
    }
    expect(Math.abs(inBase / n - 0.1)).toBeLessThan(0.01);
    expect(Math.abs(replay / inBase - 0.5)).toBeLessThan(0.05);
    // The replay roll is keyed apart from the base roll.
    const d = decide(parsed, other, 'rr0');
    expect(d.verdict.replayKept).toBe(d.verdict.inBaseSample && keyU32('rr0\u0000replay\u0000') / 4294967296 < 0.5);
  });

  it('replayRate absent: keep_session_and_replay keeps replay for every base-sampled session; keep_session never does', () => {
    const withReplay = parse(doc([{ id: 'b', action: 'keep_session_and_replay', baseRate: 1 }]));
    const without = parse(doc([{ id: 'b', action: 'keep_session', baseRate: 1 }]));
    expect(decide(withReplay, other, 'x').verdict.replayKept).toBe(true);
    expect(decide(withReplay, other, 'x').verdict.replayRate).toBe(1);
    expect(decide(without, other, 'x').verdict.replayKept).toBe(false);
    expect(decide(without, other, 'x').verdict.replayRate).toBeNull();
  });

  it('rates of 0 are allowed and mean exactly that', () => {
    // baseRate 0: triggers only. Unlike drop, the triggers are still armed.
    const parsed = parse(
      doc([
        { id: 'no-base', action: 'keep_session_and_replay', baseRate: 0, replayRate: 0 },
        { id: 'errors', trigger: { type: 'error' }, action: 'keep_session_and_replay' },
        { id: 'never', trigger: { type: 'custom_event' }, action: 'keep_session', triggerRate: 0 },
      ])
    );
    for (let i = 0; i < 2_000; i++) {
      const s = createSession(parsed, `z${i}`);
      const { decision } = s.decide(other);
      expect(decision.dropped).toBe(false);
      expect(decision.verdict.inBaseSample).toBe(false);
      expect(decision.verdict.replayKept).toBe(false);
      expect(decision.armed).toHaveLength(2);
      // triggerRate 0 never fires
      expect(s.observe({ type: 'custom_event', fields: { name: 'x' } }).fired).toHaveLength(0);
    }
    // but a real trigger still keeps the session, replay included
    const s = createSession(parsed, 'z1');
    s.decide(other);
    const r = s.observe({ type: 'error', fields: { value: 'boom' } });
    expect(r.fired).toHaveLength(1);
    expect(s.verdict!.keptBy).toBe('trigger');
    expect(s.verdict!.replayKept).toBe(true);
  });

  it('attribute trigger: fires when a meta or session attribute is set to a matching value after D', () => {
    const parsed = parse(
      doc([
        { id: 'base', action: 'keep_session', baseRate: 0.05 },
        {
          id: 'paid-users',
          trigger: { type: 'attribute', match: { 'session.attributes.plan': 'paid' } },
          action: 'keep_session_and_replay',
        },
      ])
    );
    const s = createSession(parsed, SID_OUT);
    s.decide(other); // plan unknown at D, not in base sample
    expect(s.verdict!.keptBy).toBeNull();
    // the adapter turns a setSession/setUser call into an attribute event with the changed paths as fields
    expect(s.observe({ type: 'attribute', fields: { 'session.attributes.plan': 'free' } }).fired).toHaveLength(0);
    const r = s.observe({ type: 'attribute', fields: { 'session.attributes.plan': 'paid' } });
    expect(r.fired).toHaveLength(1);
    expect(s.verdict!.keptBy).toBe('trigger');
    expect(s.verdict!.keptByRule).toBe('paid-users');
    expect(s.verdict!.replayKept).toBe(true);
  });
});

describe('serialize and restore', () => {
  const roundTrip = (s: ReturnType<typeof createSession>) => JSON.parse(JSON.stringify(s.serialize()));

  it('stops reading armed ids at the end of the saved array', () => {
    const parsed = parse(DOC, new Set(['error']));
    const s = createSession(parsed, SID_OUT);
    s.decide(other);
    const state = s.serialize();
    expect(state.decision!.armedRuleIds).toEqual(['errors']);
    const restored = withInheritedIndex(1, 'checkout-failed', () => restoreSession(parsed, state));
    expect(restored?.serialize()).toEqual(state);
  });

  it('requires own properties at every level of stored state', () => {
    const parsed = parse(DOC);
    const s = createSession(parsed, SID_OUT);
    s.observe({ type: 'error', fields: {} });
    const pending = s.serialize();
    s.decide(other);
    const decided = s.serialize();
    for (const [state, path] of [
      [pending, 'decision'],
      [pending, 'pending.0.type'],
      [pending, 'pending.0.fields'],
      [decided, 'decision.dropRuleId'],
      [decided, 'decision.verdict.baseRate'],
      [decided, 'decision.armedRuleIds.0'],
      [decided, 'firedRuleIds.0'],
    ] as const) {
      const inherited = runInNewContext(
        `
        const state = JSON.parse(input);
        const key = parts.pop();
        const target = parts.reduce((obj, part) => obj[part], state);
        Object.defineProperty(Object.getPrototypeOf(target), key, { value: target[key] });
        delete target[key];
        state;
      `,
        { input: JSON.stringify(state), parts: path.split('.') }
      );
      expect(restoreSession(parsed, inherited)).toBeNull();
    }
  });

  it('keeps earlier decisions and captured metadata unchanged when a trigger adds replay', () => {
    const s = createSession(parse(DOC), SID_IN_5);
    const { decision } = s.decide(acme);
    const meta = { sampling: s.verdict! };
    Reflect.set(meta.sampling, 'baseRate', 0);
    Reflect.set(decision, 'dropped', true);
    Reflect.set(decision.armed, 'length', 0);
    expect(s.observe({ type: 'error', fields: {} }).changed).toBe(true);
    expect(meta.sampling).toMatchObject({ baseRate: 0.05, keptBy: 'sample', replayKept: false });
    expect(decision.verdict).toEqual(meta.sampling);
    expect(s.verdict).toMatchObject({ baseRate: 0.05, keptBy: 'both', replayKept: true });
    expect(s.decision!.verdict).toEqual(s.verdict);
    expect(roundTrip(s).decision.verdict).toEqual(s.verdict);
  });

  it('isolates pending events from callers, saved state and the pending getter', () => {
    const parsed = parse(DOC);
    const s = createSession(parsed, SID_OUT);
    const event = { type: 'page_view', fields: { view: '/checkout/pay' } };
    s.observe(event);
    event.fields.view = '/edited';
    const state = s.serialize();
    const r = restoreSession(parsed, state)!;
    state.pending[0]!.fields['view'] = '/edited';
    const pending = r.pending;
    Reflect.set(r.pending[0]!.fields, 'view', '/edited');
    Reflect.set(r.pending, 'length', 0);
    for (const session of [s, r]) {
      expect(session.decide(acme).decision.verdict.keptByRule).toBe('vip-checkout');
      expect(session.pending).toEqual([]);
    }
    expect(pending[0]!.fields['view']).toBe('/checkout/pay');
  });

  it('requires all stored fields and keeps pending events separate from decisions', () => {
    const parsed = parse(DOC);
    const s = createSession(parsed, SID_OUT);
    const pending = roundTrip(s);
    for (const key of ['decision', 'firedRuleIds', 'pending']) {
      const state = { ...pending };
      delete state[key];
      expect(restoreSession(parsed, state)).toBeNull();
    }
    expect(restoreSession(parsed, { ...pending, pending: new Array(1) })).toBeNull();
    expect(restoreSession(parsed, { ...pending, firedRuleIds: ['errors'] })).toBeNull();
    s.decide(other);
    expect(restoreSession(parsed, { ...roundTrip(s), pending: [{ type: 'error', fields: {} }] })).toBeNull();
  });

  it('rejects inconsistent decisions even when individual verdict fields look valid', () => {
    const parsed = parse(DOC);
    const s = createSession(parsed, SID_IN_5);
    s.decide(other);
    const state = roundTrip(s);
    const decision = state.decision;
    const verdict = decision.verdict;
    for (const patch of [
      { dropped: 'true' },
      { dropped: true },
      { dropRuleId: 'no-bots' },
      { baseRuleId: 'missing' },
      { armedRuleIds: ['errors', 'errors'] },
      { armedRuleIds: ['default-base'] },
      { armedRuleIds: ['gone'] },
      { armedRuleIds: [42] },
      { armedRuleIds: ['checkout-failed', 'errors'] },
    ]) {
      expect(restoreSession(parsed, { ...state, decision: { ...decision, ...patch } })).toBeNull();
    }
    for (const patch of [
      { keyU32: verdict.keyU32 + 1 },
      { baseRate: 0.01 },
      { replayKept: true },
      { keptBy: null },
      { inBaseSample: false, keptBy: null },
      { triggerRate: 1 },
      { keptByRule: 'errors' },
    ]) {
      expect(
        restoreSession(parsed, { ...state, decision: { ...decision, verdict: { ...verdict, ...patch } } })
      ).toBeNull();
    }
    for (const ids of [['errors'], ['gone'], ['vip-checkout'], ['errors', 'errors']]) {
      expect(restoreSession(parsed, { ...state, firedRuleIds: ids })).toBeNull();
    }
    verdict.extra = 'from storage';
    expect(restoreSession(parsed, state)!.verdict).toEqual(s.verdict);
  });

  it('never restores a drop as a keep or with armed rules', () => {
    const parsed = parse(DOC);
    const s = createSession(parsed, SID_OUT);
    s.decide(bot);
    const withArmed = roundTrip(s);
    withArmed.decision.armedRuleIds.push('errors');
    expect(restoreSession(parsed, withArmed)).toBeNull();
    const withInvalidFlag = roundTrip(s);
    withInvalidFlag.decision.dropped = 'true';
    expect(restoreSession(parsed, withInvalidFlag)).toBeNull();
  });

  it('requires every unscoped rule for a type known to have been supported at decision time', () => {
    const rules = doc([
      { id: 'zero', action: 'keep_session', baseRate: 0 },
      { id: 'keep', action: 'keep_session', trigger: { type: 'error' } },
      { id: 'replay', action: 'keep_session_and_replay', trigger: { type: 'error' }, scope: {} },
      { id: 'staff', action: 'keep_session', trigger: { type: 'error' }, scope: { role: 'staff' } },
    ]);
    const full = parse(rules);
    const limited = parse(rules, new Set());
    const s = createSession(full, SID_OUT);
    s.decide({});
    const state = s.serialize();
    expect(state.decision!.armedRuleIds).toEqual(['keep', 'replay']);
    const restored = restoreSession(full, state)!;
    restored.observe({ type: 'error', fields: {} });
    expect(restored.verdict?.replayKept).toBe(true);

    for (const id of ['keep', 'replay', 'staff']) {
      const incomplete = s.serialize();
      incomplete.decision!.armedRuleIds = [id];
      expect(restoreSession(full, incomplete)).toBeNull();
      expect(restoreSession(limited, incomplete)).toBeNull();
    }

    const unsupported = createSession(limited, SID_OUT);
    unsupported.decide({});
    expect(restoreSession(full, unsupported.serialize())?.decision?.armed).toEqual([]);
  });

  it('uses the first passing trigger in evaluation order and keeps subsequent replay upgrades', () => {
    const parsed = parse(
      doc([
        { id: 'base', action: 'keep_session', baseRate: 0 },
        { id: 'replay', action: 'keep_session_and_replay', trigger: { type: 'error' } },
        { id: 'miss', action: 'keep_session', trigger: { type: 'page_view' }, triggerRate: 0 },
        { id: 'first', action: 'keep_session', trigger: { type: 'custom_event' } },
      ])
    );
    const s = createSession(parsed, SID_OUT);
    s.observe({ type: 'page_view', fields: {} });
    s.decide({});
    s.observe({ type: 'custom_event', fields: {} });
    const r = restoreSession(parsed, roundTrip(s))!;
    expect(r.observe({ type: 'page_view', fields: {} }).fired).toEqual([]);
    expect(r.observe({ type: 'error', fields: {} }).changed).toBe(true);
    const state = roundTrip(r);
    expect(state.firedRuleIds).toEqual(['miss', 'first', 'replay']);
    expect(restoreSession(parsed, state)!.verdict).toMatchObject({ keptByRule: 'first', replayKept: true });
    state.decision.verdict.keptByRule = 'replay';
    expect(restoreSession(parsed, state)).toBeNull();
  });

  it('round-trips a decided session: same verdict, same armed set, fired rules stay fired', () => {
    const parsed = parse(DOC);
    const s = createSession(parsed, SID_OUT);
    s.decide(other);
    s.observe({ type: 'custom_event', fields: { name: 'checkout_failed' } }); // fires or misses, either way remembered
    const before = JSON.stringify(s.verdict);

    const r = restoreSession(parsed, roundTrip(s))!;
    expect(r).not.toBeNull();
    expect(r.sessionId).toBe(SID_OUT);
    expect(JSON.stringify(r.verdict)).toBe(before);
    expect(r.decision!.armed.map((x) => x.rule.id)).toEqual(['errors', 'checkout-failed']);
    expect(r.pending).toHaveLength(0);
    // checkout-failed already rolled; it does not roll again on the restored session
    expect(r.observe({ type: 'custom_event', fields: { name: 'checkout_failed' } }).fired).toEqual([]);
    // a trigger that has not fired yet still can
    const e = r.observe({ type: 'error', fields: { value: 'boom' } });
    expect(e.fired.map((f) => f.ruleId)).toEqual(['errors']);
    expect(r.verdict!.keptBy).toBe('trigger');
    expect(() => r.decide(other)).toThrow(/only run once/);
  });

  it('round-trips a session before D: pending events survive and resolve at D', () => {
    const parsed = parse(DOC);
    const s = createSession(parsed, SID_OUT);
    s.observe({ type: 'error', fields: { value: 'early' } });
    const r = restoreSession(parsed, roundTrip(s))!;
    expect(r.decision).toBeNull();
    expect(r.pending).toHaveLength(1);
    const { fired } = r.decide(other);
    expect(fired.map((f) => f.ruleId)).toEqual(['errors']);
    expect(r.verdict!.keptBy).toBe('trigger');
  });

  it('round-trips a dropped session: still dropped, nothing fires', () => {
    const parsed = parse(DOC);
    const s = createSession(parsed, SID_IN_5);
    s.decide(bot);
    const r = restoreSession(parsed, roundTrip(s))!;
    expect(r.decision!.dropped).toBe(true);
    expect(r.decision!.dropRuleId).toBe('no-bots');
    expect(r.observe({ type: 'error', fields: {} }).changed).toBe(false);
  });

  it('returns null for state from a different rules document, a different session, or an unknown shape', () => {
    const parsed = parse(DOC);
    const s = createSession(parsed, SID_OUT);
    s.decide(other);
    const state = roundTrip(s);

    const changed = parse({
      ...DOC,
      rules: DOC.rules.map((r) => (r.id === 'default-base' ? { ...r, baseRate: 0.1 } : r)),
    });
    expect(restoreSession(changed, state)).toBeNull();
    expect(restoreSession(parsed, { ...state, sessionId: 'someone-else' })).toBeNull();
    expect(restoreSession(parsed, { ...state, v: 2 })).toBeNull();
    expect(restoreSession(parsed, null)).toBeNull();
    expect(restoreSession(parsed, 'garbage')).toBeNull();
    expect(restoreSession(parsed, { v: 1, sessionId: SID_OUT, decision: { verdict: 'no' } })).toBeNull();
  });

  it('returns null for stored state that is not in the shape serialize() writes', () => {
    const parsed = parse(DOC);
    const pendingState = (pending: unknown, firedRuleIds: unknown = []) => ({
      v: 1,
      sessionId: SID_OUT,
      decision: null,
      firedRuleIds,
      pending,
    });
    // A pending event without fields used to restore, then throw inside decide() and leave
    // the session decided with nothing resolved.
    expect(restoreSession(parsed, pendingState([{ type: 'custom_event' }]))).toBeNull();
    expect(restoreSession(parsed, pendingState([{ type: 'error', fields: { value: 1 } }]))).toBeNull();
    expect(restoreSession(parsed, pendingState([{ fields: {} }]))).toBeNull();
    expect(restoreSession(parsed, pendingState('nope'))).toBeNull();
    expect(restoreSession(parsed, pendingState([], [7]))).toBeNull();
    expect(restoreSession(parsed, pendingState([{ type: 'error', fields: { value: 'ok' } }]))).not.toBeNull();

    const s = createSession(parsed, SID_OUT);
    s.decide(other);
    const good = roundTrip(s);
    expect(restoreSession(parsed, good)).not.toBeNull();
    const withVerdict = (verdict: Record<string, unknown>) => ({ ...good, decision: { ...good.decision, verdict } });
    const patches: Array<Record<string, unknown>> = [
      { schema: 2 },
      { inBaseSample: 'banana' },
      { keptBy: 42 },
      { keptBy: 'maybe' },
      { keptByRule: 7 },
      { baseRate: 2 },
      { replayRate: 'x' },
      { triggerRate: -1 },
      { replayKept: null },
      { keyU32: -1 },
      { keyU32: 1.5 },
      { keyU32: 2 ** 32 },
    ];
    for (const patch of patches) {
      expect(restoreSession(parsed, withVerdict({ ...good.decision.verdict, ...patch }))).toBeNull();
    }
    // A verdict with most of its fields missing.
    expect(restoreSession(parsed, withVerdict({ sessionId: SID_OUT, rulesHash: parsed.rulesHash }))).toBeNull();
  });

  it('a session that is not decided yet restores under a changed rules document and is decided by it', () => {
    const base = { id: 'base', action: 'keep_session', baseRate: 0 };
    const before = parse(doc([base]));
    const after = parse(doc([base, { id: 'errors', trigger: { type: 'error' }, action: 'keep_session_and_replay' }]));
    expect(after.rulesHash).not.toBe(before.rulesHash);

    const s = createSession(before, SID_OUT);
    s.observe({ type: 'error', fields: { value: 'early' } });

    // The rules change before D. The error still happened, and the current rules judge it.
    const r = restoreSession(after, roundTrip(s))!;
    expect(r).not.toBeNull();
    expect(r.pending).toHaveLength(1);
    const { fired } = r.decide(chrome);
    expect(fired.map((f) => f.ruleId)).toEqual(['errors']);
    expect(r.verdict).toMatchObject({ keptBy: 'trigger', replayKept: true, rulesHash: after.rulesHash });

    // Once it is decided, a changed document means a fresh start.
    expect(restoreSession(before, roundTrip(r))).toBeNull();
  });

  it('does not re-arm a trigger this platform does not support', () => {
    const rules = doc([
      { id: 'base', action: 'keep_session', baseRate: 0 },
      {
        id: 'vital',
        trigger: { type: 'web_vital_threshold', match: { metric: 'INP', threshold: '200' } },
        action: 'keep_session',
      },
      { id: 'errors', trigger: { type: 'error' }, action: 'keep_session' },
    ]);
    const full = parse(rules);
    const limited = parse(rules, new Set(['error']));
    // Same document, so the same hash: the state passes the rulesHash check on both.
    expect(limited.rulesHash).toBe(full.rulesHash);

    const s = createSession(full, SID_OUT);
    s.decide(chrome);
    expect(s.decision!.armed.map((x) => x.rule.id)).toEqual(['vital', 'errors']);

    const r = restoreSession(limited, roundTrip(s))!;
    expect(r.decision!.armed.map((x) => x.rule.id)).toEqual(['errors']);
    const slow = { type: 'web_vital_threshold', fields: { metric: 'INP', value: '500' } };
    expect(r.observe(slow).fired).toEqual([]);
    expect(r.observe({ type: 'error', fields: { value: 'boom' } }).fired.map((f) => f.ruleId)).toEqual(['errors']);
    const back = restoreSession(full, roundTrip(r))!;
    expect(back.observe(slow).fired.map((f) => f.ruleId)).toEqual(['vital']);

    // A previous keep still counts on a platform that cannot evaluate that rule.
    s.observe(slow);
    const kept = restoreSession(limited, roundTrip(s))!;
    expect(kept.verdict!.keptByRule).toBe('vital');
    expect(kept.serialize()).toEqual(s.serialize());
    expect(restoreSession(full, roundTrip(kept))!.observe(slow).fired).toEqual([]);

    const neverArmed = createSession(limited, SID_OUT);
    neverArmed.decide(chrome);
    expect(restoreSession(full, roundTrip(neverArmed))!.observe(slow).fired).toEqual([]);
  });

  it('matches uninterrupted sessions across repeated restores, trigger misses and platform changes', () => {
    const rules = doc([
      { id: 'base', action: 'keep_session_and_replay', baseRate: 0.5, replayRate: 0.5 },
      { id: 'view', action: 'keep_session', trigger: { type: 'page_view' }, triggerRate: 0.5 },
      { id: 'errors', action: 'keep_session_and_replay', trigger: { type: 'error' }, triggerRate: 0.5 },
    ]);
    const full = parse(rules);
    const limited = parse(rules, new Set(['error']));
    for (let i = 0; i < 64; i++) {
      const control = createSession(full, 'session' + i);
      let session = createSession(full, control.sessionId);
      for (const target of [control, session]) {
        target.observe({ type: 'page_view', fields: {} });
        target.decide({});
      }
      session = restoreSession(limited, roundTrip(session))!;
      const error = { type: 'error', fields: {} };
      expect(session.observe(error)).toEqual(control.observe(error));
      session = restoreSession(full, roundTrip(session))!;
      expect(session.serialize()).toEqual(control.serialize());
    }
  });

  it('serialize() returns copies, so mutating the result does not touch the session', () => {
    const s = createSession(parse(DOC), SID_OUT);
    s.decide(other);
    const state = s.serialize();
    state.decision!.verdict.keptBy = 'both';
    expect(s.verdict!.keptBy).toBeNull();
  });
});
