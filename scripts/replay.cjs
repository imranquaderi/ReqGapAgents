// Replay evidence by re-running the recorded exploration charters in fresh browser contexts.
// Usage: node scripts/replay.cjs <EV-ID ...|all> [--runs N]   (default: run_config.replay.runs, else 1)
// Each run is a full, independent execution of scripts/explore.cjs into a temp folder (fresh browser
// context per charter = seeded data reset). Evidence is matched by charter name + occurrence, then
// the `observed` values are compared after normalizing changing values (timestamps, relative ages).
// Prints JSON: { runs, results: [{evidence_id, charter, runs, passed, errors, status, diffs}] }
const { execFile } = require('child_process');
const fs = require('fs'), path = require('path'), os = require('os');

const ROOT = path.resolve(__dirname, '..');
const args = process.argv.slice(2);
let runs = (() => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'run_config.json'), 'utf8')).replay.runs || 1; } catch { return 1; } })();
const ri = args.indexOf('--runs'); if (ri >= 0) { runs = +args[ri + 1]; args.splice(ri, 2); }
const original = JSON.parse(fs.readFileSync(path.join(ROOT, 'evidence/index.json'), 'utf8'));
const wanted = args.length === 0 || args.includes('all') ? original.map(e => e.evidence_id) : args;
const unknown = wanted.filter(id => !original.some(e => e.evidence_id === id));

function keyed(list) { const seen = {}, m = {}; for (const e of list) { const k = e.charter + '#' + (seen[e.charter] = (seen[e.charter] || 0) + 1); m[k] = e; } return m; }
function keyOf(list, id) { const seen = {}; for (const e of list) { const k = e.charter + '#' + (seen[e.charter] = (seen[e.charter] || 0) + 1); if (e.evidence_id === id) return k; } }
function norm(v) {
  if (typeof v === 'string') return v
    .replace(/\d{1,2} [A-Z][a-z]{2} \d{4}, \d{1,2}:\d{2} ?[ap]m/gi, '<DATETIME>')
    .replace(/\d{1,2}\/\d{1,2}\/\d{2,4},? \d{1,2}:\d{2} ?[ap]m/gi, '<DATETIME>')
    .replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, '<ISO>')
    .replace(/(^|\s)(<1h|\d+h|\d+d)(?=\s)/g, '$1<AGE>');
  if (typeof v === 'number' && v > 1e12 && v < 1e13) return '<EPOCH_MS>'; // Date.now()-style timestamps
  if (Array.isArray(v)) return v.map(norm);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, norm(x)]));
  return v;
}
function diff(a, b, p = '') {
  if (JSON.stringify(a) === JSON.stringify(b)) return [];
  if (a && b && typeof a === 'object' && typeof b === 'object' && !Array.isArray(a)) {
    return [...new Set([...Object.keys(a), ...Object.keys(b)])].flatMap(k => diff(a[k], b[k], p ? p + '.' + k : k));
  }
  return [{ path: p, recorded: a, replayed: b }];
}

function oneRun() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-'));
  return new Promise(resolve => execFile(process.execPath, [path.join(__dirname, 'explore.cjs'), dir], { timeout: 540000 }, (e, _out, stderr) => {
    let list = [], explorerErrors = [];
    try { list = JSON.parse(fs.readFileSync(path.join(dir, 'evidence/index.json'), 'utf8')); explorerErrors = JSON.parse(fs.readFileSync(path.join(dir, 'run_config.json'), 'utf8')).explorer_errors || []; } catch {}
    resolve({ ok: !e, err: e ? String(stderr || e).slice(0, 300) : null, map: keyed(list), explorerErrors });
  }));
}

(async () => {
const runOutputs = await Promise.all(Array.from({ length: runs }, oneRun)); // independent runs in parallel

const results = wanted.filter(id => !unknown.includes(id)).map(id => {
  const rec = original.find(e => e.evidence_id === id); const k = keyOf(original, id);
  let passed = 0, errors = 0; const diffs = [];
  runOutputs.forEach((ro, i) => {
    const rep = ro.map[k];
    if (!rep) { errors++; diffs.push({ run: i + 1, replay_error: ro.err || 'evidence not produced (charter failed: ' + JSON.stringify(ro.explorerErrors).slice(0, 200) + ')' }); return; }
    const d = diff(norm(rec.observed), norm(rep.observed));
    if (d.length === 0) passed++; else diffs.push({ run: i + 1, differences: d.slice(0, 10) });
  });
  const valid = runs - errors;
  const status = errors === runs ? 'replay_error' : passed === valid ? (errors ? 'reproducible_with_errors' : 'reproducible') : passed === 0 ? 'not_reproducible' : 'flaky';
  return { evidence_id: id, charter: rec.charter, runs, passed, errors, status, diffs };
});
console.log(JSON.stringify({ runs, unknown_evidence_ids: unknown, results }, null, 2));
})();
