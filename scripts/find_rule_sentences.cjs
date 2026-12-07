// List every source sentence containing rule language, and check that each one is accounted for.
// Node stand-in for scripts/find_rule_sentences.py. No dependencies.
//
// List:  node scripts/find_rule_sentences.cjs [blocks=baseline/parsed_blocks.json] [out=baseline/rule_sentences.json]
// Check: node scripts/find_rule_sentences.cjs --check [--baseline baseline/baseline_draft.json]
//          [--summary baseline/extractor_summary.json] [--sentences baseline/rule_sentences.json]
//        Every rule sentence must be mapped to >= 1 requirement or listed in the summary's
//        `skipped_sentences` ({sentence_id, reason}) with a valid reason. Exit 1 if not.
//
// A sentence is a rule sentence if it contains rule language (list below), or if it is a table row
// or an acceptance criterion (those carry rules without rule words: "Loan amount | Min 50,000").
// sentence_id = "RS-" + sha1(doc + location + sentence): stable while the document is unchanged.
//
// "Mapped" means a requirement citing the same doc has a `source_text` containing the sentence, or one
// citing the same doc + location has a `source_text` (at least 12 characters) that the sentence contains.
// Comparison is after whitespace normalization only; wording must otherwise be verbatim.
const fs = require('fs'), path = require('path'), crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const RULE_PATTERNS = [
  'shall(?: not)?', 'must(?: not)?', 'should(?: not)?', 'can(?:not| not)?', "can't", 'may(?: not)?', 'will not', "won't",
  'only', 'at least', 'at most', 'up to', 'no more than', 'no less than', 'more than', 'less than', 'fewer than',
  'greater than', 'between', 'above', 'below', 'exceed(?:s|ing)?', 'maximum', 'minimum', 'max', 'min', 'limit(?:ed|s)?',
  'needs?', 'TBD', 'TBC', 'TODO', 'to be (?:confirmed|decided|defined)',
  'required', 'requires?', 'mandatory', 'optional', 'allowed', 'not allowed', 'permitted', 'not permitted',
  'when', 'whenever', 'if', 'unless', 'until', 'before', 'after', 'within',
];
// Rules without rule words: numeric ranges ("12 to 60 months", "1-50") and format/unit wording.
const EXTRA_RE = /(\d[\d,.]*\s*(?:to|–|—|-)\s*[₹$€£]?\d)|\b(format|digits?|characters?|decimal|whole (?:number|rupees?)|numeric|alphanumeric|uppercase|lowercase|valid(?:ated|ation)?|expires?|unique)\b/gi;
const RULE_RE = new RegExp(`(?<![\\p{L}\\p{N}])(${RULE_PATTERNS.join('|')})(?![\\p{L}\\p{N}])`, 'giu');
const SKIP_REASONS = /^(background|non_requirement|out_of_scope|duplicate_of:\S+)$/;
const ABBREV = ['e.g.', 'i.e.', 'etc.', 'vs.', 'approx.', 'incl.', 'no.', 'nos.', 'mr.', 'ms.', 'dr.', 'fig.', 'sec.', 'ref.', 'max.', 'min.'];

const norm = s => String(s || '').replace(/ /g, ' ').replace(/\s+/g, ' ').trim();
const sha = s => crypto.createHash('sha1').update(s).digest('hex').slice(0, 12);
const readJson = f => JSON.parse(fs.readFileSync(path.resolve(ROOT, f), 'utf8'));

