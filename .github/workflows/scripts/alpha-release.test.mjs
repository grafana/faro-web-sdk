import test from 'node:test';
import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PUBLIC_PACKAGES, preCheckAlphaVersion, postCheckAlphaVersion } from './alpha-release.mjs';

test('PUBLIC_PACKAGES covers every publishable Lerna workspace', () => {
  // The alpha pre-check runs before dependencies are installed.
  const cwd = resolve(import.meta.dirname, '../../..');
  const readJson = (file) => JSON.parse(readFileSync(resolve(cwd, file), 'utf8'));
  const manifests = readJson('lerna.json').packages.map((pattern) => `${pattern}/package.json`);
  const published = globSync(manifests, { cwd })
    .map(readJson)
    .filter((pkg) => !pkg.private)
    .map((pkg) => pkg.name);
  assert.deepEqual([...PUBLIC_PACKAGES].sort(), published.sort());
});

test('a missing sampling package fails verification and allows a partial retry', async () => {
  const options = {
    version: '2.18.1-alpha.0',
    fetchFn: async (url) => ({ status: url.includes('faro-sampling') ? 404 : 200 }),
    maxAttempts: 1,
  };
  await assert.rejects(postCheckAlphaVersion(options), /@grafana\/faro-sampling/);
  const { existing } = await preCheckAlphaVersion(options);
  assert.equal(existing.length, PUBLIC_PACKAGES.length - 1);
});

test('preCheckAlphaVersion allows publication when 0 packages exist on npm', async () => {
  const mockFetch = async () => ({ status: 404 });
  const result = await preCheckAlphaVersion({
    version: '2.15.0-alpha.0',
    fetchFn: mockFetch,
  });
  assert.equal(result.existing.length, 0);
  assert.equal(result.total, PUBLIC_PACKAGES.length);
});

test('preCheckAlphaVersion allows partial publish reruns when only some packages exist', async () => {
  const mockFetch = async (url) => {
    // Simulate 2 packages already published in a previous attempt
    if (url.includes('faro-core') || url.includes('faro-web-sdk')) {
      return { status: 200 };
    }
    return { status: 404 };
  };

  const result = await preCheckAlphaVersion({
    version: '2.15.0-alpha.0',
    fetchFn: mockFetch,
  });
  assert.equal(result.existing.length, 2);
  assert.equal(result.total, PUBLIC_PACKAGES.length);
});

test('preCheckAlphaVersion fails when all packages already exist on npm', async () => {
  const mockFetch = async () => ({ status: 200 });
  await assert.rejects(
    async () => {
      await preCheckAlphaVersion({
        version: '2.15.0-alpha.0',
        fetchFn: mockFetch,
      });
    },
    {
      name: 'Error',
      message: /already exists on npm for all \d+ packages/,
    }
  );
});

test('postCheckAlphaVersion passes when all packages exist on npm', async () => {
  const mockFetch = async () => ({ status: 200 });
  const result = await postCheckAlphaVersion({
    version: '2.15.0-alpha.0',
    fetchFn: mockFetch,
  });
  assert.equal(result.verified, PUBLIC_PACKAGES.length);
});

test('postCheckAlphaVersion fails when any package is missing on npm', async () => {
  const mockFetch = async (url) => {
    if (url.includes('faro-transport-otlp-http')) {
      return { status: 404 };
    }
    return { status: 200 };
  };

  await assert.rejects(
    async () => {
      await postCheckAlphaVersion({
        version: '2.15.0-alpha.0',
        fetchFn: mockFetch,
        maxAttempts: 2,
        delayMs: 0,
      });
    },
    {
      name: 'Error',
      message: /Verification failed: the following packages were not found on npm/,
    }
  );
});

test('postCheckAlphaVersion retries and succeeds when package becomes visible on later attempt', async () => {
  let callCount = 0;
  const mockFetch = async (url) => {
    callCount++;
    // The transport package becomes visible on the second pass.
    if (url.includes('faro-transport-otlp-http') && callCount <= PUBLIC_PACKAGES.length) {
      return { status: 404 };
    }
    return { status: 200 };
  };

  const result = await postCheckAlphaVersion({
    version: '2.15.0-alpha.0',
    fetchFn: mockFetch,
    maxAttempts: 3,
    delayMs: 0,
  });

  assert.equal(result.verified, PUBLIC_PACKAGES.length);
  assert.equal(callCount, 2 * PUBLIC_PACKAGES.length);
});
