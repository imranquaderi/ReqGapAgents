// Parse client documents into structured blocks with stable IDs and source locations.
// Node stand-in for scripts/parse_docs.py (Python isn't installed on the dev machine). No dependencies.
// Usage: node scripts/parse_docs.cjs [input_dir=client_docs] [output=baseline/parsed_blocks.json]
//
// Supported: .md/.markdown/.txt, .csv (spreadsheets, Jira CSV export), .docx, .xlsx.
// Everything else (PDF, images, .doc, .pptx, ...) and anything embedded (images, diagrams, objects)
// goes to `unprocessed_sources` for a human: content is never guessed.
//
// Block: {block_id, doc, doc_hash, kind, location, section_path, story_id, client_id, text, raw?, cells?}
//   kind: heading | paragraph | list_item | acceptance_criterion | table_row
//   block_id = "B-" + sha1(doc + location + text): unchanged documents -> unchanged IDs.
//   story_id: nearest client ID (US-07, FR-3.2, LOAN-112) from an enclosing heading/paragraph/row.
//   table_row text = "Header: value | Header: value"; each row is its own source.
const fs = require('fs'), path = require('path'), crypto = require('crypto'), zlib = require('zlib');

const ROOT = path.resolve(__dirname, '..');
const inDir = path.resolve(ROOT, process.argv[2] || 'client_docs');
const outFile = path.resolve(ROOT, process.argv[3] || 'baseline/parsed_blocks.json');

