// QA sign-off -> approved baseline. Orchestrator code, not an agent (docs/design.md §3, §4).
// Reads QA's decisions in baseline/review_sheet.csv ("QA decision" column) and copies the accepted
// requirement rows of baseline/baseline_draft.json, unchanged, to baseline/baseline.json.
//
// Usage:
//   node scripts/approve_baseline.cjs                       check the sheet and report; writes nothing
//   node scripts/approve_baseline.cjs --write --approver "Name"
//                                                           write baseline.json + approval.json
//   options: --allow-pending  write with undecided rows left out (status "partial")
//            --force          replace an existing baseline.json (old one kept as baseline.prev.json)
//            --sheet F --draft F --out-dir D               other paths (tests)
//            --self-test
//
// Decisions (case-insensitive): accept / accepted / approve / approved / yes / y / ok -> accepted;
// reject / rejected / no / n / remove -> rejected; empty -> pending; anything else (e.g. "change
// wording") -> needs_change, which counts as not decided: the Extractor's draft must be fixed and the
// sheet regenerated, because this script never edits requirement text.
// Refuses (exit 1) when: a draft requirement has no sheet row, a sheet row names an unknown ID, the
// sheet's source text no longer matches the draft (stale sheet), an ID appears twice, or rows are
// undecided (unless --allow-pending). Exit 0 = ok (or written), 1 = refused, 2 = bad input.
const fs = require('fs'), path = require('path'), crypto = require('crypto'), os = require('os');

const ROOT = path.resolve(__dirname, '..');
const ACCEPT = new Set(['accept', 'accepted', 'approve', 'approved', 'yes', 'y', 'ok']);
const REJECT = new Set(['reject', 'rejected', 'no', 'n', 'remove', 'removed']);
const norm = s => String(s == null ? '' : s).normalize('NFC').replace(/\s+/g, ' ').trim();
const sha = buf => crypto.createHash('sha256').update(buf).digest('hex');

// RFC 4180 CSV: quoted fields, "" escapes, newlines inside quotes, BOM, comma or semicolon (Excel locales).
function parseCsv(text) {
  text = text.replace(/^﻿/, '');
  const firstLine = text.slice(0, text.search(/\r?\n|$/));
  const delim = (firstLine.match(/;/g) || []).length > (firstLine.match(/,/g) || []).length ? ';' : ',';
  const rows = []; let row = [], field = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else q = false; }
      else field += c;
    } else if (c === '"' && field === '') q = true;
    else if (c === delim) { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  const header = (rows.shift() || []).map(h => h.trim());
  return rows.filter(r => r.some(x => x.trim() !== '')).map(r => Object.fromEntries(header.map((h, i) => [h, r[i] ?? ''])));
}

function decisionOf(raw) {
  const d = norm(raw).toLowerCase().replace(/[.!]$/, '');
  if (!d) return 'pending';
  if (ACCEPT.has(d)) return 'accepted';
  if (REJECT.has(d)) return 'rejected';
  return 'needs_change';
}

