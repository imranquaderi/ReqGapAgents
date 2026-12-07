#!/usr/bin/env node
// Verbatim quote check for the Auditor (design.md §8 step 4).
// Node fallback for scripts/check_quote.py (same options, rules and JSON output) until Python is
// installed. Keep the two in step: a rule change goes into both, and both self-tests must pass.
//
// Rules:
// - A quote may hold several segments (newline, " ... ", " … " or " | " between them). EVERY segment
//   must appear in the source_text of one of the given requirements.
// - Exact match after Unicode NFC and whitespace collapsing. Curly vs straight quotes or different
//   dashes fail, with a hint. A segment found only in the normalized `statement` fails.
// - Warnings (don't fail): not a whole sentence; fewer than 4 words. Closest source sentence suggested.
//
// Usage:
//   node scripts/check_quote.cjs --req US-07 --quote "Users can order up to 100 units per item."
//   node scripts/check_quote.cjs --req US-07,US-07.1 --quote-file q.txt
//   node scripts/check_quote.cjs --labels output/gap_labels.json [--update]
//   node scripts/check_quote.cjs --self-test
// Exit code: single mode 0 = verified, 1 = not verified; 2 = bad input.
'use strict';
const fs = require('fs'), path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SPLIT = /\s*(?:\n+|\s\.\.\.\s|\s…\s|\s\|\s)\s*/;
const SENT_END = /[.!?:;)\]"'”’]$/;
const LOOKALIKE = { '“': '"', '”': '"', '„': '"', '‘': "'", '’': "'", '‚': "'", '–': '-', '—': '-', '‑': '-', '−': '-', ' ': ' ', '…': '...' };

