import assert from 'node:assert/strict';
import { test } from 'node:test';
import { csvCell, parseCsv, parseLeads, parseLeadsCsv, toCsv, validateLead } from '../src/csv.js';

test('parseCsv handles quotes, commas, doubled quotes, CRLF and a BOM', () => {
  const rows = parseCsv('﻿a,b\r\n"x, y","say ""hi"""\r\n\r\nlast,row');
  assert.deepEqual(rows, [['a', 'b'], ['x, y', 'say "hi"'], ['last', 'row']]);
});

test('parseCsv keeps a newline inside a quoted field', () => {
  assert.deepEqual(parseCsv('a\n"line1\nline2"\n'), [['a'], ['line1\nline2']]);
});

test('parseCsv rejects an unclosed quote', () => {
  assert.throws(() => parseCsv('a,"oops'), /unclosed quote/);
});

test('parseLeadsCsv maps columns and tolerates missing ones', () => {
  const leads = parseLeadsCsv('First Name,Last_Name,Website\nAda,Lovelace,https://www.Example.com/about\n');
  assert.equal(leads.length, 1);
  assert.equal(leads[0]?.firstName, 'Ada');
  assert.equal(leads[0]?.lastName, 'Lovelace');
  assert.equal(leads[0]?.domain, 'example.com');
  assert.equal(leads[0]?.email, '');
  assert.equal(leads[0]?.linkedinUrl, '');
});

test('parseLeadsCsv reads name, company, linkedin_url and email', () => {
  const [l] = parseLeadsCsv('name,company,linkedin_url,email\nCarla Sample,"Acme, Inc",https://linkedin.com/in/c, c@example.com \n');
  assert.equal(l?.name, 'Carla Sample');
  assert.equal(l?.company, 'Acme, Inc');
  assert.equal(l?.email, 'c@example.com');
});

test('parseLeads accepts a JSON array', () => {
  const leads = parseLeads('[{"first_name":"Ben","last_name":"T","domain":"example.org"}]');
  assert.equal(leads[0]?.firstName, 'Ben');
  assert.equal(leads[0]?.domain, 'example.org');
});

test('validateLead explains what is missing', () => {
  const base = { row: 1, firstName: '', lastName: '', name: '', domain: '', company: '', linkedinUrl: '', email: '' };
  assert.equal(validateLead({ ...base, email: 'a@example.com' }), null);
  assert.equal(validateLead({ ...base, email: 'nope' }), 'invalid_email_in_input');
  assert.equal(validateLead({ ...base, domain: 'example.com' }), 'missing_name');
  assert.equal(validateLead({ ...base, firstName: 'Ada' }), 'missing_domain_or_company');
  assert.equal(validateLead({ ...base, firstName: 'Ada', domain: 'example.com' }), null);
  assert.equal(validateLead({ ...base, linkedinUrl: 'https://linkedin.com/in/x' }), null);
});

test('csvCell quotes and neutralizes spreadsheet formulas', () => {
  assert.equal(csvCell('a,b'), '"a,b"');
  assert.equal(csvCell('say "x"'), '"say ""x"""');
  assert.equal(csvCell('=SUM(A1)'), "'=SUM(A1)");
  assert.equal(csvCell(3), '3');
  assert.equal(toCsv(['h'], [['v']]), 'h\nv\n');
});
