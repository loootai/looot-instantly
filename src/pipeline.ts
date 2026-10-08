import { toCsv, validateLead, type Lead } from './csv.js';
import { pushLeads, type InstantlyLead } from './instantly.js';
import {
  JOB_FIND_WORK_EMAIL,
  JOB_VERIFY_EMAIL,
  LoootError,
  cleanInput,
  readField,
  readRawField,
  runLoootJob,
  type FetchLike,
  type LoootDeps,
  type LoootRun,
} from './looot.js';

export type Logger = { info: (message: string) => void; warn: (message: string) => void };

export type PipelineOptions = {
  campaignId: string;
  maxCostUsd: number;
  maxCostPerLeadUsd: number;
  concurrency: number;
  allowUnknown: boolean;
  skipExisting: boolean;
};

export type PipelineDeps = {
  fetch: FetchLike;
  loootToken: string;
  instantlyKey: string;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  log: Logger;
  pollIntervalMs?: number;
};

export type Outcome = 'pushed' | 'skipped' | 'failed' | 'not_processed';

export type ResultRow = {
  lead: Lead;
  email: string;
  foundByLooot: boolean;
  verifyStatus: string;
  deliverable: 'true' | 'false' | 'unknown' | '';
  provider: string;
  costUsd: number;
  pushed: boolean;
  outcome: Outcome;
  reason: string;
};

export type Summary = {
  found: number;
  verified: number;
  pushed: number;
  skipped: number;
  failed: number;
  notProcessed: number;
  spentUsd: number;
};

export type PipelineResult = { rows: ResultRow[]; summary: Summary; fatal: string | null };

const newRow = (lead: Lead): ResultRow => ({
  lead,
  email: lead.email,
  foundByLooot: false,
  verifyStatus: '',
  deliverable: '',
  provider: '',
  costUsd: 0,
  pushed: false,
  outcome: 'skipped',
  reason: '',
});

/**
 * Finds and verifies emails through looot, keeps the deliverable ones and pushes them to an
 * Instantly campaign. Every call goes through the injected fetch, clock and sleep.
 */
export const runPipeline = async (
  leads: Lead[],
  options: PipelineOptions,
  deps: PipelineDeps,
): Promise<PipelineResult> => {
  const rows = leads.map(newRow);
  const budget = { spent: 0, reserved: 0, capped: false };
  let fatal: string | null = null;
  const looot: LoootDeps = {
    fetch: deps.fetch,
    token: deps.loootToken,
    now: deps.now,
    sleep: deps.sleep,
    pollIntervalMs: deps.pollIntervalMs,
  };
  const worst = options.maxCostPerLeadUsd;

  /** Runs one lookup inside the cost cap. Returns null when the cap forbids it. */
  const lookup = async (row: ResultRow, job: string, input: Record<string, string>): Promise<LoootRun | null> => {
    if (budget.spent + budget.reserved + worst > options.maxCostUsd) {
      budget.capped = true;
      return null;
    }
    budget.reserved += worst;
    try {
      const run = await runLoootJob(looot, job, input, worst);
      budget.spent += run.actualCost ?? 0;
      row.costUsd += run.actualCost ?? 0;
      row.provider = [row.provider, run.servedProviderId].filter(Boolean).join(' / ');
      return run;
    } finally {
      budget.reserved -= worst;
    }
  };

  const processLead = async (row: ResultRow): Promise<void> => {
    const lead = row.lead;
    const invalid = validateLead(lead);
    if (invalid) {
      row.reason = invalid;
      return;
    }
    if (fatal !== null || budget.capped) {
      row.outcome = 'not_processed';
      row.reason = fatal !== null ? 'stopped_after_looot_error' : 'cost_cap_reached';
      return;
    }
    try {
      if (row.email === '') {
        const found = await lookup(
          row,
          JOB_FIND_WORK_EMAIL,
          cleanInput({
            first_name: lead.firstName,
            last_name: lead.lastName,
            name: lead.name,
            domain: lead.domain,
            company: lead.company,
            linkedin_url: lead.linkedinUrl,
          }),
        );
        if (found === null) {
          row.outcome = 'not_processed';
          row.reason = 'cost_cap_reached';
          return;
        }
        const email = readField(found, 'email');
        if (email === null) {
          row.reason = found.normalized?.fields ? 'email_not_found' : 'email_not_found_or_no_field_map';
          return;
        }
        row.email = email.toLowerCase();
        row.foundByLooot = true;
      }
      const verified = await lookup(row, JOB_VERIFY_EMAIL, { email: row.email });
      if (verified === null) {
        row.outcome = 'not_processed';
        row.reason = 'cost_cap_reached_before_verify';
        return;
      }
      row.verifyStatus = readField(verified, 'status') ?? '';
      const deliverable = readRawField(verified, 'deliverable');
      row.deliverable = deliverable === true ? 'true' : deliverable === false ? 'false' : 'unknown';
      if (row.deliverable === 'false') {
        row.reason = 'undeliverable';
      } else if (row.deliverable === 'unknown' && !options.allowUnknown) {
        row.reason = 'deliverability_unknown';
      } else {
        row.outcome = 'pushed'; // provisional: confirmed after the Instantly push
      }
    } catch (error) {
      row.outcome = 'failed';
      row.reason = error instanceof Error ? error.message : String(error);
      if (error instanceof LoootError && error.fatal) {
        fatal = error.message;
        deps.log.warn(error.message);
      }
    }
  };

  let next = 0;
  const workers = Array.from({ length: Math.max(1, options.concurrency) }, async () => {
    while (next < rows.length) {
      const row = rows[next++];
      if (row) await processLead(row);
    }
  });
  await Promise.all(workers);

  const keep = rows.filter((r) => r.outcome === 'pushed');
  if (keep.length > 0) {
    const toPush: InstantlyLead[] = keep.map((r) => ({
      email: r.email,
      ...(r.lead.firstName || r.lead.name ? { first_name: r.lead.firstName || r.lead.name.split(' ')[0] } : {}),
      ...(r.lead.lastName ? { last_name: r.lead.lastName } : {}),
      ...(r.lead.company ? { company_name: r.lead.company } : {}),
      ...(r.lead.domain ? { website: r.lead.domain } : {}),
    }));
    const outcome = await pushLeads(
      { fetch: deps.fetch, apiKey: deps.instantlyKey, sleep: deps.sleep },
      toPush,
      { campaignId: options.campaignId, skipExisting: options.skipExisting },
    );
    for (const row of keep) {
      const failure = outcome.failed.get(row.email);
      if (failure !== undefined) {
        row.outcome = 'failed';
        row.reason = failure;
      } else if (outcome.created.has(row.email)) {
        row.pushed = true;
        row.reason = 'pushed';
      } else {
        row.outcome = 'skipped';
        row.reason = 'not_added_by_instantly (duplicate, blocklist or invalid)';
      }
    }
  }
  return { rows, summary: summarize(rows, budget.spent), fatal };
};

