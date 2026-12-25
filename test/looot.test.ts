import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LoootError, buildIdempotencyKey, runLoootJob, toStableJson } from '../src/looot.js';
import { fakeFetch, run } from './helpers.js';

const base = (f: typeof fetch, sleeps: number[] = []) => ({
  fetch: f,
  token: 'test-looot-token',
  now: () => new Date('2026-10-09T10:00:00Z'),
  sleep: async (ms: number) => { sleeps.push(ms); },
});

test('idempotency key is stable for the same day and changes the next day', () => {
  const input = { first_name: 'Ada', last_name: 'Lovelace', domain: 'example.com' };
  const reordered = { domain: 'example.com', last_name: 'Lovelace', first_name: 'Ada' };
  const a = buildIdempotencyKey('job:people.email.find', input, new Date('2026-10-09T01:00:00Z'));
  const b = buildIdempotencyKey('job:people.email.find', reordered, new Date('2026-10-09T23:59:00Z'));
  const c = buildIdempotencyKey('job:people.email.find', input, new Date('2026-10-10T00:01:00Z'));
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.match(a, /^instantly-[0-9a-f]{40}$/);
  assert.notEqual(a, buildIdempotencyKey('job:people.email.verify', input, new Date('2026-10-09T01:00:00Z')));
  assert.equal(toStableJson({ b: 1, a: [2, { d: 1, c: 2 }] }), '{"a":[2,{"c":2,"d":1}],"b":1}');
});

test('POST /v1/runs has the documented shape', async () => {
  const f = fakeFetch(() => ({ status: 201, body: run({ email: 'a@example.com' }) }));
  const input = { first_name: 'Ada', last_name: 'Lovelace', domain: 'example.com' };
  await runLoootJob(base(f.fetch), 'job:people.email.find', input, 0.05);
  const call = f.calls[0]!;
  assert.equal(call.url, 'https://api.looot.ai/v1/runs');
  assert.equal(call.method, 'POST');
  assert.equal(call.headers.Authorization, 'Bearer test-looot-token');
  assert.equal(call.body.endpointId, 'job:people.email.find');
  assert.deepEqual(call.body.input, input);
  assert.deepEqual(call.body.fallback, { enabled: true, maxCostUsd: 0.05 });
  assert.equal(call.body.wait, 25);
  assert.match(call.body.idempotencyKey, /^instantly-/);
});

test('401 gives a clear fatal message', async () => {
  const f = fakeFetch(() => ({ status: 401, body: {} }));
  await assert.rejects(runLoootJob(base(f.fetch), 'job:x', {}, 0.05), (e: LoootError) => {
    assert.match(e.message, /LOOOT_TOKEN/);
    assert.equal(e.fatal, true);
    return true;
  });
});

test('402 says nothing was charged and links the top up', async () => {
  const f = fakeFetch(() => ({
    status: 402,
    body: { error: { message: 'Balance too low.' }, topUp: { dashboardUrl: 'https://looot.ai/top-up' } },
  }));
  await assert.rejects(runLoootJob(base(f.fetch), 'job:x', {}, 0.05), (e: LoootError) => {
    assert.match(e.message, /Balance too low\. Nothing was charged\. Top up at https:\/\/looot\.ai\/top-up/);
    assert.equal(e.fatal, true);
    return true;
  });
});

test('a run still running after wait is polled until it completes', async () => {
  const sleeps: number[] = [];
  let polls = 0;
  const f = fakeFetch((c) => {
    if (c.method === 'POST') return { status: 201, body: run(undefined, { runId: 'run_9', status: 'running' }) };
    polls++;
    return { body: polls < 2 ? { status: 'running' } : run({ email: 'a@example.com' }, { runId: 'run_9' }) };
  });
  const result = await runLoootJob({ ...base(f.fetch, sleeps), pollIntervalMs: 500 }, 'job:x', {}, 0.05);
  assert.equal(result.status, 'completed');
  assert.deepEqual(f.calls.map((c) => `${c.method} ${c.url}`), [
    'POST https://api.looot.ai/v1/runs',
    'GET https://api.looot.ai/v1/runs/run_9',
    'GET https://api.looot.ai/v1/runs/run_9',
  ]);
  assert.deepEqual(sleeps, [500, 500]);
});

test('polling gives up with run_timeout', async () => {
  const f = fakeFetch(() => ({ status: 201, body: { runId: 'run_9', status: 'queued' } }));
  await assert.rejects(
    runLoootJob({ ...base(f.fetch), pollIntervalMs: 1000, pollTimeoutMs: 3000 }, 'job:x', {}, 0.05),
    (e: LoootError) => e.code === 'run_timeout',
  );
});

test('a 201 with status failed is an error, not a result', async () => {
  const f = fakeFetch(() => ({ status: 201, body: { runId: 'r', status: 'failed', error: { code: 'x', message: 'provider down' } } }));
  await assert.rejects(runLoootJob(base(f.fetch), 'job:x', {}, 0.05), /ended failed: provider down/);
});
