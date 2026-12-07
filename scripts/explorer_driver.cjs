// Explorer driver: the ONLY way the Explorer agent touches the browser.
// Node stand-in for scripts/explorer_driver.py (playwright-core + installed Chrome; DRIVER_CHANNEL=msedge for Edge).
//
// A background process holds one browser session per --session name (default "default"), so each
// CLI call continues where the last one left off. Every browser command records an evidence item
// (evidence/index.json + screenshot + DOM file) and prints a JSON result. Safety is enforced here,
// in code: allowed_domains, destructive-action blocklist, budgets, allow_api_probe,
// allow_fault_injection, secret redaction. Refused actions are recorded as `blocked`.
//
// Commands (node scripts/explorer_driver.cjs <command> [--session S] ...):
//   start --role R --charter C [--url U]   reset data, fresh context with R's session, open start page
//   snapshot                               accessibility tree, interactive elements with refs, field
//                                          constraints, visible + validation messages, forms
//   act --ref E --action A [--value V | --date-offset -21y+1d] [--timing-sensitive]
//        --date-offset: fill today's date shifted (y/m/w/d) as YYYY-MM-DD; replay recomputes it from the replay day
//        password fields are redacted unless the value starts with run_config.test_data_prefix (test data)
//        A = click | click_twice | fill | paste | select | check | upload | press | hover
//        check: --value false unchecks; upload: --value path[,path] (empty = clear); press: key name
//   nav --url U | back | refresh | wait_idle | new_tab [--url U] | switch_tab --n N
//   dialog --policy accept|dismiss         how to answer later alert/confirm/prompt/beforeunload
//   api --method M --path P [--body B] [--role R]        only if run_config.allow_api_probe
//   fault --pattern GLOB --mode abort|delay|status500 [--ms N] | fault --clear
//                                                        only if run_config.allow_fault_injection
//   genfile --name N [--bytes B] [--like pdf|png|jpg|exe|txt]   local test file for uploads
//   nfr_scan --scope page|state [--state NAME] [--repeats N] [--threshold REQ_ID[,REQ_ID]]
//                                          non-functional measurements -> nfr/results.json (facts only);
//                                          a cold page scan also runs automatically on the first visit
//                                          of each screen template per role (run_config.nfr.enabled)
//   status | end
//   nfr_recheck --nfr NFR-####[,NFR-####] [--runs N]   Verifier: rebuild each record's state from its
//                                          evidence steps in fresh sessions, re-run the same scan, compare
//                                          facts (exact; timings within run_config.nfr.recheck_timing_tolerance)
//   replay --evidence EV-####[,EV-####] [--runs N] [--out FILE]   re-run recorded steps in fresh sessions
//                                          (no daemon); a list runs one item after another; --out saves each
//                                          result as it finishes and skips IDs already in FILE (resumable)
'use strict';
const { chromium, request: pwRequest } = require('playwright-core');
const fs = require('fs'), path = require('path'), http = require('http'), crypto = require('crypto');
const { spawn, execSync } = require('child_process');

// DRIVER_ROOT lets tests (or a parallel run) use another project folder for config, evidence and output.
// GAP_RUN (the run folder, e.g. runs/RUN-0003, relative to the project root) does the same; DRIVER_ROOT wins.
if (!process.env.DRIVER_ROOT && process.env.GAP_RUN) process.env.DRIVER_ROOT = path.resolve(__dirname, '..', process.env.GAP_RUN);
const ROOT = process.env.DRIVER_ROOT ? path.resolve(process.env.DRIVER_ROOT) : path.resolve(__dirname, '..');
// Browser: installed Google Chrome (project decision, 2026-12-07). DRIVER_CHANNEL overrides it (e.g. msedge).
const CHANNEL = process.env.DRIVER_CHANNEL || 'chrome';
if (process.env.DRIVER_ROOT) process.env.DRIVER_ROOT = ROOT;   // absolute, so the background process (cwd = ROOT) doesn't resolve it twice
const DRV = path.join(ROOT, '.driver');
const FILES = path.join(DRV, 'files');
const CFG_FILE = path.join(ROOT, 'run_config.json');
const STATIC_TYPES = new Set(['script', 'stylesheet', 'image', 'font', 'media', 'manifest', 'texttrack']);
const SECRET_KEY = /pass(word)?|pwd|token|secret|otp|authori[sz]ation|cookie|session|api[-_]?key|\bpin\b|cvv|card.?number/i;
const IDLE_SHUTDOWN_MS = 30 * 60 * 1000;

// ---------------------------------------------------------------- small utilities
const loadCfg = () => JSON.parse(fs.readFileSync(CFG_FILE, 'utf8'));
const readJson = (f, def) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return def; } };
const writeJson = (f, obj, pretty = true) => {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const tmp = f + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, pretty ? 2 : 0));
  // On Windows a rename fails (EPERM/EBUSY/EACCES) while another process briefly has the target open
  // (a reader, antivirus, indexer): retry, then fall back to copying, so evidence is never lost.
  for (let i = 0; ; i++) {
    try { fs.renameSync(tmp, f); return; } catch (e) {
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e;
      if (i >= 40) { fs.copyFileSync(tmp, f); fs.rmSync(tmp, { force: true }); return; }
      sleepSync(25 + i * 10);
    }
  }
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const sleepSync = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const rel = p => path.relative(ROOT, p).split(path.sep).join('/');
const trunc = (s, n) => (s == null ? s : (s = String(s), s.length > n ? s.slice(0, n) + `…[${s.length} chars]` : s));
const sha = (s, n = 10) => crypto.createHash('sha1').update(s).digest('hex').slice(0, n);

function withLock(name, fn) {   // cross-process lock (parallel Explorer instances share evidence/)
  const dir = path.join(DRV, name + '.lock'); fs.mkdirSync(DRV, { recursive: true });
  for (let i = 0; ; i++) {
    try { fs.mkdirSync(dir); break; } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try { if (Date.now() - fs.statSync(dir).mtimeMs > 30000) { fs.rmdirSync(dir); continue; } } catch {}
      if (i > 400) throw new Error(`lock ${name} busy`);
      sleepSync(25);
    }
  }
  try { return fn(); } finally { try { fs.rmdirSync(dir); } catch {} }
}

function parseArgs(argv) {
  const cmd = argv[0], opts = {};
  for (let i = 1; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) continue;
    const k = argv[i].slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) opts[k] = argv[++i]; else opts[k] = true;
  }
  return { cmd, opts };
}

// ---------------------------------------------------------------- URLs, safety, redaction
function baseInfo(cfg) { const b = new URL(cfg.base_url); return { base: b, prefix: b.pathname.replace(/\/[^/]*$/, '/') }; }
function urlTemplate(u, cfg) {
  let url; try { url = new URL(u); } catch { return String(u); }
  const { base, prefix } = baseInfo(cfg);
  const tpl = p => p.split('/').map(s => /^\d+$/.test(s) || /^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(s) || /^[0-9a-f]{16,}$/i.test(s)
    || /^[A-Z]{2,6}-?\d{3,}$/.test(s) ? '{id}' : s).join('/');
  let p = url.pathname;
  if (url.host === base.host && p.startsWith(prefix)) p = '/' + p.slice(prefix.length);
  const q = [...new Set([...url.searchParams.keys()])].sort();
  const h = url.hash.startsWith('#/') ? '#' + tpl(url.hash.slice(1)) : '';
  return (url.host === base.host ? '' : url.host) + tpl(p) + (q.length ? '?' + q.map(k => k + '=').join('&') : '') + h;
}
const hostAllowed = (host, list) => (list || []).some(d => host === d || host.endsWith('.' + d));
const globRe = g => new RegExp('^' + g.split('*').map(s => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 'i');

class Safety {
  constructor(cfg) {
    this.cfg = cfg; const bl = cfg.destructive_action_blocklist || {};
    this.urlRes = (bl.url_patterns || []).map(globRe);
    this.methods = new Set((bl.http_methods_on_real_records || []).map(m => m.toUpperCase()));
    this.actionWords = (bl.actions || []).map(a => a.toLowerCase().split(/[_\s]+/).filter(Boolean));
    this.prefix = cfg.test_data_prefix || '';
    this.domains = cfg.allowed_domains && cfg.allowed_domains.length ? cfg.allowed_domains : [new URL(cfg.base_url).host];
    // read_only (live public sites): read pages only. No data-changing request of any kind, no API probes, no faults.
    this.readOnly = cfg.read_only === true;
    if (this.readOnly) { cfg.allow_api_probe = false; cfg.allow_fault_injection = false; cfg.allow_api_replay = false; }
  }
  checkRequest({ url, method, type }) {
    let u; try { u = new URL(url); } catch { return { allow: true }; }
    if (this.readOnly && !['GET', 'HEAD', 'OPTIONS'].includes(String(method).toUpperCase()))
      return { allow: false, reason: 'blocklist_method', detail: `${method} refused: read-only run (live site)` };
    if (!/^https?:$/.test(u.protocol)) return /^(data|blob|about):$/.test(u.protocol) ? { allow: true } : { allow: false, reason: 'off_domain', detail: u.protocol };
    const isStatic = method === 'GET' && STATIC_TYPES.has(type);
    if (!hostAllowed(u.hostname, this.domains)) return isStatic ? { allow: true, offDomainStatic: true } : { allow: false, reason: 'off_domain', detail: u.hostname };
    if (!isStatic && this.urlRes.some(r => r.test(u.href) || r.test(u.pathname + u.search) || r.test(u.pathname)))
      return { allow: false, reason: 'blocklist_url', detail: u.pathname };
    if (this.methods.has(method) && !(this.prefix && decodeURIComponent(u.href).includes(this.prefix)))
      return { allow: false, reason: 'blocklist_method', detail: `${method} on a record not named with ${this.prefix || 'the test prefix'}` };
    return { allow: true };
  }
  checkElement(info) {   // action blocklist: every word of an entry (e.g. submit_payment) in the element's name/text/href
    const hay = [info.name, info.text, info.value, info.href, info.formAction, info.id, info.testid].filter(Boolean).join(' ').toLowerCase();
    const hit = this.actionWords.find(ws => ws.every(w => hay.includes(w) || hay.includes(w.replace(/e?s$/, ''))));
    if (hit) return { allow: false, reason: 'blocklist_action', detail: hit.join('_') };
    if (info.href && /^(mailto|tel|sms):/i.test(info.href)) return { allow: false, reason: 'possible_destructive', detail: 'outward-facing link ' + info.href.split(':')[0] };
    return { allow: true };
  }
}

function redactText(text, contentType = '') {
  if (text == null) return text;
  const t = String(text);
  if (/json/i.test(contentType) || /^\s*[[{]/.test(t)) {
    try {
      const walk = v => Array.isArray(v) ? v.map(walk) : v && typeof v === 'object'
        ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, SECRET_KEY.test(k) ? '<redacted>' : walk(x)])) : v;
      return trunc(JSON.stringify(walk(JSON.parse(t))), 4000);
    } catch {}
  }
  if (/x-www-form-urlencoded/i.test(contentType) || /^[\w.%-]+=[^&]*(&[\w.%-]+=[^&]*)*$/.test(t)) {
    const p = new URLSearchParams(t); for (const k of [...p.keys()]) if (SECRET_KEY.test(k)) p.set(k, '<redacted>');
    return trunc(p.toString(), 4000);
  }
  return trunc(t.replace(/((?:pass(?:word)?|token|secret|otp|api[-_]?key)["']?\s*[:=]\s*["']?)[^"'&\s,}]+/gi, '$1<redacted>'), 4000);
}