const summarize = (rows: ResultRow[], spentUsd: number): Summary => ({
  found: rows.filter((r) => r.foundByLooot).length,
  verified: rows.filter((r) => r.deliverable !== '').length,
  pushed: rows.filter((r) => r.pushed).length,
  skipped: rows.filter((r) => r.outcome === 'skipped').length,
  failed: rows.filter((r) => r.outcome === 'failed').length,
  notProcessed: rows.filter((r) => r.outcome === 'not_processed').length,
  spentUsd,
});

/** Renders the one-line summary printed at the end of a run. */
export const renderSummary = (s: Summary): string =>
  `found ${s.found}, verified ${s.verified}, pushed ${s.pushed}, skipped ${s.skipped}, failed ${s.failed}, not processed ${s.notProcessed}, spent $${s.spentUsd.toFixed(6)}`;

export const RESULT_HEADER = [
  'row', 'first_name', 'last_name', 'name', 'domain', 'company', 'linkedin_url', 'email_input',
  'email', 'found_by_looot', 'verify_status', 'deliverable', 'provider', 'cost_usd', 'pushed', 'reason',
];

/** Builds the result CSV text: one row per lead. */
export const resultsToCsv = (rows: ResultRow[]): string =>
  toCsv(
    RESULT_HEADER,
    rows.map((r) => [
      r.lead.row, r.lead.firstName, r.lead.lastName, r.lead.name, r.lead.domain, r.lead.company,
      r.lead.linkedinUrl, r.lead.email, r.email, r.foundByLooot ? 'yes' : 'no', r.verifyStatus,
      r.deliverable, r.provider, r.costUsd.toFixed(6), r.pushed ? 'yes' : 'no', r.reason,
    ]),
  );

/** Describes what an --apply run would do, one line per lead, for the dry run. */
export const describePlan = (leads: Lead[]): string =>
  leads
    .map((lead) => {
      const who = lead.email || lead.name || [lead.firstName, lead.lastName].filter(Boolean).join(' ') || lead.linkedinUrl;
      const invalid = validateLead(lead);
      if (invalid) return `  row ${lead.row}  ${who || '(empty)'}: skip (${invalid})`;
      return lead.email
        ? `  row ${lead.row}  ${who}: verify, push if deliverable`
        : `  row ${lead.row}  ${who}: find, verify, push if deliverable`;
    })
    .join('\n');
