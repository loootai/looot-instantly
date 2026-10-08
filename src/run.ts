import { readFile, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { parseLeads, validateLead } from './csv.js';
import { fetchPrices, type FetchLike } from './looot.js';
import { describePlan, renderSummary, resultsToCsv, runPipeline, type Logger } from './pipeline.js';
import { buildQuote, renderQuote } from './quote.js';

const HELP = `looot-instantly: find and verify work emails with looot, push the deliverable ones to Instantly.

Usage: looot-instantly <leads.csv|leads.json> [flags]

  --apply                    Spend looot credit and push leads. Without it, only a quote and a plan print.
  --campaign <id>            Instantly campaign id (required with --apply)
  --max-cost <usd>           Cap for the whole run (required with --apply)
  --max-cost-per-lead <usd>  Fallback cap for one looot run (default 0.05)
  --concurrency <n>          Leads processed at once (default 3)
  --out <file>               Result CSV (default looot-instantly-results.csv)
  --allow-unknown            Also push leads whose deliverability came back unknown
  --no-skip-existing         Do not skip leads already in the Instantly workspace
  --help                     Show this text

Environment: LOOOT_TOKEN and INSTANTLY_API_KEY (both needed with --apply).
Exit codes: 0 ok, 1 some leads failed, 2 bad usage, 3 looot refused the token or balance.
`;

class UsageError extends Error {}

const positiveNumber = (value: string | undefined, flag: string): number | null => {
  if (value === undefined) return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new UsageError(`${flag} must be a positive number.`);
  return n;
};

export type MainDeps = {
  fetch: FetchLike;
  env: NodeJS.ProcessEnv;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  out: (line: string) => void;
  err: (line: string) => void;
};

const realDeps = (): MainDeps => ({
  fetch,
  env: process.env,
  now: () => new Date(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  out: (line) => console.log(line),
  err: (line) => console.error(line),
});

/** Runs the CLI and returns the exit code. */
export const main = async (argv: string[], deps: MainDeps = realDeps()): Promise<number> => {
  try {
    const { values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        apply: { type: 'boolean', default: false },
        campaign: { type: 'string' },
        'max-cost': { type: 'string' },
        'max-cost-per-lead': { type: 'string' },
        concurrency: { type: 'string' },
        out: { type: 'string', default: 'looot-instantly-results.csv' },
        'allow-unknown': { type: 'boolean', default: false },
        'no-skip-existing': { type: 'boolean', default: false },
        help: { type: 'boolean', default: false },
      },
    });
    if (values.help) {
      deps.out(HELP);
      return 0;
    }
    const file = positionals[0];
    if (!file) throw new UsageError('Give a lead file: looot-instantly leads.csv (see --help).');
    const maxCost = positiveNumber(values['max-cost'], '--max-cost');
    const perLead = positiveNumber(values['max-cost-per-lead'], '--max-cost-per-lead') ?? 0.05;
    const concurrency = Math.floor(positiveNumber(values.concurrency, '--concurrency') ?? 3);

    const leads = parseLeads(await readFile(file, 'utf8'));
    if (leads.length === 0) throw new UsageError('The lead file has no rows.');
    const invalid = leads.filter((l) => validateLead(l) !== null).length;
    const prices = await fetchPrices(deps.fetch);
    const quote = buildQuote({
      leads: leads.length,
      withEmail: leads.filter((l) => validateLead(l) === null && l.email !== '').length,
      invalid,
      prices,
      maxCostUsd: maxCost,
      maxCostPerLeadUsd: perLead,
    });
    deps.out(renderQuote(quote));

    if (!values.apply) {
      deps.out(`\nDry run. Plan:\n${describePlan(leads)}`);
      deps.out('\nNo looot run was started and nothing was sent to Instantly. Add --apply to run it.');
      return 0;
    }

    const loootToken = (deps.env.LOOOT_TOKEN ?? '').trim();
    const instantlyKey = (deps.env.INSTANTLY_API_KEY ?? '').trim();
    if (!loootToken) throw new UsageError('Set LOOOT_TOKEN in the environment.');
    if (!instantlyKey) throw new UsageError('Set INSTANTLY_API_KEY in the environment.');
    if (!values.campaign) throw new UsageError('--campaign <id> is required with --apply.');
    if (maxCost === null) throw new UsageError('--max-cost <usd> is required with --apply.');

    deps.out('\nRunning (--apply).');
    const logger: Logger = { info: deps.out, warn: deps.err };
    const result = await runPipeline(
      leads,
      {
        campaignId: values.campaign,
        maxCostUsd: maxCost,
        maxCostPerLeadUsd: perLead,
        concurrency,
        allowUnknown: values['allow-unknown'],
        skipExisting: !values['no-skip-existing'],
      },
      {
        fetch: deps.fetch,
        loootToken,
        instantlyKey,
        now: deps.now,
        sleep: deps.sleep,
        log: logger,
      },
    );
    await writeFile(values.out, resultsToCsv(result.rows), 'utf8');
    deps.out(renderSummary(result.summary));
    deps.out(`Results written to ${values.out}`);
    if (result.fatal !== null) return 3;
    return result.summary.failed > 0 ? 1 : 0;
  } catch (error) {
    deps.err(error instanceof Error ? error.message : String(error));
    const code = (error as { code?: string }).code ?? '';
    return error instanceof UsageError || code.startsWith('ERR_PARSE_ARGS') ? 2 : 1;
  }
};
