export type Lead = {
  /** 1-based position in the input file, counting data rows only. */
  row: number;
  firstName: string;
  lastName: string;
  name: string;
  domain: string;
  company: string;
  linkedinUrl: string;
  email: string;
};

/** Parses CSV text into rows of cells. Handles quoted fields, doubled quotes, CRLF and a BOM. */
export const parseCsv = (input: string): string[][] => {
  const text = input.startsWith('﻿') ? input.slice(1) : input;
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
    i++;
  }
  if (inQuotes) throw new Error('CSV has an unclosed quote.');
  if (cell !== '' || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c.trim() !== ''));
};

const ALIASES: Record<keyof Omit<Lead, 'row'>, string[]> = {
  firstName: ['first_name', 'firstname', 'first'],
  lastName: ['last_name', 'lastname', 'last'],
  name: ['name', 'full_name', 'fullname'],
  domain: ['domain', 'website', 'company_domain'],
  company: ['company', 'company_name', 'organization'],
  linkedinUrl: ['linkedin_url', 'linkedin', 'linkedinurl'],
  email: ['email', 'work_email'],
};

const normalizeHeader = (h: string): string => h.trim().toLowerCase().replace(/[\s-]+/g, '_');

/** Strips protocol, www and path so "https://www.Example.com/a" becomes "example.com". */
export const cleanDomain = (value: string): string =>
  value
    .trim()
    .toLowerCase()
    .replace(/^[a-z]+:\/\//, '')
    .replace(/^www\./, '')
    .replace(/[/?#].*$/, '');

const toLead = (row: number, get: (field: keyof Omit<Lead, 'row'>) => string): Lead => ({
  row,
  firstName: get('firstName').trim(),
  lastName: get('lastName').trim(),
  name: get('name').trim(),
  domain: cleanDomain(get('domain')),
  company: get('company').trim(),
  linkedinUrl: get('linkedinUrl').trim(),
  email: get('email').trim().toLowerCase(),
});

/** Turns CSV text into leads. Missing optional columns become empty strings. */
export const parseLeadsCsv = (text: string): Lead[] => {
  const [header, ...body] = parseCsv(text);
  if (!header) return [];
  const index = new Map<string, number>();
  header.forEach((h, i) => {
    const key = normalizeHeader(h);
    if (!index.has(key)) index.set(key, i);
  });
  const column = (field: keyof Omit<Lead, 'row'>): number | undefined => {
    for (const alias of ALIASES[field]) {
      const found = index.get(alias);
      if (found !== undefined) return found;
    }
    return undefined;
  };
  const columns = Object.fromEntries(
    (Object.keys(ALIASES) as (keyof Omit<Lead, 'row'>)[]).map((f) => [f, column(f)]),
  ) as Record<keyof Omit<Lead, 'row'>, number | undefined>;
  return body.map((cells, i) =>
    toLead(i + 1, (field) => {
      const at = columns[field];
      return at === undefined ? '' : (cells[at] ?? '');
    }),
  );
};

/** Turns a JSON array of objects into leads, using the same column names as the CSV. */
export const parseLeadsJson = (text: string): Lead[] => {
  const data: unknown = JSON.parse(text);
  if (!Array.isArray(data)) throw new Error('JSON lead file must be an array of objects.');
  return data.map((item, i) => {
    const record = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
    const lower = new Map(Object.entries(record).map(([k, v]) => [normalizeHeader(k), v]));
    return toLead(i + 1, (field) => {
      for (const alias of ALIASES[field]) {
        const v = lower.get(alias);
        if (typeof v === 'string') return v;
      }
      return '';
    });
  });
};

/** Reads leads from file text; a leading "[" means JSON, anything else is CSV. */
export const parseLeads = (text: string): Lead[] =>
  text.trimStart().startsWith('[') ? parseLeadsJson(text) : parseLeadsCsv(text);

/** Returns why a lead cannot be processed, or null when it can. */
export const validateLead = (lead: Lead): string | null => {
  if (lead.email !== '') return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(lead.email) ? null : 'invalid_email_in_input';
  const hasWho = lead.name !== '' || lead.firstName !== '' || lead.linkedinUrl !== '';
  const hasWhere = lead.domain !== '' || lead.company !== '' || lead.linkedinUrl !== '';
  if (!hasWho) return 'missing_name';
  if (!hasWhere) return 'missing_domain_or_company';
  if (lead.name === '' && lead.firstName === '' && lead.lastName !== '' && lead.linkedinUrl === '') return 'missing_name';
  return null;
};

const FORMULA_START = /^[=+\-@\t\r]/;

/** Quotes one CSV cell and neutralizes spreadsheet formulas. */
export const csvCell = (value: string | number | boolean | null | undefined): string => {
  let s = value === null || value === undefined ? '' : String(value);
  if (typeof value === 'string' && FORMULA_START.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** Builds CSV text from a header and rows. */
export const toCsv = (header: string[], rows: (string | number | boolean | null | undefined)[][]): string =>
  [header, ...rows].map((r) => r.map(csvCell).join(',')).join('\n') + '\n';
