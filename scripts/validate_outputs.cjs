// Validate agent outputs before the next agent runs (CLAUDE.md: "Validate every agent output against
// its schema (and check that evidence IDs exist) with code before the next agent runs").
// Plain code; reads only. Checks schemas from docs/design.md plus the rules code can enforce: evidence
// first, IDs exist, NFR records belong to the cited evidence, one verification and one label per
// finding, routes match statuses, spec quotes verified again by check_quote, coverage both ways,
// one draft per non-covered finding, timing conflicts always sent to human review.
//
// Usage:
//   node scripts/validate_outputs.cjs [--run DIR]               every stage that has output (default)
//   node scripts/validate_outputs.cjs --stage verifier[,auditor]  just these stages
//   node scripts/validate_outputs.cjs --ready auditor            gate: every stage the auditor needs
//                                                                 must have run and be valid (only the
//                                                                 auditor and writer need QA sign-off)
//   options: --max N (issues listed per kind, default 10) · --self-test
// Run folder: --run or GAP_RUN (see run_folder.cjs); baseline/ is always the project root's.
// Exit 0 = valid (warnings allowed), 1 = errors found, 2 = bad usage.
const fs = require('fs'), path = require('path'), os = require('os'), crypto = require('crypto');
const { check: checkQuote } = require('./check_quote.cjs');

const PROJECT = path.resolve(__dirname, '..');
const ORDER = ['extractor', 'qa_signoff', 'explorer', 'synthesizer', 'verifier', 'auditor', 'writer'];
// what each stage needs before it may start (--ready); only the Auditor and Writer read the approved
// baseline, so exploration, synthesis and verification don't wait for QA sign-off
const NEEDS = {
  extractor: [], qa_signoff: ['extractor'], explorer: ['extractor'], synthesizer: ['explorer'],
  verifier: ['explorer', 'synthesizer'], auditor: ['extractor', 'qa_signoff', 'explorer', 'synthesizer', 'verifier'],
  writer: ['extractor', 'qa_signoff', 'explorer', 'synthesizer', 'verifier', 'auditor'],
};
const PRIMARY = {
  extractor: ['shared', 'baseline/baseline_draft.json'], qa_signoff: ['shared', 'baseline/baseline.json'],
  explorer: ['run', 'evidence/index.json'], synthesizer: ['run', 'output/discovered_requirements.json'],
  verifier: ['run', 'output/verification.json'], auditor: ['run', 'output/gap_labels.json'], writer: ['run', 'output/drafts.json'],
};

const E = {
  derivation: ['explicit', 'split', 'implied'], reqType: ['functional', 'non_functional'],
  ambType: ['vague_term', 'missing_value', 'missing_actor', 'missing_error_behavior', 'undefined_term', 'open_list',
    'unbounded_scope', 'boundary_unclear', 'placeholder', 'untestable', 'contradiction'],
  nfrCheck: ['ttfb', 'dom_content_loaded', 'load', 'lcp', 'cls', 'page_weight', 'request_count', 'api_response', 'axe',
    'security_header', 'cookie_flag', 'https', 'mixed_content', 'sensitive_data_in_url', 'verbose_error',
    'password_autocomplete', 'viewport_overflow', 'console_error', 'failed_requests', 'broken_images', 'refused_requests'],
  nfrCategory: ['performance', 'accessibility', 'security', 'responsiveness', 'reliability'],
  category: ['validation', 'access_control', 'state_transition', 'error_handling', 'business_rule', 'ui_behavior',
    'data_handling', 'nfr_performance', 'nfr_accessibility', 'nfr_security'],
  flag: ['intended', 'likely_defect', 'uncertain'],
  status: ['verified', 'flagged'], route: ['auditor', 'rejected', 'explorer_followup', 'human_review'],
  reason: ['no_evidence', 'unsupported_claim', 'not_reproducible', 'flaky', 'replay_error', 'control_failed',
    'unconfirmed_boundary', 'client_only_validation', 'likely_defect', 'low_confidence'],
  rejecting: ['no_evidence', 'unsupported_claim', 'not_reproducible', 'control_failed'],
  label: ['covered', 'partial', 'missing', 'conflicting'],
  defectStatus: ['none', 'defect_confirmed_vs_spec', 'needs_clarification'],
  reverse: ['not_explored', 'explored_not_observed', 'not_measurable_by_exploration'],
  draftType: ['new_requirement', 'amendment', 'clarification', 'defect'],
  priority: ['Critical', 'High', 'Medium', 'Low'],
};
const WEIGHT = { access_control: 1, nfr_security: 1, data_handling: 0.9, business_rule: 0.9, validation: 0.7, state_transition: 0.7,
  error_handling: 0.7, ui_behavior: 0.5, nfr_performance: 0.5, nfr_accessibility: 0.5 };
const TIMING = new Set(['ttfb', 'dom_content_loaded', 'load', 'lcp', 'cls', 'page_weight', 'request_count', 'api_response']);
const STATUS_DRAFT = 'Draft – pending QA review';
const EV_RE = /^EV-\d{4,}$/, NFR_RE = /^NFR-\d{4,}$/, DR_RE = /^DR-\d{4,}$/, WR_RE = /^WR-\d{4,}$/;

const arr = v => v == null ? [] : Array.isArray(v) ? v : [v];
const norm = s => String(s == null ? '' : s).normalize('NFC').replace(/\s+/g, ' ').trim();
const isNum = x => typeof x === 'number' && Number.isFinite(x);
const evIn = o => [...new Set(JSON.stringify(o ?? null).match(/EV-\d{4,}/g) || [])];

// ------------------------------------------------------------------ issue collector, grouped by kind
class Report {
  constructor(stage, max) { this.stage = stage; this.max = max; this.e = new Map(); this.w = new Map(); this.counts = {}; this.notes = []; }
  add(map, kind, id) { if (!map.has(kind)) map.set(kind, []); if (id != null) map.get(kind).push(String(id)); }
  err(kind, id) { this.add(this.e, kind, id); }
  warn(kind, id) { this.add(this.w, kind, id); }
  render(map) {
    return [...map].map(([kind, ids]) => ids.length
      ? `${kind}: ${ids.length} (${ids.slice(0, this.max).join(', ')}${ids.length > this.max ? ', ...' : ''})` : kind);
  }
  out() { return { stage: this.stage, ok: this.e.size === 0, errors: this.render(this.e), warnings: this.render(this.w), counts: this.counts, ...(this.notes.length ? { notes: this.notes } : {}) }; }
}

