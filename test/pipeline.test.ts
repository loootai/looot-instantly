import assert from 'node:assert/strict';
import { test } from 'node:test';
import { INSTANTLY_BULK_URL } from '../src/instantly.js';
import { renderSummary, resultsToCsv, runPipeline } from '../src/pipeline.js';
import { OPTIONS, deps, fakeFetch, isInstantly, isLooot, lead, run, type Call } from './helpers.js';

/** Answers find with email-by-name, verify by a table, and Instantly with created_leads. */
const happy = (verify: Record<string, unknown>, cost = 0.004) => (c: Call) => {
  if (c.url === INSTANTLY_BULK_URL) {
    return { body: { status: 'success', leads_uploaded: c.body.leads.length, created_leads: c.body.leads.map((l: any, index: number) => ({ id: `id${index}`, email: l.email, index })) } };
  }
  if (c.body.endpointId === 'job:people.email.find') {
    return { status: 201, body: run({ email: `${c.body.input.first_name?.toLowerCase() ?? 'x'}@example.com` }, { actualCost: cost }) };
  }
  const email = c.body.input.email as string;
  return { status: 201, body: run(email in verify ? (verify[email] as Record<string, unknown>) : { status: 'valid', deliverable: true }, { actualCost: cost }) };
};

test('apply path finds, verifies, filters and pushes with the documented Instantly request', async () => {
  const f = fakeFetch(happy({ 'bad@example.com': { status: 'invalid', deliverable: false } }));
  const leads = [lead({ row: 1, firstName: 'Ada' }), lead({ row: 2, firstName: 'Bad' }), lead({ row: 3, firstName: '', email: 'dan@example.com', company: 'Fake Co', domain: '' })];
  const r = await runPipeline(leads, OPTIONS, deps(f.fetch));

  assert.deepEqual(r.rows.map((x) => [x.email, x.pushed, x.reason]), [
    ['ada@example.com', true, 'pushed'],
    ['bad@example.com', false, 'undeliverable'],
    ['dan@example.com', true, 'pushed'],
  ]);
  const instantly = f.calls.filter(isInstantly);
  assert.equal(instantly.length, 1);
  const call = instantly[0]!;
  assert.equal(call.url, 'https://api.instantly.ai/api/v2/leads/add');
  assert.equal(call.method, 'POST');
  assert.equal(call.headers.Authorization, 'Bearer test-instantly-key');
  assert.deepEqual(call.body, {
    campaign_id: OPTIONS.campaignId,
    skip_if_in_workspace: true,
    leads: [
      { email: 'ada@example.com', first_name: 'Ada', last_name: 'Example', website: 'example.com' },
      { email: 'dan@example.com', last_name: 'Example', company_name: 'Fake Co' },
    ],
  });
  // lead 3 had an email: no find call for it. 2 finds + 3 verifies.
  const jobs = f.calls.filter(isLooot).map((c) => c.body.endpointId);
  assert.equal(jobs.filter((j) => j === 'job:people.email.find').length, 2);
  assert.equal(jobs.filter((j) => j === 'job:people.email.verify').length, 3);
  assert.equal(r.summary.pushed, 2);
  assert.equal(r.summary.found, 2);
  assert.equal(r.summary.verified, 3);
  assert.ok(Math.abs(r.summary.spentUsd - 5 * 0.004) < 1e-9);
  assert.match(renderSummary(r.summary), /found 2, verified 3, pushed 2, skipped 1, failed 0/);
});

test('an undeliverable lead is never pushed', async () => {
  const f = fakeFetch(happy({ 'ada@example.com': { status: 'invalid', deliverable: false } }));
  const r = await runPipeline([lead()], OPTIONS, deps(f.fetch));
  assert.equal(f.calls.filter(isInstantly).length, 0);
  assert.equal(r.rows[0]?.pushed, false);
  assert.equal(r.rows[0]?.reason, 'undeliverable');
});