const ID_RE = /^(?:\*\*|__)?\[?([A-Z][A-Z0-9]{0,9}-[A-Z]{0,3}\d+(?:\.\d+)*)\]?\b/;  // US-07, FR-3.2, LOAN-112, BR-H01
const AC_RE = /^(?:#+\s*)?(?:\*\*|__)?acceptance\s+criteria\b/i;
const ID_COLS = /^(id|key|issue key|issue id|story id|story|req(uirement)? ?id|ref(erence)?|ticket)$/i;
const sha = (s, n) => crypto.createHash('sha1').update(s).digest('hex').slice(0, n);
const clean = s => s.replace(/ /g, ' ').replace(/[ \t]+/g, ' ').trim();

// ---------- block builder (shared by all formats) ----------
function makeCollector(doc, docHash) {
  const blocks = [];
  const st = { path: [], levels: [], story: null, storyLevel: 99, ac: false };
  return {
    blocks,
    heading(level, text, location) {
      while (st.levels.length && st.levels[st.levels.length - 1] >= level) { st.levels.pop(); st.path.pop(); }
      if (level <= st.storyLevel) { st.story = null; st.storyLevel = 99; }
      st.ac = AC_RE.test(text);
      const id = (text.match(ID_RE) || [])[1];
      if (id) { st.story = id; st.storyLevel = level; }
      this.add('heading', text, location, { client_id: id || null });
      st.levels.push(level); st.path.push(text);
    },
    add(kind, text, location, extra = {}) {
      text = clean(text);
      if (!text) return;
      if (kind !== 'heading' && kind !== 'table_row') {
        const id = (text.match(ID_RE) || [])[1];
        if (id && kind === 'paragraph') { st.story = id; st.ac = false; extra.client_id = id; }
        if (AC_RE.test(text)) { st.ac = true; }
        else {
          if (/^(?:\*\*|__)?given\b/i.test(text)) st.ac = true;  // Given/When/Then block until the next heading
          if (st.ac) kind = 'acceptance_criterion';
        }
      }
      const loc = [...st.path, location].join(' / ');
      blocks.push({
        block_id: 'B-' + sha(doc + '\u0000' + loc + '\u0000' + text, 12), doc, doc_hash: docHash, kind,
        location: loc, section_path: [...st.path], story_id: extra.client_id || st.story || null,
        client_id: extra.client_id || null, text, ...(extra.raw && extra.raw !== text ? { raw: extra.raw } : {}),
        ...(extra.cells ? { cells: extra.cells } : {}),
      });
    },
    tableRows(rows, locPrefix) {
      // rows: array of string arrays. First non-empty row = header.
      const nonEmpty = rows.map((r, i) => ({ r, i })).filter(x => x.r.some(c => clean(c)));
      if (!nonEmpty.length) return;
      const width = Math.max(...nonEmpty.map(x => x.r.length));  // never drop cells beyond the header
      const header = Array.from({ length: width }, (_, i) => clean(nonEmpty[0].r[i] || '') || `Column ${i + 1}`);
      const idCol = header.findIndex(h => ID_COLS.test(h));
      for (const { r, i } of nonEmpty.slice(1)) {
        const cells = {};
        header.forEach((h, j) => { const v = clean(r[j] || ''); if (v) cells[h] = cells[h] ? cells[h] + '; ' + v : v; });
        const text = Object.entries(cells).map(([h, v]) => `${h}: ${v}`).join(' | ');
        const id = idCol >= 0 ? (clean(r[idCol] || '').match(ID_RE) || [])[1] : null;
        this.add('table_row', text, `${locPrefix}row ${i + 1}`, { cells, client_id: id || null });
      }
    },
  };
}

// ---------- Markdown / text ----------
function stripMd(s) {
  return s.replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__)(.+?)\1/g, '$2').replace(/(^|[^\w*])[*_](\S.*?\S|\S)[*_](?=[^\w*]|$)/g, '$1$2')
    .replace(/`([^`]*)`/g, '$1').replace(/<[^>]+>/g, '');
}
function parseMarkdown(doc, text, c, unprocessed) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  let para = [], paraStart = 0, table = [], tableStart = 0, tableNo = 0, fence = false;
  const flushPara = () => { if (para.length) { const raw = para.join(' '); c.add('paragraph', stripMd(raw), `line ${paraStart}`, { raw }); } para = []; };
  const flushTable = () => {
    if (table.length) { tableNo++; c.tableRows(table.map(r => r.map(stripMd)), `table ${tableNo} (line ${tableStart}) / `); }
    table = [];
  };
  lines.forEach((line, idx) => {
    const n = idx + 1, t = line.trim();
    if (/^(```|~~~)/.test(t)) { flushPara(); flushTable(); fence = !fence; return; }
    if (fence) { c.add('paragraph', t, `line ${n}`); return; }
    for (const m of t.matchAll(/!\[([^\]]*)\]\(([^)]*)\)/g))
      unprocessed.push({ doc, location: `line ${n}`, kind: 'image', ref: m[2], alt: m[1], reason: 'image content not parsed' });
    if (/^\|.*\|$/.test(t)) {
      flushPara();
      if (!table.length) tableStart = n;
      if (!/^\|[\s:|-]+\|$/.test(t)) table.push(t.slice(1, -1).split(/(?<!\\)\|/).map(x => x.replace(/\\\|/g, '|')));
      return;
    }
    flushTable();
    let m;
    if (!t) return flushPara();
    if ((m = t.match(/^(#{1,6})\s+(.*?)\s*#*$/))) { flushPara(); return c.heading(m[1].length, stripMd(m[2]), `line ${n}`); }
    if ((m = t.match(/^(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.*)$/))) { flushPara(); return c.add('list_item', stripMd(m[1]), `line ${n}`, { raw: m[1] }); }
    if (!para.length) paraStart = n;
    para.push(t);
  });
  flushPara(); flushTable();
}

// ---------- CSV ----------
function parseCsvText(s) {
  const rows = []; let row = [], cell = '', q = false;
  s = s.replace(/^﻿/, '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) { if (ch === '"') { if (s[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += ch; }
    else if (ch === '"') q = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') { if (ch === '\r' && s[i + 1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

// ---------- ZIP (for .docx / .xlsx) ----------
function readZip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('not a zip file');
  const count = buf.readUInt16LE(eocd + 10); let p = buf.readUInt32LE(eocd + 16);
  const files = {};
  for (let k = 0; k < count; k++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('bad zip central directory');
    const method = buf.readUInt16LE(p + 10), csize = buf.readUInt32LE(p + 20);
    const nlen = buf.readUInt16LE(p + 28), elen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32);
    const off = buf.readUInt32LE(p + 42), name = buf.toString('utf8', p + 46, p + 46 + nlen);
    files[name] = () => {
      const start = off + 30 + buf.readUInt16LE(off + 26) + buf.readUInt16LE(off + 28);
      const data = buf.subarray(start, start + csize);
      if (method === 0) return data; if (method === 8) return zlib.inflateRawSync(data);
      throw new Error(`zip method ${method} not supported (${name})`);
    };
    p += 46 + nlen + elen + clen;
  }
  return files;
}
const xmlText = s => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16))).replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d)).replace(/&amp;/g, '&');

