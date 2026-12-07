#!/usr/bin/env node
// Hybrid retrieval of baseline requirements for the Auditor (design.md §8 steps 1 and 3b).
// Node fallback for scripts/retrieve.py (same options, scoring and JSON output) until Python is
// installed. Keep the two in step: a rule change goes into both, and both self-tests must pass.
//
// For one finding it builds the Auditor's queries, expands them with glossary synonyms, ranks the
// baseline with two rankers per query (embedding cosine and BM25), fuses the rankings, and returns the
// top candidates plus their siblings. It only retrieves: the Auditor decides what matches.
//
// Queries: statement · structure (entity + field + rule type + category) · values (limits, units, allowed
// values, quoted message text) · nfr (NFR findings only: plain quality terms for the finding's checks).
// Scores (0-1): rrf = RRF (k=60) over every (query, ranker) list / max possible; relevance = best over
// queries of max(cosine, share of query terms found); score = rrf x relevance; rank_score = score with
// +10% same role and +10% same category (order only, never the threshold decision). Best score below
// run_config.retrieval.threshold -> widen from top_k to widen_top_k. Siblings (client_id / derived_from)
// are added after the list; NFR findings also get every non_functional requirement and related_threshold.
//
// Embeddings: queries are embedded with scripts/embed.cjs itself (embedTexts, input type "query"), so
// local-hash-v1 vectors equal the stored ones by construction; voyage only with allow_external_send: true.
//
// Usage:
//   node scripts/retrieve.cjs --dr DR-0042
//   node scripts/retrieve.cjs --query "order quantity limit" [--actor Customer] [--category validation]
//   node scripts/retrieve.cjs --check-embeddings
//   node scripts/retrieve.cjs --self-test
'use strict';
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const { embedTexts, localEmbed, embedInput } = require('./embed.cjs');

const ROOT = path.resolve(__dirname, '..');
const RRF_K = 60;
const COS_FLOOR = 0.1;

const wordsOf = text => String(text).toLowerCase().normalize('NFKC').match(/[\p{L}\p{N}]+(?:[.,][\p{N}]+)*/gu) || [];
const textSha = text => crypto.createHash('sha1').update(text, 'utf8').digest('hex').slice(0, 16);
const unitVec = v => { const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1; return v.map(x => x / n); };
const cosine = (a, b) => { let s = 0; const n = Math.min(a.length, b.length); for (let i = 0; i < n; i++) s += a[i] * b[i]; return s; };
const round4 = x => Math.round(x * 1e4) / 1e4;
function fnv1a(s) { let h = 0x811c9dc5; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); } return h >>> 0; }

// ----------------------------------------------------------------------------------------- BM25
const STOP = new Set(('a an and are as at be been by can for from has have if in into is it its may must of on or shall ' +
  'should such that the their then there these this to was were when which will with within without system user users').split(' '));
const terms = text => wordsOf(text).filter(w => (!STOP.has(w) && w.length > 1) || /^\d+$/.test(w));

class BM25 {
  constructor(docs, k1 = 1.5, b = 0.75) {
    this.docs = docs.map(terms); this.k1 = k1; this.b = b;
    this.avg = this.docs.length ? this.docs.reduce((s, d) => s + d.length, 0) / this.docs.length : 0;
    this.df = new Map();
    for (const d of this.docs) for (const t of new Set(d)) this.df.set(t, (this.df.get(t) || 0) + 1);
    this.n = this.docs.length;
  }
  scores(query) {
    const q = new Set(terms(query));
    return this.docs.map(d => {
      const tf = new Map();
      for (const t of d) if (q.has(t)) tf.set(t, (tf.get(t) || 0) + 1);
      let s = 0;
      for (const [t, f] of tf) {
        const df = this.df.get(t);
        const idf = Math.log(1 + (this.n - df + 0.5) / (df + 0.5));
        s += idf * f * (this.k1 + 1) / (f + this.k1 * (1 - this.b + this.b * d.length / (this.avg || 1)));
      }
      return s;
    });
  }
}
function coverage(query, docTerms) {
  const q = new Set(terms(query));
  if (!q.size) return 0;
  let hit = 0; for (const t of q) if (docTerms.has(t)) hit++;
  return hit / q.size;
}

