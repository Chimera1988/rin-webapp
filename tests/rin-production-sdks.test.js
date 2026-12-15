import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isBuiltin } from 'node:module';
import { readFileSync, readdirSync } from 'node:fs';
import { sendRinPush } from '../lib/push/send.js';

test('production server imports are declared and load from a clean install', async () => {
  const root = new URL('../', import.meta.url);
  const { dependencies } = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));
  const specs = new Map();
  for (const dir of ['api', 'lib']) {
    const folder = new URL(dir + '/', root);
    for (const file of readdirSync(folder, { recursive: true }).filter(f => /\.(?:mjs|cjs|js)$/.test(f))) {
      const source = readFileSync(new URL(file, folder), 'utf8');
      for (const [, spec] of source.matchAll(/\b(?:from\s+|import\s*(?:\(\s*)?|require\s*\(\s*)['"]([^'"]+)['"]/g)) {
        if (spec.startsWith('.') || isBuiltin(spec)) continue;
        specs.set(spec, dir + '/' + file);
      }
    }
  }
  assert.ok(specs.has('web-push'), 'the scheduled notification transport must be checked');
  for (const [spec, relativeFile] of specs) {
    const parts = spec.split('/');
    const name = parts[0].startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
    assert.ok(Object.hasOwn(dependencies, name), relativeFile + ' requires undeclared ' + name);
    await import(spec);
  }
});

test('the real push sender loads its SDK without contacting any recipient', async () => {
  // With no credentials, this must reject at local validation, not attempt delivery.
  const keys = ['RIN_PUSH_VAPID_PUBLIC', 'RIN_PUSH_VAPID_PRIVATE', 'RIN_PUSH_VAPID_SUBJECT'];
  const before = keys.map(key => process.env[key]);
  try {
    for (const key of keys) delete process.env[key];
    await assert.rejects(sendRinPush({}, {id:'local-test'}), {message:'PUSH_VAPID_NOT_CONFIGURED'});
  } finally {
    for (const [i,key] of keys.entries()) {
      if (before[i] === undefined) delete process.env[key]; else process.env[key] = before[i];
    }
  }
});