function approve({ sheetText, draft, allowPending = false }) {
  const errors = [], warnings = [];
  const rows = parseCsv(sheetText);
  const cols = rows.length ? Object.keys(rows[0]) : [];
  for (const c of ['row_type', 'id', 'source_text_or_quote', 'QA decision']) if (!cols.includes(c)) errors.push(`sheet has no "${c}" column`);
  if (errors.length) return { ok: false, errors, warnings };

  const byId = new Map(draft.map(r => [r.req_id, r]));
  const seen = new Map();
  const decided = { accepted: [], rejected: [], pending: [], needs_change: [] };
  const ambiguityDecisions = [];
  for (const [i, row] of rows.entries()) {
    const line = i + 2;                                  // header is line 1
    const id = norm(row.id);
    const type = norm(row.row_type);
    if (type === 'ambiguity') {
      const dec = decisionOf(row['QA decision']);
      if (dec !== 'pending') ambiguityDecisions.push({ amb_id: id, decision: dec, raw: norm(row['QA decision']), comment: norm(row['QA comment']) || null });
      continue;
    }
    if (type !== 'requirement') { warnings.push(`line ${line}: unknown row_type "${row.row_type}" ignored`); continue; }
    if (seen.has(id)) { errors.push(`line ${line}: ${id} appears twice (also line ${seen.get(id)})`); continue; }
    seen.set(id, line);
    const req = byId.get(id);
    if (!req) { errors.push(`line ${line}: ${id} is not in baseline_draft.json (sheet and draft out of step: regenerate the sheet)`); continue; }
    if (norm(row.source_text_or_quote) !== norm(req.source_text))
      errors.push(`line ${line}: ${id} source text differs from baseline_draft.json (stale or edited sheet: regenerate it; requirement text is changed in the draft, not in the sheet)`);
    const dec = decisionOf(row['QA decision']);
    decided[dec].push({ req_id: id, raw: norm(row['QA decision']) || null, comment: norm(row['QA comment']) || null });
  }
  const missing = draft.filter(r => !seen.has(r.req_id)).map(r => r.req_id);
  if (missing.length) errors.push(`${missing.length} draft requirement(s) have no sheet row: ${missing.join(', ')}`);

  const undecided = decided.pending.length + decided.needs_change.length;
  if (undecided && !allowPending)
    errors.push(`${undecided} requirement row(s) not decided (${decided.pending.length} empty, ${decided.needs_change.length} needing a change); decide them, or use --allow-pending to approve only the accepted rows`);
  if (!decided.accepted.length) errors.push('no requirement accepted');

  // links the Auditor relies on (warnings: QA's decision stands, but they should know)
  const acc = new Set(decided.accepted.map(x => x.req_id));
  const accClient = new Set([...acc].map(id => byId.get(id).client_id).filter(Boolean));   // derived_from may name a client ID
  for (const id of acc) {
    const r = byId.get(id);
    const parentOk = byId.has(r.derived_from) ? acc.has(r.derived_from) : accClient.has(r.derived_from);
    if (r.derivation === 'implied' && r.derived_from && !parentOk)
      warnings.push(`${id} is implied from ${r.derived_from}, which is not accepted: the Auditor can't use an implied requirement alone for "covered"`);
  }
  const byClient = new Map();
  for (const r of draft) if (r.client_id) byClient.set(r.client_id, [...(byClient.get(r.client_id) || []), r.req_id]);
  for (const [cid, ids] of byClient) {
    const a = ids.filter(x => acc.has(x));
    if (a.length && a.length < ids.length) warnings.push(`${cid}: only some split pieces accepted (${a.join(', ')} of ${ids.join(', ')})`);
  }

  const baseline = draft.filter(r => acc.has(r.req_id)).map(r => {
    const d = decided.accepted.find(x => x.req_id === r.req_id);
    return { ...JSON.parse(JSON.stringify(r)), status: 'approved', ...(d.comment ? { qa_comment: d.comment } : {}) };
  });
  return { ok: errors.length === 0, errors, warnings, decided, ambiguityDecisions, baseline, undecided };
}

function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) continue;
    const k = argv[i].slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) o[k] = argv[++i]; else o[k] = true;
  }
  return o;
}
const print = o => process.stdout.write(JSON.stringify(o, null, 2) + '\n');

