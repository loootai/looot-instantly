import { createHash } from 'node:crypto';
import { FALLBACK_PRICES, type Prices } from './quote.js';

export const LOOOT_BASE_URL = 'https://api.looot.ai';
export const JOB_FIND_WORK_EMAIL = 'job:people.email.find';
export const JOB_VERIFY_EMAIL = 'job:people.email.verify';
const WAIT_SECONDS = 25;
const TERMINAL = ['completed', 'failed', 'blocked', 'stopped'];

export type FetchLike = typeof fetch;
export type LoootInput = Record<string, string>;

export type LoootRun = {
  runId: string;
  status: string;
  actualCost?: number;
  servedProviderId?: string;
  result?: unknown;
  normalized?: { fields?: Record<string, unknown> };
  error?: { code?: string; message?: string };
};

/** An error from looot with a message written for the person running the CLI. */
export class LoootError extends Error {
  constructor(
    message: string,
    readonly code: string,
    /** True when every later call would fail the same way (bad token, empty balance). */
    readonly fatal = false,
  ) {
    super(message);
    this.name = 'LoootError';
  }
}

export type LoootDeps = {
  fetch: FetchLike;
  token: string;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  pollIntervalMs?: number;
  pollTimeoutMs?: number;
};

/** Drops empty values and trims the rest, so looot only reads the fields that were filled. */
export const cleanInput = (input: Record<string, string | null | undefined>): LoootInput =>
  Object.fromEntries(
    Object.entries(input)
      .map(([key, value]) => [key, typeof value === 'string' ? value.trim() : ''])
      .filter(([, value]) => value !== ''),
  );

/** Serializes a value with sorted keys, so the same input always gives the same string. */
export const toStableJson = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(toStableJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${toStableJson(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value ?? null);
};

/**
 * Builds the idempotency key from the job, the input and the UTC date. The same lookup twice on
 * one day replays the first looot run and pays once; the next day it runs fresh.
 */
export const buildIdempotencyKey = (endpointId: string, input: LoootInput, now: Date): string => {
  const day = now.toISOString().slice(0, 10);
  const digest = createHash('sha256').update(`${endpointId}|${toStableJson(input)}|${day}`).digest('hex');
  return `instantly-${digest.slice(0, 40)}`;
};

const authHeaders = (token: string): Record<string, string> => ({
  Authorization: `Bearer ${token}`,
  'Content-Type': 'application/json',
  Accept: 'application/json',
});

type ErrorBody = LoootRun & { topUp?: { dashboardUrl?: string } };

const throwForStatus = (status: number, body: ErrorBody): never => {
  const message = body.error?.message ?? `looot answered HTTP ${status}`;
  if (status === 401) {
    throw new LoootError('The looot token is not valid. Check LOOOT_TOKEN.', 'unauthorized', true);
  }
  if (status === 402) {
    throw new LoootError(
      `${message} Nothing was charged. Top up at ${body.topUp?.dashboardUrl ?? 'https://looot.ai'}`,
      'insufficient_balance',
      true,
    );
  }
  throw new LoootError(message, body.error?.code ?? 'looot_error');
};

/**
 * Runs one looot job with fallback across providers, polls while it is still queued or running,
 * and returns the finished run. Throws LoootError on HTTP errors and on failed, blocked or
 * stopped runs.
 */
export const runLoootJob = async (
  deps: LoootDeps,
  endpointId: string,
  input: LoootInput,
  maxCostUsd: number,
): Promise<LoootRun> => {
  const response = await deps.fetch(`${LOOOT_BASE_URL}/v1/runs`, {
    method: 'POST',
    headers: authHeaders(deps.token),
    body: JSON.stringify({
      endpointId,
      input,
      idempotencyKey: buildIdempotencyKey(endpointId, input, deps.now()),
      wait: WAIT_SECONDS,
      fallback: { enabled: true, maxCostUsd },
    }),
  });
  let body = (await response.json().catch(() => ({}))) as ErrorBody;
  if (!response.ok) throwForStatus(response.status, body);

  const interval = deps.pollIntervalMs ?? 2000;
  const timeout = deps.pollTimeoutMs ?? 120_000;
  let waited = 0;
  while (!TERMINAL.includes(body.status)) {
    if (waited >= timeout) break;
    await deps.sleep(interval);
    waited += interval;
    const poll = await deps.fetch(`${LOOOT_BASE_URL}/v1/runs/${encodeURIComponent(body.runId)}`, {
      method: 'GET',
      headers: authHeaders(deps.token),
    });
    const next = (await poll.json().catch(() => ({}))) as ErrorBody;
    if (!poll.ok) throwForStatus(poll.status, next);
    body = { ...body, ...next };
  }
  if (!TERMINAL.includes(body.status)) {
    throw new LoootError(`looot run ${body.runId} was still ${body.status} after polling. It may finish later.`, 'run_timeout');
  }
  if (body.status !== 'completed') {
    throw new LoootError(
      `looot run ${body.runId} ended ${body.status}: ${body.error?.message ?? 'no message'}`,
      body.error?.code ?? `run_${body.status}`,
    );
  }
  return body;
};

/** Reads one normalized field, or undefined when the provider that answered has no field map. */
export const readRawField = (run: LoootRun, name: string): unknown => {
  const value = run.normalized?.fields?.[name];
  return value === null || value === '' ? undefined : value;
};

/** Reads one normalized field as a string, or null when missing. */
export const readField = (run: LoootRun, name: string): string | null => {
  const value = readRawField(run, name);
  return value === undefined ? null : String(value);
};

type Overview = { categories?: { platforms?: { jobs?: { id?: string; cheapestPerCall?: number | null }[] }[] }[] };

/** Reads find and verify prices from the public catalog; falls back to the dated constants. */
export const fetchPrices = async (fetchImpl: FetchLike): Promise<Prices> => {
  try {
    const response = await fetchImpl(`${LOOOT_BASE_URL}/v1/catalog/overview?depth=jobs`, {
      headers: { Accept: 'application/json' },
    });
    if (!response.ok) return FALLBACK_PRICES;
    const data = (await response.json()) as Overview;
    const price = (id: string): number | null => {
      for (const category of data.categories ?? []) {
        for (const platform of category.platforms ?? []) {
          for (const job of platform.jobs ?? []) {
            if (job.id === id && typeof job.cheapestPerCall === 'number' && job.cheapestPerCall > 0) {
              return job.cheapestPerCall;
            }
          }
        }
      }
      return null;
    };
    const findUsd = price('people.email.find');
    const verifyUsd = price('people.email.verify');
    if (findUsd === null || verifyUsd === null) return FALLBACK_PRICES;
    return { findUsd, verifyUsd, source: 'live' };
  } catch {
    return FALLBACK_PRICES;
  }
};