// ------------------------------------------------------------------ file access (cached)
function makeCtx(root, run) {
  const cache = new Map();
  const abs = (scope, f) => path.join(scope === 'shared' ? root : run, f);
  const json = (scope, f) => {
    const p = abs(scope, f);
    if (!cache.has(p)) {
      let v = { exists: fs.existsSync(p), data: null, error: null, path: p };
      if (v.exists) try { v.data = JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { v.error = e.message.slice(0, 160); }
      cache.set(p, v);
    }
    return cache.get(p);
  };
  return { root, run, abs, json,
    rel: p => path.relative(root, p).split(path.sep).join('/') || '.',
    exists: (scope, f) => fs.existsSync(abs(scope, f)) };
}

// load a JSON array the stage needs; records the problem and returns null if unusable
function needArray(ctx, rep, scope, f, { required = true, label } = {}) {
  const j = ctx.json(scope, f);
  if (!j.exists) { if (required) rep.err(`${label || f} missing`); return null; }
  if (j.error) { rep.err(`${f} is not valid JSON: ${j.error}`); return null; }
  if (!Array.isArray(j.data)) { rep.err(`${f} is not a JSON array`); return null; }
  return j.data;
}
function needObject(ctx, rep, scope, f, { required = true } = {}) {
  const j = ctx.json(scope, f);
  if (!j.exists) { if (required) rep.err(`${f} missing`); return null; }
  if (j.error) { rep.err(`${f} is not valid JSON: ${j.error}`); return null; }
  if (!j.data || typeof j.data !== 'object' || Array.isArray(j.data)) { rep.err(`${f} is not a JSON object`); return null; }
  return j.data;
}
const dups = list => { const s = new Set(), d = new Set(); for (const x of list) (s.has(x) ? d : s).add(x); return [...d]; };

// shared lookups
function draftReqs(ctx) { const j = ctx.json('shared', 'baseline/baseline_draft.json'); return Array.isArray(j.data) ? j.data : []; }
function approvedReqs(ctx) { const j = ctx.json('shared', 'baseline/baseline.json'); return Array.isArray(j.data) ? j.data : null; }
function evidenceIds(ctx) { const j = ctx.json('run', 'evidence/index.json'); return new Set(Array.isArray(j.data) ? j.data.map(e => e && e.evidence_id) : []); }
function nfrById(ctx) { const j = ctx.json('run', 'nfr/results.json'); return new Map(Array.isArray(j.data) ? j.data.filter(r => r && r.nfr_id).map(r => [r.nfr_id, r]) : []); }

// ================================================================== stages
function extractor(ctx, rep) {
  const draft = needArray(ctx, rep, 'shared', 'baseline/baseline_draft.json');
  if (!draft) return;
  const ids = draft.map(r => r && r.req_id);
  rep.counts.requirements = draft.length;
  dups(ids).forEach(d => rep.err('duplicate req_id', d));
  const idSet = new Set(ids);
  const parents = new Set([...ids, ...draft.map(r => r && r.client_id).filter(Boolean)]);   // split pieces point at the client ID
  for (const r of draft) {
    const id = r.req_id || '(no req_id)';
    if (!r.req_id) rep.err('requirement without req_id');
    if (!norm(r.statement)) rep.err('empty statement', id);
    if (!norm(r.source_text)) rep.err('empty source_text (verbatim text required)', id);
    if (!arr(r.source).length) rep.err('no source location', id);
    if (!E.derivation.includes(r.derivation)) rep.err('derivation not explicit|split|implied', id);
    if (!E.reqType.includes(r.type)) rep.err('type not functional|non_functional', id);
    if (r.derived_from && !parents.has(r.derived_from)) rep.err('derived_from names an unknown req_id or client_id', id);
    if (r.derivation === 'implied' && !r.derived_from) rep.warn('implied requirement without derived_from', id);
    for (const v of arr(r.values)) if (!v || !v.attribute) rep.err('value without attribute', id);
  }
  const amb = needArray(ctx, rep, 'shared', 'baseline/ambiguities.json');
  if (amb) {
    rep.counts.ambiguities = amb.length;
    const ambIds = new Set(amb.map(a => a.amb_id));
    dups(amb.map(a => a.amb_id)).forEach(d => rep.err('duplicate amb_id', d));
    for (const a of amb) {
      if (!E.ambType.includes(a.type)) rep.warn('unknown ambiguity type', `${a.amb_id}:${a.type}`);
      for (const rid of arr(a.req_ids)) if (!idSet.has(rid)) rep.err('ambiguity links an unknown req_id', `${a.amb_id}->${rid}`);
      if (a.type === 'contradiction' && arr(a.req_ids).length < 2) rep.err('contradiction without both requirements', a.amb_id);
    }
    for (const r of draft) for (const x of arr(r.ambiguities)) if (!ambIds.has(x)) rep.err('requirement links an unknown amb_id', `${r.req_id}->${x}`);
  }
  const thr = needArray(ctx, rep, 'shared', 'baseline/nfr_thresholds.json');
  if (thr) for (const t of thr) if (!idSet.has(t.req_id)) rep.err('nfr_threshold for an unknown req_id', t.req_id);
  const vt = needArray(ctx, rep, 'shared', 'baseline/verification_targets.json');
  if (vt) for (const t of vt) if (!idSet.has(t.req_id)) rep.err('verification_target for an unknown req_id', t.req_id);
  needArray(ctx, rep, 'shared', 'baseline/glossary.json');
  if (!ctx.exists('shared', 'baseline/review_sheet.csv')) rep.err('baseline/review_sheet.csv missing (QA needs it to sign off)');
  const emb = needObject(ctx, rep, 'shared', 'baseline/embeddings.json', { required: false });
  if (!emb) rep.warn('baseline/embeddings.json missing: retrieval falls back to BM25 only (run embed.cjs)');
  else {
    const have = new Set(arr(emb.items).map(i => i.req_id));
    ids.filter(i => !have.has(i)).forEach(i => rep.warn('requirement without embedding (re-run embed.cjs)', i));
  }
}

function qaSignoff(ctx, rep) {
  const base = needArray(ctx, rep, 'shared', 'baseline/baseline.json', { label: 'baseline/baseline.json (QA sign-off: node scripts/approve_baseline.cjs)' });
  if (!base) return;
  const draft = new Map(draftReqs(ctx).map(r => [r.req_id, r]));
  rep.counts.approved = base.length;
  dups(base.map(r => r.req_id)).forEach(d => rep.err('duplicate req_id', d));
  for (const r of base) {
    const d = draft.get(r.req_id);
    if (!d) rep.err('approved requirement not in baseline_draft.json', r.req_id);
    else if (norm(d.source_text) !== norm(r.source_text) || norm(d.statement) !== norm(r.statement)) rep.err('approved text differs from the draft (baseline.json is written by approve_baseline.cjs only)', r.req_id);
  }
  const ap = needObject(ctx, rep, 'shared', 'baseline/approval.json', { required: false });
  if (!ap) rep.err('baseline/approval.json missing: baseline.json was not written by approve_baseline.cjs');
  else {
    const sha = crypto.createHash('sha256').update(fs.readFileSync(ctx.abs('shared', 'baseline/baseline.json'))).digest('hex');
    if (ap.baseline_sha256 !== sha) rep.err('baseline.json changed after approval (hash differs from approval.json)');
    const dsha = crypto.createHash('sha256').update(fs.readFileSync(ctx.abs('shared', 'baseline/baseline_draft.json'))).digest('hex');
    if (ap.draft_sha256 && ap.draft_sha256 !== dsha) rep.warn('baseline_draft.json changed since sign-off: QA should review the changes and re-approve');
    if (ap.status === 'partial') rep.warn(`partial approval: ${arr(ap.pending).length + arr(ap.needs_change).length} requirement(s) not decided; the Auditor treats them as absent`);
    rep.counts.approved_by = ap.approved_by; rep.counts.approved_at = ap.approved_at;
  }
}

function explorer(ctx, rep) {
  const cfg = needObject(ctx, rep, 'run', 'run_config.json');
  if (cfg) {
    if (cfg.environment === 'production_readonly') { if (cfg.read_only !== true) rep.err('environment production_readonly needs read_only: true'); else rep.warn('live site explored read-only (environment production_readonly)'); }
    else if (cfg.environment !== 'test') rep.err(`run_config environment is ${JSON.stringify(cfg.environment)}, not "test"`);
    if (!cfg.run_id) rep.err('run_config has no run_id');
  }
  const ev = needArray(ctx, rep, 'run', 'evidence/index.json');
  if (ev) {
    rep.counts.evidence = ev.length;
    dups(ev.map(e => e.evidence_id)).forEach(d => rep.err('duplicate evidence_id', d));
    let missingFiles = 0;
    for (const e of ev) {
      const id = e.evidence_id || '(no id)';
      if (!EV_RE.test(e.evidence_id || '')) rep.err('evidence_id not EV-####', id);
      if (!e.blocked && !arr(e.steps).length) rep.err('evidence without steps (not replayable)', id);
      for (const k of ['screenshot', 'dom_snapshot']) if (e[k] && typeof e[k] === 'string' && !fs.existsSync(path.join(ctx.run, e[k]))) { rep.err(`${k} file missing`, id); missingFiles++; }
      if (cfg && e.run_id && cfg.run_id && e.run_id !== cfg.run_id) rep.warn('evidence from another run_id', `${id}:${e.run_id}`);
    }
    if (ev.length && !ev.some(e => 'steps_machine' in e)) rep.warn('no evidence has steps_machine: replay must re-run whole charters (old explore.cjs format)');
  }
  const ids = evidenceIds(ctx);
  const g = needObject(ctx, rep, 'run', 'output/behavior_graph.json');
  if (g) {
    rep.counts.graph = { nodes: arr(g.nodes).length, edges: arr(g.edges).length };
    evIn(g).filter(x => !ids.has(x)).forEach(x => rep.err('behavior_graph cites unknown evidence', x));
  }
  const segDir = path.join(ctx.run, 'segments');
  const segs = fs.existsSync(segDir) ? fs.readdirSync(segDir).filter(f => f.endsWith('.json')) : [];
  rep.counts.segments = segs.length;
  if (!segs.length) rep.err('no segments/*.json (Synthesizer input)');
  for (const f of segs) {
    let s; try { s = JSON.parse(fs.readFileSync(path.join(segDir, f), 'utf8')); } catch (e) { rep.err('segment is not valid JSON', f); continue; }
    if (s.segment_id && s.segment_id + '.json' !== f) rep.warn('segment_id differs from file name', f);
    if (!/^SEG-/.test(f)) rep.warn('segment file not named SEG-<area>-<flow>-<role>', f);
    evIn(s).filter(x => !ids.has(x)).forEach(x => rep.err('segment cites unknown evidence', `${f}:${x}`));
  }
  const cov = needObject(ctx, rep, 'run', 'output/behavior_graph_coverage.json', { required: false });
  if (!cov) rep.err('output/behavior_graph_coverage.json missing (the Auditor needs it to split not_explored / explored_not_observed)');
  else {
    for (const k of ['screens', 'flows', 'role_matrix', 'charters']) if (!(k in cov)) rep.err(`coverage has no "${k}"`);
    if (cov.screens && !Array.isArray(cov.screens.items)) rep.err('coverage screens.items is not a list');
    evIn(cov).filter(x => !ids.has(x)).forEach(x => rep.err('coverage cites unknown evidence', x));
    if (cfg && cfg.nfr && cfg.nfr.enabled !== false && !cov.nfr) rep.warn('coverage has no "nfr" block although NFR collection is enabled');
  }
  // business rules the Explorer saw (optional): descriptive, evidence-backed, never requirements
  const obr = needArray(ctx, rep, 'run', 'output/business_rules_observed.json', { required: false });
  if (obr) {
    rep.counts.business_rules_observed = obr.length;
    dups(obr.map(r => r.obr_id)).forEach(d => rep.err('duplicate obr_id', d));
    for (const [i, r] of obr.entries()) {
      const id = r.obr_id || `#${i}`;
      if (!/^OBR-CH\d+-\d+$/.test(r.obr_id || '')) rep.err('obr_id not OBR-CH<nn>-<nn>', id);
      if (!r.rule || !String(r.rule).trim()) rep.err('business rule without rule text', id);
      if (!arr(r.evidence).length) rep.err('business rule without evidence', id);
      arr(r.evidence).filter(x => !ids.has(x)).forEach(x => rep.err('business rule cites unknown evidence', `${id}->${x}`));
      if (!['both', 'one', 'not_applicable'].includes(r.sides_seen)) rep.err('sides_seen not both|one|not_applicable', id);
      if (/\b(shall|should|must|bug|defect|wrong|incorrect)\b/i.test(String(r.rule).replace(/'[^']*'|"[^"]*"/g, ''))) rep.warn('rule text judges or prescribes (shall/should/must/bug); describe what the app does', id);
    }
  }
  const nfr = needArray(ctx, rep, 'run', 'nfr/results.json', { required: false });
  if (!nfr) rep.warn('nfr/results.json missing: no non-functional measurements in this run');
  else {
    rep.counts.nfr_records = nfr.length;
    dups(nfr.map(r => r.nfr_id).filter(Boolean)).forEach(d => rep.err('duplicate nfr_id', d));
    for (const [i, r] of nfr.entries()) {
      const id = r.nfr_id || `#${i}`;
      if (!NFR_RE.test(r.nfr_id || '')) { rep.err('NFR record without nfr_id NFR-#### (old format? re-scan with explorer_driver nfr_scan)', id); continue; }
      if (!r.evidence_id) rep.err('NFR record without evidence_id', id);
      else if (!ids.has(r.evidence_id)) rep.err('NFR record cites unknown evidence', `${id}->${r.evidence_id}`);
      if (!E.nfrCheck.includes(r.check)) rep.warn('unknown NFR check', `${id}:${r.check}`);
      if (!E.nfrCategory.includes(r.category)) rep.err('NFR category not performance|accessibility|security|responsiveness|reliability', id);
      if (!r.values || typeof r.values !== 'object') rep.err('NFR record without values', id);
      if (r.contaminated && !r.contamination_reason) rep.warn('contaminated without contamination_reason', id);
    }
  }
}

function synthesizer(ctx, rep) {
  const drs = needArray(ctx, rep, 'run', 'output/discovered_requirements.json');
  if (!drs) return;
  const ids = evidenceIds(ctx), nfr = nfrById(ctx);
  const known = new Set([...draftReqs(ctx).map(r => r.req_id)]);
  rep.counts.findings = drs.length;
  rep.counts.by_flag = {};
  dups(drs.map(d => d.dr_id)).forEach(d => rep.err('duplicate dr_id', d));
  for (const d of drs) {
    const id = d.dr_id || '(no dr_id)';
    rep.counts.by_flag[d.flag] = (rep.counts.by_flag[d.flag] || 0) + 1;
    if (!DR_RE.test(d.dr_id || '')) rep.err('dr_id not DR-####', id);
    if (!norm(d.statement)) rep.err('empty statement', id);
    if (!E.category.includes(d.category)) rep.err('category not in the design list (risk weights depend on it)', `${id}:${d.category}`);
    if (!E.flag.includes(d.flag)) rep.err('flag not intended|likely_defect|uncertain', `${id}:${d.flag}`);
    if (!isNum(d.confidence) || d.confidence < 0 || d.confidence > 1) rep.err('confidence not a number 0-1', id);
    const claims = arr(d.claims);
    if (!claims.length) { rep.err('no claims (evidence first: discard)', id); continue; }
    for (const [i, c] of claims.entries()) {
      const cid = `${id}#${i + 1}`;
      const ev = arr(c.evidence);
      if (!norm(c.text)) rep.err('claim without text', cid);
      if (!ev.length) rep.err('claim without evidence (evidence first)', cid);
      ev.filter(x => !ids.has(x)).forEach(x => rep.err('claim cites unknown evidence', `${cid}->${x}`));
      for (const n of arr(c.nfr_ids)) {
        const r = nfr.get(n);
        if (!r) { rep.err('claim cites unknown nfr_id', `${cid}->${n}`); continue; }
        if (r.evidence_id && !ev.includes(r.evidence_id)) rep.err('nfr_id cited without its evidence_id in the same claim', `${cid}->${n} (needs ${r.evidence_id})`);
        if (r.contaminated) rep.err('contaminated NFR record used', `${cid}->${n}`);
      }
    }
    const rule = d.rule || {};
    if (d.flag === 'intended' && (rule.min_confirmed === false && rule.min != null || rule.max_confirmed === false && rule.max != null))
      rep.warn('intended finding with an unconfirmed limit side', id);
    if (/^nfr_/.test(d.category) && !claims.some(c => arr(c.nfr_ids).length)) rep.warn('NFR finding without nfr_ids in its claims', id);
    if (d.observed_baseline && d.flag !== 'uncertain') rep.err('observed_baseline timing not flagged uncertain', id);
    for (const t of String(d.related_threshold || '').split(',').map(s => s.trim()).filter(Boolean))
      if (!known.has(t)) rep.warn('related_threshold not in the baseline', `${id}->${t}`);
    for (const s of arr(d.source_segments)) if (!fs.existsSync(path.join(ctx.run, 'segments', s + '.json'))) rep.warn('source segment file not found', `${id}->${s}`);
  }
}

function verifier(ctx, rep) {
  const ver = needArray(ctx, rep, 'run', 'output/verification.json');
  if (!ver) return;
  const drs = arr(ctx.json('run', 'output/discovered_requirements.json').data);
  const drIds = new Set(drs.map(d => d.dr_id));
  const ids = evidenceIds(ctx);
  rep.counts.records = ver.length;
  rep.counts.by_route = {};
  dups(ver.map(v => v.dr_id)).forEach(d => rep.err('more than one verification for a finding', d));
  const seen = new Set(ver.map(v => v.dr_id));
  [...drIds].filter(d => !seen.has(d)).forEach(d => rep.err('finding never verified', d));
  for (const v of ver) {
    const id = v.dr_id || '(no dr_id)';
    rep.counts.by_route[v.route] = (rep.counts.by_route[v.route] || 0) + 1;
    if (!drIds.has(v.dr_id)) rep.err('verification for an unknown dr_id', id);
    if (!E.status.includes(v.status)) rep.err('status not verified|flagged', id);
    if (!E.route.includes(v.route)) rep.err('route not auditor|rejected|explorer_followup|human_review', id);
    const reasons = arr(v.flag_reasons);
    for (const r of reasons) {
      const m = /^duplicate_of:(.+)$/.exec(r);
      if (m) { if (!drIds.has(m[1])) rep.err('duplicate_of an unknown dr_id', `${id}->${m[1]}`); }
      else if (!E.reason.includes(r)) rep.err('unknown flag reason', `${id}:${r}`);
    }
    if ((v.status === 'verified') !== (v.route === 'auditor')) rep.err('status and route disagree (only verified findings go to the auditor)', `${id}:${v.status}/${v.route}`);
    if (v.status === 'verified' && reasons.some(r => E.rejecting.includes(r))) rep.err('verified despite a rejecting reason', id);
    if (reasons.some(r => E.rejecting.includes(r)) && v.route !== 'rejected') rep.err('rejecting reason not routed to rejected', id);
    if (!isNum(v.confidence) || v.confidence < 0 || v.confidence > 1) rep.err('confidence not a number 0-1', id);
    else if (v.confidence < 0.5 && !reasons.includes('low_confidence')) rep.warn('confidence below 0.5 without low_confidence', id);
    const checked = arr(v.evidence_checked);
    if (v.status === 'verified' && !checked.length) rep.err('verified without evidence_checked', id);
    checked.filter(x => !ids.has(x)).forEach(x => rep.err('evidence_checked has unknown evidence', `${id}->${x}`));
    if (!norm(v.rationale)) rep.warn('no rationale', id);
    if (!v.own_assessment || !E.flag.includes(v.own_assessment.flag)) rep.warn('own_assessment flag missing (independent view before reading the Synthesizer flag)', id);
    if (v.revised_statement) {
      // revised_statement may only remove or narrow: numbers and quoted text must come from the finding
      const d = drs.find(x => x.dr_id === v.dr_id);
      if (d) {
        const src = norm([d.statement, ...arr(d.claims).map(c => c.text)].join(' '));
        const added = [...(norm(v.revised_statement).match(/\d[\d,.]*|"[^"]+"/g) || [])].filter(t => !src.includes(t));
        if (added.length) rep.err('revised_statement adds values or quotes not in the finding', `${id}: ${added.slice(0, 3).join(' ')}`);
      }
    }
  }
}

function auditor(ctx, rep) {
  const labels = needArray(ctx, rep, 'run', 'output/gap_labels.json');
  const base = approvedReqs(ctx);
  if (!base) rep.err('baseline/baseline.json missing: the Auditor must label against the QA-approved baseline');
  if (!labels) return;
  const reqs = new Map((base || []).map(r => [r.req_id, r]));
  const draftIds = new Set(draftReqs(ctx).map(r => r.req_id));
  const drs = new Map(arr(ctx.json('run', 'output/discovered_requirements.json').data).map(d => [d.dr_id, d]));
  const ver = arr(ctx.json('run', 'output/verification.json').data);
  const routed = new Set(ver.filter(v => v.route === 'auditor').map(v => v.dr_id));
  rep.counts.labels = labels.length; rep.counts.by_label = {};
  dups(labels.map(l => l.dr_id)).forEach(d => rep.err('more than one label for a finding', d));
  const labelled = new Set(labels.map(l => l.dr_id));
  [...routed].filter(d => !labelled.has(d)).forEach(d => rep.err('finding routed to the auditor has no label', d));
  const matchedAll = new Set();
  for (const l of labels) {
    const id = l.dr_id || '(no dr_id)';
    rep.counts.by_label[l.label] = (rep.counts.by_label[l.label] || 0) + 1;
    if (!routed.has(l.dr_id)) rep.err('label for a finding not routed to the auditor', id);
    if (!E.label.includes(l.label)) rep.err('label not covered|partial|missing|conflicting', `${id}:${l.label}`);
    if (!E.defectStatus.includes(l.defect_status)) rep.err('defect_status not none|defect_confirmed_vs_spec|needs_clarification', id);
    const matched = arr(l.matched_reqs);
    for (const r of matched) {
      matchedAll.add(r);
      if (base && !reqs.has(r)) rep.err(draftIds.has(r) ? 'matched_req is in the draft but not approved' : 'matched_req not in the baseline', `${id}->${r}`);
    }
    if (l.label && l.label !== 'missing') {
      if (!matched.length) rep.err(`"${l.label}" without matched_reqs`, id);
      if (!norm(l.spec_quote)) rep.err(`"${l.label}" without spec_quote (no supporting text -> only missing)`, id);
      else if (base) {
        const res = checkQuote(l.spec_quote, matched.map(r => reqs.get(r)).filter(Boolean));
        if (!res.quote_verified) rep.err('spec_quote not verbatim in the matched source_text (check_quote)', `${id}: ${String(res.reason).slice(0, 90)}`);
        if (l.quote_verified !== true) rep.err('quote_verified not true on a non-missing label', id);
      }
    }
    if (l.label === 'conflicting') {
      if (!l.conflict) rep.err('conflicting without a conflict record', id);
      else if (l.conflict.source !== 'rule_engine' && l.needs_human_review !== true) rep.err('conflict not confirmed by code and not sent to human review', id);
    }
    const n = l.nfr;
    const timing = n && arr(n.checks).some(c => TIMING.has(c));
    if (n && n.threshold_comparison && n.threshold_comparison.result === 'exceeds' && !(l.needs_human_review === true && n.environment_caveat === true))
      rep.err('timing exceeds threshold without needs_human_review + environment_caveat', id);
    if (timing && l.label === 'conflicting' && l.needs_human_review !== true) rep.err('timing conflict without human review', id);
    if (timing && l.defect_status === 'defect_confirmed_vs_spec' && l.needs_human_review !== false) rep.warn('timing defect_confirmed_vs_spec: needs human confirmation first', id);
    // risk = weight x confidence x reach (+0.1 for conflicting / defect_confirmed_vs_spec), observed baselines 0
    const k = l.risk || {};
    if (![k.weight, k.confidence, k.reach, k.score].every(isNum)) { rep.err('risk components missing', id); continue; }
    if (n && n.kind === 'observed_baseline' && l.label === 'missing') { if (k.score !== 0) rep.err('observed-baseline timing labelled missing must score 0', id); continue; }
    const d = drs.get(l.dr_id);
    if (d && WEIGHT[d.category] != null && k.weight !== WEIGHT[d.category] && k.weight !== 0.9) rep.warn('risk weight differs from the category table', `${id}:${d.category} ${k.weight}`);
    if (k.reach < 0.34 - 1e-9 || k.reach > 1) rep.err('reach outside 0.34-1', id);
    const v = ver.find(x => x.dr_id === l.dr_id);
    if (v && isNum(v.confidence) && Math.abs(v.confidence - k.confidence) > 0.011) rep.warn("risk confidence differs from the Verifier's", id);
    const plain = k.weight * k.confidence * k.reach;
    const ok = [plain, plain + 0.1].map(x => Math.min(1, x)).some(x => Math.abs(x - k.score) <= 0.011);
    if (!ok) rep.warn('risk score is not weight x confidence x reach (+0.1)', `${id}: ${k.score}`);
  }
  const rc = needArray(ctx, rep, 'run', 'output/reverse_coverage.json');
  if (rc && base) {
    rep.counts.reverse_coverage = rc.length;
    dups(rc.map(r => r.req_id)).forEach(d => rep.err('req_id twice in reverse coverage', d));
    for (const r of rc) {
      if (!reqs.has(r.req_id)) rep.err('reverse coverage for a req_id not in the baseline', r.req_id);
      if (!E.reverse.includes(r.status)) rep.err('reverse status not not_explored|explored_not_observed|not_measurable_by_exploration', `${r.req_id}:${r.status}`);
      if (!norm(r.reason)) rep.err('reverse coverage without reason', r.req_id);
      if (matchedAll.has(r.req_id)) rep.warn('req_id both matched by a finding and in reverse coverage', r.req_id);
      if (r.status === 'not_measurable_by_exploration' && reqs.get(r.req_id) && reqs.get(r.req_id).type !== 'non_functional') rep.err('not_measurable_by_exploration on a functional requirement', r.req_id);
    }
    const inRc = new Set(rc.map(r => r.req_id));
    [...reqs.keys()].filter(r => !matchedAll.has(r) && !inRc.has(r)).forEach(r => rep.err('baseline requirement neither matched nor in reverse coverage (coverage both ways)', r));
    rep.counts.spec_coverage_pct = reqs.size ? Math.round(1000 * [...reqs.keys()].filter(r => matchedAll.has(r)).length / reqs.size) / 10 : 0;
  }
  if (!ctx.exists('run', 'output/auditor_summary.json')) rep.warn('output/auditor_summary.json missing');
}

function writer(ctx, rep) {
  const drafts = needArray(ctx, rep, 'run', 'output/drafts.json');
  if (!drafts) return;
  const labels = new Map(arr(ctx.json('run', 'output/gap_labels.json').data).map(l => [l.dr_id, l]));
  if (!labels.size) rep.err('output/gap_labels.json missing or empty (Writer input)');
  const drs = new Map(arr(ctx.json('run', 'output/discovered_requirements.json').data).map(d => [d.dr_id, d]));
  const ver = new Map(arr(ctx.json('run', 'output/verification.json').data).map(v => [v.dr_id, v]));
  const base = approvedReqs(ctx);
  const reqs = new Set((base || draftReqs(ctx)).map(r => r.req_id));
  const ids = evidenceIds(ctx), nfr = nfrById(ctx);
  rep.counts.drafts = drafts.length; rep.counts.by_type = {};
  dups(drafts.map(d => d.draft_id)).forEach(d => rep.err('duplicate draft_id', d));
  const draftedBy = new Map();
  const rank = p => E.priority.length - 1 - E.priority.indexOf(p);         // Low 0 .. Critical 3
  for (const d of drafts) {
    const id = d.draft_id || '(no draft_id)';
    rep.counts.by_type[d.type] = (rep.counts.by_type[d.type] || 0) + 1;
    if (!WR_RE.test(d.draft_id || '')) rep.err('draft_id not WR-####', id);
    if (!E.draftType.includes(d.type)) rep.err('type not new_requirement|amendment|clarification|defect', `${id}:${d.type}`);
    if (d.status !== STATUS_DRAFT) rep.err(`status must be "${STATUS_DRAFT}"`, id);
    const tr = d.trace || {};
    const drList = arr(tr.dr_id);
    if (!drList.length) { rep.err('draft without trace.dr_id', id); continue; }
    if (drList.length > 1 && d.type !== 'clarification') rep.err('several dr_ids only allowed in the grouped observed-baseline clarification', id);
    for (const x of drList) draftedBy.set(x, [...(draftedBy.get(x) || []), id]);
    arr(tr.evidence).filter(x => !ids.has(x)).forEach(x => rep.err('trace cites unknown evidence', `${id}->${x}`));
    arr(tr.nfr_ids).filter(x => !nfr.has(x)).forEach(x => rep.err('trace cites unknown nfr_id', `${id}->${x}`));
    arr(tr.req_ids).filter(x => !reqs.has(x)).forEach(x => rep.err('trace cites a req_id not in the baseline', `${id}->${x}`));
    const ls = drList.map(x => labels.get(x)).filter(Boolean);
    if (ls.length < drList.length) rep.err('trace.dr_id has no Auditor label', id);
    if (ls.some(l => l.label === 'covered')) rep.err('draft written for a covered finding', id);
    if (ls.some(l => l.needs_human_review) && d.pending_human_review !== true) rep.err('label needs human review but draft not pending_human_review', id);
    if (drList.length === 1 && ls.length === 1) {
      const l = ls[0], f = drs.get(drList[0]), v = ver.get(drList[0]);
      const flag = v && v.defect_flag_review === 'disagree' ? 'uncertain' : f && f.flag;
      const obs = l.nfr && l.nfr.kind === 'observed_baseline';
      const want = l.label === 'covered' ? null
        : l.defect_status === 'defect_confirmed_vs_spec' ? 'defect'
        : l.defect_status === 'needs_clarification' ? (flag === 'likely_defect' ? 'defect' : 'clarification')
        : l.label === 'conflicting' ? 'clarification' : l.label === 'partial' ? 'amendment'
        : l.label === 'missing' ? (obs ? 'clarification' : 'new_requirement') : null;
      if (want && d.type !== want) rep.err('draft type does not follow the label (first match wins)', `${id}: ${l.label}/${l.defect_status} -> ${want}, got ${d.type}`);
    }
    if (['new_requirement', 'amendment'].includes(d.type)) {
      const ac = arr(d.acceptance_criteria);
      if (ac.length < 2 || ac.length > 6) rep.err('acceptance criteria not 2-6', `${id}: ${ac.length}`);
      for (const c of ac) if (!norm(c.given) || !norm(c.when) || !norm(c.then)) rep.err('acceptance criterion without given/when/then', `${id}:${c.id}`);
      const acIds = new Set(ac.map(c => c.id));
      for (const t of arr(d.test_scenarios)) arr(t.covers).filter(c => !acIds.has(c)).forEach(c => rep.warn('test scenario covers an unknown criterion', `${id}:${t.id}->${c}`));
    }
    if (d.type === 'amendment' && !norm(d.original_text)) rep.err('amendment without original_text', id);
    if (d.type === 'clarification' && !d.clarification) rep.err('clarification without clarification block', id);
    if (d.type === 'defect' && !d.defect) rep.err('defect without defect block', id);
    if (E.priority.includes(d.priority) && ls.length) {
      const score = Math.max(...ls.map(l => (l.risk && l.risk.score) || 0));
      let want = score >= 0.8 ? 'Critical' : score >= 0.6 ? 'High' : score >= 0.4 ? 'Medium' : 'Low';
      if (drList.some(x => ['access_control', 'nfr_security'].includes((drs.get(x) || {}).category)) && rank(want) < rank('High')) want = 'High';
      if (rank(d.priority) < rank(want)) rep.err('priority below the risk mapping / security floor', `${id}: ${d.priority} < ${want}`);
    } else if (!norm(d.priority)) rep.err('no priority', id);
  }
  for (const [dr, l] of labels) {
    if (l.label === 'covered') continue;
    const by = draftedBy.get(dr) || [];
    if (!by.length) rep.err('non-covered finding without a draft', dr);
    if (by.length > 1) rep.err('finding drafted more than once', `${dr}: ${by.join(', ')}`);
  }
  if (!ctx.exists('run', 'output/writer_summary.json')) rep.warn('output/writer_summary.json missing');
}

const CHECK = { extractor, qa_signoff: qaSignoff, explorer, synthesizer, verifier, auditor, writer };

function validate({ root = PROJECT, run = PROJECT, stages = 'all', ready = null, max = 10 } = {}) {
  const ctx = makeCtx(root, run);
  const has = s => ctx.exists(PRIMARY[s][0], PRIMARY[s][1]);
  let list;
  if (ready) list = NEEDS[ready];
  else list = stages === 'all' ? ORDER : stages;
  const results = list.map(s => {
    if (!ready && stages === 'all' && !has(s)) return { stage: s, ok: true, not_run: true, errors: [], warnings: [], counts: {} };
    const rep = new Report(s, max);
    try { CHECK[s](ctx, rep); } catch (e) { rep.err(`validator crashed: ${e.message}`); }
    return rep.out();
  });
  const ok = results.every(r => r.ok);
  return { ok, run: ctx.rel(run), ...(ready ? { ready_for: ready, ready: ok } : {}), stages: results };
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

function main(argv = process.argv.slice(2)) {
  const a = parseArgs(argv);
  if (a.selfTest) return selfTest();
  const runArg = a.run && a.run !== true ? a.run : process.env.GAP_RUN;
  const run = runArg ? path.resolve(PROJECT, runArg) : PROJECT;
  if (!fs.existsSync(run)) { console.log(JSON.stringify({ ok: false, error: `run folder ${runArg} does not exist` })); return 2; }
  const stages = !a.stage || a.stage === 'all' ? 'all' : String(a.stage).split(',').map(s => s.trim());
  const bad = [...(stages === 'all' ? [] : stages), ...(a.ready ? [a.ready] : [])].filter(s => !ORDER.includes(s));
  if (bad.length) { console.log(JSON.stringify({ ok: false, error: `unknown stage ${bad.join(', ')}; stages: ${ORDER.join(', ')}` })); return 2; }
  const res = validate({ run, stages, ready: a.ready || null, max: a.max ? parseInt(a.max, 10) : 10 });
  process.stdout.write(JSON.stringify(res, null, 2) + '\n');
  return res.ok ? 0 : 1;
}

// ------------------------------------------------------------------------------------ self-test
function selfTest() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'validate-'));
  const W = (f, o) => { const p = path.join(tmp, f); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, typeof o === 'string' ? o : JSON.stringify(o, null, 2)); };
  const R = f => JSON.parse(fs.readFileSync(path.join(tmp, f), 'utf8'));
  const req = (id, extra = {}) => ({ req_id: id, client_id: id, derivation: 'explicit', type: 'functional', statement: 's', source_text: 'Users can order up to 100 units per item.', source: [{ doc: 'd' }], values: [], ambiguities: [], ...extra });
  const draft = [req('US-07'), req('US-08', { source_text: 'Orders shall show a total.' }), req('NFR-01', { type: 'non_functional', source_text: 'Pages shall load within 2 s.' })];
  W('baseline/baseline_draft.json', draft);
  W('baseline/ambiguities.json', []); W('baseline/nfr_thresholds.json', [{ req_id: 'NFR-01' }]); W('baseline/verification_targets.json', [{ req_id: 'US-07' }]);
  W('baseline/glossary.json', []); W('baseline/review_sheet.csv', 'x');
  W('baseline/embeddings.json', { provider: 'local', items: draft.map(r => ({ req_id: r.req_id })) });
  const baseText = JSON.stringify(draft.map(r => ({ ...r, status: 'approved' })), null, 2) + '\n';
  W('baseline/baseline.json', baseText);
  const shaOf = f => crypto.createHash('sha256').update(fs.readFileSync(path.join(tmp, f))).digest('hex');
  W('baseline/approval.json', { status: 'approved', approved_by: 'QA', baseline_sha256: shaOf('baseline/baseline.json'), draft_sha256: shaOf('baseline/baseline_draft.json') });
  W('run_config.json', { run_id: 'RUN-0009', environment: 'test' });
  const ev = n => ({ evidence_id: n, run_id: 'RUN-0009', steps: ['open'], steps_machine: [], screenshot: `evidence/screens/${n}.png` });
  W('evidence/index.json', [ev('EV-0001'), ev('EV-0002'), ev('EV-0003')]);
  for (const n of ['EV-0001', 'EV-0002', 'EV-0003']) W(`evidence/screens/${n}.png`, 'png');
  W('output/behavior_graph.json', { nodes: [], edges: [{ evidence: ['EV-0001'] }] });
  W('segments/SEG-orders-create-customer.json', { segment_id: 'SEG-orders-create-customer', evidence: ['EV-0001'] });
  W('output/behavior_graph_coverage.json', { screens: { items: [] }, flows: [], role_matrix: [], charters: [] });
  W('nfr/results.json', [{ nfr_id: 'NFR-0001', check: 'load', category: 'performance', values: { median: 900 }, evidence_id: 'EV-0003' }]);
  const dr = (id, extra = {}) => ({ dr_id: id, statement: 'The system shall reject quantity 51.', category: 'validation', flag: 'intended', confidence: 0.9,
    claims: [{ text: 'rejects 51', evidence: ['EV-0001'] }], source_segments: ['SEG-orders-create-customer'], ...extra });
  W('output/discovered_requirements.json', [dr('DR-0001'), dr('DR-0002', { category: 'nfr_performance', flag: 'uncertain', observed_baseline: { median: 900 },
    claims: [{ text: 'load median 900 ms', evidence: ['EV-0003'], nfr_ids: ['NFR-0001'] }] }), dr('DR-0003', { flag: 'likely_defect' })]);
  const vr = (id, extra = {}) => ({ dr_id: id, status: 'verified', route: 'auditor', flag_reasons: [], confidence: 0.9, evidence_checked: ['EV-0001'],
    own_assessment: { flag: 'intended' }, rationale: 'ok', revised_statement: null, ...extra });
  W('output/verification.json', [vr('DR-0001'), vr('DR-0002'), vr('DR-0003', { status: 'flagged', route: 'rejected', flag_reasons: ['not_reproducible'] })]);
  const risk = (w, c, r, bonus = 0) => ({ weight: w, confidence: c, reach: r, score: Math.round(Math.min(1, w * c * r + bonus) * 100) / 100 });
  W('output/gap_labels.json', [
    { dr_id: 'DR-0001', label: 'conflicting', matched_reqs: ['US-07'], spec_quote: 'Users can order up to 100 units per item.', quote_verified: true,
      conflict: { attribute: 'quantity.max', spec: 100, observed: 50, direction: 'app_stricter', source: 'rule_engine' }, defect_status: 'none',
      needs_human_review: false, risk: risk(0.7, 0.9, 0.34, 0.1), nfr: null, rationale: 'r' },
    { dr_id: 'DR-0002', label: 'missing', matched_reqs: [], spec_quote: null, quote_verified: false, defect_status: 'none', needs_human_review: false,
      risk: { weight: 0.5, confidence: 0.9, reach: 0.34, score: 0 }, nfr: { kind: 'observed_baseline', checks: ['load'] }, rationale: 'r' }]);
  W('output/reverse_coverage.json', [{ req_id: 'US-08', status: 'explored_not_observed', reason: 'reached' }, { req_id: 'NFR-01', status: 'not_explored', reason: 'r' }]);
  W('output/auditor_summary.json', {});
  const ac = [{ id: 'AC1', given: 'g', when: 'w', then: 't' }, { id: 'AC2', given: 'g', when: 'w', then: 't' }];
  const dft = (id, dr, type, extra = {}) => ({ draft_id: id, type, priority: 'Medium', acceptance_criteria: ac, test_scenarios: [{ id: 'TS1', covers: ['AC1'] }],
    clarification: type === 'clarification' ? { question: 'q' } : null, defect: null, pending_human_review: false,
    trace: { dr_id: dr, req_ids: [], evidence: ['EV-0001'], nfr_ids: [] }, status: STATUS_DRAFT, ...extra });
  W('output/drafts.json', [dft('WR-0001', 'DR-0001', 'clarification'), dft('WR-0002', ['DR-0002'], 'clarification')]);
  W('output/writer_summary.json', {});

  const cases = [];
  const run = (opts = {}) => validate({ root: tmp, run: tmp, max: 50, ...opts });
  const errs = (res, stage) => res.stages.find(s => s.stage === stage).errors.join(' | ');
  const t = (name, fn) => { try { cases.push([name, !!fn()]); } catch (e) { cases.push([`${name} (threw ${e.message})`, false]); } };
  const mutate = (f, fn, check) => { const orig = fs.readFileSync(path.join(tmp, f), 'utf8'); try { const o = JSON.parse(orig); fn(o); W(f, o); return check(); } finally { fs.writeFileSync(path.join(tmp, f), orig); } };

  t('valid fixture passes every stage', () => { const r = run(); if (!r.ok) console.log(JSON.stringify(r.stages.filter(s => !s.ok), null, 1)); return r.ok; });
  t('--ready auditor passes on the valid fixture', () => run({ ready: 'auditor' }).ready === true);
  t('claim citing unknown evidence', () => mutate('output/discovered_requirements.json', o => { o[0].claims[0].evidence = ['EV-0999']; }, () => errs(run(), 'synthesizer').includes('unknown evidence')));
  t('claim without evidence', () => mutate('output/discovered_requirements.json', o => { o[0].claims[0].evidence = []; }, () => errs(run(), 'synthesizer').includes('claim without evidence')));
  t('nfr_id without its evidence in the claim', () => mutate('output/discovered_requirements.json', o => { o[1].claims[0].evidence = ['EV-0001']; }, () => errs(run(), 'synthesizer').includes('without its evidence_id')));
  t('contaminated NFR record used', () => mutate('nfr/results.json', o => { o[0].contaminated = true; }, () => errs(run(), 'synthesizer').includes('contaminated')));
  t('old-format NFR record rejected', () => mutate('nfr/results.json', o => { delete o[0].nfr_id; }, () => errs(run(), 'explorer').includes('without nfr_id')));
  t('environment must be test', () => mutate('run_config.json', o => { o.environment = 'prod'; }, () => errs(run(), 'explorer').includes('not "test"')));
  t('finding never verified', () => mutate('output/verification.json', o => { o.pop(); }, () => errs(run(), 'verifier').includes('never verified')));
  t('verified but routed elsewhere', () => mutate('output/verification.json', o => { o[0].route = 'human_review'; }, () => errs(run(), 'verifier').includes('status and route disagree')));
  t('rejecting reason not rejected', () => mutate('output/verification.json', o => { o[2].route = 'human_review'; }, () => errs(run(), 'verifier').includes('not routed to rejected')));
  t('revised_statement adds a value', () => mutate('output/verification.json', o => { o[0].revised_statement = 'The system shall reject quantity 60.'; }, () => errs(run(), 'verifier').includes('adds values')));
  t('revised_statement that narrows is fine', () => mutate('output/verification.json', o => { o[0].revised_statement = 'The system shall reject quantity 51.'; }, () => run().ok));
  t('auditor without approved baseline', () => { const b = fs.readFileSync(path.join(tmp, 'baseline/baseline.json')); fs.unlinkSync(path.join(tmp, 'baseline/baseline.json'));
    try { return errs(run({ stages: ['auditor'] }), 'auditor').includes('QA-approved'); } finally { fs.writeFileSync(path.join(tmp, 'baseline/baseline.json'), b); } });
  t('baseline.json edited after approval', () => { const b = fs.readFileSync(path.join(tmp, 'baseline/baseline.json'), 'utf8'); fs.writeFileSync(path.join(tmp, 'baseline/baseline.json'), b.replace('100 units', '200 units'));
    try { const e = errs(run(), 'qa_signoff'); return e.includes('differs from the draft') && e.includes('changed after approval'); } finally { fs.writeFileSync(path.join(tmp, 'baseline/baseline.json'), b); } });
  t('rejected finding labelled', () => mutate('output/gap_labels.json', o => { o.push({ ...o[1], dr_id: 'DR-0003' }); }, () => errs(run(), 'auditor').includes('not routed to the auditor')));
  t('routed finding without label', () => mutate('output/gap_labels.json', o => { o.pop(); }, () => errs(run(), 'auditor').includes('has no label')));
  t('normalized statement as quote rejected', () => mutate('output/gap_labels.json', o => { o[0].spec_quote = 'Users may order at most 100 units.'; }, () => errs(run(), 'auditor').includes('not verbatim')));
  t('conflict not confirmed by code needs human review', () => mutate('output/gap_labels.json', o => { o[0].conflict.source = 'llm'; }, () => errs(run(), 'auditor').includes('not confirmed by code')));
  t('timing exceeds without human review', () => mutate('output/gap_labels.json', o => { o[1].label = 'conflicting'; o[1].matched_reqs = ['NFR-01']; o[1].spec_quote = 'Pages shall load within 2 s.'; o[1].quote_verified = true;
    o[1].conflict = { source: 'rule_engine' }; o[1].nfr = { kind: 'observed_baseline', checks: ['load'], threshold_comparison: { result: 'exceeds' }, environment_caveat: false }; },
    () => errs(run(), 'auditor').includes('timing exceeds')));
  t('coverage both ways enforced', () => mutate('output/reverse_coverage.json', o => { o.shift(); }, () => errs(run(), 'auditor').includes('neither matched nor in reverse coverage')));
  t('matched draft-only requirement', () => mutate('output/gap_labels.json', o => { o[0].matched_reqs = ['US-99']; }, () => errs(run(), 'auditor').includes('not in the baseline')));
  t('covered finding drafted', () => mutate('output/gap_labels.json', o => { o[0].label = 'covered'; o[0].risk = risk(0.7, 0.9, 0.34); }, () => errs(run(), 'writer').includes('covered finding')));
  t('non-covered finding without draft', () => mutate('output/drafts.json', o => { o.pop(); }, () => errs(run(), 'writer').includes('without a draft')));
  t('missing (intended) must be new_requirement', () => mutate('output/gap_labels.json', o => { o[0].label = 'missing'; o[0].matched_reqs = []; o[0].spec_quote = null; o[0].conflict = null; o[0].risk = risk(0.7, 0.9, 0.34); },
    () => errs(run(), 'writer').includes('-> new_requirement, got clarification')));
  t('wrong status text', () => mutate('output/drafts.json', o => { o[0].status = 'Approved'; }, () => errs(run(), 'writer').includes('status must be')));
  t('human review not carried to draft', () => mutate('output/gap_labels.json', o => { o[0].needs_human_review = true; }, () => errs(run(), 'writer').includes('not pending_human_review')));
  t('priority below security floor', () => mutate('output/discovered_requirements.json', o => { o[0].category = 'access_control'; }, () => errs(run(), 'writer').includes('security floor')));
  t('stages without output are reported not_run', () => { const r = validate({ root: tmp, run: fs.mkdtempSync(path.join(os.tmpdir(), 'empty-')) }); return r.stages.find(s => s.stage === 'writer').not_run === true; });
  t('--ready requires upstream output', () => { const r = validate({ root: tmp, run: fs.mkdtempSync(path.join(os.tmpdir(), 'empty-')), ready: 'synthesizer' }); return r.ready === false && errs(r, 'explorer').includes('missing'); });
  t('--ready verifier does not wait for QA sign-off', () => { const b = fs.readFileSync(path.join(tmp, 'baseline/baseline.json')); fs.unlinkSync(path.join(tmp, 'baseline/baseline.json'));
    try { const r1 = validate({ root: tmp, run: tmp, ready: 'verifier' }), r2 = validate({ root: tmp, run: tmp, ready: 'auditor' }); return r1.ready === true && r2.ready === false; }
    finally { fs.writeFileSync(path.join(tmp, 'baseline/baseline.json'), b); } });

  fs.rmSync(tmp, { recursive: true, force: true });
  for (const [n, ok] of cases) console.log(`${ok ? 'PASS' : 'FAIL'} ${n}`);
  const passed = cases.filter(c => c[1]).length;
  console.log(`${passed}/${cases.length} passed`);
  return passed === cases.length ? 0 : 1;
}

module.exports = { validate, ORDER, NEEDS };
if (require.main === module) process.exitCode = main();