function main(argv = process.argv.slice(2)) {
  const a = parseArgs(argv);
  if (a.selfTest) return selfTest();
  const dir = path.resolve(ROOT, a.outDir || 'baseline');
  const sheetPath = path.resolve(ROOT, a.sheet || path.join(dir, 'review_sheet.csv'));
  const draftPath = path.resolve(ROOT, a.draft || path.join(dir, 'baseline_draft.json'));
  let sheetBuf, draftBuf, draft;
  try { sheetBuf = fs.readFileSync(sheetPath); draftBuf = fs.readFileSync(draftPath); draft = JSON.parse(draftBuf.toString('utf8')); }
  catch (e) { print({ ok: false, error: e.message }); return 2; }
  if (!Array.isArray(draft)) { print({ ok: false, error: `${draftPath} is not a JSON array` }); return 2; }

  const res = approve({ sheetText: sheetBuf.toString('utf8'), draft, allowPending: !!a.allowPending });
  const d = res.decided || {};
  const summary = {
    ok: res.ok, written: false,
    counts: res.decided ? { draft: draft.length, accepted: d.accepted.length, rejected: d.rejected.length,
      pending: d.pending.length, needs_change: d.needs_change.length, ambiguity_decisions: res.ambiguityDecisions.length } : undefined,
    errors: res.errors, warnings: res.warnings,
    needs_change: d.needs_change, rejected: d.rejected,
  };
  if (!res.ok || !a.write) {
    if (res.ok) summary.next = 'checks passed; run again with --write --approver "<name>" to write baseline/baseline.json';
    print(summary); return res.ok ? 0 : 1;
  }
  if (!a.approver || a.approver === true) { print({ ...summary, ok: false, errors: ['--approver "<name>" is required with --write (recorded in approval.json)'] }); return 1; }

  const outPath = path.join(dir, 'baseline.json');
  if (fs.existsSync(outPath)) {
    if (!a.force) { print({ ...summary, ok: false, errors: [`${outPath} exists; use --force to replace it (the old one is kept as baseline.prev.json)`] }); return 1; }
    fs.copyFileSync(outPath, path.join(dir, 'baseline.prev.json'));
  }
  const approval = {
    status: res.undecided ? 'partial' : 'approved',
    approved_by: a.approver, approved_at: new Date().toISOString(),
    sheet: path.relative(ROOT, sheetPath).split(path.sep).join('/'), sheet_sha256: sha(sheetBuf),
    draft: path.relative(ROOT, draftPath).split(path.sep).join('/'), draft_sha256: sha(draftBuf),
    baseline_sha256: null, counts: summary.counts,
    accepted: d.accepted.map(x => x.req_id), rejected: d.rejected, pending: d.pending.map(x => x.req_id), needs_change: d.needs_change,
    ambiguity_decisions: res.ambiguityDecisions, warnings: res.warnings,
  };
  const out = JSON.stringify(res.baseline, null, 2) + '\n';
  approval.baseline_sha256 = sha(Buffer.from(out, 'utf8'));
  const tmp = outPath + '.tmp';
  fs.writeFileSync(tmp, out); fs.renameSync(tmp, outPath);
  fs.writeFileSync(path.join(dir, 'approval.json'), JSON.stringify(approval, null, 2) + '\n');
  print({ ...summary, written: true, baseline: path.relative(ROOT, outPath), approval: path.relative(ROOT, path.join(dir, 'approval.json')), status: approval.status });
  return 0;
}

