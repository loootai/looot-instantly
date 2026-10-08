import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fetchPrices } from '../src/looot.js';
import { FALLBACK_PRICES, buildQuote, renderQuote, usd } from '../src/quote.js';
import { fakeFetch } from './helpers.js';

test('quote math: 100 leads, 20 with email, 5 invalid', () => {
  const q = buildQuote({ leads: 100, withEmail: 20, invalid: 5, prices: FALLBACK_PRICES, maxCostUsd: 2, maxCostPerLeadUsd: 0.05 });
  assert.equal(q.processable, 95);
  assert.equal(q.findLookups, 75);
  assert.equal(q.verifyLookups, 95);
  assert.ok(Math.abs(q.fromTotalUsd - (75 * 0.003598 + 95 * 0.00145)) < 1e-9);
});

test('usd keeps sub-cent digits and two decimals otherwise', () => {
  assert.equal(usd(0.003598), '$0.003598');
  assert.equal(usd(0.00145), '$0.00145');
  assert.equal(usd(1), '$1.00');
  assert.equal(usd(0.5), '$0.50');
});

test('renderQuote says which price source was used', () => {
  const q = buildQuote({ leads: 1, withEmail: 0, invalid: 0, prices: FALLBACK_PRICES, maxCostUsd: null, maxCostPerLeadUsd: 0.05 });
  assert.match(renderQuote(q), /fallback constants dated 2026-10-09/);
  assert.match(renderQuote(q), /not set/);
  assert.match(renderQuote({ ...q, prices: { ...FALLBACK_PRICES, source: 'live' } }), /live catalog/);
});

test('fetchPrices reads the live catalog', async () => {
  const f = fakeFetch(() => ({
    body: { categories: [{ platforms: [{ jobs: [
      { id: 'people.email.find', cheapestPerCall: 0.01 },
      { id: 'people.email.verify', cheapestPerCall: 0.002 },
    ] }] }] },
  }));
  const prices = await fetchPrices(f.fetch);
  assert.deepEqual(prices, { findUsd: 0.01, verifyUsd: 0.002, source: 'live' });
  assert.equal(f.calls[0]?.url, 'https://api.looot.ai/v1/catalog/overview?depth=jobs');
  assert.equal(f.calls[0]?.method, 'GET');
});

test('fetchPrices falls back on an error or a missing job', async () => {
  assert.equal((await fetchPrices(fakeFetch(() => ({ status: 500 })).fetch)).source, 'fallback');
  assert.equal((await fetchPrices(fakeFetch(() => ({ body: { categories: [] } })).fetch)).source, 'fallback');
  const broken = (async () => { throw new Error('offline'); }) as unknown as typeof fetch;
  assert.deepEqual(await fetchPrices(broken), FALLBACK_PRICES);
});