test('unknown deliverability is held back unless --allow-unknown', async () => {
  const verify = { 'ada@example.com': { status: 'unknown' } };
  const held = fakeFetch(happy(verify));
  const a = await runPipeline([lead()], OPTIONS, deps(held.fetch));
  assert.equal(a.rows[0]?.reason, 'deliverability_unknown');
  assert.equal(held.calls.filter(isInstantly).length, 0);

  const allowed = fakeFetch(happy(verify));
  const b = await runPipeline([lead()], { ...OPTIONS, allowUnknown: true }, deps(allowed.fetch));
  assert.equal(b.rows[0]?.pushed, true);
});

test('the total cap stops before overspending and reports the rest as not processed', async () => {
  // Each run costs 0.04, worst case per lookup is 0.05, cap 0.12.
  // Lookup 1: 0 + 0.05 <= 0.12. Lookup 2: 0.04 + 0.05 <= 0.12. Lookup 3: 0.08 + 0.05 > 0.12, stop.
  const f = fakeFetch(happy({}, 0.04));
  const leads = [1, 2, 3].map((row) => lead({ row, firstName: `P${row}` }));
  const r = await runPipeline(leads, { ...OPTIONS, maxCostUsd: 0.12 }, deps(f.fetch));
  assert.equal(f.calls.filter(isLooot).length, 2); // find + verify for lead 1 only
  assert.equal(r.rows[0]?.pushed, true);
  assert.equal(r.rows[1]?.reason, 'cost_cap_reached');
  assert.equal(r.rows[2]?.reason, 'cost_cap_reached');
  assert.equal(r.summary.notProcessed, 2);
  assert.ok(r.summary.spentUsd <= 0.12);
  assert.ok(Math.abs(r.summary.spentUsd - 0.08) < 1e-9);
});

test('a cap that allows the find but not the verify leaves the lead unpushed', async () => {
  const f = fakeFetch(happy({}, 0.04));
  const r = await runPipeline([lead()], { ...OPTIONS, maxCostUsd: 0.07 }, deps(f.fetch));
  assert.equal(f.calls.filter(isLooot).length, 1);
  assert.equal(r.rows[0]?.reason, 'cost_cap_reached_before_verify');
  assert.equal(r.rows[0]?.outcome, 'not_processed');
  assert.equal(f.calls.filter(isInstantly).length, 0);
});

test('concurrent workers reserve the worst case, so the cap holds in flight', async () => {
  const f = fakeFetch(happy({}, 0.04));
  const leads = [1, 2, 3, 4].map((row) => lead({ row, firstName: `P${row}` }));
  const r = await runPipeline(leads, { ...OPTIONS, maxCostUsd: 0.12, concurrency: 4 }, deps(f.fetch));
  assert.ok(f.calls.filter(isLooot).length <= 2);
  assert.ok(r.summary.spentUsd <= 0.12);
});

test('a lead whose find returns no email is skipped, not pushed', async () => {
  const f = fakeFetch((c) => (c.body?.endpointId ? { status: 201, body: run({}) } : { body: {} }));
  const r = await runPipeline([lead()], OPTIONS, deps(f.fetch));
  assert.equal(r.rows[0]?.reason, 'email_not_found');
  assert.equal(f.calls.filter((c) => c.body.endpointId === 'job:people.email.verify').length, 0);
});

test('missing normalized.fields counts as not found and says why', async () => {
  const f = fakeFetch(() => ({ status: 201, body: run(undefined) }));
  const r = await runPipeline([lead()], OPTIONS, deps(f.fetch));
  assert.equal(r.rows[0]?.reason, 'email_not_found_or_no_field_map');
});

test('401 from looot aborts the run with a clear message and processes nothing else', async () => {
  const f = fakeFetch(() => ({ status: 401, body: {} }));
  const leads = [lead({ row: 1 }), lead({ row: 2 })];
  const r = await runPipeline(leads, OPTIONS, deps(f.fetch));
  assert.match(r.fatal ?? '', /LOOOT_TOKEN/);
  assert.equal(r.rows[0]?.outcome, 'failed');
  assert.equal(r.rows[1]?.reason, 'stopped_after_looot_error');
  assert.equal(f.calls.filter(isInstantly).length, 0);
});

