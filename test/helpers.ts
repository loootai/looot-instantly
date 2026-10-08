import type { Lead } from '../src/csv.js';
import type { PipelineDeps } from '../src/pipeline.js';

export type Call = { url: string; method: string; headers: Record<string, string>; body: any };

type Reply = { status?: number; body?: unknown; headers?: Record<string, string> };

/** A fetch stand-in that records every call and answers through a handler. */
export const fakeFetch = (handler: (call: Call) => Reply | Promise<Reply>) => {
  const calls: Call[] = [];
  const impl = (async (input: unknown, init?: RequestInit) => {
    const call: Call = {
      url: String(input),
      method: init?.method ?? 'GET',
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    const reply = await handler(call);
    return new Response(JSON.stringify(reply.body ?? {}), {
      status: reply.status ?? 200,
      headers: reply.headers,
    });
  }) as typeof fetch;
  return { fetch: impl, calls };
};

export const lead = (over: Partial<Lead> = {}): Lead => ({
  row: 1,
  firstName: 'Ada',
  lastName: 'Example',
  name: '',
  domain: 'example.com',
  company: '',
  linkedinUrl: '',
  email: '',
  ...over,
});

export const run = (fields: Record<string, unknown> | undefined, extra: Record<string, unknown> = {}) => ({
  runId: 'run_1',
  status: 'completed',
  actualCost: 0.004,
  servedProviderId: 'prov',
  normalized: fields ? { fields } : undefined,
  ...extra,
});

export const deps = (f: typeof fetch, over: Partial<PipelineDeps> = {}): PipelineDeps => ({
  fetch: f,
  loootToken: 'test-looot-token',
  instantlyKey: 'test-instantly-key',
  now: () => new Date('2026-10-09T10:00:00Z'),
  sleep: async () => {},
  log: { info: () => {}, warn: () => {} },
  ...over,
});

export const OPTIONS = {
  campaignId: '01a11d7d-5522-7b39-abf6-e8910baf5ea7',
  maxCostUsd: 1,
  maxCostPerLeadUsd: 0.05,
  concurrency: 1,
  allowUnknown: false,
  skipExisting: true,
};

export const isLooot = (c: Call) => c.url.startsWith('https://api.looot.ai/v1/runs');
export const isInstantly = (c: Call) => c.url.startsWith('https://api.instantly.ai');