// ---------------------------------------------------------------- in-page collector (runs in the browser)
function COLLECT(opts) {
  const norm = s => (s || '').replace(/\s+/g, ' ').trim();
  const visible = el => {
    if (!el.isConnected) return false;
    if (el.checkVisibility) return el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
    const r = el.getBoundingClientRect(), cs = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none';
  };
  const role = el => {
    const r = el.getAttribute('role'); if (r) return r.split(' ')[0];
    const tag = el.tagName.toLowerCase(), t = (el.getAttribute('type') || 'text').toLowerCase();
    if (tag === 'a' && el.hasAttribute('href')) return 'link';
    if (tag === 'button') return 'button';
    if (tag === 'select') return el.multiple || el.size > 1 ? 'listbox' : 'combobox';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'summary') return 'button';
    if (tag === 'tr') return 'row';
    if (tag === 'th') return 'columnheader';
    if (tag === 'td') return 'cell';
    if (tag === 'li') return 'listitem';
    if (tag === 'input') return ({ button: 'button', submit: 'button', reset: 'button', image: 'button', checkbox: 'checkbox', radio: 'radio',
      range: 'slider', number: 'spinbutton', search: 'searchbox', email: 'textbox', tel: 'textbox', text: 'textbox', url: 'textbox' })[t] || null;
    if (el.isContentEditable) return 'textbox';
    return null;
  };
  const byIds = ids => norm((ids || '').split(/\s+/).map(i => document.getElementById(i)).filter(Boolean).map(e => e.textContent).join(' '));
  const labelOf = el => {
    if (el.labels && el.labels.length) return norm([...el.labels].map(l => { const c = l.cloneNode(true); c.querySelectorAll('input,select,textarea').forEach(x => x.remove()); return c.textContent; }).join(' '));
    return '';
  };
  const name = el => {
    const ll = el.getAttribute('aria-labelledby'); if (ll) { const t = byIds(ll); if (t) return t; }
    const al = el.getAttribute('aria-label'); if (al && norm(al)) return norm(al);
    const tag = el.tagName.toLowerCase();
    if (['input', 'select', 'textarea'].includes(tag)) {
      const t = (el.getAttribute('type') || '').toLowerCase();
      if (['button', 'submit', 'reset'].includes(t)) return norm(el.value) || (t === 'submit' ? 'Submit' : t === 'reset' ? 'Reset' : '');
      if (t === 'image') return norm(el.alt || el.title);
      return labelOf(el) || norm(el.title) || norm(el.placeholder) || '';
    }
    if (tag === 'img') return norm(el.alt);
    return norm(el.innerText || el.textContent) || norm(el.title) || norm([...el.querySelectorAll('img[alt]')].map(i => i.alt).join(' '));
  };
  window.__qaRefN = window.__qaRefN || 0;
  const SEL = 'a[href],button,input,select,textarea,summary,[role=button],[role=link],[role=tab],[role=menuitem],[role=menuitemcheckbox],[role=menuitemradio],[role=checkbox],[role=radio],[role=switch],[role=option],[role=combobox],[role=textbox],[role=slider],[role=spinbutton],[contenteditable=""],[contenteditable=true],[tabindex]:not([tabindex="-1"])';
  const formKey = f => f ? (f.id || f.getAttribute('name') || 'form#' + [...document.forms].indexOf(f)) : null;
  // Clickable non-semantic elements (table rows/headers, cards) with an inline handler, or with
  // cursor:pointer and no interactive ancestor/descendant (handlers added by addEventListener).
  const candidates = new Set(document.querySelectorAll(SEL + ',[onclick]'));
  let extra = 0;
  for (const el of document.querySelectorAll('tr,th,td,li,div,span,article,section,img,label,p')) {
    if (extra >= 150 || candidates.has(el)) continue;
    if (getComputedStyle(el).cursor !== 'pointer' || (el.parentElement && getComputedStyle(el.parentElement).cursor === 'pointer')) continue;
    if (el.closest(SEL) || el.querySelector(SEL) || el.tagName === 'LABEL') continue;
    candidates.add(el); extra++;
  }
  const elements = [];
  for (const el of [...candidates].sort((a, b) => a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1)) {
    if (el.type === 'hidden') continue;
    const vis = visible(el);
    if (!vis && !(el.tagName === 'INPUT' && el.type === 'file')) continue;
    if (!el.getAttribute('data-qa-ref')) el.setAttribute('data-qa-ref', 'e' + (++window.__qaRefN));
    const tag = el.tagName.toLowerCase(), type = (el.getAttribute('type') || '').toLowerCase();
    const a = n => el.hasAttribute(n) ? el.getAttribute(n) : undefined;
    const isField = ['input', 'select', 'textarea'].includes(tag);
    const e = { ref: el.getAttribute('data-qa-ref'), tag, role: role(el), name: name(el).slice(0, 160) };
    if (type) e.type = type;
    const tid = a('data-testid') || a('data-test') || a('data-qa') || a('data-test-id'); if (tid) e.testid = tid;
    if (el.id) e.id = el.id;
    if (a('name')) e.name_attr = a('name');
    if (isField) {
      const lab = labelOf(el); if (lab) e.label = lab.slice(0, 160);
      for (const k of ['placeholder', 'maxlength', 'minlength', 'min', 'max', 'step', 'pattern', 'inputmode', 'autocomplete', 'accept']) { const v = a(k); if (v !== undefined) e[k] = v; }
      if (el.required) e.required = true;
      if (el.readOnly) e.readonly = true;
      if (el.multiple) e.multiple = true;
      if (type === 'checkbox' || type === 'radio') e.checked = el.checked;
      if (tag === 'select') e.options = [...el.options].slice(0, 60).map(o => ({ value: o.value, label: norm(o.textContent), ...(o.selected ? { selected: true } : {}), ...(o.disabled ? { disabled: true } : {}) }));
      else if (type === 'password') e.value = el.value ? '<redacted>' : '';
      else if (type !== 'file') e.value = (el.value || '').slice(0, 200);
      if (el.defaultValue && tag !== 'select' && type !== 'password') e.default_value = el.defaultValue.slice(0, 200);
      if (el.form) e.form = formKey(el.form);
      if (el.willValidate && !el.validity.valid) e.html_invalid = el.validationMessage;
      const desc = byIds(a('aria-describedby')); if (desc) e.described_by = desc.slice(0, 200);
    }
    if (el.disabled || a('aria-disabled') === 'true') e.disabled = true;
    if (a('aria-invalid') === 'true') e.aria_invalid = true;
    if (a('aria-expanded')) e.expanded = a('aria-expanded');
    if (tag === 'a') e.href = a('href');
    if (!vis) e.visible = false;
    if (document.activeElement === el) e.focused = true;
    elements.push(e);
  }
  const MSG = '[role=alert],[role=status],[aria-live]:not([aria-live="off"]),.error,.errors,.err,.invalid-feedback,.field-error,.form-error,.error-message,.help-block,.toast,.snackbar,.notification,.alert,.flash,.message,.msg,.banner,[class*="error"],[class*="toast"],[class*="alert"],[id*="error"],[id*="toast"],[id^="e-"],[data-error]';
  const messages = [], seen = new Set();
  for (const el of document.querySelectorAll(MSG)) {
    if (!visible(el) || el.closest('[data-qa-msg-skip]')) continue;
    const text = norm(el.innerText); if (!text || seen.has(text)) continue;
    const r = el.getAttribute('role');
    if (text.length > 400 && r !== 'alert') continue;
    if (el.querySelector('input,select,textarea,button') && r !== 'alert' && r !== 'status') continue;
    seen.add(text);
    messages.push({ text: text.slice(0, 400), kind: r === 'alert' ? 'alert' : r === 'status' ? 'status' : el.hasAttribute('aria-live') ? 'live'
      : /toast|snack|notif|flash/i.test(el.className + ' ' + el.id) ? 'toast' : 'error_or_message', where: (el.id ? '#' + el.id : el.tagName.toLowerCase() + (typeof el.className === 'string' && el.className ? '.' + el.className.trim().split(/\s+/).join('.') : '')).slice(0, 80) });
  }
  const invalid = elements.filter(e => e.html_invalid).map(e => ({ ref: e.ref, field: e.label || e.name || e.name_attr || e.id, validation_message: e.html_invalid }));
  const out = { url: location.href, title: document.title, messages, invalid_fields: invalid,
    page_headings: [...document.querySelectorAll('h1,h2,[role=heading]')].filter(visible).slice(0, 4).map(h => norm(h.innerText).slice(0, 100)).filter(Boolean),
    focused: document.activeElement && document.activeElement.getAttribute && document.activeElement.getAttribute('data-qa-ref') || null };
  if (opts && opts.fieldRef) { const f = document.querySelector(`[data-qa-ref="${opts.fieldRef}"]`); if (f && 'value' in f) out.field_value = f.type === 'password' ? '<redacted>' : f.type === 'checkbox' || f.type === 'radio' ? String(f.checked) : f.value; }
  if (opts && opts.full) {
    out.elements = elements;
    out.headings = [...document.querySelectorAll('h1,h2,h3')].filter(visible).slice(0, 30).map(h => ({ level: +h.tagName[1], text: norm(h.innerText).slice(0, 120) }));
    out.landmarks = [...document.querySelectorAll('main,nav,header,footer,aside,form,[role=main],[role=navigation],[role=banner],[role=contentinfo],[role=dialog],dialog[open],[role=tablist]')]
      .filter(visible).slice(0, 30).map(l => ({ role: l.getAttribute('role') || l.tagName.toLowerCase(), name: norm(l.getAttribute('aria-label') || byIds(l.getAttribute('aria-labelledby')) || l.id || '').slice(0, 80) }));
    out.forms = [...document.forms].map(f => ({ form: formKey(f), action: f.getAttribute('action'), method: (f.getAttribute('method') || 'get').toLowerCase(), novalidate: f.noValidate || undefined,
      fields: elements.filter(e => e.form === formKey(f)).map(e => e.ref) }));
  }
  return out;
}

function cssPathFor(el) {   // runs in browser: short CSS path for a fallback selector
  const parts = [];
  for (let e = el; e && e.nodeType === 1 && parts.length < 6; e = e.parentElement) {
    if (e.id && !/\d{4,}|[0-9a-f]{8,}/i.test(e.id)) { parts.unshift('#' + CSS.escape(e.id)); break; }
    const tag = e.tagName.toLowerCase(), sib = e.parentElement ? [...e.parentElement.children].filter(c => c.tagName === e.tagName) : [];
    parts.unshift(sib.length > 1 ? `${tag}:nth-of-type(${sib.indexOf(e) + 1})` : tag);
  }
  return parts.join(' > ');
}