function splitSentences(text) {
  const out = [];
  for (const line of String(text).split(/\n+/)) {
    let s = line;
    // Protect abbreviation dots so "e.g. Aadhaar" doesn't end a sentence.
    ABBREV.forEach(a => { s = s.replace(new RegExp(`(?<!\\p{L})${a.replace(/\./g, '\\.')}`, 'giu'), m => m.replace(/\./g, '\u0000')); });
    for (const part of s.split(/(?<=[.!?;])\s+(?=["'(\[]?[\p{Lu}\p{N}₹$€£])/u)) {
      const restored = part.replace(/\u0000/g, '.').trim();
      if (restored) out.push(restored);
    }
  }
  return out;
}

function listRuleSentences(blocksFile) {
  const { blocks } = readJson(blocksFile);
  const out = [];
  for (const b of blocks) {
    if (b.kind === 'heading') continue;
    const whole = b.kind === 'table_row' || b.kind === 'acceptance_criterion';
    const sentences = whole ? [b.text] : splitSentences(b.text);
    for (const text of sentences) {
      const keywords = [...new Set([...text.matchAll(RULE_RE)].map(m => m[1].toLowerCase()).concat([...text.matchAll(EXTRA_RE)].map(m => (m[1] ? "range" : m[2].toLowerCase()))))];
      if (!keywords.length && !whole) continue;
      out.push({ sentence_id: 'RS-' + sha(`${b.doc}\u0000${b.location}\u0000${text}`), block_id: b.block_id, doc: b.doc,
        location: b.location, story_id: b.story_id, kind: b.kind, text, keywords, why: keywords.length ? 'rule_language' : b.kind });
    }
  }
  return out;
}

function check(opts) {
  const sentences = readJson(opts.sentences);
  const raw = readJson(opts.baseline), reqs = Array.isArray(raw) ? raw : raw.requirements || [];
  const summary = fs.existsSync(path.resolve(ROOT, opts.summary)) ? readJson(opts.summary) : {};
  const skipped = summary.skipped_sentences || [];
  const known = new Set(sentences.map(s => s.sentence_id));
  const invalidSkips = skipped.filter(s => !known.has(s.sentence_id) || !SKIP_REASONS.test(s.reason || ''))
    .map(s => ({ ...s, problem: !known.has(s.sentence_id) ? 'unknown sentence_id' : 'invalid reason' }));
  const skipById = new Map(skipped.filter(s => known.has(s.sentence_id) && SKIP_REASONS.test(s.reason || '')).map(s => [s.sentence_id, s]));
  const result = { total: sentences.length, mapped: 0, skipped: 0, unmapped: [], invalid_skips: invalidSkips, mapped_and_skipped: [] };
  for (const s of sentences) {
    const st = norm(s.text);
    const reqIds = reqs.filter(r => {
      const src = norm(r.source_text);
      if (!src) return false;
      const srcs = [].concat(r.source || []).filter(Boolean);
      const sameDoc = srcs.some(x => x.doc === s.doc), sameLoc = srcs.some(x => x.doc === s.doc && norm(x.location) === norm(s.location));
      // The requirement must cite this sentence's document; a partial quote must also cite its exact location.
      return (sameDoc && src.includes(st)) || (sameLoc && src.length >= 12 && st.includes(src));
    }).map(r => r.req_id);
    if (reqIds.length) { result.mapped++; if (skipById.has(s.sentence_id)) result.mapped_and_skipped.push(s.sentence_id); }
    else if (skipById.has(s.sentence_id)) result.skipped++;
    else result.unmapped.push({ sentence_id: s.sentence_id, doc: s.doc, location: s.location, text: s.text });
  }
  result.ok = !result.unmapped.length && !invalidSkips.length;
  return result;
}

const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(name); if (i < 0) return def; const v = args[i + 1]; args.splice(i, 2); return v; };
if (args.includes('--check')) {
  args.splice(args.indexOf('--check'), 1);
  const r = check({ baseline: opt('--baseline', 'baseline/baseline_draft.json'), summary: opt('--summary', 'baseline/extractor_summary.json'),
    sentences: opt('--sentences', 'baseline/rule_sentences.json') });
  console.log(JSON.stringify(r, null, 2));
  process.exit(r.ok ? 0 : 1);
} else {
  const blocksFile = args[0] || 'baseline/parsed_blocks.json', outFile = path.resolve(ROOT, args[1] || 'baseline/rule_sentences.json');
  const list = listRuleSentences(blocksFile);
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, JSON.stringify(list, null, 2));
  const byWhy = list.reduce((a, s) => (a[s.why] = (a[s.why] || 0) + 1, a), {});
  console.log(JSON.stringify({ output: path.relative(ROOT, outFile), rule_sentences: list.length, by_reason: byWhy }, null, 2));
}
