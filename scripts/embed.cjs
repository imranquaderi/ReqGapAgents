// Create embeddings for baseline requirements (normalized statement + verbatim source_text).
// Node stand-in for scripts/embed.py.
// Usage: node scripts/embed.cjs [baseline=baseline/baseline_draft.json] [out=baseline/embeddings.json]
//
// Vectors go to a separate file keyed by req_id, so the baseline stays readable for QA review.
// Unchanged text (same text_sha + same model) reuses the stored vector, so re-runs are cheap and stable.
//
// Providers (run_config.json -> "embedding"):
//   local  (default): "local-hash-v1", a deterministic hashed bag of words + word bigrams + character
//          trigrams, offline. It catches shared wording and spelling variants, NOT meaning
//          ("basket" vs "cart" won't match): retrieval relies on glossary expansion for synonyms.
//   voyage: Voyage AI embeddings API (semantic). Sends client document text to an external service,
//          so it runs only if run_config.json has "embedding": {"provider": "voyage",
//          "model": "voyage-3.5", "allow_external_send": true} AND VOYAGE_API_KEY is set.
// Other code (e.g. retrieval) must embed queries with the same provider: use
//   const { embedTexts } = require('./embed.cjs'); await embedTexts(texts, cfg, 'query')
const fs = require('fs'), path = require('path'), crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const LOCAL_DIM = 1024;

function loadConfig() {
  const f = path.join(ROOT, 'run_config.json');
  const cfg = fs.existsSync(f) ? (JSON.parse(fs.readFileSync(f, 'utf8')).embedding || {}) : {};
  return { provider: cfg.provider || 'local', model: cfg.model || (cfg.provider === 'voyage' ? 'voyage-3.5' : 'local-hash-v1'),
    allow_external_send: cfg.allow_external_send === true };
}

function fnv1a(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return h >>> 0;
}
function localEmbed(text) {
  const v = new Float64Array(LOCAL_DIM);
  const words = (String(text).toLowerCase().normalize('NFKC').match(/[\p{L}\p{N}]+(?:[.,][\p{N}]+)*/gu) || []);
  const feats = [];
  words.forEach((w, i) => {
    feats.push(['w:' + w, 1.0]);
    if (i) feats.push([`b:${words[i - 1]} ${w}`, 0.5]);
    const p = `#${w}#`;
    for (let j = 0; j + 3 <= p.length; j++) feats.push(['c:' + p.slice(j, j + 3), 0.25]);
  });
  const counts = new Map();
  for (const [f, wt] of feats) counts.set(f, (counts.get(f) || 0) + wt);
  for (const [f, c] of counts) { const h = fnv1a(f); v[h % LOCAL_DIM] += (h & 0x80000000 ? -1 : 1) * (1 + Math.log(c)); }
  const n = Math.hypot(...v) || 1;
  return Array.from(v, x => +(x / n).toFixed(5));
}

async function voyageEmbed(texts, model, inputType) {
  const key = process.env.VOYAGE_API_KEY;
  if (!key) throw new Error('VOYAGE_API_KEY is not set');
  const out = [];
  for (let i = 0; i < texts.length; i += 64) {
    const res = await fetch('https://api.voyageai.com/v1/embeddings', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({ input: texts.slice(i, i + 64), model, input_type: inputType }),
    });
    if (!res.ok) throw new Error(`Voyage API ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const body = await res.json();
    out.push(...body.data.sort((a, b) => a.index - b.index).map(d => d.embedding.map(x => +x.toFixed(6))));
  }
  return out;
}

async function embedTexts(texts, cfg = loadConfig(), inputType = 'document') {
  if (cfg.provider === 'local') return texts.map(localEmbed);
  if (cfg.provider === 'voyage') {
    if (!cfg.allow_external_send) throw new Error('embedding.provider is "voyage" but embedding.allow_external_send is not true in run_config.json; client text would leave this machine');
    return voyageEmbed(texts, cfg.model, inputType);
  }
  throw new Error(`unknown embedding provider "${cfg.provider}"`);
}
const embedInput = r => `${String(r.statement || '').trim()}\n${String(r.source_text || '').trim()}`;

async function main() {
  const inFile = path.resolve(ROOT, process.argv[2] || 'baseline/baseline_draft.json');
  const outFile = path.resolve(ROOT, process.argv[3] || 'baseline/embeddings.json');
  const raw = JSON.parse(fs.readFileSync(inFile, 'utf8'));
  const reqs = Array.isArray(raw) ? raw : raw.requirements || [];
  const problems = reqs.filter(r => !r.req_id || !(r.statement || r.source_text)).map(r => r.req_id || '(no req_id)');
  if (problems.length) { console.error(`requirements without req_id or text: ${problems.join(', ')}`); process.exit(1); }
  const dupIds = reqs.map(r => r.req_id).filter((id, i, a) => a.indexOf(id) !== i);
  if (dupIds.length) { console.error(`duplicate req_id(s): ${[...new Set(dupIds)].join(', ')}`); process.exit(1); }

  const cfg = loadConfig();
  const prev = fs.existsSync(outFile) ? JSON.parse(fs.readFileSync(outFile, 'utf8')) : null;
  const cache = new Map(prev && prev.provider === cfg.provider && prev.model === cfg.model ? prev.items.map(it => [it.req_id + '\u0000' + it.text_sha, it.vector]) : []);
  const items = reqs.map(r => { const text = embedInput(r); return { req_id: r.req_id, text_sha: crypto.createHash('sha1').update(text).digest('hex').slice(0, 16), text }; });
  const todo = items.filter(it => !cache.has(it.req_id + '\u0000' + it.text_sha));
  const vecs = await embedTexts(todo.map(it => it.text), cfg, 'document');
  todo.forEach((it, i) => cache.set(it.req_id + '\u0000' + it.text_sha, vecs[i]));
  const outItems = items.map(it => ({ req_id: it.req_id, text_sha: it.text_sha, vector: cache.get(it.req_id + '\u0000' + it.text_sha) }));
  const dim = outItems.length ? outItems[0].vector.length : (cfg.provider === 'local' ? LOCAL_DIM : null);
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, JSON.stringify({ provider: cfg.provider, model: cfg.model, dim, input: 'statement + "\\n" + source_text',
    source: path.relative(ROOT, inFile).split(path.sep).join('/'), created_at: new Date().toISOString(), items: outItems }));
  console.log(JSON.stringify({ output: path.relative(ROOT, outFile), provider: cfg.provider, model: cfg.model, dim,
    requirements: items.length, embedded: todo.length, reused: items.length - todo.length }, null, 2));
}

module.exports = { embedTexts, localEmbed, loadConfig, embedInput };
if (require.main === module) main().catch(e => { console.error(e.message); process.exit(1); });