// ---------- DOCX ----------
function docxParaText(p) {
  let out = '';
  for (const m of p.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:tab\/>|<w:br\/>|<w:cr\/>/g))
    out += m[1] !== undefined ? xmlText(m[1]) : m[0] === '<w:tab/>' ? '\t' : '\n';
  return out;
}
function parseDocx(doc, buf, c, unprocessed) {
  const z = readZip(buf);
  if (!z['word/document.xml']) throw new Error('word/document.xml missing');
  const xml = z['word/document.xml']().toString('utf8');
  const body = (xml.match(/<w:body>([\s\S]*)<\/w:body>/) || [, xml])[1];
  let paraNo = 0, tableNo = 0;
  for (const m of body.matchAll(/<w:tbl>[\s\S]*?<\/w:tbl>|<w:p[\s>][\s\S]*?<\/w:p>/g)) {
    const el = m[0];
    if (el.startsWith('<w:tbl>')) {
      tableNo++;
      if (/<w:tbl>[\s\S]*<w:tbl>/.test(el)) unprocessed.push({ doc, location: `table ${tableNo}`, kind: 'nested_table', reason: 'nested table flattened; check manually' });
      const rows = [...el.matchAll(/<w:tr[\s>][\s\S]*?<\/w:tr>/g)].map(tr =>
        [...tr[0].matchAll(/<w:tc>[\s\S]*?<\/w:tc>/g)].map(tc => [...tc[0].matchAll(/<w:p[\s>][\s\S]*?<\/w:p>/g)].map(p => docxParaText(p[0])).join('\n')));
      c.tableRows(rows, `table ${tableNo} / `);
      continue;
    }
    paraNo++;
    if (/<w:drawing>|<w:pict>|<w:object[\s>]|<v:shape/.test(el))
      unprocessed.push({ doc, location: `para ${paraNo}`, kind: 'embedded_image_or_object', reason: 'embedded image/diagram/object not parsed' });
    const text = docxParaText(el);
    const style = (el.match(/<w:pStyle w:val="([^"]+)"/) || [])[1] || '';
    const hl = style === 'Title' ? 1 : +((style.match(/^Heading(\d)$/i) || [])[1] || 0);
    if (hl && clean(text)) c.heading(hl, text, `para ${paraNo}`);
    else if (/<w:numPr>/.test(el) || /^List/i.test(style)) c.add('list_item', text, `para ${paraNo}`);
    else c.add('paragraph', text, `para ${paraNo}`);
  }
  for (const part of ['word/footnotes.xml', 'word/endnotes.xml', 'word/comments.xml']) {
    if (!z[part]) continue;
    const n = [...z[part]().toString('utf8').matchAll(/<w:p[\s>][\s\S]*?<\/w:p>/g)].filter(p => clean(docxParaText(p[0]))).length;
    if (n) unprocessed.push({ doc, location: part, kind: path.basename(part, '.xml'), reason: `${n} paragraph(s) not parsed; review for rules` });
  }
}

