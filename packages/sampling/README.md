# @grafana/faro-sampling

_Warning_: pre-release. Part of adaptive sampling for Faro, which is not released yet.

The adaptive sampling rules engine: the platform-neutral part of adaptive sampling. It parses and validates a
`faro.sampling.rules/v1` document, computes `rulesHash`, matches scopes and triggers, decides once per session at the
decision point, arms triggers, and produces the sampling verdict that travels as `meta.sampling`. No Faro dependency,
no I/O, no timers. The SDK adapter owns the clock, the buffers, persistence and the mapping from Faro metas and items to
the flat shapes used here.

The rules document and the verdict are specified in `grafana/faro` under `spec/sampling/`. The vectors published there
are mirrored in `src/__vectors__/` and every test run checks the key, the three rolls and `rulesHash` against them bit
for bit.

## Usage

```ts
import { createSession, parse, restoreSession, WEB_TRIGGERS } from '@grafana/faro-sampling';

const doc = parse(rulesDocument, WEB_TRIGGERS); // throws RuleDocumentError if malformed; doc.warnings for soft issues
const session = createSession(doc, sessionId);

session.observe({ type: 'error', fields: { value: '...' } }); // before D: queued

const { decision, fired } = session.decide(attributes); // at D, once
// decision.dropped, decision.armed, decision.verdict

session.observe({ type: 'custom_event', fields: { name: 'checkout_failed' } });
// after D: matched against the armed set; returns { fired, changed }

session.verdict; // sessionId, inBaseSample, keptBy, keptByRule, baseRate, replayRate,
// triggerRate, replayKept, rulesHash, keyU32

const state = session.serialize(); // plain JSON, persist it with the session
const restored = restoreSession(doc, state);
// null when a decided session's rules changed since, or when the state cannot be read: start a fresh session then.
// A session that is not decided yet restores under the current rules and is decided by them.
```

Use a Faro session id matching `^[a-zA-Z0-9_.@:-]{1,128}$`. This excludes the NUL separator used in roll inputs.
`createSession()` and standalone `decide()` throw `TypeError` for invalid ids. `restoreSession()` returns `null`.
The low-level hash and roll helpers accept arbitrary strings.

`Attributes` is a flat map of dotted paths (`session.attributes.FI`, `browser.userAgent`, `app.version`).
`SessionEvent.fields` is a flat map of strings; `web_vital_threshold` compares `fields.value` numerically against
`match.threshold`.

## Command line

```sh
# parse, print warnings, exit 1 on an error
npx --package @grafana/faro-sampling faro-sampling validate rules.json
# the rulesHash the SDK stamps on verdicts
npx --package @grafana/faro-sampling faro-sampling hash rules.json
```

Name the scoped package as above. A bare `npx faro-sampling` asks the registry for an unscoped package of that name,
which is not this one.

Both commands require exactly one file path or `-` for standard input. They exit with status 1 for invalid rules,
malformed JSON or invalid UTF-8, and status 2 for incorrect arguments or an unreadable file.
After building the workspace, run `yarn workspace @grafana/faro-sampling test:packed` to check the library and CLI
in an offline install of the package tarball.

## Semantics pinned by the tests

- Key: FNV-1a 32 over UTF-8, fmix32 finalizer. A roll passes when `keyU32 / 2^32 < rate`. The base roll hashes the
  session id, the replay roll `sessionId + "\0replay\0"`, the trigger roll `sessionId + "\0trigger\0" + ruleId`. Three
  domains, so no rule id can collide with the replay roll.
- `rulesHash`: FNV-1a 64 over the RFC 8785 canonical JSON of the document after stripping explicit `trigger: null` and
  `scope: {}`. Key order in the source does not change it. An audit identifier, never a key input.
- Rule `id`: author-chosen, unique, `[A-Za-z0-9_-]{1,64}`. It becomes `keptByRule`, so it has to be label-safe. There
  is no `priority` field; one in the input is a parse error.
- Three rule kinds by shape: exclusion (no `trigger`, `drop`), base rate (no `trigger`, keep action, `baseRate`),
  trigger. One base rate rule per document, and it cannot have a scope. Exclusions and triggers keep their scopes. No
  base rate rule means `baseRate: 1`, keep everything.
- Rules without a trigger are evaluated in document order at D and the first whose scope matches decides, a drop or the
  base rate. A drop is final: nothing is armed. Trigger rules are unordered; every matching one is armed, and keep
  actions union. A scope-less rule without a trigger placed above other rules without a trigger makes them unreachable
  and produces a warning.
- Check `parse().warnings` or run `faro-sampling validate` before deploying. Unknown document, rule and trigger
  properties produce warnings. A typo such as `scopes` instead of `scope` can turn an exclusion into a global drop.
  A rule that drops every session is valid and produces a warning. Field names inside `scope` and `match` are open.
- Use plain JSON data. `parse()` and `canonicalize()` throw `RuleDocumentError` for invalid inputs such as a
  `Map`, a sparse array, a non-finite number or an unpaired surrogate. Optional properties set to `undefined`
  are omitted from the hash. Every value in `scope` and `match` must be a string.
- `parse()` copies the document's own properties into frozen records without prototypes. Changes to the original
  document or to `Object.prototype` cannot change which rules fire. Parse again to pick up a change.
- Unknown trigger types are inert with a warning, not errors. A `web_vital_threshold` whose `match.threshold` is not a
  finite number is a parse error: `Number('200ms')` is NaN, and a NaN threshold would fire on every event. An event
  whose `value` is missing, blank or not a number never fires.
- `scope` and `match` use only the map's own enumerable properties. An empty scope matches every session, even
  when the page adds fields to `Object.prototype`. Attribute and event fields such as `constructor` and
  `toString` are absent unless explicitly set.
- Scope is matched once, at D, and never again. Events before D are queued and resolved at D against the armed set.
- Each armed rule fires at most once per session; a `triggerRate` miss is remembered so repeated events do not re-roll.
- `keptBy` moves `null -> trigger`, `sample -> both`; the first firing rule names `keptByRule` and `triggerRate`;
  `replayKept` becomes true on any `keep_session_and_replay`.
- Rates are in [0, 1]. `baseRate: 0` means triggers only; `triggerRate: 0` never fires; `replayRate: 0` records no
  replay from the base rate.
- Decisions and verdicts are frozen snapshots. Read `session.verdict` again after a trigger to get the new verdict.
  Copy it before handing it to a hook that can edit metadata. Pending events are copied on input and on read.

## Saving and restoring a session

Persist the output of `session.serialize()` intact. Before the decision point, pending events carry over to the
current document even if the rules change. Afterwards, `restoreSession()` checks the document hash and rebuilds
the expected verdict from the original session id and saved rule choices. It never evaluates scope again.
All required fields must be present on the saved objects themselves. Missing or inherited fields, holes in arrays,
invalid rule ids, an inconsistent verdict or a changed document after the decision return `null`.
Start a fresh session in that case.

- `armedRuleIds` records the rules armed at the decision point in document order. A platform skips unsupported
  triggers but preserves their ids and earlier results when saving, so a later platform can use them again.
  If any rule of a trigger type was armed, all unscoped rules of that type must be present. An empty set can
  be valid when the original platform supported none of the triggers.
- `firedRuleIds` records each matching rule once in the order it first matched, including `triggerRate` misses.
  The first passing rule determines `keptByRule` and `triggerRate`. A later match can still add replay.

## Not here

Buffers, flush ordering, the decision deadline and `pagehide`, the DOM-size guard, the verdict wire format, collector
validation. Those belong to the SDK adapter and the collector.