// ---------------------------------------------------------------- selectors that survive a new session
// Relative ages in accessible names ("31h", "2d", "<1h", "5 min ago") change with the clock, so a recorded
// name like "31h Rohan Mehta LN-2026-000124 ..." would never match again. Those tokens (only those) match
// any age; every other word must still match exactly. The recorded step itself is never changed.
const AGE_TOKEN = /^(?:<1[smhd]|\d+[smhd]|\d+(?:s|m|h|d|w|mo|y))$/;
const AGE_PHRASE = /\b\d+\s+(?:sec|secs|seconds?|min|mins|minutes?|hours?|hrs?|days?|weeks?|months?)\s+ago\b/gi;
const escRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function nameMatcher(name) {
  if (typeof name !== 'string') return name;
  const phrased = name.replace(AGE_PHRASE, '\u0000');
  const tokens = phrased.trim().split(/\s+/);
  if (!tokens.some(t => AGE_TOKEN.test(t) || t === '\u0000')) return name;
  const anyAge = '(?:<1[smhd]|\\d+(?:s|m|h|d|w|mo|y))';
  const anyPhrase = '\\d+\\s+\\S+\\s+ago';
  return new RegExp('^\\s*' + tokens.map(t => t === '\u0000' ? anyPhrase : AGE_TOKEN.test(t) ? anyAge : escRe(t).replace(/\u0000/g, anyPhrase)).join('\\s+') + '\\s*$');
}
function locatorFor(page, d) {
  switch (d.by) {
    case 'testid': return page.locator(`[data-testid="${d.value}"],[data-test="${d.value}"],[data-qa="${d.value}"],[data-test-id="${d.value}"]`);
    case 'role': { const m = nameMatcher(d.name); const l = page.getByRole(d.role, m instanceof RegExp ? { name: m } : { name: d.name, exact: true }); return d.nth != null ? l.nth(d.nth) : l; }
    case 'label': return page.getByLabel(d.label, { exact: true });
    case 'placeholder': return page.getByPlaceholder(d.placeholder, { exact: true });
    case 'css': return page.locator(d.css);
    default: throw new Error('unknown selector strategy ' + d.by);
  }
}
function describeTarget(d) {
  if (!d) return 'element';
  if (d.by === 'role') return `${d.role} "${d.name}"${d.nth != null ? ` (#${d.nth + 1})` : ''}`;
  if (d.by === 'testid') return `[data-testid=${d.value}]`;
  if (d.by === 'label') return `field labelled "${d.label}"`;
  if (d.by === 'placeholder') return `field with placeholder "${d.placeholder}"`;
  return `element ${d.css}`;
}
async function buildDescriptor(page, ref, info) {
  const isTarget = async loc => { try { return (await loc.count()) === 1 && await loc.evaluate((el, r) => el.getAttribute('data-qa-ref') === r, ref); } catch { return false; } };
  const cands = [];
  if (info.testid) cands.push({ by: 'testid', value: info.testid, quality: 'stable' });
  if (info.role && info.name) cands.push({ by: 'role', role: info.role, name: info.name, quality: 'stable' });
  if (info.label) cands.push({ by: 'label', label: info.label, quality: 'stable' });
  if (info.placeholder) cands.push({ by: 'placeholder', placeholder: info.placeholder, quality: 'stable' });
  if (info.id && !/\d{4,}|[0-9a-f]{8,}/i.test(info.id)) cands.push({ by: 'css', css: '#' + info.id.replace(/([^\w-])/g, '\\$1'), quality: 'id' });
  if (info.name_attr) cands.push({ by: 'css', css: `${info.tag}[name="${info.name_attr}"]`, quality: 'name_attr' });
  for (const c of cands) if (await isTarget(locatorFor(page, c))) return c;
  if (info.role && info.name) {
    const all = page.getByRole(info.role, { name: info.name, exact: true });
    const i = await all.evaluateAll((els, r) => els.findIndex(e => e.getAttribute('data-qa-ref') === r), ref).catch(() => -1);
    if (i >= 0) return { by: 'role', role: info.role, name: info.name, nth: i, quality: 'positional' };
  }
  const css = await page.locator(`[data-qa-ref="${ref}"]`).evaluate(cssPathFor);
  return { by: 'css', css, quality: 'fragile' };
}

// ---------------------------------------------------------------- evidence store
function nextEvidenceId() {
  return withLock('evidence', () => {
    const f = path.join(DRV, 'evidence_counter.json');
    let last = readJson(f, null)?.last;
    if (last == null) {
      const idx = readJson(path.join(ROOT, 'evidence/index.json'), []);
      const shots = fs.existsSync(path.join(ROOT, 'evidence/screens')) ? fs.readdirSync(path.join(ROOT, 'evidence/screens')) : [];
      last = Math.max(0, ...idx.map(e => +String(e.evidence_id).replace(/\D/g, '') || 0), ...shots.map(s => +(s.match(/EV-(\d+)/) || [])[1] || 0));
    }
    writeJson(f, { last: last + 1 });
    return 'EV-' + String(last + 1).padStart(4, '0');
  });
}
function appendEvidence(rec) {
  withLock('evidence_index', () => {
    const f = path.join(ROOT, 'evidence/index.json'), list = readJson(f, []);
    list.push(rec); writeJson(f, list);
  });
}
function updateApiInventory(entries, cfg) {
  if (!entries.length) return;
  withLock('api_inventory', () => {
    const f = path.join(ROOT, 'output/api_inventory.json'), inv = readJson(f, { endpoints: [] });
    for (const e of entries) {
      const key = e.method + ' ' + e.path;
      let ep = inv.endpoints.find(x => x.key === key);
      if (!ep) inv.endpoints.push(ep = { key, method: e.method, path: e.path, triggered_by: [], roles: {}, probed: false, evidence: [] });
      if (e.trigger && !ep.triggered_by.some(t => t.screen === e.trigger.screen && t.action === e.trigger.action) && ep.triggered_by.length < 20) ep.triggered_by.push(e.trigger);
      (ep.roles[e.role] ||= { statuses: [] });
      if (e.status != null && !ep.roles[e.role].statuses.includes(e.status)) ep.roles[e.role].statuses.push(e.status);
      if (e.probe) ep.probed = true;
      if (!ep.evidence.includes(e.evidence_id) && ep.evidence.length < 50) ep.evidence.push(e.evidence_id);
    }
    inv.run_id = cfg.run_id; inv.updated_at = new Date().toISOString();
    writeJson(f, inv);
  });
}

// ---------------------------------------------------------------- non-functional checks (nfr_scan)
// Facts only: measurements are written to nfr/results.json with the environment; comparing them
// with thresholds is the Synthesizer's and Auditor's job. Passive security only (normal traffic).
const nfrCfg = cfg => { const n = cfg.nfr || {}; return { enabled: n.enabled !== false, viewports: n.viewports || [375, 768, 1440],
  repeats: Math.max(1, +n.timing_repeats || 3), axeTags: n.axe_rules || ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'], lighthouse: !!n.lighthouse }; };
const median = a => { const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return !s.length ? null : s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const p95 = a => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.ceil(0.95 * s.length) - 1)] : null; };   // nearest rank
let AXE_SRC;
const axeSource = () => { if (AXE_SRC === undefined) { try { AXE_SRC = fs.readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8'); } catch { AXE_SRC = null; } } return AXE_SRC; };
const SEC_HEADERS = ['strict-transport-security', 'content-security-policy', 'x-content-type-options', 'x-frame-options', 'referrer-policy'];
const VERBOSE_ERROR = /Traceback \(most recent call last\)|\bat [\w$.<>]+ \([^)\s]*:\d+:\d+\)|Exception in thread|Fatal error:|SQLSTATE\[|Stack trace:|Whitelabel Error Page|Server Error in '\/' Application/;

function PERF_INIT() {   // runs in the measurement page before any script: buffered LCP + CLS observers
  window.__qaPerf = { lcp: null, cls: 0 };
  try { new PerformanceObserver(l => { for (const e of l.getEntries()) window.__qaPerf.lcp = e.renderTime || e.loadTime || e.startTime; }).observe({ type: 'largest-contentful-paint', buffered: true }); } catch {}
  try { new PerformanceObserver(l => { for (const e of l.getEntries()) if (!e.hadRecentInput) window.__qaPerf.cls += e.value; }).observe({ type: 'layout-shift', buffered: true }); } catch {}
}
function PERF_READ() {
  const n = performance.getEntriesByType('navigation')[0], res = performance.getEntriesByType('resource'), r = x => (x == null ? null : Math.round(x));
  return { ttfb: n ? r(n.responseStart) : null, dom_content_loaded: n ? r(n.domContentLoadedEventEnd) : null, load: n && n.loadEventEnd ? r(n.loadEventEnd) : null,
    lcp: r(window.__qaPerf && window.__qaPerf.lcp), cls: window.__qaPerf ? Math.round(window.__qaPerf.cls * 1000) / 1000 : null,
    transfer_bytes: (n ? n.transferSize || 0 : 0) + res.reduce((s, e) => s + (e.transferSize || 0), 0), requests: res.length + 1,
    api: res.filter(e => e.initiatorType === 'fetch' || e.initiatorType === 'xmlhttprequest').map(e => ({ url: e.name, ms: r(e.duration) })) };
}
function PAGE_FACTS() {   // runs in the page: state-level facts that need no reload
  const de = document.documentElement, vw = window.innerWidth;
  const wide = de.scrollWidth > de.clientWidth + 1
    ? [...document.querySelectorAll('body *')].filter(el => { const b = el.getBoundingClientRect(); return b.width && b.right > vw + 1; }).slice(0, 5)
      .map(el => el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + (el.classList[0] ? '.' + el.classList[0] : '')) : [];
  return { viewport: vw + 'x' + window.innerHeight, scroll_width: de.scrollWidth, client_width: de.clientWidth, overflow: de.scrollWidth > de.clientWidth + 1, overflowing_elements: wide,
    password_fields: [...document.querySelectorAll('input[type=password]')].map(i => ({ name: i.name || i.id || null, autocomplete: i.getAttribute('autocomplete') })),
    broken_images: [...document.images].filter(i => i.complete && i.naturalWidth === 0 && i.getAttribute('src')).map(i => i.currentSrc || i.src).slice(0, 20),
    body_text: (document.body ? document.body.innerText : '').slice(0, 200000) };
}

function nextNfrIds(n) {
  return withLock('nfr_counter', () => {
    const f = path.join(DRV, 'nfr_counter.json');
    let last = readJson(f, null)?.last;
    if (last == null) last = Math.max(0, ...readJson(path.join(ROOT, 'nfr/results.json'), []).map(r => +String(r.nfr_id).replace(/\D/g, '') || 0));
    writeJson(f, { last: last + n });
    return Array.from({ length: n }, (_, i) => 'NFR-' + String(last + 1 + i).padStart(4, '0'));
  });
}
function appendNfr(recs) {
  if (!recs.length) return [];
  const ids = nextNfrIds(recs.length);
  recs.forEach((r, i) => { r.nfr_id = ids[i]; });
  withLock('nfr_results', () => { const f = path.join(ROOT, 'nfr/results.json'), list = readJson(f, []); list.push(...recs.map(({ nfr_id, ...r }) => ({ nfr_id, ...r }))); writeJson(f, list); });
  return ids;
}
function patchEvidence(id, fn) {
  withLock('evidence_index', () => { const f = path.join(ROOT, 'evidence/index.json'), list = readJson(f, []); const e = list.find(x => x.evidence_id === id); if (e) { fn(e); writeJson(f, list); } });
}
const nfrSeenFile = cfg => path.join(DRV, `nfr_seen_${cfg.run_id || 'run'}.json`);

// ---------------------------------------------------------------- browser session
class BlockedError extends Error { constructor(reason, detail) { super(`${reason}: ${detail}`); this.reason = reason; this.detail = detail; } }

class Session {
  constructor({ cfg, name, record = true }) {
    this.cfg = cfg; this.name = name; this.record = record;
    this.safety = new Safety(cfg);
    this.seq = 0; this.net = []; this.consoleLog = []; this.pageErrors = []; this.dialogs = []; this.downloads = []; this.blockedReqs = [];
    this.inflight = 0; this.lastNet = Date.now(); this.pending = [];
    this.dialogPolicy = 'dismiss'; this.faults = []; this.steps = []; this.stepsHuman = [];
    this.pages = []; this.cur = 0; this.log = []; this.actions = 0; this.offDomainStatic = 0;
  }
  get page() { return this.pages[this.cur]; }

  async launch() {
    this.browser = await chromium.launch({ channel: CHANNEL, headless: process.env.DRIVER_HEADED !== '1' });
  }

  roleSessionFile(role) {
    const rc = (this.cfg.roles || {})[role];
    if (!rc) throw new BlockedError('auth', `role "${role}" is not in run_config.roles`);
    return rc.storage_state ? path.resolve(ROOT, rc.storage_state) : null;
  }
  async ensureRoleSession(role) {   // code-run login, never the agent; secrets only via value_env
    const file = this.roleSessionFile(role); if (!file) return null;
    if (fs.existsSync(file)) return file;
    const rc = this.cfg.roles[role];
    if (!rc.login_steps || !rc.login_steps.length) throw new BlockedError('auth', `no session file ${rel(file)} and no login_steps for ${role}`);
    const ctx = await this.browser.newContext({ serviceWorkers: 'block' });
    await ctx.route('**/*', (route, req) => this.safety.checkRequest({ url: req.url(), method: req.method(), type: req.resourceType() }).allow ? route.continue() : route.abort('blockedbyclient'));
    const p = await ctx.newPage();
    try {
      for (const s of rc.login_steps) {
        if (s.nav) await p.goto(new URL(s.nav, this.cfg.base_url).href, { waitUntil: 'domcontentloaded', timeout: 30000 });
        else if (s.fill) {
          let v = s.value;
          if (s.value_env) { v = process.env[s.value_env]; if (v == null) throw new BlockedError('auth', `environment variable ${s.value_env} not set for ${role} login`); }
          if (s.value_from) v = (await p.locator(s.value_from).first().textContent({ timeout: 10000 }) || '').trim();
          await p.fill(s.fill, v, { timeout: 10000 });
        } else if (s.click) await p.click(s.click, { timeout: 10000 });
        else if (s.wait_for) await p.locator(s.wait_for).first().waitFor({ state: 'visible', timeout: 15000 });
        else if (s.wait_idle) await p.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
      }
      await p.waitForTimeout(300);
      // Playwright session files hold cookies + localStorage only; many SPAs keep the login in
      // sessionStorage, so save that too (restored into the first tab of each new session).
      const state = await ctx.storageState();
      const items = await p.evaluate(() => Object.fromEntries(Object.entries(sessionStorage))).catch(() => ({}));
      if (Object.keys(items).length) state.session_storage = [{ origin: new URL(p.url()).origin, items }];
      writeJson(file, state);
    } catch (e) {
      if (e instanceof BlockedError) throw e;
      throw new BlockedError('auth', `login_steps for ${role} failed: ${e.message.split('\n')[0]}`);
    } finally { await ctx.close(); }
    return file;
  }

  attach(page) {
    this.pages.push(page);
    page.on('request', r => {
      const e = { seq: ++this.seq, method: r.method(), url: r.url(), type: r.resourceType(), nav: r.isNavigationRequest(), ts: Date.now() };
      const pd = r.postData(); if (pd) e.request_body = redactText(pd, r.headers()['content-type']);
      this.net.push(e); (this.reqMap ||= new WeakMap()).set(r, e);
      if (!['websocket', 'eventsource', 'media'].includes(e.type)) { this.inflight++; this.lastNet = Date.now(); }
    });
    const done = r => { const e = this.reqMap && this.reqMap.get(r); if (e && !e.done) { e.done = true; if (!['websocket', 'eventsource', 'media'].includes(e.type)) this.inflight = Math.max(0, this.inflight - 1); this.lastNet = Date.now(); } };
    page.on('requestfinished', done);
    page.on('requestfailed', r => { const e = this.reqMap && this.reqMap.get(r); if (e) e.failure = r.failure() && r.failure().errorText; done(r); });
    page.on('response', resp => {
      const e = this.reqMap && this.reqMap.get(resp.request()); if (!e) return;
      e.status = resp.status(); e.content_type = resp.headers()['content-type'] || '';
      if (['xhr', 'fetch'].includes(e.type)) this.pending.push(resp.text().then(t => { e.response_body = redactText(t, e.content_type); }).catch(() => {}));
    });
    page.on('console', m => { if (['error', 'warning'].includes(m.type())) this.consoleLog.push({ seq: ++this.seq, type: m.type(), text: trunc(m.text(), 500) }); });
    page.on('pageerror', err => this.pageErrors.push({ seq: ++this.seq, message: trunc(err.message, 500) }));
    page.on('dialog', async d => {
      const policy = d.type() === 'alert' ? 'accept' : this.dialogPolicy;
      this.dialogs.push({ seq: ++this.seq, type: d.type(), message: trunc(d.message(), 500), answered: policy });
      try { policy === 'accept' ? await d.accept() : await d.dismiss(); } catch {}
    });
    page.on('download', dl => { this.downloads.push({ seq: ++this.seq, file: dl.suggestedFilename() }); dl.cancel().catch(() => {}); });
  }

  async start({ role, charter, url }) {
    if (this.context && this.record) this.flushLog();   // a new start replaces the running session: log it first
    this.role = role; this.charter = charter;
    this.steps = []; this.stepsHuman = []; this.faults = []; this.dialogPolicy = 'dismiss'; this.prevUrl = null;
    const ch = charter ? readJson(path.join(ROOT, 'charters', charter + '.json'), null) : null;
    this.budget = { actions: ch?.budget?.actions ?? null, minutes: ch?.budget?.minutes ?? this.cfg.budgets?.max_minutes ?? 30 };
    this.startedAt = Date.now();
    if (this.cfg.reset_command) execSync(this.cfg.reset_command, { cwd: ROOT, stdio: 'ignore', timeout: 300000 });
    if (this.context) { await this.context.close().catch(() => {}); this.pages = []; this.cur = 0; }
    const storageState = await this.ensureRoleSession(role);
    const saved = storageState ? readJson(storageState, {}) : null;
    this.context = await this.browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block', acceptDownloads: false,
      ...(saved ? { storageState: { cookies: saved.cookies || [], origins: saved.origins || [] } } : {}) });
    await this.context.route('**/*', (route, req) => {
      const d = this.safety.checkRequest({ url: req.url(), method: req.method(), type: req.resourceType() });
      if (d.offDomainStatic) this.offDomainStatic++;
      if (d.allow) return route.continue();
      this.blockedReqs.push({ seq: ++this.seq, method: req.method(), url: req.url(), reason: d.reason, detail: d.detail });
      return route.abort('blockedbyclient');
    });
    this.context.on('page', p => { if (!this.pages.includes(p)) this.attach(p); });
    const page = await this.context.newPage(); if (!this.pages.includes(page)) this.attach(page);
    if (saved && saved.session_storage) await page.addInitScript(entries => {
      try {   // restore once per tab, so a later logout (which clears it) is not undone on navigation
        const e = entries.find(x => x.origin === location.origin);
        if (!e || sessionStorage.getItem('__qa_ss_restored')) return;
        for (const [k, v] of Object.entries(e.items)) sessionStorage.setItem(k, v);
        sessionStorage.setItem('__qa_ss_restored', '1');
      } catch {}
    }, saved.session_storage);
    const startUrl = new URL(url || ch?.start_url || this.cfg.base_url, this.cfg.base_url).href;
    this.steps = [{ cmd: 'start', role, url: startUrl }];
    this.stepsHuman = [`Start a fresh session as ${role} (${storageState ? 'session ' + rel(storageState) : 'no session'}${this.cfg.reset_command ? ', after data reset' : ''}) and open ${urlTemplate(startUrl, this.cfg)}`];
    return this.run('start', {}, async () => { await page.goto(startUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }); });
  }

  checkBudget() {
    if (!this.context) throw new Error('no session: run start first');
    const runBudget = path.join(DRV, `budget_${this.cfg.run_id}.json`);
    const used = withLock('budget', () => { const b = readJson(runBudget, { actions: 0 }); b.actions++; writeJson(runBudget, b); return b.actions; });
    const max = this.cfg.budgets?.max_actions;
    if (max && used > max) throw new BlockedError('budget', `run budget of ${max} actions used up`);
    if (this.budget.actions && this.actions >= this.budget.actions) throw new BlockedError('budget', `charter budget of ${this.budget.actions} actions used up`);
    if (this.budget.minutes && Date.now() - this.startedAt > this.budget.minutes * 60000) throw new BlockedError('budget', `charter time budget of ${this.budget.minutes} min used up`);
    this.actions++;
  }

  async waitIdle(maxMs = 8000) {
    const page = this.page, t0 = Date.now();
    await page.waitForLoadState('domcontentloaded', { timeout: maxMs }).catch(() => {});
    while (Date.now() - t0 < maxMs) { if (this.inflight === 0 && Date.now() - this.lastNet >= 500) break; await sleep(100); }
    await page.evaluate(({ q, max }) => new Promise(res => {
      let t; const done = () => { obs.disconnect(); res(); };
      const obs = new MutationObserver(() => { clearTimeout(t); t = setTimeout(done, q); });
      obs.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
      t = setTimeout(done, q); setTimeout(done, max);
    }), { q: 300, max: 3000 }).catch(() => {});
    await Promise.allSettled(this.pending.splice(0));
  }

  // Run one browser command: budget check, action, idle wait, evidence.
  async run(command, meta, fn, { step, human, fieldRef, timingSensitive, extraObserved } = {}) {
    let blocked = null, error = null, immediate = null;
    const mark = this.seq;
    try {
      if (command !== 'start') this.checkBudget(); else this.actions++;
      await fn();
      if (step) { this.steps.push(step); this.stepsHuman.push(human); }
      await sleep(150);
      immediate = await this.page.evaluate(COLLECT, {}).then(r => r.messages).catch(() => null);
      await this.waitIdle();
    } catch (e) {
      if (e instanceof BlockedError) blocked = { reason: e.reason, detail: e.detail };
      else error = e.message.split('\n')[0];
    }
    const win = arr => arr.filter(x => x.seq > mark);
    const netReqs = win(this.blockedReqs);
    if (!blocked && netReqs.some(r => r.reason)) blocked = { reason: netReqs[0].reason === 'off_domain' ? 'driver_refused' : netReqs[0].reason, detail: `request refused: ${netReqs[0].method} ${netReqs[0].url}` , requests_refused: true };
    const res = await this.capture(command, meta, { blocked, error, immediate, win, fieldRef, timingSensitive, extraObserved });
    if (!blocked && !error) res.nfrAuto = await this.autoNfr(res.rec).catch(e => ({ error: e.message.split('\n')[0] }));
    return res;
  }

  // First visit of a screen template per role: one cold page-level scan (no repeats). Skipped while a
  // fault is active (the template stays unscanned, so a later clean visit scans it).
  async autoNfr(rec) {
    const nc = nfrCfg(this.cfg);
    if (!this.record || !nc.enabled || !rec.evidence_id || !/^https?:/.test(rec.url)) return null;
    const key = `${this.role}|${rec.url_template}`;
    if (readJson(nfrSeenFile(this.cfg), {})[key]) return null;
    if (this.faults.length) return { skipped: 'fault injection active; template will be scanned on a later clean visit' };
    const r = await this.nfrScan({ scope: 'page', repeats: 1, auto: true });
    return { evidence_id: r.evidence_id, nfr_ids: r.nfr_ids.length, summary: r.facts };
  }

  // A separate browser context that copies the live session's cookies, localStorage and sessionStorage,
  // with the same safety routing, so measurements never disturb (or are disturbed by) the explored page.
  async measureContext(viewport, refused) {
    const state = await this.context.storageState().catch(() => undefined);
    const ctx = await this.browser.newContext({ viewport, serviceWorkers: 'block', acceptDownloads: false, ...(state ? { storageState: state } : {}) });
    await ctx.route('**/*', (route, req) => {
      const d = this.safety.checkRequest({ url: req.url(), method: req.method(), type: req.resourceType() });
      if (d.allow) return route.continue();
      refused.push({ method: req.method(), url: req.url(), reason: d.reason }); return route.abort('blockedbyclient');
    });
    const items = await this.page.evaluate(() => Object.fromEntries(Object.entries(sessionStorage))).catch(() => ({}));
    let origin = null; try { origin = new URL(this.page.url()).origin; } catch {}
    if (origin && Object.keys(items).length) await ctx.addInitScript(({ origin, items }) => {
      try { if (location.origin === origin) for (const [k, v] of Object.entries(items)) if (sessionStorage.getItem(k) === null) sessionStorage.setItem(k, v); } catch {}
    }, { origin, items });
    await ctx.addInitScript(PERF_INIT);
    return ctx;
  }

  async timedLoad(ctx, url, watch) {
    const page = await ctx.newPage();
    if (watch) {
      page.on('request', r => watch.requests.push({ method: r.method(), url: r.url(), type: r.resourceType() }));
      page.on('response', r => { if (r.status() >= 400) watch.failed.push({ method: r.request().method(), url: r.url(), status: r.status() }); });
      page.on('requestfailed', r => { const t = r.failure() && r.failure().errorText; if (!/blockedbyclient|ERR_BLOCKED_BY_CLIENT/i.test(t || '')) watch.failed.push({ method: r.method(), url: r.url(), failure: t }); });
      page.on('console', m => { if (m.type() === 'error') watch.console.push(trunc(m.text(), 300)); });
      page.on('pageerror', e => watch.console.push('uncaught: ' + trunc(e.message, 300)));
    }
    const resp = await page.goto(url, { waitUntil: 'load', timeout: 45000 });
    await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
    await sleep(500);   // let LCP / layout shifts settle
    const perf = await page.evaluate(PERF_READ);
    return { page, resp, perf };
  }

  // nfr_scan --scope page|state [--state NAME] [--repeats N] [--threshold REQ_ID[,REQ_ID]]
  // page:  repeated cold (fresh context each) and warm (cached) loads of the current URL, Web Vitals,
  //        page weight, API timings, security headers, cookie flags, HTTPS/mixed content, sensitive
  //        query keys, verbose errors, console/failed requests, broken images, a screenshot + overflow
  //        check per viewport, and axe on the freshly loaded page.
  // state: axe + overflow + password autocomplete + broken images on the CURRENT page state (open
  //        modal, error state, ...), without reloading anything.
  async nfrScan({ scope = 'page', state, repeats, threshold, auto = false }) {
    if (!['page', 'state'].includes(scope)) throw new Error('nfr_scan --scope page|state');
    if (!this.context) throw new Error('no session: run start first');
    const nc = nfrCfg(this.cfg);
    if (!auto) this.checkBudget();
    const mark = this.seq;
    const ev = await this.capture('nfr_scan', { nfr: { scope, state: state || (scope === 'page' ? 'initial' : 'state'), auto } }, { win: arr => arr.filter(x => x.seq > mark) });
    const evId = ev.rec.evidence_id, url = ev.rec.url, tpl = ev.rec.url_template;
    const contaminated = this.faults.length > 0;
    const browser = `${CHANNEL} ${this.browser.version()}`, ts = new Date().toISOString();
    const env = vp => ({ env: this.cfg.environment || null, browser, viewport: vp, network: 'unthrottled (no network emulation)', timestamp: ts });
    const thresholds = threshold && threshold !== true ? String(threshold).split(',').map(s => s.trim()).filter(Boolean) : [];
    const base = { run_id: this.cfg.run_id, charter_id: this.charter, screen: tpl, url, state: state || (scope === 'page' ? 'initial' : 'state'), role: this.role, scope, ...(auto ? { auto: true } : {}) };
    const recs = [], notMeasured = [], shots = [];
    const add = (check, category, values, extra = {}) => recs.push({ ...base, check, category, values, related_threshold: null, cold_or_warm: 'n/a', environment: env(extra.viewport || this.page.viewportSize() && `${this.page.viewportSize().width}x${this.page.viewportSize().height}`), contaminated: false, evidence_id: evId, ...extra, viewport: undefined });
    const runAxe = async page => {
      const src = axeSource();
      if (!src) { notMeasured.push('axe: axe-core is not installed (npm install axe-core)'); return; }
      const out = await page.evaluate(async ({ src, tags }) => {
        if (!window.axe) (0, eval)(src);
        const r = await window.axe.run(document, { runOnly: { type: 'tag', values: tags }, resultTypes: ['violations'] });
        return { version: window.axe.version, violations: r.violations.map(v => ({ rule: v.id, impact: v.impact, wcag: v.tags.filter(t => /^wcag\d/.test(t)).join(','),
          help: v.help, selector: (v.nodes[0] && v.nodes[0].target.join(' ')) || '', nodes: v.nodes.length, selectors: v.nodes.slice(0, 10).map(n => n.target.join(' ')) })), passes_checked: r.passes ? r.passes.length : null };
      }, { src, tags: nc.axeTags });
      add('axe', 'accessibility', { violations: out.violations, rules_run: nc.axeTags, axe_version: out.version });
    };
    const factsChecks = (f, vp, extra = {}) => {
      add('viewport_overflow', 'responsiveness', { overflow: f.overflow, scroll_width: f.scroll_width, client_width: f.client_width, overflowing_elements: f.overflowing_elements }, { viewport: vp, ...extra });
      for (const p of f.password_fields) add('password_autocomplete', 'security', { field: p.name, autocomplete: p.autocomplete });
      add('broken_images', 'reliability', { count: f.broken_images.length, images: f.broken_images });
      const m = f.body_text.match(VERBOSE_ERROR); add('verbose_error', 'security', { found: !!m, excerpt: m ? trunc(f.body_text.slice(Math.max(0, m.index - 100), m.index + 200), 400) : null });
    };

    if (scope === 'state') {
      const vp = `${this.page.viewportSize().width}x${this.page.viewportSize().height}`;
      await runAxe(this.page).catch(e => notMeasured.push('axe: ' + e.message.split('\n')[0]));
      factsChecks(await this.page.evaluate(PAGE_FACTS), vp);
    } else {
      const n = Math.max(1, +repeats || nc.repeats), refused = [], cold = [], warm = [];
      const watch = { requests: [], failed: [], console: [] };
      let first = null, firstCtx = null;
      try {
        for (let i = 0; i < n; i++) {   // cold: a fresh context (empty HTTP cache) per run; the first one is kept for the checks below
          const ctx = await this.measureContext({ width: 1280, height: 900 }, refused);
          if (i === 0) firstCtx = ctx;
          try {
            const r = await this.timedLoad(ctx, url, i === 0 ? watch : null);
            cold.push(r.perf);
            if (i === 0) first = { resp: r.resp, finalUrl: r.page.url(), cookies: await ctx.cookies().catch(() => []), facts: await r.page.evaluate(PAGE_FACTS), page: r.page };
          } finally { if (i > 0) await ctx.close().catch(() => {}); }
        }
        if (n > 1) for (let i = 0; i < n; i++) {   // warm: same context as the first cold load (HTTP cache filled)
          const r = await this.timedLoad(firstCtx, url); warm.push(r.perf); await r.page.close().catch(() => {});
        }
        // timings
        const loadedTpl = urlTemplate(first.finalUrl, this.cfg);
        const extra = { contaminated, ...(contaminated ? { contamination_reason: 'fault injection active in the session' } : {}), ...(loadedTpl !== tpl ? { loaded_url_template: loadedTpl, note: 'direct load landed on a different screen' } : {}) };
        const metric = (check, unit, pick, set, cw) => { const runs = set.map(pick).filter(v => v != null); if (!runs.length) return;
          add(check, 'performance', { runs, median: median(runs), p95: p95(runs), unit }, { cold_or_warm: cw, related_threshold: thresholds.length ? thresholds.join(',') : null, ...extra }); };
        for (const [set, cw] of [[cold, 'cold'], [warm, 'warm']]) {
          if (!set.length) continue;
          metric('ttfb', 'ms', p => p.ttfb, set, cw); metric('dom_content_loaded', 'ms', p => p.dom_content_loaded, set, cw); metric('load', 'ms', p => p.load, set, cw);
          metric('lcp', 'ms', p => p.lcp, set, cw); metric('cls', 'score', p => p.cls, set, cw);
          metric('page_weight', 'bytes', p => p.transfer_bytes, set, cw); metric('request_count', 'requests', p => p.requests, set, cw);
          const byApi = {};
          for (const p of set) for (const a of p.api) (byApi[a.url.startsWith('http') ? urlTemplate(a.url, this.cfg) : a.url] ||= []).push(a.ms);
          for (const [api, runs] of Object.entries(byApi)) add('api_response', 'performance', { endpoint: api, runs, median: median(runs), p95: p95(runs), unit: 'ms' }, { cold_or_warm: cw, ...extra });
        }
        // passive security, from the first cold load's normal traffic
        const docUrl = new URL(first.finalUrl), headers = first.resp ? await first.resp.allHeaders().catch(() => first.resp.headers()) : {};
        add('https', 'security', { document_protocol: docUrl.protocol.replace(':', ''), http_app_requests: watch.requests.filter(r => r.url.startsWith('http:') && hostAllowed(new URL(r.url).hostname, this.safety.domains)).map(r => r.url).slice(0, 20) });
        add('mixed_content', 'security', { page_is_https: docUrl.protocol === 'https:', http_subresources: docUrl.protocol === 'https:' ? watch.requests.filter(r => r.url.startsWith('http:')).map(r => `${r.type} ${r.url}`).slice(0, 20) : [] });
        for (const h of SEC_HEADERS) add('security_header', 'security', { header: h, present: headers[h] != null, value: headers[h] != null ? trunc(headers[h], 300) : null,
          ...(h === 'x-frame-options' && headers[h] == null ? { frame_ancestors_in_csp: /frame-ancestors/i.test(headers['content-security-policy'] || '') } : {}) }, { document_status: first.resp ? first.resp.status() : null });
        for (const c of first.cookies.filter(c => hostAllowed(c.domain.replace(/^\./, ''), this.safety.domains)))
          add('cookie_flag', 'security', { cookie: c.name, secure: c.secure, http_only: c.httpOnly, same_site: c.sameSite || null });   // never the value
        const leaky = [...new Set([url, ...watch.requests.map(r => r.url)].flatMap(u => { try { return [...new URL(u).searchParams.keys()].filter(k => SECRET_KEY.test(k)).map(k => `${urlTemplate(u, this.cfg)} ?${k}`); } catch { return []; } }))];
        add('sensitive_data_in_url', 'security', { found: leaky.length > 0, query_keys: leaky.slice(0, 20) });
        add('console_error', 'reliability', { count: watch.console.length, errors: watch.console.slice(0, 20) }, { cold_or_warm: 'cold' });
        add('failed_requests', 'reliability', { count: watch.failed.length, requests: watch.failed.slice(0, 20) }, { cold_or_warm: 'cold' });
        if (refused.length) add('refused_requests', 'reliability', { count: refused.length, requests: refused.slice(0, 20), note: 'refused by the driver safety rules, not by the app' });
        // accessibility + responsiveness on the freshly loaded page
        await runAxe(first.page).catch(e => notMeasured.push('axe: ' + e.message.split('\n')[0]));
        if (this.record) fs.mkdirSync(path.join(ROOT, 'evidence/nfr'), { recursive: true });
        for (const w of nc.viewports) {
          await first.page.setViewportSize({ width: +w, height: +w < 600 ? 812 : +w < 1000 ? 1024 : 900 });
          await sleep(400);
          const shot = `evidence/nfr/${evId}_${w}.png`;
          if (this.record) try { await first.page.screenshot({ path: path.join(ROOT, shot), fullPage: true, timeout: 15000 }); shots.push(shot); } catch { }
          const f = await first.page.evaluate(PAGE_FACTS);
          add('viewport_overflow', 'responsiveness', { overflow: f.overflow, scroll_width: f.scroll_width, client_width: f.client_width, overflowing_elements: f.overflowing_elements, screenshot: shots.includes(shot) ? shot : null }, { viewport: f.viewport });
        }
        const f0 = first.facts;
        for (const p of f0.password_fields) add('password_autocomplete', 'security', { field: p.name, autocomplete: p.autocomplete });
        add('broken_images', 'reliability', { count: f0.broken_images.length, images: f0.broken_images });
        const m = f0.body_text.match(VERBOSE_ERROR); add('verbose_error', 'security', { found: !!m, excerpt: m ? trunc(f0.body_text.slice(Math.max(0, m.index - 100), m.index + 200), 400) : null });
        notMeasured.push('inp: needs real user interactions; not measured on page loads');
        if (nc.lighthouse) notMeasured.push('lighthouse: not implemented in explorer_driver.cjs yet');
      } finally { if (firstCtx) await firstCtx.close().catch(() => {}); }
    }
    for (const r of recs) delete r.viewport;
    if (!this.record) return { ok: true, scope, state: base.state, records_data: recs, not_measured: notMeasured };   // nfr_recheck: compare in memory, write nothing
    const ids = appendNfr(recs);
    patchEvidence(evId, e => { e.nfr = { ...(e.nfr || {}), scope, state: base.state, nfr_ids: ids, viewport_screenshots: shots, not_measured: notMeasured }; });
    if (scope === 'page') withLock('nfr_seen', () => { const f = nfrSeenFile(this.cfg), seen = readJson(f, {}); seen[`${this.role}|${tpl}`] ||= evId; writeJson(f, seen); });
    const facts = {};
    for (const r of recs) {
      if (r.category === 'performance' && r.check !== 'api_response') facts[`${r.check}_${r.cold_or_warm}_median`] = r.values.median;
      if (r.check === 'axe') facts.axe_violations = r.values.violations.length;
      if (r.check === 'security_header' && !r.values.present) (facts.headers_absent ||= []).push(r.values.header);
      if (r.check === 'viewport_overflow' && r.values.overflow) (facts.overflow_at ||= []).push(r.environment.viewport);
      if (r.check === 'console_error' && r.values.count) facts.console_errors = r.values.count;
      if (r.check === 'failed_requests' && r.values.count) facts.failed_requests = r.values.count;
    }
    return { ok: true, evidence_id: evId, screen: tpl, state: base.state, scope, nfr_ids: ids, records: ids.length, contaminated, facts, not_measured: notMeasured,
      note: 'Measurements only; nothing is judged against thresholds. Records are in nfr/results.json.' };
  }

  async capture(command, meta, { blocked, error, immediate, win, fieldRef, timingSensitive, extraObserved, full }) {
    const page = this.page, cfg = this.cfg;
    const obs = await page.evaluate(COLLECT, { fieldRef, full: !!full }).catch(e => ({ url: page.url(), title: '', messages: [], invalid_fields: [], collect_error: e.message.split('\n')[0] }));
    const net = win(this.net);
    const app = net.filter(n => !(n.method === 'GET' && STATIC_TYPES.has(n.type)) && !n.url.startsWith('data:'));
    const appRequests = app.map(n => ({ method: n.method, url: n.url, path: urlTemplate(n.url, cfg), type: n.type, status: n.status ?? null,
      ...(n.failure ? { failure: n.failure } : {}), ...(n.request_body ? { request_body: n.request_body } : {}), ...(n.response_body ? { response_body: n.response_body } : {}) }));
    const requestSent = app.some(n => ['xhr', 'fetch', 'document'].includes(n.type) || n.method !== 'GET');
    const consoleWin = win(this.consoleLog), errs = win(this.pageErrors), dialogs = win(this.dialogs).map(({ seq, ...d }) => d), downloads = win(this.downloads).map(({ seq, ...d }) => d);
    const tpl = urlTemplate(obs.url || page.url(), cfg);
    const fingerprint = obs.elements ? sha(JSON.stringify({ l: obs.landmarks, h: (obs.headings || []).filter(h => h.level <= 2), f: (obs.forms || []).map(f => [f.form, f.fields.length]) })) : undefined;
    const rec = {
      evidence_id: null, run_id: cfg.run_id, charter: this.charter, charter_id: this.charter, role: this.role,
      url: obs.url || page.url(), url_template: tpl, ...(fingerprint ? { structure_fingerprint: fingerprint } : {}),
      steps: [...this.stepsHuman], steps_machine: JSON.parse(JSON.stringify(this.steps)),
      command, ...meta,
      observed: { title: obs.title, page_headings: obs.page_headings, messages: obs.messages, ...(immediate && JSON.stringify(immediate) !== JSON.stringify(obs.messages) ? { messages_immediate: immediate } : {}),
        invalid_fields: obs.invalid_fields, ...(obs.field_value !== undefined ? { field_value: obs.field_value } : {}),
        focused: obs.focused, ...(dialogs.length ? { dialogs } : {}), ...(downloads.length ? { downloads_cancelled: downloads } : {}),
        tabs: this.pages.length, current_tab: this.cur, ...(extraObserved || {}) },
      network: { request_sent: requestSent, app_requests: appRequests, static_requests: net.length - app.length,
        ...(win(this.blockedReqs).length ? { refused_requests: win(this.blockedReqs).map(({ seq, ...r }) => r) } : {}),
        note: requestSent ? 'Request(s) sent to the app during this action' : 'No XHR/fetch/navigation or non-GET request during this action (only static assets, if any)' },
      console: { errors: consoleWin.filter(c => c.type === 'error').map(c => c.text), warnings: consoleWin.filter(c => c.type === 'warning').map(c => c.text), page_errors: errs.map(e => e.message) },
      timing_sensitive: !!timingSensitive, simulated: this.faults.length > 0, blocked: blocked || null, ...(error ? { driver_error: error } : {}),
      source: 'explorer_driver', session: this.name, timestamp: new Date().toISOString(),
    };
    if (obs.collect_error) rec.observed.collect_error = obs.collect_error;
    if (!this.record) return { rec, obs };
    const id = rec.evidence_id = nextEvidenceId();
    const shot = `evidence/screens/${id}.png`, dom = `evidence/dom/${id}.txt`;
    fs.mkdirSync(path.join(ROOT, 'evidence/screens'), { recursive: true }); fs.mkdirSync(path.join(ROOT, 'evidence/dom'), { recursive: true });
    try { await page.screenshot({ path: path.join(ROOT, shot), fullPage: true, timeout: 15000 }); rec.screenshot = shot; } catch (e) { rec.screenshot = null; rec.observed.screenshot_error = e.message.split('\n')[0]; }
    try {
      const text = await page.evaluate(() => document.body ? document.body.innerText : '').catch(() => '');
      const aria = await page.locator('body').ariaSnapshot({ timeout: 5000 }).catch(() => '(aria snapshot unavailable)');
      const html = await page.evaluate(() => (document.querySelector('main') || document.body || document.documentElement).outerHTML).catch(() => '');
      fs.writeFileSync(path.join(ROOT, dom), `URL: ${rec.url}\n\n=== VISIBLE TEXT ===\n${text}\n\n=== ARIA SNAPSHOT ===\n${aria}\n\n=== MAIN HTML ===\n${trunc(html, 300000)}\n`);
      rec.dom_snapshot = dom; rec._aria = aria;
    } catch { rec.dom_snapshot = null; }
    const aria = rec._aria; delete rec._aria;
    appendEvidence(rec);
    updateApiInventory(appRequests.filter(r => ['xhr', 'fetch'].includes(r.type) || r.method !== 'GET').map(r => ({ method: r.method, path: r.path, status: r.status, role: this.role, evidence_id: id,
      trigger: { screen: urlTemplate(this.prevUrl || rec.url, cfg), action: rec.steps[rec.steps.length - 1] }, probe: command === 'api' })), cfg);
    this.prevUrl = rec.url;
    this.log.push({ evidence_id: id, command, ...(meta.target ? { target: describeTarget(meta.target) } : {}), ...(meta.action ? { action: meta.action } : {}), blocked: rec.blocked, error: rec.driver_error || null });
    return { rec, obs, aria };
  }

  summary({ rec, obs, aria, nfrAuto }, full) {
    const s = { ok: !rec.driver_error, evidence_id: rec.evidence_id, url: rec.url, url_template: rec.url_template, title: rec.observed.title, page_headings: rec.observed.page_headings,
      messages: rec.observed.messages, ...(rec.observed.messages_immediate ? { messages_immediate: rec.observed.messages_immediate } : {}),
      invalid_fields: rec.observed.invalid_fields, ...(rec.observed.field_value !== undefined ? { field_value: rec.observed.field_value } : {}),
      ...(rec.observed.dialogs ? { dialogs: rec.observed.dialogs } : {}),
      request_sent: rec.network.request_sent, app_requests: rec.network.app_requests.map(r => `${r.method} ${r.path} -> ${r.status ?? r.failure ?? 'pending'}`),
      console_errors: rec.console.errors.length + rec.console.page_errors.length, ...(rec.console.page_errors.length ? { page_errors: rec.console.page_errors } : {}),
      ...(rec.console.errors.length ? { console_error_sample: rec.console.errors.slice(0, 3) } : {}),
      blocked: rec.blocked, ...(rec.driver_error ? { error: rec.driver_error } : {}), simulated: rec.simulated,
      ...(nfrAuto ? { nfr_auto_scan: nfrAuto } : {}) };
    if (full) Object.assign(s, { structure_fingerprint: rec.structure_fingerprint, headings: obs.headings, landmarks: obs.landmarks, forms: obs.forms,
      elements: obs.elements, focused: obs.focused, tabs: this.pages.map((p, i) => ({ n: i, url: urlTemplate(p.url(), this.cfg), current: i === this.cur })),
      aria_snapshot: trunc(aria, 6000) });
    return s;
  }

  async snapshot() {
    try { this.checkBudget(); } catch (e) { if (!(e instanceof BlockedError)) throw e; return this.summary(await this.capture('snapshot', {}, { blocked: { reason: e.reason, detail: e.detail }, win: () => [] })); }
    const mark = this.seq;
    return this.summary(await this.capture('snapshot', {}, { win: arr => arr.filter(x => x.seq > mark), full: true }), true);
  }

  async act({ ref, action, value, timingSensitive, dateOffset }) {
    if (!ref || !action) throw new Error('act needs --ref and --action');
    if (dateOffset != null && dateOffset !== true) {
      if (!['fill', 'paste'].includes(action)) throw new Error('--date-offset only works with fill or paste');
      value = relDate(String(dateOffset));                      // throws on a bad offset
    } else dateOffset = null;
    const page = this.page, loc = page.locator(`[data-qa-ref="${ref}"]`);
    if (!(await loc.count())) throw new Error(`ref ${ref} not on the current page (stale): take a new snapshot`);
    if (action !== 'upload' && !(await loc.isVisible())) throw new Error(`ref ${ref} is not visible (the page changed?): take a new snapshot`);
    const info = await loc.evaluate(el => {
      const f = el.form;
      return { tag: el.tagName.toLowerCase(), type: (el.getAttribute('type') || '').toLowerCase(), id: el.id || null, name_attr: el.getAttribute('name'),
        testid: el.getAttribute('data-testid') || el.getAttribute('data-test') || el.getAttribute('data-qa') || el.getAttribute('data-test-id'),
        text: (el.innerText || el.value || '').trim().slice(0, 200), value: el.type === 'password' ? '' : String(el.value || '').slice(0, 200),
        href: el.getAttribute('href') ? new URL(el.getAttribute('href'), location.href).href : null,
        formAction: f ? (f.getAttribute('action') || '') : null, placeholder: el.getAttribute('placeholder') };
    });
    const snap = await page.evaluate(COLLECT, { full: true }).then(o => o.elements.find(e => e.ref === ref)).catch(() => null);
    Object.assign(info, { role: snap?.role, name: snap?.name, label: snap?.label });
    const target = await buildDescriptor(page, ref, info);
    const v = value === true ? '' : value ?? '';
    // password fields are redacted, except values starting with run_config.test_data_prefix (e.g. a deliberate
    // wrong password "QA_AUTO_wrong1"): test data by definition, never a real credential, so it stays replayable
    const prefix = this.cfg.test_data_prefix;
    const secret = info.type === 'password' && !(prefix && String(v).startsWith(prefix));
    const shown = secret ? '<redacted>' : v;
    const meta = { target, action, value: shown, selector_quality: target.quality };
    const elCheck = this.safety.checkElement({ ...info, name: snap?.name });
    if (!elCheck.allow) { const mark = this.seq; return this.summary(await this.capture('act', meta, { blocked: { reason: elCheck.reason, detail: elCheck.detail }, win: arr => arr.filter(x => x.seq > mark), extraObserved: { not_performed: true } })); }
    if (info.href && action === 'click') { const d = this.safety.checkRequest({ url: info.href, method: 'GET', type: 'document' }); if (!d.allow) { const mark = this.seq; return this.summary(await this.capture('act', meta, { blocked: { reason: d.reason === 'off_domain' ? 'driver_refused' : d.reason, detail: `link to ${info.href}` }, win: arr => arr.filter(x => x.seq > mark), extraObserved: { not_performed: true } })); } }
    let files = null;
    if (action === 'upload') {
      files = String(v).split(',').map(s => s.trim()).filter(Boolean).map(p => path.resolve(ROOT, p));
      for (const f of files) {
        if (!fs.existsSync(f)) throw new Error(`upload file not found: ${f}`);
        if (!f.startsWith(ROOT + path.sep) && !f.startsWith(FILES + path.sep)) throw new Error('upload files must be inside the project (use genfile, which writes to .driver/files)');
      }
    }
    // a secret is replayable only if it is exactly the role's configured login secret (compared here, never
    // stored); anything else (e.g. a deliberately wrong password) stays unreplayable
    const cfgSecret = secret ? configuredSecrets(this.cfg, this.role).includes(String(v)) : false;
    const step = { cmd: 'act', target, action, value: secret ? '<redacted>' : (files ? files.map(rel) : v),
      ...(secret ? (cfgSecret ? { secret_ref: 'login_steps' } : { replayable: false }) : {}), ...(action === 'paste' ? { mode: 'replace' } : {}),
      ...(dateOffset ? { date_offset: dateOffset } : {}) };
    const d = describeTarget(target), hv = (typeof shown === 'string' && shown.length > 80 ? `"${shown.slice(0, 40)}…" (${shown.length} chars)` : `"${shown}"`)
      + (dateOffset ? ` (today ${dateOffset}; recomputed on replay)` : '');
    const human = { click: `Click ${d}`, click_twice: `Double-click ${d} (two quick clicks)`, fill: `Fill ${d} with ${hv}`, paste: `Paste ${hv} into ${d}`,
      select: `Select "${v}" in ${d}`, check: `${v === 'false' ? 'Uncheck' : 'Check'} ${d}`, upload: files && files.length ? `Upload ${files.map(f => path.basename(f)).join(', ')} to ${d}` : `Clear the files in ${d}`,
      press: `Press ${v} in ${d}`, hover: `Hover over ${d}` }[action];
    if (!human) throw new Error(`unknown action ${action}`);
    const fieldRef = ['fill', 'paste', 'select', 'check', 'upload', 'press'].includes(action) ? ref : null;
    return this.summary(await this.run('act', meta, async () => {
      await performAction(page, loc, action, v, files, 'replace');
    }, { step, human, fieldRef, timingSensitive }));
  }

  async nav(url) {
    const abs = new URL(url, this.cfg.base_url).href;
    const d = this.safety.checkRequest({ url: abs, method: 'GET', type: 'document' });
    if (!d.allow) { const mark = this.seq; return this.summary(await this.capture('nav', { url: abs }, { blocked: { reason: d.reason === 'off_domain' ? 'driver_refused' : d.reason, detail: d.detail }, win: arr => arr.filter(x => x.seq > mark), extraObserved: { not_performed: true } })); }
    return this.summary(await this.run('nav', { url: abs }, () => this.page.goto(abs, { waitUntil: 'domcontentloaded', timeout: 30000 }),
      { step: { cmd: 'nav', url: abs }, human: `Open ${urlTemplate(abs, this.cfg)} directly (address bar)` }));
  }
  async simple(cmd, opts) {
    const C = {
      back: [() => this.page.goBack({ timeout: 15000 }), { cmd: 'back' }, 'Press the browser Back button'],
      refresh: [() => this.page.reload({ timeout: 30000 }), { cmd: 'refresh' }, 'Reload the page'],
      wait_idle: [async () => {}, null, null],
      new_tab: [async () => { const p = await this.context.newPage(); this.cur = this.pages.indexOf(p); if (opts.url) await p.goto(new URL(opts.url, this.cfg.base_url).href, { waitUntil: 'domcontentloaded' }); },
        { cmd: 'new_tab', ...(opts.url ? { url: new URL(opts.url, this.cfg.base_url).href } : {}) }, `Open a new tab${opts.url ? ' at ' + urlTemplate(new URL(opts.url, this.cfg.base_url).href, this.cfg) : ''}`],
      switch_tab: [async () => { const n = +opts.n; if (!this.pages[n]) throw new Error(`no tab ${n}`); this.cur = n; await this.page.bringToFront(); }, { cmd: 'switch_tab', n: +opts.n }, `Switch to tab ${+opts.n + 1}`],
    }[cmd];
    if (cmd === 'new_tab' && opts.url) { const d = this.safety.checkRequest({ url: new URL(opts.url, this.cfg.base_url).href, method: 'GET', type: 'document' }); if (!d.allow) throw new BlockedError('driver_refused', d.detail); }
    return this.summary(await this.run(cmd, {}, C[0], { step: C[1], human: C[2] }));
  }

  setDialog(policy) {
    if (!['accept', 'dismiss'].includes(policy)) throw new Error('--policy accept|dismiss');
    this.dialogPolicy = policy; this.steps.push({ cmd: 'dialog', policy }); this.stepsHuman.push(`Answer the next dialogs with "${policy}"`);
    return { ok: true, dialog_policy: policy, note: 'alerts are always acknowledged; confirm/prompt/beforeunload follow this policy' };
  }

  async api({ method = 'GET', path: p, body, role }) {
    if (!p) throw new Error('api needs --path');
    const M = String(method).toUpperCase(), abs = new URL(p, this.cfg.base_url).href, asRole = role || this.role;
    const meta = { api: { method: M, url: abs, role: asRole, body: body ? redactText(body) : undefined } };
    const mark = this.seq, refuse = (reason, detail) => this.capture('api', meta, { blocked: { reason, detail }, win: arr => arr.filter(x => x.seq > mark), extraObserved: { not_performed: true } }).then(r => this.summary(r));
    if (!this.cfg.allow_api_probe) return refuse('driver_refused', 'allow_api_probe is false in run_config.json');
    const d = this.safety.checkRequest({ url: abs, method: M, type: 'fetch' });
    if (!d.allow) return refuse(d.reason === 'off_domain' ? 'driver_refused' : d.reason, d.detail);
    let response = null;
    const res = await this.run('api', meta, async () => {
      const ss = await this.ensureRoleSession(asRole);
      const rc = await pwRequest.newContext({ baseURL: this.cfg.base_url, ...(ss ? { storageState: ss } : {}) });
      try {
        let data = body; try { data = body ? JSON.parse(body) : undefined; } catch {}
        const r = await rc.fetch(abs, { method: M, data, failOnStatusCode: false, maxRedirects: 0, timeout: 30000 });
        response = { status: r.status(), content_type: r.headers()['content-type'] || '', body: redactText(await r.text().catch(() => ''), r.headers()['content-type']) };
      } finally { await rc.dispose(); }
    }, { step: { cmd: 'api', method: M, url: abs, body: body || null, role: asRole }, human: `Send ${M} ${urlTemplate(abs, this.cfg)} directly as ${asRole}${body ? ' with body ' + trunc(redactText(body), 120) : ''}` , extraObserved: {} });
    if (response) {
      res.rec.observed.api_response = response;
      withLock('evidence_index', () => { const f = path.join(ROOT, 'evidence/index.json'), list = readJson(f, []); const i = list.findIndex(e => e.evidence_id === res.rec.evidence_id); if (i >= 0) { list[i].observed.api_response = response; writeJson(f, list); } });
      updateApiInventory([{ method: M, path: urlTemplate(abs, this.cfg), status: response.status, role: asRole, evidence_id: res.rec.evidence_id, probe: true }], this.cfg);
    }
    return { ...this.summary(res), api_response: response };
  }

  async fault({ pattern, mode, ms, clear }) {
    if (clear) {
      for (const f of this.faults) await this.context.unroute(f.pattern, f.handler).catch(() => {});
      this.faults = []; this.steps.push({ cmd: 'fault_clear' }); this.stepsHuman.push('Stop simulating failures');
      return { ok: true, faults: [] };
    }
    if (!this.cfg.allow_fault_injection) { const mark = this.seq; return this.summary(await this.capture('fault', { fault: { pattern, mode } }, { blocked: { reason: 'driver_refused', detail: 'allow_fault_injection is false in run_config.json' }, win: arr => arr.filter(x => x.seq > mark), extraObserved: { not_performed: true } })); }
    if (!pattern || !['abort', 'delay', 'status500'].includes(mode)) throw new Error('fault needs --pattern and --mode abort|delay|status500');
    const delay = +(ms || 5000);
    const handler = async route => {
      if (mode === 'abort') return route.abort('failed');
      if (mode === 'status500') return route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"simulated by explorer_driver"}' });
      await sleep(delay); return route.fallback();
    };
    await this.context.route(pattern, handler);
    this.faults.push({ pattern, mode, handler });
    this.steps.push({ cmd: 'fault', pattern, mode, ms: delay }); this.stepsHuman.push(`Simulate ${mode}${mode === 'delay' ? ' ' + delay + ' ms' : ''} for requests matching ${pattern}`);
    return { ok: true, faults: this.faults.map(f => ({ pattern: f.pattern, mode: f.mode })), note: 'evidence recorded while a fault is active is marked simulated: true' };
  }

  // Append this browser session to session_reports/<charter>.log.json. Called by end, and by start
  // when a new start replaces a running session (new role or charter), so nothing is mixed or lost.
  flushLog() {
    if (!this.startedAt || !this.log.length && !this.actions) return null;
    const f = path.join(ROOT, 'session_reports', (this.charter || 'no-charter') + '.log.json');
    const entry = { session: this.name, role: this.role, started_at: new Date(this.startedAt).toISOString(), ended_at: new Date().toISOString(),
      actions: this.actions, budget: this.budget, evidence: this.log.map(l => l.evidence_id), blocked: this.log.filter(l => l.blocked), errors: this.log.filter(l => l.error),
      off_domain_static_assets_loaded: this.offDomainStatic, log: this.log };
    withLock('session_log', () => { const prev = readJson(f, { charter_id: this.charter, sessions: [] }); prev.sessions.push(entry); writeJson(f, prev); });
    this.log = []; this.actions = 0; this.offDomainStatic = 0;
    return { f, entry };
  }

  async end() {
    const r = this.flushLog();
    await this.browser.close().catch(() => {});
    return { ok: true, session_log: r ? rel(r.f) : null, actions: r ? r.entry.actions : 0, evidence: r ? r.entry.evidence.length : 0, blocked: r ? r.entry.blocked.length : 0 };
  }
}