// ---------- XLSX ----------
function parseXlsx(doc, buf, c, unprocessed) {
  const z = readZip(buf), read = n => z[n] ? z[n]().toString('utf8') : '';
  const shared = [...read('xl/sharedStrings.xml').matchAll(/<si>([\s\S]*?)<\/si>/g)]
    .map(m => [...m[1].matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map(t => xmlText(t[1])).join(''));
  const rels = Object.fromEntries([...read('xl/_rels/workbook.xml.rels').matchAll(/<Relationship\b[^>]*>/g)]
    .map(m => [(m[0].match(/Id="([^"]+)"/) || [])[1], (m[0].match(/Target="([^"]+)"/) || [])[1]]));
  const colIdx = ref => [...ref.replace(/\d+/g, '')].reduce((a, ch) => a * 26 + ch.charCodeAt(0) - 64, 0) - 1;
  for (const s of read('xl/workbook.xml').matchAll(/<sheet\b[^>]*>/g)) {
    const name = xmlText((s[0].match(/name="([^"]*)"/) || [])[1] || 'Sheet');
    const target = rels[(s[0].match(/r:id="([^"]+)"/) || [])[1]] || '';
    const file = target.startsWith('/') ? target.slice(1) : 'xl/' + target.replace(/^\.\//, '');
    const rows = [];
    for (const r of read(file).matchAll(/<row\b[^>]*?r="(\d+)"[^>]*?(?:\/>|>([\s\S]*?)<\/row>)/g)) {
      const row = [];
      for (const cm of (r[2] || '').matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const attrs = cm[1], inner = cm[2] || '', ref = (attrs.match(/r="([A-Z]+\d+)"/) || [])[1];
        const type = (attrs.match(/t="([^"]+)"/) || [])[1], v = (inner.match(/<v>([\s\S]*?)<\/v>/) || [])[1];
        let val = type === 's' ? shared[+v] ?? '' : type === 'inlineStr'
          ? [...inner.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map(t => xmlText(t[1])).join('')
          : type === 'b' ? (v === '1' ? 'TRUE' : 'FALSE') : xmlText(v || '');
        row[ref ? colIdx(ref) : row.length] = val;
      }
      rows[+r[1] - 1] = Array.from(row, x => x ?? '');
    }
    c.heading(1, name, 'sheet');
    c.tableRows(Array.from(rows, x => x || []), '');
  }
  const media = Object.keys(z).filter(n => /^xl\/(media|drawings|charts|embeddings)\//.test(n) && !n.endsWith('/') && !/_rels/.test(n));
  for (const m of media) unprocessed.push({ doc, location: m, kind: 'embedded_image_or_object', reason: 'embedded image/chart/object not parsed' });
}

// ---------- PDF (via pdftotext from poppler; ships with Git for Windows) ----------
// Plain mode gives whole sentences in reading order -> blocks (location "page N / line M").
// Table columns can come out detached from their rows (e.g. a Priority column listed after the
// table), so a layout-mode copy is written to <output dir>/pdf_layout/<doc>.txt where each table
// row stays on one line. Read row values (priority, outcome) there; source_text still comes from blocks.
function findPdftotext() {
  const { execFileSync } = require('child_process');
  const candidates = [process.env.PDFTOTEXT, 'pdftotext', 'C:\\Program Files\\Git\\mingw64\\bin\\pdftotext.exe',
    'C:\\Program Files (x86)\\Git\\mingw64\\bin\\pdftotext.exe'].filter(Boolean);
  for (const c of candidates) { try { execFileSync(c, ['-v'], { stdio: 'ignore' }); return c; } catch (e) { if (e.status !== undefined && e.code !== 'ENOENT') return c; } }
  return null;
}
function parsePdf(doc, file, c, unprocessed) {
  const { execFileSync } = require('child_process');
  const bin = findPdftotext();
  if (!bin) throw new Error('pdftotext not found (install poppler or Git for Windows, or set PDFTOTEXT); provide .docx/.md instead');
  const run = extra => execFileSync(bin, [...extra, '-enc', 'UTF-8', file, '-'], { maxBuffer: 64 << 20 }).toString('utf8');
  const pages = run([]).split('\f'); if (pages.length > 1 && !pages[pages.length - 1].trim()) pages.pop();
  const layoutDir = path.join(path.dirname(outFile), 'pdf_layout'), layoutFile = path.join(layoutDir, doc.replace(/[\\/]/g, '__') + '.txt');
  fs.mkdirSync(layoutDir, { recursive: true });
  fs.writeFileSync(layoutFile, run(['-layout']).split('\f').map((p, i) => p.trim() ? `=== page ${i + 1} ===\n${p}` : '').filter(Boolean).join('\n'));

  // Running headers/footers: lines repeated on at least half the pages, and "Page N".
  const count = new Map();
  pages.forEach(p => new Set(p.split('\n').map(clean).filter(Boolean)).forEach(l => count.set(l, (count.get(l) || 0) + 1)));
  const repeated = new Set([...count].filter(([l, n]) => pages.length >= 3 && n >= pages.length / 2 && l.length < 120).map(([l]) => l));
  const isFurniture = l => repeated.has(l) || /^Page \d+( of \d+)?$/i.test(l);
  let removed = 0;
  pages.forEach((page, pi) => page.split('\n').forEach((rawLine, li) => {
    const line = clean(rawLine), loc = `page ${pi + 1} / line ${li + 1}`;
    if (!line) return;
    if (isFurniture(line)) { removed++; return; }
    for (const m of line.matchAll(/(?<![\p{L}\p{N}])([sS`])(\d{1,3}(?:,\d{2,3})+(?:\.\d+)?)/gu))
      unprocessed.push({ doc, location: loc, kind: 'suspect_glyph', snippet: m[0], reason: `"${m[1]}" directly before an amount: probably a currency symbol the PDF font doesn't map to text. Text kept as extracted; confirm against the original` });
    if (line.includes('\uFFFD')) unprocessed.push({ doc, location: loc, kind: 'suspect_glyph', snippet: line.slice(0, 80), reason: 'unreadable character(s) in PDF text' });
    const h = line.match(/^(\d{1,2}(?:\.\d{1,2}){0,3})\.?\s+(\p{Lu}[^.:;]{1,80})$/u) || line.match(/^(Appendix [A-Z])\b.{0,80}$/);
    if (h && !/[.:;]$/.test(line)) return c.heading(h[1].startsWith('Appendix') ? 1 : h[1].split('.').length, line, loc);
    const bullets = line.split(/\s*•\s+/).map(s => s.trim()).filter(Boolean);
    if (line.startsWith('•') || bullets.length > 1) bullets.forEach((b, k) => c.add('list_item', b, `${loc} / item ${k + 1}`));
    else c.add('paragraph', line, loc);
  }));
  unprocessed.push({ doc, location: 'whole document', kind: 'pdf_tables', layout_text: path.relative(ROOT, layoutFile).split(path.sep).join('/'),
    reason: `PDF tables lose structure in plain text (cells may be detached from rows). Read row values in the layout text; ${removed} running header/footer line(s) removed` });
}

// ---------- main ----------
function listFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const p = path.join(dir, e.name);
    if (e.name.startsWith('.') || e.name.startsWith('~$')) return [];
    return e.isDirectory() ? listFiles(p) : [p];
  }).sort();
}
if (!fs.existsSync(inDir)) { console.error(`Input folder not found: ${inDir}`); process.exit(2); }
const out = { generated_at: new Date().toISOString(), source_dir: path.relative(ROOT, inDir) || '.', documents: [], blocks: [], unprocessed_sources: [] };
// The folder's own README.md explains how to use client_docs/; it is not a client document.
for (const file of listFiles(inDir).filter(f => path.relative(inDir, f).toLowerCase() !== 'readme.md')) {
  const doc = path.relative(inDir, file).split(path.sep).join('/'), ext = path.extname(file).toLowerCase();
  const buf = fs.readFileSync(file), docHash = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16);
  const c = makeCollector(doc, docHash), before = out.unprocessed_sources.length;
  let type = ext.slice(1);
  try {
    if (['.md', '.markdown', '.txt'].includes(ext)) parseMarkdown(doc, buf.toString('utf8').replace(/^﻿/, ''), c, out.unprocessed_sources);
    else if (ext === '.csv') c.tableRows(parseCsvText(buf.toString('utf8')), '');
    else if (ext === '.docx') parseDocx(doc, buf, c, out.unprocessed_sources);
    else if (ext === '.xlsx') parseXlsx(doc, buf, c, out.unprocessed_sources);
    else if (ext === '.pdf') parsePdf(doc, file, c, out.unprocessed_sources);
    else {
      const kind = /^\.(png|jpe?g|gif|bmp|svg|webp|tiff?|vsdx?|drawio)$/.test(ext) ? 'image_or_diagram' : 'unsupported_format';
      out.unprocessed_sources.push({ doc, location: 'whole document', kind, reason: ext === '.pdf'
        ? 'PDF not supported by the Node stand-in; provide .docx/.md or review manually' : `format ${ext || '(none)'} not parsed` });
      type = 'unprocessed';
    }
  } catch (e) {
    out.unprocessed_sources.push({ doc, location: 'whole document', kind: 'parse_error', reason: e.message });
    type = 'unprocessed';
  }
  out.documents.push({ doc, type, doc_hash: docHash, blocks: c.blocks.length, unprocessed: out.unprocessed_sources.length - before });
  out.blocks.push(...c.blocks);
}
const dup = out.blocks.length - new Set(out.blocks.map(b => b.block_id)).size;
if (dup) console.error(`warning: ${dup} duplicate block_id(s) (identical text at identical location)`);
fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, JSON.stringify(out, null, 2));
console.log(JSON.stringify({ output: path.relative(ROOT, outFile), documents: out.documents, blocks: out.blocks.length, unprocessed_sources: out.unprocessed_sources.length }, null, 2));