// -------------------------------------------------------------------------------------- glossary
function glossaryClasses(glossary) {
  const classes = [];
  for (const g of glossary || []) {
    const members = [g.term, ...(g.synonyms || [])].filter(m => m && String(m).trim()).map(m => String(m).trim());
    if (members.length > 1) classes.push(members);
  }
  return classes;
}
const escRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function expand(query, classes) {
  const added = [], hits = [];
  const low = query.toLowerCase();
  for (const members of classes) {
    const present = members.filter(m => new RegExp('(?<![\\p{L}\\p{N}_])' + escRe(m.toLowerCase()) + '(?![\\p{L}\\p{N}_])', 'u').test(low));
    if (present.length) {
      const extra = members.filter(m => !present.includes(m) && !low.includes(m.toLowerCase()));
      if (extra.length) { added.push(...extra); hits.push({ found: present, added: extra }); }
    }
  }
  return [query + (added.length ? ' ' + added.join(' ') : ''), hits];
}

// --------------------------------------------------------------------------------- query building
const NFR_TERMS = {
  timing: 'response time load time page load performance responsive speed latency',
  axe: 'accessibility accessible WCAG screen reader disability assistive technology',
  security: 'security secure encryption HTTPS TLS session cookie data protection headers',
  overflow: 'mobile devices responsive design screen size viewport desktop tablet',
  reliability: 'errors error handling reliability availability failures',
};
const CHECK_GROUP = { ttfb: 'timing', dom_content_loaded: 'timing', load: 'timing', lcp: 'timing', cls: 'timing', page_weight: 'timing',
  request_count: 'timing', api_response: 'timing', axe: 'axe', security_header: 'security', cookie_flag: 'security', https: 'security',
  mixed_content: 'security', sensitive_data_in_url: 'security', verbose_error: 'security', password_autocomplete: 'security',
  viewport_overflow: 'overflow', console_error: 'reliability', failed_requests: 'reliability', broken_images: 'reliability' };
const CATEGORY_GROUP = { nfr_performance: 'timing', nfr_accessibility: 'axe', nfr_security: 'security' };
const QUOTED = /["“]([^"”]{2,200})["”]|(?<![\p{L}\p{N}_])'([^']{2,200})'(?![\p{L}\p{N}_])/gu;

const isNfr = f => String(f.category || '').startsWith('nfr_') || !!(f.observed_baseline && Object.keys(f.observed_baseline).length) ||
  (f.claims || []).some(c => (c.nfr_ids || []).length);

function buildQueries(f, nfrRecords) {
  const rule = f.rule || {};
  const qs = [['statement', f.statement || '']];
  qs.push(['structure', [f.entity, f.field, String(rule.type || '').replace(/_/g, ' '), String(f.category || '').replace(/_/g, ' ').replace('nfr ', '')]
    .filter(Boolean).map(String).join(' ')]);
  const vals = [];
  for (const k of ['min', 'max', 'min_length', 'max_length', 'value']) if (rule[k] != null) vals.push(`${rule[k]} ${rule.unit || ''}`);
  for (const k of ['allowed_values', 'values', 'options']) if (Array.isArray(rule[k])) vals.push(...rule[k].map(String));
  for (const t of [f.statement || '', ...(f.claims || []).map(c => c.text || '')]) for (const m of t.matchAll(QUOTED)) vals.push(m[1] || m[2]);
  const ob = f.observed_baseline || {};
  if (ob.check) vals.push(ob.check.replace(/_/g, ' '));
  qs.push(['values', vals.filter(v => v && v.trim()).map(v => v.trim()).join(' ')]);
  if (isNfr(f)) {
    const ids = new Set((f.claims || []).flatMap(c => c.nfr_ids || []));
    const checks = new Set((nfrRecords || []).filter(r => ids.has(r.nfr_id)).map(r => r.check));
    if (ob.check) checks.add(ob.check);
    const groups = new Set([...checks].filter(c => CHECK_GROUP[c]).map(c => CHECK_GROUP[c]));
    if (CATEGORY_GROUP[f.category]) groups.add(CATEGORY_GROUP[f.category]);
    if (f.category === 'ui_behavior' && checks.has('viewport_overflow')) groups.add('overflow');
    if (groups.size) qs.push(['nfr', [...groups].sort().map(g => NFR_TERMS[g]).join(' ')]);
  }
  return qs.filter(([, q]) => q.trim());
}

// ------------------------------------------------------------------------------------ retrieval
class Fail extends Error {}
const loadJson = (p, def) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return def; throw e; } };