// ------------------------------------------------------------------------------------ self-test
function selfTest() {
  const draft = [
    { req_id: 'US-07', client_id: 'US-07', derivation: 'explicit', source_text: 'Users can order up to 100 units per item.' },
    { req_id: 'US-07.1', client_id: 'US-07', derived_from: 'US-07', derivation: 'split', source_text: 'Quantity must be at least 1.' },
    { req_id: 'BL-abc', client_id: null, derived_from: 'US-07', derivation: 'implied', source_text: 'A, "quoted"\nline two' },
  ];
  const H = 'row_type,id,client_id,source_text_or_quote,QA decision,QA comment\n';
  const row = (id, st, dec, com = '') => `requirement,${id},,"${st.replace(/"/g, '""')}",${dec},${com}\n`;
  const all = (d1, d2, d3) => H + row('US-07', draft[0].source_text, d1) + row('US-07.1', draft[1].source_text, d2) + row('BL-abc', draft[2].source_text, d3);
  const cases = [];
  const t = (name, fn) => { try { cases.push([name, !!fn()]); } catch (e) { cases.push([name + ' (threw ' + e.message + ')', false]); } };

  t('all accepted -> ok, 3 rows, status approved', () => { const r = approve({ sheetText: all('accept', 'Yes', 'APPROVED'), draft }); return r.ok && r.baseline.length === 3 && r.baseline.every(x => x.status === 'approved'); });
  t('quoted comma, "" and newline parsed', () => approve({ sheetText: all('y', 'y', 'y'), draft }).ok);
  t('BOM + CRLF + semicolon delimiter', () => approve({ sheetText: '﻿' + all('ok', 'ok', 'ok').replace(/,/g, ';').replace(/\n/g, '\r\n').replace('A; ""quoted""', 'A, ""quoted""'), draft }).ok);
  t('empty decision -> refused', () => { const r = approve({ sheetText: all('accept', '', 'accept'), draft }); return !r.ok && r.decided.pending.length === 1; });
  t('--allow-pending -> ok without the pending row', () => { const r = approve({ sheetText: all('accept', '', 'accept'), draft, allowPending: true }); return r.ok && r.baseline.length === 2 && !r.baseline.some(x => x.req_id === 'US-07.1'); });
  t('free-text decision -> needs_change, refused', () => { const r = approve({ sheetText: all('accept', 'change wording', 'accept'), draft }); return !r.ok && r.decided.needs_change.length === 1; });
  t('rejected row left out', () => { const r = approve({ sheetText: all('accept', 'reject', 'accept'), draft }); return r.ok && r.baseline.length === 2; });
  t('stale source text -> refused', () => !approve({ sheetText: H + row('US-07', 'Users can order up to 50 units per item.', 'accept') + row('US-07.1', draft[1].source_text, 'accept') + row('BL-abc', draft[2].source_text, 'accept'), draft }).ok);
  t('whitespace-only difference allowed', () => approve({ sheetText: H + row('US-07', '  Users can order up to 100\nunits per item. ', 'accept') + row('US-07.1', draft[1].source_text, 'accept') + row('BL-abc', draft[2].source_text, 'accept'), draft }).ok);
  t('draft row missing from sheet -> refused', () => !approve({ sheetText: H + row('US-07', draft[0].source_text, 'accept'), draft }).ok);
  t('unknown ID -> refused', () => !approve({ sheetText: all('accept', 'accept', 'accept') + row('US-99', 'x', 'accept'), draft }).ok);
  t('duplicate ID -> refused', () => !approve({ sheetText: all('accept', 'accept', 'accept') + row('US-07', draft[0].source_text, 'accept'), draft }).ok);
  t('implied without its parent -> warning', () => { const r = approve({ sheetText: all('reject', 'accept', 'accept'), draft }); return r.ok && r.warnings.some(w => w.includes('BL-abc is implied')); });
  t('partly accepted split pieces -> warning', () => approve({ sheetText: all('accept', 'reject', 'reject'), draft }).warnings.some(w => w.startsWith('US-07:')));
  t('QA comment kept on the approved item', () => approve({ sheetText: all('accept', 'accept', 'accept').replace('accept,\nrequirement,US-07.1', 'accept,check unit\nrequirement,US-07.1'), draft }).baseline[0].qa_comment === 'check unit');
  t('draft text never changed', () => { const r = approve({ sheetText: all('y', 'y', 'y'), draft }); return r.baseline.every((x, i) => x.source_text === draft[i].source_text); });
  t('ambiguity decisions recorded, never block', () => { const r = approve({ sheetText: all('y', 'y', 'y') + 'ambiguity,AMB-1,,quote,,\nambiguity,AMB-2,,quote,ask client,\n', draft }); return r.ok && r.ambiguityDecisions.length === 1; });

  // --write path on a temp folder
  t('--write refuses without --approver, writes with it, refuses overwrite without --force', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'approve-'));
    fs.writeFileSync(path.join(dir, 'review_sheet.csv'), all('y', 'y', 'y'));
    fs.writeFileSync(path.join(dir, 'baseline_draft.json'), JSON.stringify(draft));
    const quiet = fn => { const w = process.stdout.write; process.stdout.write = () => true; try { return fn(); } finally { process.stdout.write = w; } };
    const r1 = quiet(() => main(['--out-dir', dir, '--write']));
    const r2 = quiet(() => main(['--out-dir', dir, '--write', '--approver', 'QA']));
    const ok2 = fs.existsSync(path.join(dir, 'baseline.json')) && JSON.parse(fs.readFileSync(path.join(dir, 'approval.json'))).approved_by === 'QA';
    const r3 = quiet(() => main(['--out-dir', dir, '--write', '--approver', 'QA']));
    const r4 = quiet(() => main(['--out-dir', dir, '--write', '--approver', 'QA', '--force']));
    const ok4 = fs.existsSync(path.join(dir, 'baseline.prev.json'));
    fs.rmSync(dir, { recursive: true, force: true });
    return r1 === 1 && r2 === 0 && ok2 && r3 === 1 && r4 === 0 && ok4;
  });

  for (const [n, ok] of cases) console.log(`${ok ? 'PASS' : 'FAIL'} ${n}`);
  const passed = cases.filter(c => c[1]).length;
  console.log(`${passed}/${cases.length} passed`);
  return passed === cases.length ? 0 : 1;
}

module.exports = { parseCsv, approve, decisionOf };
if (require.main === module) process.exitCode = main();