async function performAction(page, loc, action, v, files, pasteMode) {
  const T = { timeout: 8000 };
  switch (action) {
    case 'click': return loc.click(T);
    case 'click_twice': return loc.dblclick(T);
    case 'fill': return loc.fill(String(v), T);
    case 'paste':   // 'replace' pastes over the field's selected text; steps recorded before that mode existed inserted at the cursor
      if (pasteMode === 'replace') await loc.selectText(T).catch(() => loc.focus(T)); else await loc.focus(T);
      return page.keyboard.insertText(String(v));
    case 'select': {
      const byLabel = await loc.evaluate((el, x) => [...(el.options || [])].some(o => o.textContent.trim() === x), String(v)).catch(() => false);
      return loc.selectOption(byLabel ? { label: String(v) } : String(v), T);
    }
    case 'check': return v === 'false' ? loc.uncheck(T) : loc.check(T);
    case 'upload': return loc.setInputFiles(files || [], T);
    case 'press': return loc.press(String(v), T);
    case 'hover': return loc.hover(T);
  }
}

// ---------------------------------------------------------------- local test files
function genfile({ name, bytes, like }) {
  if (!name || /[\\/]/.test(name)) throw new Error('genfile needs --name (a file name, no folders)');
  const n = Math.max(0, +(bytes ?? 0)), kind = (like || path.extname(name).slice(1) || 'txt').toLowerCase();
  const head = { pdf: Buffer.from('%PDF-1.4\n%QA_AUTO test file\n'), png: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    jpg: Buffer.from([0xff, 0xd8, 0xff, 0xe0]), jpeg: Buffer.from([0xff, 0xd8, 0xff, 0xe0]), exe: Buffer.from('MZ'), txt: Buffer.from('QA_AUTO test file\n') }[kind] || Buffer.alloc(0);
  const buf = Buffer.alloc(n, 0x41); head.copy(buf, 0, 0, Math.min(head.length, n));
  fs.mkdirSync(FILES, { recursive: true }); const f = path.join(FILES, name); fs.writeFileSync(f, buf);
  return { ok: true, path: rel(f), bytes: n, content_like: kind };
}

