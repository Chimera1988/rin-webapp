import { test } from 'node:test';
import assert from 'node:assert/strict';
import login from '../api/login.js';

function response() {
  return {
    headers: {},
    setHeader(name, value) { this.headers[name] = value; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; }
  };
}

test('PIN login uses the installed Redis SDK for the rate limit and session', async () => {
  const values = {
    ACCESS_PIN: 'test-fixture-not-a-production-pin',
    RIN_SESSION_SECRET: Buffer.alloc(32, 1).toString('base64url'),
    RIN_PUSH_DATA_KEY: Buffer.alloc(32, 1).toString('base64url'),
    RIN_PUSH_KV_REST_API_URL: 'https://fixture.upstash.invalid',
    RIN_PUSH_KV_REST_API_TOKEN: 'test-fixture-token'
  };
  const old = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  Object.assign(process.env, values);
  const oldFetch = globalThis.fetch;
  const records = new Map(), commands = [];
  let blocked = false;
  globalThis.fetch = async (target, options) => {
    const url = new URL(target);
    assert.equal(url.origin, values.RIN_PUSH_KV_REST_API_URL);
    const input = JSON.parse(options.body);
    function run([cmd, key, value]) {
      commands.push(cmd.toLowerCase());
      switch (cmd.toLowerCase()) {
        case 'eval': return { result: blocked ? [1, 60] : [0, 0] };
        case 'set': records.set(key, value); return { result: 'OK' };
        case 'get': return { result: records.get(key) ?? null };
        default: throw new Error('Unexpected Redis command: ' + cmd);
      }
    }
    const result = Array.isArray(input[0]) ? input.map(run) : run(input);
    return Response.json(result);
  };
  try {
    const success = response();
    await login({ method: 'POST', headers: {}, body: { pin: values.ACCESS_PIN } }, success);
    assert.equal(success.statusCode, 200);
    assert.equal(success.body.ok, true);
    assert.match(success.headers['Set-Cookie'], /HttpOnly; Secure; SameSite=Strict/);
    const session = response();
    await login({method: 'GET', headers:{cookie: success.headers['Set-Cookie'].split(';')[0]}}, session);
    assert.equal(session.statusCode, 200);
    assert.equal(session.body.csrf, success.body.csrf);

    const bad = response();
    await login({ method:'POST', headers:{}, body:{pin:'incorrect-fixture-pin'} }, bad);
    assert.equal(bad.statusCode, 401);
    blocked = true;
    const limited = response();
    await login({ method:'POST', headers:{}, body:{pin:values.ACCESS_PIN} }, limited);
    assert.equal(limited.statusCode, 429);
    assert.equal(limited.headers['Retry-After'], '60');
    assert.equal(records.size, 1);
    assert.deepEqual(commands, ['eval', 'set', 'get', 'eval', 'eval', 'eval']);
  } finally {
    globalThis.fetch = oldFetch;
    for (const [k,v] of Object.entries(old)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
});
