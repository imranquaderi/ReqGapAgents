// Run folders: keep each run's files apart (runs/RUN-####/), with the baseline shared.
//
// Layout. Shared, at the project root: baseline/, templates/, client_docs/, scripts/, .claude/.
// Per run, in the run folder: run_config.json, charters/, evidence/, segments/, nfr/, output/,
// session_reports/, sessions/, .driver/. The project root itself is the "legacy" run folder (RUN-0001).
//
// Choosing a run: --run <dir> on a script, or the GAP_RUN environment variable (relative to the
// project root), read by explorer_driver.cjs, retrieve, conflict_rules and validate_outputs.cjs.
//   PowerShell: $env:GAP_RUN = "runs/RUN-0003"      bash: export GAP_RUN=runs/RUN-0003
//
// Usage:
//   node scripts/run_folder.cjs new RUN-0003 [--from runs/RUN-0002] [--copy-charters]
//        create runs/RUN-0003 with a copy of a run_config.json (default: the project root's), run_id set
//   node scripts/run_folder.cjs status [runs/RUN-0002]     which stage outputs exist, and which stages can start
//   node scripts/run_folder.cjs list                        all run folders with their status line
const fs = require('fs'), path = require('path');

const ROOT = path.resolve(__dirname, '..');
const RUN_DIRS = ['charters', 'evidence/screens', 'evidence/dom', 'evidence/nfr', 'segments', 'nfr', 'output', 'session_reports'];

// One place that says where a run lives. Used by validate_outputs.cjs.
function resolveRun(arg) {
  const r = arg && arg !== true ? arg : process.env.GAP_RUN;
  return r ? path.resolve(ROOT, r) : ROOT;
}
const rel = p => path.relative(ROOT, p).split(path.sep).join('/') || '.';

// What each stage reads and writes. `shared: true` files are at the project root, others in the run.
const STAGES = [
  { stage: 'extractor', outputs: [
    { f: 'baseline/baseline_draft.json', shared: true }, { f: 'baseline/review_sheet.csv', shared: true },
    { f: 'baseline/ambiguities.json', shared: true }, { f: 'baseline/glossary.json', shared: true },
    { f: 'baseline/nfr_thresholds.json', shared: true }, { f: 'baseline/verification_targets.json', shared: true },
    { f: 'baseline/embeddings.json', shared: true }] },
  { stage: 'qa_signoff', outputs: [{ f: 'baseline/baseline.json', shared: true }, { f: 'baseline/approval.json', shared: true }] },
  { stage: 'explorer', outputs: [
    { f: 'run_config.json' }, { f: 'charters', dir: true }, { f: 'evidence/index.json' }, { f: 'segments', dir: true },
    { f: 'output/behavior_graph.json' }, { f: 'output/behavior_graph_coverage.json' }, { f: 'nfr/results.json', optional: true },
    { f: 'output/explorer_summary.json' }] },
  { stage: 'synthesizer', outputs: [{ f: 'output/discovered_requirements.json' }, { f: 'output/synthesizer_summary.json' }] },
  { stage: 'verifier', outputs: [{ f: 'output/verification.json' }, { f: 'output/verifier_summary.json' }] },
  { stage: 'auditor', outputs: [{ f: 'output/gap_labels.json' }, { f: 'output/reverse_coverage.json' }, { f: 'output/auditor_summary.json' }] },
  { stage: 'writer', outputs: [{ f: 'output/drafts.json' }, { f: 'output/writer_summary.json' }] },
];

function count(p) {
  try {
    if (fs.statSync(p).isDirectory()) return { files: fs.readdirSync(p).filter(x => !x.startsWith('.')).length };
    if (p.endsWith('.json')) { const j = JSON.parse(fs.readFileSync(p, 'utf8')); return Array.isArray(j) ? { items: j.length } : {}; }
    return {};
  } catch (e) { return { unreadable: e.message.slice(0, 120) }; }
}