class Index {
  constructor(reqs, embFile, cfgEmbedding) {
    const ce = cfgEmbedding || {};
    this.reqs = reqs;
    this.byId = new Map(reqs.map(r => [r.req_id, r]));
    this.notes = [];
    this.provider = ce.provider || 'local';
    this.model = ce.model || (this.provider === 'voyage' ? 'voyage-3.5' : 'local-hash-v1');
    this.cfg = { provider: this.provider, model: this.model, allow_external_send: ce.allow_external_send === true };
    const emb = embFile || {};
    if (Object.keys(emb).length && (emb.provider !== this.provider || emb.model !== this.model))
      throw new Fail(`embeddings.json was made with ${emb.provider}/${emb.model} but run_config says ${this.provider}/${this.model}: re-run embed.cjs`);
    const stored = new Map((emb.items || []).map(it => [it.req_id, it]));
    this.vecs = new Map();
    const stale = [];
    for (const r of reqs) {
      const txt = embedInput(r), it = stored.get(r.req_id);
      if (it && it.text_sha === textSha(txt)) this.vecs.set(r.req_id, unitVec(it.vector));
      else if (this.provider === 'local') { this.vecs.set(r.req_id, localEmbed(txt)); stale.push(r.req_id); }
      else stale.push(r.req_id);
    }
    if (stale.length) this.notes.push((this.provider === 'local' ? 'embedded locally (stale or missing in embeddings.json): ' : 'no current embedding, BM25 only: ') +
      stale.slice(0, 20).map(String).join(', ') + (stale.length > 20 ? ' ...' : ''));
    const docs = reqs.map(r => [r.statement, r.source_text, r.entity, r.field, String(r.category || '').replace(/_/g, ' '), r.actor].filter(Boolean).map(String).join(' '));
    this.bm25 = new BM25(docs);
    this.docTerms = this.bm25.docs.map(d => new Set(d));
  }
  async embedQuery(q) {
    if (this.provider === 'voyage' && !this.cfg.allow_external_send) throw new Fail('embedding.provider is voyage but allow_external_send is not true');
    return unitVec((await embedTexts([q], this.cfg, 'query'))[0]);
  }
}

function normName(s, classes) {
  s = String(s || '').trim().toLowerCase();
  for (const members of classes) if (members.some(m => m.toLowerCase() === s)) return members[0].toLowerCase();
  return s;
}

function cand(r, via, kw = {}) {
  const c = { req_id: r.req_id ?? null, via };
  for (const key of ['rank', 'score', 'rank_score', 'similarity', 'term_coverage'])
    if (kw[key] != null) c[key] = Number.isInteger(kw[key]) && key === 'rank' ? kw[key] : round4(kw[key]);
  if (kw.boosts && kw.boosts.length) c.boosts = kw.boosts;
  if (kw.ranks && Object.keys(kw.ranks).length) c.ranks = kw.ranks;
  if (kw.sibling_of) c.sibling_of = kw.sibling_of;
  for (const key of ['client_id', 'derived_from', 'derivation', 'type', 'category', 'actor', 'statement', 'source_text', 'values', 'ambiguities']) {
    const v = r[key];
    if (v != null && v !== '' && !(Array.isArray(v) && !v.length)) c[key] = v;
  }
  return c;
}

