export type Prices = {
  findUsd: number;
  verifyUsd: number;
  /** "live" when read from the public catalog, "fallback" when the dated constants were used. */
  source: 'live' | 'fallback';
};

export const FALLBACK_DATE = '2026-10-09';
/** Cheapest provider per call, read from the public catalog on 2026-10-09. They change. */
export const FALLBACK_PRICES: Prices = { findUsd: 0.003598, verifyUsd: 0.00145, source: 'fallback' };
export const CATALOG_URL = 'https://api.looot.ai/v1/catalog/overview?depth=jobs';

export type Quote = {
  leads: number;
  processable: number;
  skippedInvalid: number;
  findLookups: number;
  verifyLookups: number;
  prices: Prices;
  fromTotalUsd: number;
  maxCostUsd: number | null;
  maxCostPerLeadUsd: number;
};

/** Counts lookups and the "from" total: cheapest price per call times the number of calls. */
export const buildQuote = (input: {
  leads: number;
  withEmail: number;
  invalid: number;
  prices: Prices;
  maxCostUsd: number | null;
  maxCostPerLeadUsd: number;
}): Quote => {
  const processable = input.leads - input.invalid;
  const findLookups = processable - input.withEmail;
  const verifyLookups = processable;
  return {
    leads: input.leads,
    processable,
    skippedInvalid: input.invalid,
    findLookups,
    verifyLookups,
    prices: input.prices,
    fromTotalUsd: findLookups * input.prices.findUsd + verifyLookups * input.prices.verifyUsd,
    maxCostUsd: input.maxCostUsd,
    maxCostPerLeadUsd: input.maxCostPerLeadUsd,
  };
};

/** Formats dollars with enough digits for sub-cent prices. */
export const usd = (n: number): string => {
  let s = n.toFixed(6);
  while (s.endsWith('0') && s.split('.')[1]!.length > 2) s = s.slice(0, -1);
  return `$${s}`;
};

/** Renders the quote text printed before anything runs. */
export const renderQuote = (q: Quote): string =>
  [
    'Quote',
    `  leads in file:        ${q.leads} (${q.processable} usable, ${q.skippedInvalid} skipped for missing fields)`,
    `  find lookups:         ${q.findLookups} x ${usd(q.prices.findUsd)}`,
    `  verify lookups:       up to ${q.verifyLookups} x ${usd(q.prices.verifyUsd)}`,
    `  price source:         ${q.prices.source === 'live' ? `live catalog (${CATALOG_URL})` : `fallback constants dated ${FALLBACK_DATE} (catalog read failed)`}`,
    `  from total:           ${usd(q.fromTotalUsd)} (cheapest provider per call; the real charge is actualCost on each run)`,
    `  max cost per lead:    ${usd(q.maxCostPerLeadUsd)} (fallback cap for one run)`,
    `  max cost, whole run:  ${q.maxCostUsd === null ? 'not set (required with --apply)' : usd(q.maxCostUsd)}`,
  ].join('\n');
