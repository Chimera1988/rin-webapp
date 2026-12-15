import { test } from 'node:test';
import assert from 'node:assert/strict';
import { archiveSql } from '../lib/archive/database.js';

test('cloud archive can initialize the Neon client from a clean install', async () => {
  const prior = process.env.DATABASE_URL;
  process.env.DATABASE_URL = 'postgresql://fixture:fixture@neon.invalid/archive';
  try {
    const sql = await archiveSql();
    assert.equal(typeof sql.query, 'function');
  } finally {
    if (prior === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prior;
  }
});

test('private voice archive has the Blob read and write SDK', async () => {
  const { get, put } = await import('@vercel/blob');
  assert.equal(typeof get, 'function');
  assert.equal(typeof put, 'function');
});
