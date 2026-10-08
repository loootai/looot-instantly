import type { FetchLike } from './looot.js';

// Instantly API v2, docs read 2026-10-09:
// https://developer.instantly.ai/api-reference/lead/add-leads-in-bulk-to-a-campaign-or-list
export const INSTANTLY_BULK_URL = 'https://api.instantly.ai/api/v2/leads/add';
/** Documented maximum leads per bulk request. */
export const INSTANTLY_MAX_BATCH = 1000;

export type InstantlyLead = {
  email: string;
  first_name?: string;
  last_name?: string;
  company_name?: string;
  website?: string;
};

export type PushOutcome = {
  /** Lowercased emails Instantly reports as created. */
  created: Set<string>;
  /** Emails Instantly did not create (duplicates, blocklist, invalid) when the batch succeeded. */
  notCreated: Set<string>;
  /** Emails in batches that failed, with a message. */
  failed: Map<string, string>;
  leadsUploaded: number;
};

export type InstantlyDeps = {
  fetch: FetchLike;
  apiKey: string;
  sleep: (ms: number) => Promise<void>;
  maxRetries?: number;
};

export type PushOptions = { campaignId: string; skipExisting: boolean };

const message = (status: number, body: { message?: string }): string => {
  if (status === 401) return 'Instantly rejected the API key (401). Check INSTANTLY_API_KEY.';
  if (status === 402) return 'Instantly says the workspace has no active paid plan (402).';
  if (status === 403) return 'Instantly refused the request (403). The key needs the leads:create scope.';
  if (status === 404) return 'Instantly did not find the campaign (404). Check --campaign.';
  if (status === 429) return 'Instantly rate limit (429) still active after retries.';
  return `Instantly answered HTTP ${status}${body.message ? `: ${body.message}` : ''}`;
};

const retryDelayMs = (header: string | null, attempt: number): number => {
  const seconds = header === null ? NaN : Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 60_000);
  return Math.min(1000 * 2 ** attempt, 30_000);
};

/** Pushes leads to an Instantly campaign in batches of at most 1000, retrying 429 with backoff. */
export const pushLeads = async (
  deps: InstantlyDeps,
  leads: InstantlyLead[],
  options: PushOptions,
): Promise<PushOutcome> => {
  const outcome: PushOutcome = { created: new Set(), notCreated: new Set(), failed: new Map(), leadsUploaded: 0 };
  const maxRetries = deps.maxRetries ?? 4;
  for (let start = 0; start < leads.length; start += INSTANTLY_MAX_BATCH) {
    const batch = leads.slice(start, start + INSTANTLY_MAX_BATCH);
    const body = JSON.stringify({
      campaign_id: options.campaignId,
      leads: batch,
      skip_if_in_workspace: options.skipExisting,
    });
    let failure: string | null = null;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const response = await deps.fetch(INSTANTLY_BULK_URL, {
        method: 'POST',
        headers: { Authorization: `Bearer ${deps.apiKey}`, 'Content-Type': 'application/json' },
        body,
      });
      const data = (await response.json().catch(() => ({}))) as {
        message?: string;
        leads_uploaded?: number;
        created_leads?: { email?: string }[];
      };
      if (response.status === 429 && attempt < maxRetries) {
        await deps.sleep(retryDelayMs(response.headers.get('retry-after'), attempt));
        continue;
      }
      if (!response.ok) {
        failure = message(response.status, data);
        break;
      }
      outcome.leadsUploaded += data.leads_uploaded ?? 0;
      const created = new Set((data.created_leads ?? []).map((l) => (l.email ?? '').toLowerCase()));
      for (const lead of batch) {
        const key = lead.email.toLowerCase();
        (created.has(key) ? outcome.created : outcome.notCreated).add(key);
      }
      break;
    }
    if (failure !== null) for (const lead of batch) outcome.failed.set(lead.email.toLowerCase(), failure);
  }
  return outcome;
};