function status(runDir) {
  const stages = STAGES.map(s => {
    const files = s.outputs.map(o => {
      const p = o.shared ? path.join(ROOT, o.f) : path.join(runDir, o.f);
      const exists = fs.existsSync(p) && (!o.dir || fs.readdirSync(p).length > 0);
      return { file: rel(p), exists, optional: !!o.optional, ...(exists ? count(p) : {}) };
    });
    const req = files.filter(f => !f.optional), n = req.filter(f => f.exists).length;
    return { stage: s.stage, state: n === req.length ? 'done' : n ? 'partial' : 'not_started', files };
  });
  const cfg = (() => { try { return JSON.parse(fs.readFileSync(path.join(runDir, 'run_config.json'), 'utf8')); } catch { return null; } })();
  // stages not done whose prerequisites are done (file presence only; validate_outputs --ready checks content)
  const { NEEDS } = require('./validate_outputs.cjs');
  const done = new Set(stages.filter(s => s.state === 'done').map(s => s.stage));
  const canStart = stages.filter(s => !done.has(s.stage) && NEEDS[s.stage].every(n => done.has(n))).map(s => s.stage);
  return {
    run_dir: rel(runDir), run_id: cfg && cfg.run_id || null,
    legacy_root_run: runDir === ROOT,
    can_start: canStart,
    stages: stages.map(s => ({ stage: s.stage, state: s.state, missing: s.files.filter(f => !f.exists).map(f => f.file + (f.optional ? ' (optional)' : '')),
      present: s.files.filter(f => f.exists).map(f => ({ file: f.file, ...(f.items != null ? { items: f.items } : {}), ...(f.files != null ? { files: f.files } : {}), ...(f.unreadable ? { unreadable: f.unreadable } : {}) })) })),
    use: runDir === ROOT ? 'GAP_RUN unset (project root)' : { powershell: `$env:GAP_RUN = "${rel(runDir)}"`, bash: `export GAP_RUN=${rel(runDir)}` },
    check: `node scripts/validate_outputs.cjs --run ${rel(runDir)}`,
  };
}

function newRun(id, a) {
  if (!/^RUN-\d{4,}$/.test(id || '')) return { ok: false, error: 'give a run ID like RUN-0003' };
  const dir = path.join(ROOT, 'runs', id);
  if (fs.existsSync(dir)) return { ok: false, error: `${rel(dir)} already exists (never reused: runs are kept as evidence)` };
  const from = a.from ? path.resolve(ROOT, a.from) : ROOT;
  const cfgPath = path.join(from, 'run_config.json');
  let cfg;
  try { cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')); } catch (e) { return { ok: false, error: `can't read ${rel(cfgPath)}: ${e.message}` }; }
  // the only exception to "test environments only": a live public site explored read-only (driver blocks every non-GET request)
  const readOnlyLive = cfg.environment === 'production_readonly' && cfg.read_only === true;
  if (cfg.environment !== 'test' && !readOnlyLive) return { ok: false, error: `${rel(cfgPath)} has environment ${JSON.stringify(cfg.environment)}; only "test" runs are allowed` };
  cfg.run_id = id;
  if ('explorer_errors' in cfg) cfg.explorer_errors = [];
  for (const d of RUN_DIRS) fs.mkdirSync(path.join(dir, d), { recursive: true });
  fs.writeFileSync(path.join(dir, 'run_config.json'), JSON.stringify(cfg, null, 2) + '\n');
  const copied = [];
  if (a.copyCharters) {
    const src = path.join(from, 'charters');
    if (fs.existsSync(src)) for (const f of fs.readdirSync(src).filter(x => x.endsWith('.json'))) { fs.copyFileSync(path.join(src, f), path.join(dir, 'charters', f)); copied.push(f); }
  }
  const notes = [];
  if (!cfg.nfr) notes.push('run_config has no "nfr" block: driver defaults apply');
  if (!cfg.spec_conventions) notes.push('run_config has no "spec_conventions": modal verbs kept as written, no document precedence');
  return { ok: true, created: rel(dir), run_config_from: rel(cfgPath), charters_copied: copied, notes,
    use: { powershell: `$env:GAP_RUN = "${rel(dir)}"`, bash: `export GAP_RUN=${rel(dir)}` } };
}

function parseArgs(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) { o._.push(argv[i]); continue; }
    const k = argv[i].slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) o[k] = argv[++i]; else o[k] = true;
  }
  return o;
}
const print = o => process.stdout.write(JSON.stringify(o, null, 2) + '\n');

function main(argv = process.argv.slice(2)) {
  const a = parseArgs(argv);
  const [cmd, arg] = a._;
  if (cmd === 'new') { const r = newRun(arg, a); print(r); return r.ok ? 0 : 1; }
  if (cmd === 'status') {
    const dir = resolveRun(arg || a.run);
    if (!fs.existsSync(dir)) { print({ ok: false, error: `${rel(dir)} does not exist` }); return 2; }
    print(status(dir)); return 0;
  }
  if (cmd === 'list') {
    const runsDir = path.join(ROOT, 'runs');
    const dirs = [ROOT, ...(fs.existsSync(runsDir) ? fs.readdirSync(runsDir).map(d => path.join(runsDir, d)).filter(d => fs.statSync(d).isDirectory()).sort() : [])];
    print(dirs.map(d => { const s = status(d); return { run_dir: s.run_dir, run_id: s.run_id, can_start: s.can_start,
      stages: Object.fromEntries(s.stages.map(x => [x.stage, x.state])) }; }));
    return 0;
  }
  process.stderr.write('usage: run_folder.cjs new RUN-#### [--from DIR] [--copy-charters] | status [DIR] | list\n');
  return 2;
}

module.exports = { resolveRun, status, STAGES, ROOT };
if (require.main === module) process.exitCode = main();
