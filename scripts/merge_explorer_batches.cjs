// Merge parallel Explorer batch outputs (output/batches/<batch>/...) into a run's shared files, and
// check that every evidence ID they cite exists. Existing shared files are extended, never replaced.
// Usage: node scripts/merge_explorer_batches.cjs <run_dir>      e.g. runs/RUN-0002
// Writes: output/behavior_graph.json, output/behavior_graph_coverage.json, output/explorer_summary.json,
//         segments/*.json (copied, with "batch" added), output/merge_report.json
const fs = require('fs'), path = require('path');

const RUN = path.resolve(process.argv[2] || '.');
const P = (...p) => path.join(RUN, ...p);
const read = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const write = (f, o) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, JSON.stringify(o, null, 2)); };
const arr = v => v == null ? [] : Array.isArray(v) ? v : [v];
const uniq = a => [...new Set(a.filter(x => x != null && x !== ''))];
const EV_RE = /EV-\d{4,}/g;
const evIn = o => uniq((JSON.stringify(o).match(EV_RE)) || []);

const batchDir = P('output', 'batches');
const batches = fs.existsSync(batchDir) ? fs.readdirSync(batchDir).filter(b => fs.statSync(path.join(batchDir, b)).isDirectory()).sort() : [];
if (!batches.length) { console.error(`no batches in ${batchDir}`); process.exit(2); }
const evidence = read(P('evidence', 'index.json'), []);
const evIds = new Set(evidence.map(e => e.evidence_id));

// ---- graph: normalize node/edge shapes written by different agent instances
const graph = read(P('output', 'behavior_graph.json'), { run_id: null, nodes: [], edges: [] });
const nodeKey = n => `${n.screen}|${n.role}`;
const nodes = new Map(graph.nodes.map(n => [nodeKey(n), n]));
const edgeKeys = new Set(graph.edges.map(e => JSON.stringify([e.from, e.action, e.evidence])));
let runId = graph.run_id;
for (const b of batches) {
  const g = read(path.join(batchDir, b, 'behavior_graph.json'), { nodes: [], edges: [] });
  runId = runId || g.run_id;
  for (const n of g.nodes || []) {
    const screen = n.screen || n.id || n.url_template || n.name;
    const roles = uniq(arr(n.roles || n.role).flatMap(r => String(r).split('|').map(s => s.trim())));
    for (const role of roles.length ? roles : ['(unspecified)']) {
      const k = nodeKey({ screen, role });
      const prev = nodes.get(k) || { screen, role, name: null, structure_fingerprint: null, fields: [], evidence: [], batches: [] };
      prev.name = prev.name || n.name || null;
      prev.structure_fingerprint = prev.structure_fingerprint || n.structure_fingerprint || n.fingerprint || null;
      const fields = arr(n.fields);
      for (const f of fields) if (!prev.fields.some(x => JSON.stringify(x) === JSON.stringify(f))) prev.fields.push(f);
      prev.evidence = uniq([...prev.evidence, ...evIn(n)]);
      prev.batches = uniq([...prev.batches, b]);
      nodes.set(k, prev);
    }
  }
  for (const e of g.edges || []) {
    const ev = evIn({ a: e.evidence_id, b: e.evidence, c: e.evidence_ids });
    const norm = { from: e.from || null, to: e.to || (e.outcome && e.outcome.next) || null, action: e.action, inputs: e.inputs || null,
      outcome: e.outcome, evidence: ev, charter_id: e.charter_id || null, role: e.role || null, batch: b };
    const k = JSON.stringify([norm.from, norm.action, norm.evidence]);
    if (!edgeKeys.has(k)) { edgeKeys.add(k); graph.edges.push(norm); }
  }
}
graph.run_id = runId; graph.nodes = [...nodes.values()];
graph.note = 'Merged from parallel Explorer batches by scripts/merge_explorer_batches.cjs; node/edge shapes normalized (outcome kept as written).';

// ---- coverage
const cov = read(P('output', 'behavior_graph_coverage.json'), null) || { run_id: runId, screens: { found: 0, visited: 0, items: [], unreached: [] },
  flows: [], forms: { found: 0, fields: 0, fields_tested: 0 }, role_matrix: [], api_endpoints: { found: 0, probed: 0 }, blocked: [], charters: [], roles_explored: [] };