async function retrieve(index, queries, classes, { actor = null, roles = null, category = null, topK = 8, widenTopK = 15, threshold = 0.35 } = {}) {
  const lists = [], qinfo = [];
  const n = index.reqs.length;
  const rel = new Array(n).fill(0), sim = new Array(n).fill(0), cov = new Array(n).fill(0);
  const ranks = Array.from({ length: n }, () => ({}));
  for (const [name, q] of queries) {
    const [qx, hits] = expand(q, classes);
    qinfo.push({ name, text: q, expanded: hits.length ? qx : null, glossary: hits });
    const qv = await index.embedQuery(qx);
    const cos = index.reqs.map(r => (index.vecs.has(r.req_id) ? cosine(qv, index.vecs.get(r.req_id)) : 0));
    const bm = index.bm25.scores(qx);
    const idx = [...Array(n).keys()];
    const embList = idx.filter(i => cos[i] >= COS_FLOOR).sort((a, b) => cos[b] - cos[a] || a - b);
    const bmList = idx.filter(i => bm[i] > 0).sort((a, b) => bm[b] - bm[a] || a - b);
    for (const [ranker, lst] of [['embedding', embList], ['bm25', bmList]]) {
      lists.push(lst);
      lst.forEach((i, k) => { (ranks[i][name] = ranks[i][name] || {})[ranker] = k + 1; });
    }
    for (let i = 0; i < n; i++) {
      const c = coverage(qx, index.docTerms[i]);
      sim[i] = Math.max(sim[i], cos[i]); cov[i] = Math.max(cov[i], c); rel[i] = Math.max(rel[i], cos[i], c);
    }
  }
  const rrf = new Array(n).fill(0);
  for (const lst of lists) lst.forEach((i, k) => { rrf[i] += 1 / (RRF_K + k + 1); });
  const maxRrf = lists.length / (RRF_K + 1) || 1;
  const score = rrf.map((x, i) => Math.min(1, x / maxRrf) * Math.min(1, Math.max(0, rel[i])));

  const wantRoles = new Set([actor, ...(roles || [])].filter(Boolean).map(x => normName(x, classes)));
  const cat = String(category || '').toLowerCase();
  const boosted = index.reqs.map((r, i) => {
    const boosts = [];
    if (wantRoles.size && wantRoles.has(normName(r.actor, classes))) boosts.push('role');
    if (cat && String(r.category || '').toLowerCase() === cat) boosts.push('category');
    return [Math.min(1, score[i] * (1 + 0.1 * boosts.length)), boosts];
  });
  const cmpId = (a, b) => { const x = String(index.reqs[a].req_id), y = String(index.reqs[b].req_id); return x < y ? -1 : x > y ? 1 : 0; };
  const order = [...Array(n).keys()].filter(i => score[i] > 0).sort((a, b) => boosted[b][0] - boosted[a][0] || score[b] - score[a] || cmpId(a, b));
  const best = n ? Math.max(...score) : 0;
  const widened = best < threshold;
  const k = widened ? widenTopK : topK;
  const cands = order.slice(0, k).map((i, j) => cand(index.reqs[i], 'retrieval', { rank: j + 1, score: score[i], rank_score: boosted[i][0], boosts: boosted[i][1],
    similarity: sim[i], term_coverage: cov[i], ranks: ranks[i] }));
  return [{ queries: qinfo, threshold, best_score: round4(best), widened, top_k: k }, cands];
}