// ---------------------------------------------------------------- replay (Verifier support)
const normVal = v => typeof v === 'string' ? v.replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, '<ISO>').replace(/\d{1,2} [A-Z][a-z]{2} \d{4},? \d{1,2}:\d{2} ?[ap]m/gi, '<DATETIME>')
  .replace(/\b[A-Z]{2,6}-?\d{4,}\b/g, '<REF>').replace(/\b\d{6,}\b/g, '<NUM>') : v;
// Transient messages (toasts, status/live regions) come and go with timing, so they are not part of
// the strict comparison; they are reported separately. Persistent messages (alerts, field errors) are.
const TRANSIENT = new Set(['toast', 'status', 'live']);
function outcome(rec) {
  return { url_template: rec.url_template, messages: (rec.observed.messages || []).filter(m => !TRANSIENT.has(m.kind)).map(m => normVal(m.text)).sort(),
    invalid: (rec.observed.invalid_fields || []).map(f => normVal(f.validation_message)).sort(),
    requests: (rec.network.app_requests || []).filter(r => ['xhr', 'fetch', 'document'].includes(r.type) || r.method !== 'GET').map(r => `${r.method} ${r.path} ${r.status}`).sort(),
    ...(rec.observed.field_value !== undefined ? { field_value: normVal(rec.observed.field_value) } : {}) };
}
// Re-run an evidence item's recorded steps (steps_machine) in a fresh, non-recording session.
// Recorded steps are never changed: a step that can't be performed throws (-> replay_error).
// Date relative to today (local time), for inputs whose meaning depends on the current date (ages, expiry):
// "-21y+1d" = 21 years ago plus one day. Units y, m (months), w, d. Returns YYYY-MM-DD (the value an
// <input type=date> takes). Recorded as the step's date_offset, so a replay recomputes it from the replay day.
function relDate(offset, base = new Date()) {
  const s = String(offset).replace(/\s+/g, '').replace(/^today/i, '');
  if (s && !/^([+-]\d+[ymwd])+$/i.test(s)) throw new Error(`bad --date-offset "${offset}" (e.g. -21y, -21y+1d, -60y-1d)`);
  const d = new Date(base.getFullYear(), base.getMonth(), base.getDate());
  for (const [, sign, n, u] of s.matchAll(/([+-])(\d+)([ymwd])/gi)) {
    const k = (sign === '-' ? -1 : 1) * +n, unit = u.toLowerCase();
    if (unit === 'y' || unit === 'm') {        // clamp to month end: 31 Mar -1m = 28/29 Feb, 29 Feb -1y = 28 Feb
      const day = d.getDate(); d.setDate(1);
      d.setMonth(d.getMonth() + k * (unit === 'y' ? 12 : 1));
      d.setDate(Math.min(day, new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate()));
    } else d.setDate(d.getDate() + k * (unit === 'w' ? 7 : 1));
  }
  const p = x => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
function configuredSecrets(cfg, role) {
  return (((cfg.roles || {})[role] || {}).login_steps || []).filter(ls => ls.fill)
    .map(ls => ls.value != null ? String(ls.value) : ls.value_env ? process.env[ls.value_env] : null).filter(v => v != null && v !== '');
}
// A secret step recorded with secret_ref "login_steps" (the value was the role's configured login secret)
// is replayed with that secret, found through the login fill step that targets the same element; never
// from the evidence. Steps marked replayable: false (any other secret, e.g. a wrong-password test) can't be
// replayed: the value is unknown, and replacing it would change the recorded input.
async function secretFor(s, role, loc) {
  const steps = ((s.cfg.roles || {})[role] || {}).login_steps || [];
  for (const ls of steps) {
    if (!ls.fill || (ls.value == null && !ls.value_env)) continue;
    const same = await loc.evaluate((el, sel) => { try { return el.matches(sel); } catch { return false; } }, ls.fill).catch(() => false);
    if (!same) continue;
    const v = ls.value != null ? String(ls.value) : process.env[ls.value_env];
    if (v == null) throw new Error(`redacted secret: environment variable ${ls.value_env} is not set`);
    return v;
  }
  throw new Error(`redacted secret: no login_steps fill for role ${role} targets this field`);
}
async function reachState(s, orig) {
  const st = orig.steps_machine[0];
  await s.start({ role: st.role, charter: orig.charter_id, url: st.url });
  let last = null;
  for (const step of orig.steps_machine.slice(1)) {
    const mark = s.seq;
    if (step.cmd === 'act') { const loc = locatorFor(s.page, step.target); if ((await loc.count()) < 1) throw new Error(`selector not found: ${describeTarget(step.target)}`);
      const el = step.target.nth != null ? loc : loc.first();
      if (step.replayable === false) throw new Error('redacted secret: the value was not the configured login secret (e.g. a wrong-password test), so it cannot be replayed');
      const value = step.secret_ref === 'login_steps' ? await secretFor(s, st.role, el) : step.date_offset ? relDate(step.date_offset) : step.value;
      await performAction(s.page, el, step.action, value, step.action === 'upload' ? [].concat(step.value).map(p => path.resolve(ROOT, p)) : null, step.mode); }
    else if (step.cmd === 'nav') await s.page.goto(step.url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    else if (step.cmd === 'back') await s.page.goBack({ timeout: 15000 });
    else if (step.cmd === 'refresh') await s.page.reload({ timeout: 30000 });
    else if (step.cmd === 'new_tab') { const p = await s.context.newPage(); s.cur = s.pages.indexOf(p); if (step.url) await p.goto(step.url); }
    else if (step.cmd === 'switch_tab') s.cur = step.n;
    else if (step.cmd === 'dialog') s.dialogPolicy = step.policy;
    else if (step.cmd === 'fault' || step.cmd === 'fault_clear' || step.cmd === 'api') throw new Error(`step ${step.cmd} not supported in replay yet`);
    await sleep(150); await s.waitIdle();
    last = { mark, step };
  }
  return last;
}

// ---------------------------------------------------------------- nfr_recheck (Verifier)
// Facts compared per NFR record. Deterministic checks must match exactly; timings must be within a
// relative tolerance (run_config.nfr.recheck_timing_tolerance, default 0.5 = ±50%; CLS ±0.05 absolute).
const TIMING_CHECKS = new Set(['ttfb', 'dom_content_loaded', 'load', 'lcp', 'cls', 'page_weight', 'request_count', 'api_response']);
function nfrKey(r) {
  const v = r.values || {};
  return [r.check, v.header || v.cookie || v.endpoint || v.field || '', r.check === 'viewport_overflow' ? r.environment?.viewport : '', TIMING_CHECKS.has(r.check) ? r.cold_or_warm : ''].join('|');
}
function nfrFact(r) {
  const v = r.values || {};
  switch (r.check) {
    case 'security_header': return { present: v.present, value: v.value == null ? null : String(v.value).replace(/\s+/g, ' ').trim() };
    case 'cookie_flag': return { secure: v.secure, http_only: v.http_only, same_site: v.same_site };
    case 'https': return { document_protocol: v.document_protocol, http_app_requests: (v.http_app_requests || []).length > 0 };
    case 'mixed_content': return { page_is_https: v.page_is_https, mixed: (v.http_subresources || []).length > 0 };
    case 'sensitive_data_in_url': return { found: v.found, query_keys: [...(v.query_keys || [])].sort() };
    case 'verbose_error': return { found: v.found };
    case 'password_autocomplete': return { autocomplete: v.autocomplete };
    case 'viewport_overflow': return { overflow: v.overflow };
    case 'console_error': case 'failed_requests': case 'broken_images': return { any: (v.count || 0) > 0 };
    case 'axe': return { rules: (v.violations || []).map(x => `${x.rule}:${x.impact}`).sort() };
    default: return TIMING_CHECKS.has(r.check) ? { median: v.median, unit: v.unit } : null;
  }
}
function nfrCompare(rec, got, tol) {
  if (!got) return { result: 'fail', reason: 'not observed in replay' };
  const a = nfrFact(rec), b = nfrFact(got);
  if (rec.check === 'axe') {   // every recorded rule must fail again; zero recorded must stay zero; new rules are reported, not a failure
    const missing = a.rules.filter(x => !b.rules.includes(x)), added = b.rules.filter(x => !a.rules.includes(x));
    const ok = missing.length === 0 && (a.rules.length > 0 || b.rules.length === 0);
    return { result: ok ? 'pass' : 'fail', replayed: b, ...(missing.length ? { missing_rules: missing } : {}), ...(added.length ? { new_rules: added } : {}) };
  }
  if (TIMING_CHECKS.has(rec.check)) {
    if (a.median == null || b.median == null) return { result: 'fail', replayed: b, reason: 'no value' };
    const ok = rec.check === 'cls' ? Math.abs(b.median - a.median) <= 0.05 : a.median === 0 ? b.median === 0 : Math.abs(b.median - a.median) / a.median <= tol;
    return { result: ok ? 'pass' : 'fail', replayed: b, ...(rec.check !== 'cls' && a.median ? { ratio: Math.round(b.median / a.median * 100) / 100 } : {}) };
  }
  return { result: JSON.stringify(a) === JSON.stringify(b) ? 'pass' : 'fail', replayed: b };
}
async function nfrRecheck({ nfr, runs }) {
  const cfg = loadCfg(), all = readJson(path.join(ROOT, 'nfr/results.json'), []), evIdx = readJson(path.join(ROOT, 'evidence/index.json'), []);
  const ids = String(nfr || '').split(',').map(s => s.trim()).filter(Boolean);
  if (!ids.length) throw new Error('nfr_recheck needs --nfr NFR-####[,NFR-####]');
  const tol = +(cfg.nfr?.recheck_timing_tolerance ?? 0.5), n = +runs || cfg.replay?.runs || 1, out = [];
  const groups = {};
  for (const id of ids) {
    const r = all.find(x => x.nfr_id === id);
    if (!r) { out.push({ nfr_id: id, status: 'replay_error', reason: 'not in nfr/results.json' }); continue; }
    if (r.check === 'refused_requests') { out.push({ nfr_id: id, check: r.check, status: 'replay_error', reason: 'driver safety record, not app behavior' }); continue; }
    (groups[r.evidence_id] ||= []).push(r);
  }
  for (const [evId, recs] of Object.entries(groups)) {
    const orig = evIdx.find(e => e.evidence_id === evId);
    const fail = reason => recs.forEach(r => out.push({ nfr_id: r.nfr_id, check: r.check, evidence_id: evId, status: 'replay_error', reason }));
    if (!orig) { fail(`${evId} not in evidence/index.json`); continue; }
    if (!orig.steps_machine) { fail('no steps_machine'); continue; }
    if (orig.steps_machine.some(s => s.replayable === false)) { fail('redacted secret: the value was not the configured login secret, so it cannot be replayed'); continue; }
    if (orig.blocked) { fail('blocked_action'); continue; }
    if (recs.some(r => r.contaminated)) { fail('contaminated measurement (fault injection active); not rechecked'); continue; }
    const scope = recs[0].scope || orig.nfr?.scope || 'page', state = recs[0].state;
    const coldRuns = Math.min(3, Math.max(1, ...recs.filter(r => TIMING_CHECKS.has(r.check) && r.cold_or_warm === 'cold').map(r => (r.values.runs || []).length)));
    const needWarm = recs.some(r => r.cold_or_warm === 'warm');
    const per = Object.fromEntries(recs.map(r => [r.nfr_id, []]));
    for (let i = 0; i < n; i++) {
      const s = new Session({ cfg, name: 'nfr_recheck', record: false });
      try {
        await s.launch();
        await reachState(s, orig);
        if (s.blockedReqs.length) { recs.forEach(r => per[r.nfr_id].push({ run: i + 1, result: 'error', reason: 'blocked_action', detail: s.blockedReqs[0].url })); continue; }
        const scan = await s.nfrScan({ scope, state, repeats: needWarm ? Math.max(2, coldRuns) : coldRuns, auto: true });
        const byKey = {}; for (const g of scan.records_data) byKey[nfrKey(g)] = g;
        for (const r of recs) per[r.nfr_id].push({ run: i + 1, ...nfrCompare(r, byKey[nfrKey(r)], tol) });
      } catch (e) {
        recs.forEach(r => per[r.nfr_id].push({ run: i + 1, result: 'error', reason: e instanceof BlockedError ? e.reason : 'driver_error', detail: e.message.split('\n')[0] }));
      } finally { await s.browser?.close().catch(() => {}); }
    }
    for (const r of recs) {
      const res = per[r.nfr_id], passed = res.filter(x => x.result === 'pass').length, errors = res.filter(x => x.result === 'error').length, ran = res.length - errors;
      const status = errors === res.length ? 'replay_error' : passed === ran && errors === 0 ? 'reproducible' : passed === 0 && errors === 0 ? 'not_reproducible' : errors ? 'replay_error' : 'flaky';
      out.push({ nfr_id: r.nfr_id, check: r.check, screen: r.screen, state: r.state, role: r.role, evidence_id: evId, recorded: nfrFact(r),
        comparison: TIMING_CHECKS.has(r.check) ? `median within ${r.check === 'cls' ? '±0.05' : '±' + tol * 100 + '%'}` : 'exact facts', runs: res.length, passed, errors, status, results: res });
    }
  }
  return { ok: true, runs: n, results: out, note: 'Timings are compared with a tolerance; a different environment load can make them flaky. Deterministic checks must match exactly.' };
}

async function replay({ evidence, runs }) {
  const cfg = loadCfg(), list = readJson(path.join(ROOT, 'evidence/index.json'), []);
  const orig = list.find(e => e.evidence_id === evidence);
  if (!orig) throw new Error(`${evidence} not in evidence/index.json`);
  if (!orig.steps_machine) return { evidence_id: evidence, status: 'replay_error', reason: 'no steps_machine (not recorded by explorer_driver; use scripts/replay.cjs)' };
  if (orig.steps_machine.some(s => s.replayable === false)) return { evidence_id: evidence, status: 'replay_error', reason: 'redacted secret: the value was not the configured login secret (e.g. a wrong-password test), so it cannot be replayed' };
  if (orig.blocked) return { evidence_id: evidence, status: 'replay_error', reason: 'blocked_action' };
  const want = outcome(orig), results = [];
  for (let i = 0; i < (+runs || cfg.replay?.runs || 1); i++) {
    const s = new Session({ cfg, name: 'replay', record: false });
    try {
      await s.launch();
      const last = await reachState(s, orig);
      if (s.blockedReqs.length) { results.push({ run: i + 1, result: 'error', reason: 'blocked_action', detail: s.blockedReqs[0].url }); continue; }
      const fieldRef = last && last.step.cmd === 'act' && ['fill', 'paste', 'select', 'check', 'press'].includes(last.step.action)
        ? await locatorFor(s.page, last.step.target).first().evaluate(el => el.getAttribute('data-qa-ref') || (el.setAttribute('data-qa-ref', 'replay-target'), 'replay-target')).catch(() => null) : null;
      const mark = last ? last.mark : 0;
      const { rec } = await s.capture('replay', {}, { win: arr => arr.filter(x => x.seq > mark), fieldRef });
      const got = outcome(rec), diffs = Object.keys(want).filter(k => JSON.stringify(want[k]) !== JSON.stringify(got[k])).map(k => ({ field: k, recorded: want[k], replayed: got[k] }));
      const transient = (rec.observed.messages || []).filter(m => TRANSIENT.has(m.kind)).map(m => m.text);
      results.push({ run: i + 1, result: diffs.length ? 'fail' : 'pass', ...(diffs.length ? { diffs } : {}), ...(transient.length ? { transient_messages_seen: transient } : {}) });
    } catch (e) {
      results.push({ run: i + 1, result: 'error', reason: e instanceof BlockedError ? e.reason : 'driver_error', detail: e.message.split('\n')[0] });
    } finally { await s.browser?.close().catch(() => {}); }
  }
  const passed = results.filter(r => r.result === 'pass').length, errors = results.filter(r => r.result === 'error').length, ran = results.length - errors;
  const status = errors === results.length ? 'replay_error' : passed === ran && errors === 0 ? 'reproducible' : passed === 0 && errors === 0 ? 'not_reproducible' : errors ? 'replay_error' : 'flaky';
  return { evidence_id: evidence, runs: results.length, passed, errors, status, compared: Object.keys(want), results };
}

// ---------------------------------------------------------------- daemon + client
const stateFile = name => path.join(DRV, `session_${name}.json`);
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

async function serve(name) {
  const cfg = loadCfg(), s = new Session({ cfg, name });
  await s.launch();
  const token = crypto.randomBytes(16).toString('hex');
  let queue = Promise.resolve(), idle;
  const bump = () => { clearTimeout(idle); idle = setTimeout(async () => { await s.end().catch(() => {}); fs.rmSync(stateFile(name), { force: true }); process.exit(0); }, IDLE_SHUTDOWN_MS); };
  const server = http.createServer((req, res) => {
    let body = ''; req.on('data', c => body += c); req.on('end', () => {
      let msg; try { msg = JSON.parse(body); } catch { res.writeHead(400).end(); return; }
      if (msg.token !== token) { res.writeHead(403).end(); return; }
      bump();
      queue = queue.then(async () => {
        let out;
        try {
          const o = msg.opts || {};
          switch (msg.cmd) {
            case 'start': if (!o.role) throw new Error('start needs --role'); out = s.summary(await s.start({ role: o.role, charter: o.charter || null, url: o.url })); break;
            case 'snapshot': out = await s.snapshot(); break;
            case 'act': out = await s.act({ ref: o.ref, action: o.action, value: o.value, timingSensitive: !!o.timingSensitive, dateOffset: o.dateOffset }); break;
            case 'nav': if (!o.url) throw new Error('nav needs --url'); out = await s.nav(o.url); break;
            case 'back': case 'refresh': case 'wait_idle': case 'new_tab': case 'switch_tab': out = await s.simple(msg.cmd, o); break;
            case 'dialog': out = s.setDialog(o.policy); break;
            case 'api': out = await s.api({ method: o.method, path: o.path, body: o.body === true ? '' : o.body, role: o.role }); break;
            case 'fault': out = await s.fault({ pattern: o.pattern, mode: o.mode, ms: o.ms, clear: !!o.clear }); break;
            case 'nfr_scan': out = await s.nfrScan({ scope: o.scope || 'page', state: o.state === true ? undefined : o.state, repeats: o.repeats, threshold: o.threshold }); break;
            case 'status': out = { ok: true, session: name, role: s.role, charter: s.charter, actions: s.actions, budget: s.budget, tabs: s.pages.map(p => urlTemplate(p.url(), cfg)), current_tab: s.cur, dialog_policy: s.dialogPolicy, faults: s.faults.map(f => ({ pattern: f.pattern, mode: f.mode })) }; break;
            case 'end': out = await s.end(); break;
            default: throw new Error('unknown command ' + msg.cmd);
          }
        } catch (e) {
          out = e instanceof BlockedError ? { ok: false, blocked: { reason: e.reason, detail: e.detail } } : { ok: false, error: e.message.split('\n')[0] };
        }
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(out));
        if (msg.cmd === 'end') { server.close(); fs.rmSync(stateFile(name), { force: true }); setTimeout(() => process.exit(0), 100); }
      });
    });
  });
  server.listen(0, '127.0.0.1', () => { writeJson(stateFile(name), { pid: process.pid, port: server.address().port, token, started_at: new Date().toISOString() }); bump(); });
}

function post(state, cmd, opts) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify({ token: state.token, cmd, opts });
    const req = http.request({ host: '127.0.0.1', port: state.port, method: 'POST', path: '/', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) }, timeout: 600000 },
      res => { let b = ''; res.on('data', c => b += c); res.on('end', () => { try { resolve(JSON.parse(b)); } catch { reject(new Error(`bad response (${res.statusCode})`)); } }); });
    req.on('error', reject); req.on('timeout', () => req.destroy(new Error('driver timeout'))); req.end(data);
  });
}