const items = new Map(cov.screens.items.map(i => [i.screen, i]));
const unreached = new Map(cov.screens.unreached.map(u => [u.screen, u]));
const charters = new Map(cov.charters.map(c => [c.id, c]));
const statusRank = { done: 3, partial: 2, blocked: 1 };
// Re-running the merge must not duplicate rows: add each row once (identity = content).
const addOnce = (list, row) => { const k = JSON.stringify(row); if (!list.some(x => JSON.stringify(x) === k)) list.push(row); };
const formCounts = { ...(cov.forms.per_batch || {}) }, apiCounts = { ...(cov.api_endpoints.per_batch || {}) };
for (const b of batches) {
  const c = read(path.join(batchDir, b, 'behavior_graph_coverage.json'), null); if (!c) continue;
  for (const i of c.screens?.items || []) {
    const p = items.get(i.screen) || { screen: i.screen, roles_reached: [], roles_blocked: [], forms_submitted: [], evidence: [] };
    for (const k of ['roles_reached', 'roles_blocked', 'forms_submitted', 'evidence']) p[k] = uniq([...arr(p[k]), ...arr(i[k])]);
    items.set(i.screen, p);
  }
  for (const u of c.screens?.unreached || []) if (!unreached.has(u.screen)) unreached.set(u.screen, { ...u, batch: b });
  for (const f of c.flows || []) addOnce(cov.flows, { ...f, batch: b });
  formCounts[b] = c.forms || {};
  for (const r of c.role_matrix || []) addOnce(cov.role_matrix, { ...r, batch: b });
  apiCounts[b] = c.api_endpoints || {};
  for (const x of c.blocked || []) addOnce(cov.blocked, { ...x, batch: b });
  for (const ch of c.charters || []) {   // a later pass on the same charter (e.g. a re-run) wins if it got further
    const prev = charters.get(ch.id);
    if (!prev || (statusRank[ch.status] || 0) >= (statusRank[prev.status] || 0)) charters.set(ch.id, { ...ch, batch: b });
  }
  cov.roles_explored = uniq([...cov.roles_explored, ...arr(c.roles_explored)]);
}
// A screen reached by some role is no longer "unreached" for coverage purposes, but keep why it was listed.
for (const [s, u] of unreached) if (items.has(s) && items.get(s).roles_reached.length) { items.get(s).previously_unreached = u.reason; unreached.delete(s); }
cov.run_id = runId;
cov.screens = { found: items.size + unreached.size, visited: items.size, items: [...items.values()], unreached: [...unreached.values()] };
cov.charters = [...charters.values()].sort((a, b) => String(a.id).localeCompare(String(b.id)));
const sum = (o, k) => Object.values(o).reduce((a, x) => a + (x[k] || 0), 0);
cov.forms = { found: sum(formCounts, 'found'), fields: sum(formCounts, 'fields'), fields_tested: sum(formCounts, 'fields_tested'), per_batch: formCounts };
cov.api_endpoints = { found: Math.max(0, ...Object.values(apiCounts).map(x => x.found || 0)), probed: sum(apiCounts, 'probed'), per_batch: apiCounts };
cov.forms.note = 'Sums of per-batch counts; a form explored by two batches is counted twice.';

// ---- segments
const segOut = P('segments'); fs.mkdirSync(segOut, { recursive: true });
const segments = [];
for (const b of batches) {
  const d = path.join(batchDir, b, 'segments'); if (!fs.existsSync(d)) continue;
  for (const f of fs.readdirSync(d).filter(f => f.endsWith('.json'))) {
    const s = read(path.join(d, f), {}), target = path.join(segOut, f), prev = read(target, null);
    const merged = prev ? { ...prev, evidence: uniq([...evIn(prev), ...evIn(s)]), batches: uniq([...arr(prev.batches), b]), merged_from: [...arr(prev.merged_from), s] }
      : { segment_id: f.replace(/\.json$/, ''), ...s, batch: b };
    write(target, merged); segments.push(f);
  }
}

// ---- business rules observed (per batch -> one list; same obr_id: the later batch wins)
const obrFile = P('output', 'business_rules_observed.json');
const obr = new Map(arr(read(obrFile, [])).map(r => [r.obr_id, r]));
for (const b of batches) for (const r of arr(read(path.join(batchDir, b, 'business_rules_observed.json'), []))) obr.set(r.obr_id, { ...r, batch: b });
const obrList = [...obr.values()].sort((a, b) => String(a.obr_id).localeCompare(String(b.obr_id), undefined, { numeric: true }));
if (obrList.length) write(obrFile, obrList);

// ---- summary
// earlier batches whose folders are gone (e.g. a follow-up merged later) keep their summary entries
const prevSummary = read(P('output', 'explorer_summary.json'), {});
const earlier = arr(prevSummary.per_batch).filter(s => s && s.batch && !batches.includes(s.batch));
const summaries = [...earlier, ...batches.map(b => ({ batch: b, ...read(path.join(batchDir, b, 'explorer_summary.json'), {}) }))];
const allBatches = uniq([...arr(prevSummary.batches), ...batches]);
const cited = uniq([...evIn(graph), ...evIn(cov), ...evIn(obrList), ...segments.flatMap(f => evIn(read(path.join(segOut, f), {})))]);
const missing = cited.filter(id => !evIds.has(id));
const noScreenshot = evidence.filter(e => e.screenshot && !fs.existsSync(P(e.screenshot))).map(e => e.evidence_id);
const maxN = Math.max(0, ...evidence.map(e => +e.evidence_id.slice(3)));
const gaps = []; for (let i = 1; i <= maxN; i++) { const id = 'EV-' + String(i).padStart(4, '0'); if (!evIds.has(id)) gaps.push(id); }
const summary = { run_id: runId, batches: allBatches, evidence_items: evidence.length, evidence_blocked: evidence.filter(e => e.blocked).length,
  evidence_with_driver_error: evidence.filter(e => e.driver_error).length,
  screens_visited: cov.screens.visited, screens_unreached: cov.screens.unreached.length, charters: cov.charters.map(c => ({ id: c.id, status: c.status, remaining: c.remaining })),
  anomalies: summaries.flatMap(s => arr(s.anomalies).map(a => (typeof a === 'string' ? { text: a } : a)).map(a => ({ ...a, batch: s.batch }))),
  per_batch: summaries };
write(P('output', 'behavior_graph.json'), graph);
write(P('output', 'behavior_graph_coverage.json'), cov);
write(P('output', 'explorer_summary.json'), summary);
const report = { run_id: runId, batches: allBatches, merged_now: batches, nodes: graph.nodes.length, edges: graph.edges.length, segments: segments.length, business_rules_observed: obrList.length, screens_items: cov.screens.items.length,
  role_matrix_rows: cov.role_matrix.length, evidence_items: evidence.length, cited_evidence: cited.length, cited_but_missing: missing,
  evidence_number_gaps: gaps, screenshots_missing: noScreenshot };
write(P('output', 'merge_report.json'), report);
console.log(JSON.stringify(report, null, 2));
process.exitCode = missing.length ? 1 : 0;