function addSiblings(index, cands) {
  const have = new Set(cands.map(c => c.req_id)), out = [];
  for (const c of [...cands]) {
    const r = index.byId.get(c.req_id) || {};
    for (const o of index.reqs) {
      const oid = o.req_id;
      if (have.has(oid)) continue;
      const sameClient = r.client_id && o.client_id === r.client_id;
      const child = o.derived_from && o.derived_from === r.req_id;
      const parent = r.derived_from && oid === r.derived_from;
      const sameParent = r.derived_from && o.derived_from === r.derived_from;
      if (sameClient || child || parent || sameParent) { have.add(oid); out.push(cand(o, 'sibling', { sibling_of: c.req_id })); }
    }
  }
  return out;
}

// ------------------------------------------------------------------------------------------ main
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

async function main(argv = process.argv.slice(2)) {
  const a = parseArgs(argv);
  if (a.selfTest) return selfTest();
  const P = (opt, ...rel) => a[opt] || path.join(ROOT, ...rel);
  // run folder (--run or GAP_RUN): run_config, output/ and nfr/ come from it; baseline/ stays shared
  const RUN = a.run || process.env.GAP_RUN ? path.resolve(ROOT, a.run || process.env.GAP_RUN) : ROOT;
  const R = (opt, ...rel) => a[opt] || path.join(RUN, ...rel);
  const cfg = loadJson(R('config', 'run_config.json'), {}) || {};
  const baselineArg = P('baseline', 'baseline', 'baseline.json');
  const basePath = fs.existsSync(baselineArg) ? baselineArg : path.join(ROOT, 'baseline', 'baseline_draft.json');
  const data = loadJson(basePath, []);
  const reqs = Array.isArray(data) ? data : (data.requirements || []);
  if (!reqs.length) { print({ ok: false, error: `no requirements in ${basePath}` }); return 2; }
  const emb = loadJson(P('embeddings', 'baseline', 'embeddings.json'), {}) || {};

  if (a.checkEmbeddings) {
    if (emb.provider !== 'local') { print({ ok: false, error: `check needs local-hash-v1 embeddings (provider ${JSON.stringify(emb.provider)})` }); return 2; }
    const by = new Map(reqs.map(r => [r.req_id, r]));
    let worst = 1, maxdiff = 0, checked = 0;
    const skipped = [];
    for (const it of emb.items || []) {
      const r = by.get(it.req_id);
      if (!r || textSha(embedInput(r)) !== it.text_sha) { skipped.push(it.req_id); continue; }
      const mine = localEmbed(embedInput(r));
      worst = Math.min(worst, cosine(unitVec(mine), unitVec(it.vector)));
      maxdiff = Math.max(maxdiff, ...mine.map((x, i) => Math.abs(x - it.vector[i])));
      checked++;
    }
    const ok = checked > 0 && worst > 0.9999 && maxdiff <= 2e-5;
    print({ ok, checked, min_cosine: Math.round(worst * 1e6) / 1e6, max_abs_diff: maxdiff, skipped_text_changed: skipped,
      baseline: path.relative(ROOT, basePath).split(path.sep).join('/') });
    return ok ? 0 : 1;
  }

  const ret = cfg.retrieval || {};
  const topK = a.topK ? parseInt(a.topK, 10) : (ret.top_k ?? 8);
  const widen = Math.max(ret.widen_top_k ?? 15, topK);
  const threshold = ret.threshold ?? 0.35;
  const classes = glossaryClasses(loadJson(P('glossary', 'baseline', 'glossary.json'), []));
  const index = new Index(reqs, emb, cfg.embedding);
  const notes = [...index.notes];
  if (basePath !== baselineArg) notes.push('baseline.json not found; searched baseline_draft.json (not QA-approved)');

  if (a.query) {
    const [meta, cands] = await retrieve(index, [['query', String(a.query)]], classes, { actor: a.actor, category: a.category, topK, widenTopK: widen, threshold });
    print({ ok: true, ...meta, candidates: [...cands, ...addSiblings(index, cands)], notes });
    return 0;
  }
  if (!a.dr) { process.stderr.write('give --dr, --query, --check-embeddings or --self-test\n'); return 2; }
  const findingsPath = R('findings', 'output', 'discovered_requirements.json');
  let f = (loadJson(findingsPath, []) || []).find(x => x.dr_id === a.dr);
  if (!f) { print({ ok: false, error: `${a.dr} not in ${findingsPath}` }); return 2; }
  const v = (loadJson(R('verification', 'output', 'verification.json'), []) || []).find(x => x.dr_id === a.dr);
  if (v && v.revised_statement) { f = { ...f, statement: v.revised_statement }; notes.push("using the Verifier's revised_statement"); }
  const nfrRecords = loadJson(R('nfrResults', 'nfr', 'results.json'), []) || [];
  const [meta, cands] = await retrieve(index, buildQueries(f, nfrRecords), classes,
    { actor: f.actor, roles: f.roles_observed, category: f.category, topK, widenTopK: widen, threshold });
  const have = new Set(cands.map(c => c.req_id));
  const extra = addSiblings(index, cands);
  extra.forEach(c => have.add(c.req_id));
  if (isNfr(f)) {
    for (const rid of String(f.related_threshold || '').split(',').map(x => x.trim()).filter(Boolean)) {
      if (index.byId.has(rid) && !have.has(rid)) { extra.push(cand(index.byId.get(rid), 'related_threshold')); have.add(rid); }
      else if (!index.byId.has(rid)) notes.push(`related_threshold ${rid} is not in the baseline`);
    }
    for (const r of reqs) if (r.type === 'non_functional' && !have.has(r.req_id)) { extra.push(cand(r, 'nfr_all')); have.add(r.req_id); }
  }
  print({ ok: true, dr_id: a.dr, ...meta, candidates: [...cands, ...extra], notes,
    reminder: 'Candidate order means nothing for the label; judge each on its own text.' });
  return 0;
}

