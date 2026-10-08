import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { main, type MainDeps } from '../src/run.js';
import { fakeFetch, isInstantly, isLooot, run } from './helpers.js';

const CSV = 'first_name,last_name,domain\nAda,Example,example.com\nBen,Test,example.org\n';

const setup = async (handler: Parameters<typeof fakeFetch>[0], env: NodeJS.ProcessEnv = {}) => {
  const dir = await mkdtemp(join(tmpdir(), 'li-'));
  const file = join(dir, 'leads.csv');
  await writeFile(file, CSV);
  const f = fakeFetch(handler);
  const out: string[] = [];
  const err: string[] = [];
  const deps: MainDeps = {
    fetch: f.fetch, env, now: () => new Date('2026-10-09T10:00:00Z'), sleep: async () => {},
    out: (l) => out.push(l), err: (l) => err.push(l),
  };
  return { dir, file, f, out, err, deps };
};

const catalog = { categories: [{ platforms: [{ jobs: [{ id: 'people.email.find', cheapestPerCall: 0.01 }, { id: 'people.email.verify', cheapestPerCall: 0.002 }] }] }] };

test('dry run prints a quote and makes zero looot runs and zero Instantly requests', async () => {
  const s = await setup((c) => (c.url.includes('/catalog/overview') ? { body: catalog } : { status: 500 }));
  const code = await main([s.file], s.deps);
  assert.equal(code, 0);
  assert.equal(s.f.calls.filter((c) => c.method === 'POST').length, 0);
  assert.equal(s.f.calls.filter(isInstantly).length, 0);
  assert.equal(s.f.calls.filter(isLooot).length, 0);
  assert.equal(s.f.calls.length, 1); // the free catalog read
  const text = s.out.join('\n');
  assert.match(text, /find lookups:\s+2 x \$0\.01/);
  assert.match(text, /live catalog/);
  assert.match(text, /Dry run/);
});

test('dry run needs no tokens and says when the catalog read failed', async () => {
  const s = await setup(() => ({ status: 503 }));
  assert.equal(await main([s.file], s.deps), 0);
  assert.match(s.out.join('\n'), /fallback constants dated 2026-10-09/);
});

test('--apply without a cap, campaign or tokens is a usage error before any spend', async () => {
  const s = await setup((c) => (c.url.includes('/catalog/overview') ? { body: catalog } : { status: 500 }), { LOOOT_TOKEN: 't', INSTANTLY_API_KEY: 'k' });
  assert.equal(await main([s.file, '--apply', '--campaign', 'c1'], s.deps), 2);
  assert.match(s.err.join('\n'), /--max-cost/);
  assert.equal(await main([s.file, '--apply', '--max-cost', '1'], s.deps), 2);
  assert.match(s.err.join('\n'), /--campaign/);
  const noToken = await setup(() => ({ body: catalog }));
  assert.equal(await main([noToken.file, '--apply', '--campaign', 'c', '--max-cost', '1'], noToken.deps), 2);
  assert.match(noToken.err.join('\n'), /LOOOT_TOKEN/);
  assert.equal(s.f.calls.filter(isLooot).length, 0);
});

test('--apply runs the pipeline, writes the result CSV and prints the summary', async () => {
  const s = await setup((c) => {
    if (c.url.includes('/catalog/overview')) return { body: catalog };
    if (isInstantly(c)) return { body: { leads_uploaded: c.body.leads.length, created_leads: c.body.leads.map((l: any) => ({ email: l.email })) } };
    return c.body.endpointId === 'job:people.email.find'
      ? { status: 201, body: run({ email: `${c.body.input.first_name.toLowerCase()}@example.com` }) }
      : { status: 201, body: run({ status: 'valid', deliverable: true }) };
  }, { LOOOT_TOKEN: 'test-looot-token', INSTANTLY_API_KEY: 'test-instantly-key' });
  const outFile = join(s.dir, 'out.csv');
  const code = await main([s.file, '--apply', '--campaign', 'c1', '--max-cost', '1', '--out', outFile], s.deps);
  assert.equal(code, 0);
  assert.match(s.out.join('\n'), /found 2, verified 2, pushed 2, skipped 0, failed 0, not processed 0, spent \$0\.016000/);
  const csv = await readFile(outFile, 'utf8');
  assert.equal(csv.trim().split('\n').length, 3);
  assert.ok(!s.out.concat(s.err).join('\n').includes('test-looot-token'));
  assert.ok(!csv.includes('test-instantly-key'));
});

test('a looot 402 during --apply exits 3 and still writes the CSV', async () => {
  const s = await setup((c) => (c.url.includes('/catalog/overview') ? { body: catalog } : { status: 402, body: { error: { message: 'Balance too low.' } } }),
    { LOOOT_TOKEN: 't', INSTANTLY_API_KEY: 'k' });
  const outFile = join(s.dir, 'out.csv');
  assert.equal(await main([s.file, '--apply', '--campaign', 'c1', '--max-cost', '1', '--out', outFile], s.deps), 3);
  assert.match(await readFile(outFile, 'utf8'), /Balance too low/);
});