test('402 from looot is fatal and mentions the top up', async () => {
  const f = fakeFetch(() => ({ status: 402, body: { error: { message: 'Balance too low.' }, topUp: { dashboardUrl: 'https://looot.ai/top-up' } } }));
  const r = await runPipeline([lead()], OPTIONS, deps(f.fetch));
  assert.match(r.fatal ?? '', /Nothing was charged/);
  assert.match(r.fatal ?? '', /top-up/);
});

test('Instantly 429 retries with backoff, then gives up cleanly', async () => {
  const sleeps: number[] = [];
  const f = fakeFetch((c) => (c.url === INSTANTLY_BULK_URL ? { status: 429, body: { message: 'Rate limit exceeded' } } : happy({})(c)));
  const r = await runPipeline([lead()], OPTIONS, deps(f.fetch, { sleep: async (ms) => { sleeps.push(ms); } }));
  assert.equal(f.calls.filter(isInstantly).length, 5); // 1 try + 4 retries
  assert.deepEqual(sleeps, [1000, 2000, 4000, 8000]);
  assert.equal(r.rows[0]?.outcome, 'failed');
  assert.match(r.rows[0]?.reason ?? '', /rate limit \(429\)/);
  assert.equal(r.rows[0]?.pushed, false);
});

test('Instantly 429 honors Retry-After and then succeeds', async () => {
  const sleeps: number[] = [];
  let tries = 0;
  const f = fakeFetch((c) => {
    if (c.url !== INSTANTLY_BULK_URL) return happy({})(c);
    tries++;
    return tries === 1
      ? { status: 429, headers: { 'retry-after': '3' }, body: {} }
      : { body: { leads_uploaded: 1, created_leads: [{ email: 'ada@example.com' }] } };
  });
  const r = await runPipeline([lead()], OPTIONS, deps(f.fetch, { sleep: async (ms) => { sleeps.push(ms); } }));
  assert.deepEqual(sleeps, [3000]);
  assert.equal(r.rows[0]?.pushed, true);
});

test('Instantly 401 and 404 give readable reasons', async () => {
  for (const [status, text] of [[401, /INSTANTLY_API_KEY/], [404, /--campaign/]] as const) {
    const f = fakeFetch((c) => (c.url === INSTANTLY_BULK_URL ? { status, body: {} } : happy({})(c)));
    const r = await runPipeline([lead()], OPTIONS, deps(f.fetch));
    assert.match(r.rows[0]?.reason ?? '', text);
  }
});

test('a lead Instantly did not create (duplicate) is marked skipped, not pushed', async () => {
  const f = fakeFetch((c) => (c.url === INSTANTLY_BULK_URL ? { body: { leads_uploaded: 0, created_leads: [] } } : happy({})(c)));
  const r = await runPipeline([lead()], OPTIONS, deps(f.fetch));
  assert.equal(r.rows[0]?.pushed, false);
  assert.equal(r.rows[0]?.outcome, 'skipped');
});

test('batches of at most 1000 leads', async () => {
  const f = fakeFetch((c) => (c.url === INSTANTLY_BULK_URL ? { body: { leads_uploaded: c.body.leads.length, created_leads: c.body.leads.map((l: any) => ({ email: l.email })) } } : happy({})(c)));
  const leads = Array.from({ length: 1001 }, (_, i) => lead({ row: i + 1, firstName: '', email: `p${i}@example.com` }));
  const r = await runPipeline(leads, { ...OPTIONS, maxCostUsd: 100, concurrency: 5 }, deps(f.fetch));
  const sizes = f.calls.filter(isInstantly).map((c) => c.body.leads.length);
  assert.deepEqual(sizes, [1000, 1]);
  assert.equal(r.summary.pushed, 1001);
});

test('result CSV has one row per lead with the documented columns', async () => {
  const f = fakeFetch(happy({}));
  const r = await runPipeline([lead(), lead({ row: 2, firstName: '', domain: '' })], OPTIONS, deps(f.fetch));
  const lines = resultsToCsv(r.rows).trim().split('\n');
  assert.equal(lines.length, 3);
  assert.match(lines[0]!, /^row,first_name,last_name,name,domain,company,linkedin_url,email_input,email,found_by_looot,verify_status,deliverable,provider,cost_usd,pushed,reason$/);
  assert.match(lines[2]!, /missing_name/);
});