// ------------------------------------------------------------------------------------ self-test
async function selfTest() {
  const cases = [];
  const kase = (name, cond, detail) => cases.push([name, !!cond, detail]);
  kase('fnv1a reference values', [fnv1a('w:hello'), fnv1a('c:#zo'), fnv1a('b:up to')].join() === '2623896756,2443761738,2957330193',
    [fnv1a('w:hello'), fnv1a('c:#zo'), fnv1a('b:up to')]);
  const refs = [['Users can order up to 100 units per item.', 48, [[13, -0.26422], [28, -0.26422], [231, 0.26422], [252, 0.26422], [283, -0.26422], [779, 0.26422]]],
    ['Zoë’s café: 1,5 kg, 2.50 EUR; ÉCOLE 😀 𝒜bc', 44, [[44, -0.26509], [132, 0.26509], [137, -0.26509], [160, -0.26509], [204, 0.26509], [334, -0.26509]]]];
  for (const [text, nonzero, top] of refs) {
    const nz = localEmbed(text).map((x, i) => [i, x]).filter(p => p[1] !== 0).sort((p, q) => Math.abs(q[1]) - Math.abs(p[1]) || p[0] - q[0]);
    const ok = nz.length === nonzero && top.every((t, i) => nz[i] && nz[i][0] === t[0] && Math.abs(nz[i][1] - t[1]) <= 1e-5);
    kase(`local_embed reference vector: ${JSON.stringify(text.slice(0, 24))}`, ok, { nonzero: nz.length, top: nz.slice(0, 6) });
  }
  const reqs = [
    { req_id: 'US-07', client_id: 'US-07', type: 'functional', category: 'validation', actor: 'Customer',
      statement: 'The system shall limit order quantity to 100 units per item.', source_text: 'Users can order up to 100 units per item.' },
    { req_id: 'US-07.1', client_id: 'US-07', derived_from: 'US-07', type: 'functional', category: 'error_handling', actor: 'Customer',
      statement: 'Orders over the limit are rejected with a message.', source_text: 'Orders above this limit are rejected with a message.' },
    { req_id: 'US-09', client_id: 'US-09', type: 'functional', category: 'business_rule', actor: 'Admin',
      statement: 'Admins can export reports as CSV.', source_text: 'Admins can export reports as CSV.' },
    { req_id: 'NFR-1', type: 'non_functional', category: 'nfr_performance', actor: null,
      statement: 'Pages should load within 2 seconds.', source_text: 'Each page shall load within 2 seconds.' },
    { req_id: 'B-1', type: 'functional', category: 'business_rule', actor: 'Customer',
      statement: 'The basket is saved for 30 days.', source_text: 'The basket is saved for 30 days.' },
  ];
  const classes = glossaryClasses([{ term: 'basket', synonyms: ['cart', 'shopping cart'] }, { term: 'Customer', synonyms: ['Applicant'] }]);
  const idx = new Index(reqs, {}, { provider: 'local', model: 'local-hash-v1' });
  const f = { dr_id: 'DR-1', statement: "The system shall reject order quantities above 50 with the message 'Quantity must be between 1 and 50'.",
    category: 'validation', actor: 'Applicant', entity: 'Order', field: 'quantity', rule: { type: 'range', min: 1, max: 50 } };
  let [meta, cands] = await retrieve(idx, buildQueries(f, []), classes, { actor: f.actor, category: f.category, topK: 3, widenTopK: 5 });
  kase('quantity finding retrieves US-07 first', cands.length && cands[0].req_id === 'US-07', cands.map(c => c.req_id));
  kase('role boost via glossary (Applicant = Customer)', cands.length && (cands[0].boosts || []).includes('role'), cands.slice(0, 1));
  const sib = addSiblings(idx, cands.slice(0, 1));
  kase('sibling US-07.1 added', sib.some(s => s.req_id === 'US-07.1' && s.via === 'sibling'), sib);
  [meta, cands] = await retrieve(idx, [['q', 'cart expiry']], classes, { topK: 3 });
  kase("glossary expansion: 'cart' finds the basket requirement", cands.length && cands[0].req_id === 'B-1', cands.map(c => c.req_id));
  [meta, cands] = await retrieve(idx, [['q', 'zebra telescope harmonica']], classes, { topK: 3, widenTopK: 5, threshold: 0.35 });
  kase('unrelated query -> below threshold, widened', meta.widened === true && meta.best_score < 0.35, meta);
  const nf = { dr_id: 'DR-2', statement: 'Observed in the test environment: load for /apply had a median of 1315 ms.',
    category: 'nfr_performance', observed_baseline: { check: 'load' }, claims: [{ nfr_ids: ['NFR-0001'] }] };
  const q = Object.fromEntries(buildQueries(nf, [{ nfr_id: 'NFR-0001', check: 'load' }]));
  kase('NFR finding gets an nfr query', q.nfr && q.nfr.includes('load time'), q);
  const ex = expand('add to cart', classes);
  kase('expand() records hits', ex[1].length && ex[1][0].added.join() === 'basket,shopping cart', ex);

  const failed = cases.filter(c => !c[1]);
  for (const [name, ok, detail] of cases) console.log((ok ? 'PASS ' : 'FAIL ') + name + (ok ? '' : '  ' + JSON.stringify(detail)));
  console.log(`${cases.length - failed.length}/${cases.length} passed`);
  return failed.length ? 1 : 0;
}

module.exports = { retrieve, buildQueries, expand, glossaryClasses, addSiblings, Index, BM25 };
if (require.main === module) {
  main().then(code => { process.exitCode = code; }).catch(e => {
    if (e instanceof Fail) { print({ ok: false, error: e.message }); process.exitCode = 2; }
    else { console.error(e.stack || e.message); process.exitCode = 1; }
  });
}