async function main() {
  const { cmd, opts } = parseArgs(process.argv.slice(2));
  const name = String(opts.session || 'default').replace(/[^\w-]/g, '_');
  if (cmd === '__serve') return serve(name);
  const print = o => { process.stdout.write(JSON.stringify(o, null, 2) + '\n'); if (o && o.ok === false && !o.blocked) process.exitCode = 1; };
  if (!cmd || cmd === 'help' || cmd === '--help') { print({ ok: true, usage: fs.readFileSync(__filename, 'utf8').split('\n').slice(0, 31).join('\n') }); return; }
  if (cmd === 'genfile') return print(genfile(opts));
  if (cmd === 'nfr_recheck') return print(await nfrRecheck(opts));
  if (cmd === 'replay') {
    if (!opts.evidence || opts.evidence === true) throw new Error('replay needs --evidence EV-####[,EV-####]');
    const ids = String(opts.evidence).split(',').map(s => s.trim()).filter(Boolean);
    if (ids.length === 1 && !opts.out) return print(await replay({ ...opts, evidence: ids[0] }));
    // batch: one after another (never in parallel); with --out, each result is saved as it finishes and
    // IDs already in the file are skipped, so a batch cut off by a timeout can simply be run again
    const outFile = opts.out && opts.out !== true ? path.resolve(process.cwd(), opts.out) : null;
    const done = outFile ? readJson(outFile, []) : [];
    const have = new Set(done.map(r => r.evidence_id));
    for (const id of ids) {
      if (have.has(id)) continue;
      let r;
      try { r = await replay({ ...opts, evidence: id }); } catch (e) { r = { evidence_id: id, status: 'replay_error', reason: 'driver_error', detail: e.message.split('\n')[0] }; }
      r.replayed_at = new Date().toISOString(); r.browser = CHANNEL;
      done.push(r); have.add(id);
      if (outFile) writeJson(outFile, done);
    }
    const sel = done.filter(r => ids.includes(r.evidence_id));
    const by = {}; for (const r of sel) by[r.status] = (by[r.status] || 0) + 1;
    return print({ ok: true, requested: ids.length, by_status: by, ...(outFile ? { out: path.relative(process.cwd(), outFile) } : {}),
      results: outFile ? sel.map(r => ({ evidence_id: r.evidence_id, status: r.status, passed: r.passed, errors: r.errors, ...(r.reason ? { reason: r.reason } : {}) })) : sel });
  }
  let state = readJson(stateFile(name), null);
  if (state && !alive(state.pid)) { fs.rmSync(stateFile(name), { force: true }); state = null; }
  if (cmd === 'start') {
    if (!state) {
      fs.mkdirSync(DRV, { recursive: true });
      const logFd = fs.openSync(path.join(DRV, `session_${name}.log`), 'a');
      spawn(process.execPath, [__filename, '__serve', '--session', name], { cwd: ROOT, detached: true, stdio: ['ignore', logFd, logFd], windowsHide: true }).unref();
      for (let i = 0; i < 600 && !(state = readJson(stateFile(name), null)); i++) await sleep(100);
      if (!state) return print({ ok: false, error: `driver did not start; see ${rel(path.join(DRV, `session_${name}.log`))}` });
    }
  } else if (!state) return print({ ok: false, error: `no running session "${name}": run start first` });
  print(await post(state, cmd, opts));
}

main().catch(e => { process.stdout.write(JSON.stringify({ ok: false, error: e.message.split('\n')[0] }, null, 2) + '\n'); process.exitCode = 1; });