const norm = s => String(s == null ? '' : s).normalize('NFC').replace(/\s+/g, ' ').trim();
const loose = s => norm(norm(s).replace(/[“”„‘’‚–—‑− …]/g, c => LOOKALIKE[c])).toLowerCase();
const sentences = text => norm(text).split(/(?<=[.!?])\s+(?=[A-Z0-9"“(])/).filter(Boolean);
const segmentsOf = quote => String(quote == null ? '' : quote).trim().split(SPLIT).map(norm).filter(Boolean);

// difflib.SequenceMatcher(None, a, b).ratio() equivalent (Ratcliff/Obershelp, no junk heuristic).
function ratio(a, b) {
  if (!a.length && !b.length) return 1;
  const matches = (a0, a1, b0, b1) => {
    let best = 0, bi = a0, bj = b0;
    let prev = new Array(b1 - b0 + 1).fill(0);
    for (let i = a0; i < a1; i++) {
      const cur = new Array(b1 - b0 + 1).fill(0);
      for (let j = b0; j < b1; j++) if (a[i] === b[j]) { const k = cur[j - b0 + 1] = prev[j - b0] + 1; if (k > best) { best = k; bi = i - k + 1; bj = j - k + 1; } }
      prev = cur;
    }
    if (!best) return 0;
    return best + matches(a0, bi, b0, bj) + matches(bi + best, a1, bj + best, b1);
  };
  return 2 * matches(0, a.length, 0, b.length) / (a.length + b.length);
}

function check(quote, reqs) {
  const segs = segmentsOf(quote);
  const out = { quote_verified: false, segments: [], reason: null, suggestions: [] };
  if (!segs.length) { out.reason = 'empty quote'; return out; }
  if (!reqs.length) { out.reason = 'no requirements to check against'; return out; }
  let okAll = true;
  for (const seg of segs) {
    const res = { text: seg, found_in: null, match: null, warnings: [] };
    for (const r of reqs) {
      const src = norm(r.source_text);
      const i = src.indexOf(seg);
      if (seg && i >= 0) {
        res.found_in = r.req_id;
        res.match = String(r.source_text || '').includes(seg) ? 'exact' : 'whitespace_normalized';
        const starts = i === 0 || /[.!?:;]\s*$/.test(src.slice(0, i)) || '"“(•-–*'.includes(src[i - 1]);
        const ends = SENT_END.test(seg) || i + seg.length === src.length;
        if (!(starts && ends)) res.warnings.push('not a whole sentence (quote whole sentences where possible)');
        if (seg.split(/\s+/).length < 4) res.warnings.push('very short quote (fewer than 4 words)');
        break;
      }
    }
    if (!res.found_in) {
      okAll = false;
      const inStatement = reqs.find(r => norm(r.statement).includes(seg) || loose(r.statement).includes(loose(seg)));
      const lookalike = reqs.find(r => loose(r.source_text).includes(loose(seg)));
      if (lookalike) res.reason = `matches ${lookalike.req_id} only after normalizing quotes/dashes/case: copy the source_text exactly`;
      else if (inStatement) res.reason = `quotes the normalized statement of ${inStatement.req_id}, not its verbatim source_text`;
      else res.reason = `not found in the source_text of ${reqs.map(r => r.req_id).join(', ')}`;
      let best = null;
      for (const r of reqs) for (const s of sentences(r.source_text)) {
        const rt = ratio(loose(seg), loose(s));
        if (!best || rt > best[0]) best = [rt, r.req_id, s];
      }
      if (best && best[0] >= 0.5) out.suggestions.push({ for: seg, req_id: best[1], closest_source_sentence: best[2], similarity: Math.round(best[0] * 100) / 100 });
    }
    out.segments.push(res);
  }
  out.quote_verified = okAll;
  if (!okAll) out.reason = out.segments.filter(s => s.reason).map(s => s.reason).join('; ');
  return out;
}

const loadJson = (f, def) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return def; throw e; } };
function loadBaseline(p) {
  const used = fs.existsSync(p) ? p : path.join(ROOT, 'baseline', 'baseline_draft.json');
  const data = loadJson(used, []);
  const reqs = Array.isArray(data) ? data : (data.requirements || []);
  return { byId: new Map(reqs.map(r => [r.req_id, r])), used };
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
  const baselinePath = a.baseline || path.join(ROOT, 'baseline', 'baseline.json');
  const { byId, used } = loadBaseline(baselinePath);
  const notes = used === baselinePath ? [] : ['baseline.json not found; checked against baseline_draft.json (not QA-approved)'];

  if (a.labels) {
    const labels = loadJson(a.labels, null);
    if (!Array.isArray(labels)) { print({ ok: false, error: `${a.labels} is not a JSON array` }); return 2; }
    const results = [];
    for (const lab of labels) {
      if (lab.label === 'missing' && !lab.spec_quote) { results.push({ dr_id: lab.dr_id, skipped: 'label missing, no quote needed' }); continue; }
      const ids = lab.matched_reqs || [];
      const unknown = ids.filter(i => !byId.has(i));
      const res = check(lab.spec_quote, ids.filter(i => byId.has(i)).map(i => byId.get(i)));
      if (unknown.length) { res.quote_verified = false; res.reason = `unknown req_id(s) ${unknown.join(', ')}; ` + (res.reason || ''); }
      if (!res.quote_verified && lab.label !== 'missing') res.consequence = 'label must be missing unless a verified quote is supplied';
      results.push({ dr_id: lab.dr_id, label: lab.label, ...res });
      if (a.update) lab.quote_verified = res.quote_verified;
    }
    if (a.update) fs.writeFileSync(a.labels, JSON.stringify(labels, null, 2));
    const checked = results.filter(r => !r.skipped);
    print({ checked: checked.length, verified: checked.filter(r => r.quote_verified).length, failed: checked.filter(r => !r.quote_verified).map(r => r.dr_id), notes, results });
    return 0;
  }

  if (!a.req || !(a.quote || a.quoteFile)) { process.stderr.write('give --req and --quote/--quote-file, or --labels, or --self-test\n'); return 2; }
  const quote = a.quoteFile ? fs.readFileSync(a.quoteFile, 'utf8') : String(a.quote);
  const ids = String(a.req).split(',').map(s => s.trim()).filter(Boolean);
  const unknown = ids.filter(i => !byId.has(i));
  if (unknown.length) { print({ ok: false, error: `unknown req_id(s): ${unknown.join(', ')} (in ${used})` }); return 2; }
  const res = check(quote, ids.map(i => byId.get(i)));
  res.notes = notes;
  print(res);
  return res.quote_verified ? 0 : 1;
}

function selfTest() {
  const reqs = [{ req_id: 'US-07', statement: 'The system shall limit order quantity to 100 units per item.',
    source_text: 'Users can order up to 100 units per item. Orders above this\nlimit are rejected with a message.' },
  { req_id: 'US-07.1', statement: 'x', source_text: 'The customer’s basket is saved for 30 days.' }];
  const cases = [];
  const kase = (name, cond, detail) => cases.push([name, !!cond, detail]);
  let r = check('Users can order up to 100 units per item.', reqs);
  kase('exact sentence verified', r.quote_verified && r.segments[0].found_in === 'US-07', r);
  r = check('Orders above this limit are rejected with a message.', reqs);
  kase('line break in source -> whitespace_normalized', r.quote_verified && r.segments[0].match === 'whitespace_normalized', r);
  r = check('Users can order up to 100 units per item.\nThe customer’s basket is saved for 30 days.', reqs);
  kase('two segments from two reqs', r.quote_verified && r.segments.map(s => s.found_in).join() === 'US-07,US-07.1', r);
  r = check('The system shall limit order quantity to 100 units per item.', reqs);
  kase('normalized statement rejected', !r.quote_verified && r.reason.includes('statement'), r);
  r = check("The customer's basket is saved for 30 days.", reqs);
  kase('straight vs curly apostrophe rejected with hint', !r.quote_verified && r.reason.includes('normalizing'), r);
  r = check('Users can order up to 50 units per item.', reqs);
  kase('changed value rejected with suggestion', !r.quote_verified && r.suggestions.length && r.suggestions[0].req_id === 'US-07', r);
  r = check('up to 100', reqs);
  kase('fragment verified with warnings', r.quote_verified && r.segments[0].warnings.length === 2, r);
  r = check('', reqs);
  kase('empty quote fails', !r.quote_verified, r);
  r = check('Users can order up to 100 units per item. ... The customer’s basket is saved for 30 days.', reqs);
  kase("' ... ' separator", r.quote_verified && r.segments.length === 2, r);
  kase('ratio() matches difflib on a known pair', Math.abs(ratio('abcd', 'bcde') - 0.75) < 1e-9, ratio('abcd', 'bcde'));
  const failed = cases.filter(c => !c[1]);
  for (const [name, ok, detail] of cases) console.log((ok ? 'PASS ' : 'FAIL ') + name + (ok ? '' : '  ' + JSON.stringify(detail)));
  console.log(`${cases.length - failed.length}/${cases.length} passed`);
  return failed.length ? 1 : 0;
}

module.exports = { check, ratio, norm };
if (require.main === module) process.exitCode = main();
