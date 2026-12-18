import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

// Run after building. Exercise the installed entry points without contacting the registry.
test('the installed CLI matches the library hash and rejects invalid UTF-8', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'faro-sampling-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const flags = ['--offline', '--ignore-scripts', '--workspaces=false', '--silent'];
  const tarball = execFileSync('npm', ['pack', ...flags, '--pack-destination', cwd], { encoding: 'utf8' }).trim();
  const manifest = join(cwd, 'package.json');
  writeFileSync(manifest, '{"private":true}');
  execFileSync('npm', ['install', ...flags, '--no-audit', '--no-fund', './' + tarball], { cwd });

  const { parse } = createRequire(manifest)('@grafana/faro-sampling');
  const [{ document, rulesHash }] = JSON.parse(readFileSync('src/__vectors__/rules-hash.json', 'utf8'));
  assert.equal(parse(document).rulesHash, rulesHash);
  const cli = join(cwd, 'node_modules', '.bin', 'faro-sampling');
  const input = JSON.stringify(document);
  assert.equal(execFileSync(cli, ['hash', '-'], { cwd, input, encoding: 'utf8' }).trim(), rulesHash);
  writeFileSync(join(cwd, 'rules.json'), input);
  assert.ok(execFileSync(cli, ['validate', 'rules.json'], { cwd, encoding: 'utf8' }).includes(rulesHash));

  // A replacement character is legal in a glob. Decoding malformed bytes as U+FFFD would silently change the hash.
  const invalid = Buffer.from(
    '{"schema":"faro.sampling.rules/v1","rules":[{"id":"x","action":"drop","scope":{"role":"\xff"}}]}',
    'latin1'
  );
  writeFileSync(join(cwd, 'rules.json'), invalid);
  for (const args of [
    ['validate', 'rules.json'],
    ['hash', '-'],
  ]) {
    const result = spawnSync(cli, args, { cwd, input: invalid, encoding: 'utf8' });
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /UTF-8/);
  }
});
