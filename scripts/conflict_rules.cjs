#!/usr/bin/env node
// Rule-based conflict check for the Auditor (design.md §8 step 5 and step 3b).
// Node fallback for scripts/conflict_rules.py (same options, rules and JSON output) until Python is
// installed. Keep the two in step: a rule change goes into both, and both self-tests must pass.
//
// Kinds (picked automatically, or --kind):
//   value   finding.rule (min/max/length/allowed values) vs requirement.values; units normalized,
//           inclusive/exclusive respected, unconfirmed limit sides not compared; spec wording
//           ("up to 50", "less than 51", "between 1 and 50") parsed when values are empty
//   timing  finding.observed_baseline vs an NFR threshold: same metric, spec's percentile, >= 3 runs;
//           exceeding is a conflict that ALWAYS needs human review (environment_caveat)
//   wcag    axe violations (nfr/results.json via claims[].nfr_ids) vs the WCAG version + level in the
//           requirement text; axe never proves full conformance (manual_wcag_checks)
//
// Usage:
//   node scripts/conflict_rules.cjs --dr DR-0042 --req US-07 [--kind value|timing|wcag]
//   node scripts/conflict_rules.cjs --input pair.json      ({finding, requirement, threshold, nfr_records})
//   node scripts/conflict_rules.cjs --self-test
// Output: {dr_id, req_id, kind, result: conflict|no_conflict|not_comparable, conflicts, not_comparable_reasons,
//          missing_aspects, needs_human_review, environment_caveat, threshold_comparison, notes}
'use strict';
const fs = require('fs'), path = require('path');
const ROOT = path.resolve(__dirname, '..');

// ------------------------------------------------------------------------------------- units
const UNITS = {
  ms: ['time', 1], millisecond: ['time', 1], milliseconds: ['time', 1], msec: ['time', 1],
  s: ['time', 1000], sec: ['time', 1000], secs: ['time', 1000], second: ['time', 1000], seconds: ['time', 1000],
  min: ['time', 60000], mins: ['time', 60000], minute: ['time', 60000], minutes: ['time', 60000],
  h: ['time', 3600000], hr: ['time', 3600000], hrs: ['time', 3600000], hour: ['time', 3600000], hours: ['time', 3600000],
  d: ['time', 86400000], day: ['time', 86400000], days: ['time', 86400000],
  b: ['bytes', 1], byte: ['bytes', 1], bytes: ['bytes', 1],
  kb: ['bytes', 1000], kib: ['bytes', 1024], mb: ['bytes', 1e6], mib: ['bytes', 1048576], gb: ['bytes', 1e9], gib: ['bytes', 1073741824],
  char: ['chars', 1], chars: ['chars', 1], character: ['chars', 1], characters: ['chars', 1], digit: ['chars', 1], digits: ['chars', 1],
  '%': ['percent', 1], percent: ['percent', 1], pct: ['percent', 1], score: ['score', 1], requests: ['count', 1], request: ['count', 1],
};
const NON_CONVERTIBLE = /working|business|calendar/i;
const CURRENCY = /^(usd|eur|gbp|inr|jpy|aud|cad|chf|cny|rs\.?|rupees?|dollars?|euros?|pounds?|[$€£₹¥])$/i;

function unitInfo(unit) {
  if (unit == null) return [null, null];
  const u = String(unit).trim().toLowerCase();
  if (!u) return [null, null];
  if (NON_CONVERTIBLE.test(u)) return ['calendar:' + u, 1];
  if (CURRENCY.test(u)) return ['currency', u.toUpperCase().replace(/\.$/, '')];
  if (UNITS[u]) return UNITS[u];
  return ['other:' + u, 1];
}
function toBase(value, unit) {
  const [dim, f] = unitInfo(unit);
  if (value == null || dim == null || dim === 'currency' || typeof f !== 'number') return value;
  return value * f;
}
function sameDimension(u1, u2) {
  const [d1, f1] = unitInfo(u1), [d2, f2] = unitInfo(u2);
  if (d1 == null || d2 == null) return true;
  if (d1 === 'currency' || d2 === 'currency') return d1 === d2 && f1 === f2;
  return d1 === d2;
}
function num(v) {
  if (typeof v === 'boolean') return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string') {
    const t = v.trim();
    if (/^-?\d{1,3}(?:,\d{3})+(?:\.\d+)?$/.test(t)) return parseFloat(t.replace(/,/g, ''));
    if (/^-?\d+(?:[.,]\d+)?$/.test(t)) return parseFloat(t.replace(',', '.'));
  }
  return null;
}
const isclose = (a, b) => a === b || Math.abs(a - b) <= 1e-9 * Math.max(Math.abs(a), Math.abs(b));
const isInt = (...vs) => vs.every(v => v != null && Number.isInteger(v));
const uniqSorted = a => [...new Set(a)].sort();

// ------------------------------------------------------------------------ spec wording -> limit
const UNIT_WORDS = 'milliseconds?|msecs?|ms|seconds?|secs?|s|minutes?|mins?|hours?|hrs?|h|working days?|business days?|days?|d|' +
  'bytes?|kib|kb|mib|mb|gib|gb|b|characters?|chars?|digits?|units?|items?|requests?|percent|%|' +
  'usd|eur|gbp|inr|rs\\.?|rupees?|dollars?|euros?|pounds?';
const NUM = '[$€£₹]?\\s?(-?\\d{1,3}(?:,\\d{3})+(?:\\.\\d+)?|-?\\d+(?:[.,]\\d+)?)\\s*(' + UNIT_WORDS + ')?(?![a-z0-9])';
const NOT_NEGATED = '(?<!\\bno )(?<!\\bnot )';
const WORDING = [
  ['\\b(?:up to|maximum(?: of)?|max\\.?|at most|no more than|not more than|not exceed(?:ing)?|cannot exceed|must not exceed|no greater than|limited to)\\s+' + NUM, 'max', true],
  ['\\b' + NOT_NEGATED + '(?:less than|fewer than|under|below|lower than|shorter than)\\s+' + NUM, 'max', false],
  ['\\b(?:at least|minimum(?: of)?|min\\.?|no less than|not less than|no fewer than)\\s+' + NUM, 'min', true],
  ['\\b' + NOT_NEGATED + '(?:more than|greater than|over|above|longer than|exceeding)\\s+' + NUM, 'min', false],
];
const BETWEEN = '\\bbetween\\s+' + NUM + '\\s+and\\s+' + NUM;

function parseSpecText(text) {
  const out = [];
  if (!text) return out;
  const t = String(text);
  const betweens = [...t.matchAll(new RegExp(BETWEEN, 'gi'))];
  for (const m of betweens) {
    const unit = m[4] || m[2];
    out.push({ kind: 'min', value: num(m[1]), unit, inclusive: null, from_text: m[0] });
    out.push({ kind: 'max', value: num(m[3]), unit, inclusive: null, from_text: m[0] });
  }
  for (const [pat, kind, incl] of WORDING) {
    for (const m of t.matchAll(new RegExp(pat, 'gi'))) {
      if (betweens.some(b => m.index >= b.index && m.index + m[0].length <= b.index + b[0].length)) continue;
      out.push({ kind, value: num(m[1]), unit: m[2], inclusive: incl, from_text: m[0] });
    }
  }
  return out.filter(o => o.value != null);
}

// ------------------------------------------------------------------------------- result helpers
const newResult = (f, req, kind) => ({ dr_id: f.dr_id ?? null, req_id: (req || {}).req_id ?? null, kind, result: 'no_conflict', conflicts: [],
  not_comparable_reasons: [], missing_aspects: [], needs_human_review: false, environment_caveat: false, threshold_comparison: null, notes: [] });
function finish(res, compared) {
  res.result = res.conflicts.length ? 'conflict' : compared ? 'no_conflict' : 'not_comparable';
  res.missing_aspects = uniqSorted(res.missing_aspects);
  return res;
}

// ---------------------------------------------------------------------------------- value check
const KIND_OF_ATTR = [
  [/(^|[._])(max_?length|maxlen|length\.max|max_chars)$/i, 'max_length'],
  [/(^|[._])(min_?length|minlen|length\.min|min_chars)$/i, 'min_length'],
  [/(^|[._])(max|maximum|upper|limit)$/i, 'max'],
  [/(^|[._])(min|minimum|lower)$/i, 'min'],
  [/(^|[._])(allowed|allowed_values|values|options|enum|one_of)$/i, 'enum'],
  [/(^|[._])(equals|value|exact|fixed)$/i, 'equals'],
];
const normField = s => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
const attrKind = a => { for (const [rx, k] of KIND_OF_ATTR) if (rx.test(a || '')) return k; return null; };
function findingSide(rule, kind) {
  const unit = rule.unit;
  if (kind === 'max' || kind === 'max_length') return [num(kind === 'max_length' && rule.max_length != null ? rule.max_length : rule.max), rule.max_confirmed === true, unit];
  if (kind === 'min' || kind === 'min_length') return [num(kind === 'min_length' && rule.min_length != null ? rule.min_length : rule.min), rule.min_confirmed === true, unit];
  return [null, false, unit];
}

function checkValues(f, req) {
  const res = newResult(f, req, 'value');
  const rule = f.rule || {};
  const fField = normField(f.field), rField = normField(req.field);
  if (fField && rField && !fField.includes(rField) && !rField.includes(fField)) {
    res.not_comparable_reasons.push(`different fields: finding ${JSON.stringify(f.field)} vs requirement ${JSON.stringify(req.field)} (glossary synonyms are the Auditor's call)`);
    return finish(res, false);
  }
  let values = [...(req.values || [])];
  if (!values.length) {
    for (const p of parseSpecText(req.source_text)) values.push({ attribute: p.kind, value: p.value, unit: p.unit, inclusive: p.inclusive, _from_text: p.from_text });
    if (values.length) res.notes.push('requirement has no structured values; limits parsed from source_text wording');
  }
  if (!values.length) { res.not_comparable_reasons.push('requirement states no value'); res.missing_aspects.push('rule_value'); return finish(res, false); }
  let compared = false;
  const rtype = String(rule.type || '').toLowerCase();
  for (const v of values) {
    const kind = attrKind(v.attribute);
    if (!kind) { res.notes.push(`attribute ${JSON.stringify(v.attribute)} not understood by the rule engine`); continue; }
    if ((kind === 'max_length' || kind === 'min_length') && rtype && !rtype.includes('length') && rule[kind] == null) {
      res.notes.push(`${v.attribute}: spec limits length, finding rule type ${JSON.stringify(rtype)} does not`); continue;
    }
    if (kind === 'enum') {
      const specSet = new Set((Array.isArray(v.value) ? v.value : [v.value]).filter(x => x != null).map(x => String(x).trim().toLowerCase()));
      const obs = rule.allowed_values || rule.values || rule.options;
      if (!obs || !obs.length) { res.notes.push(`finding has no allowed-value list to compare with ${v.attribute}`); continue; }
      const obsSet = new Set(obs.map(x => String(x).trim().toLowerCase()));
      compared = true;
      const onlySpec = [...specSet].filter(x => !obsSet.has(x)).sort(), onlyObs = [...obsSet].filter(x => !specSet.has(x)).sort();
      if (onlySpec.length || onlyObs.length) {
        const direction = !onlyObs.length ? 'app_stricter' : !onlySpec.length ? 'spec_stricter' : null;
        res.conflicts.push({ attribute: v.attribute, spec: [...specSet].sort(), observed: [...obsSet].sort(), unit: null, direction, only_in_spec: onlySpec, only_observed: onlyObs, source: 'rule_engine' });
      }
      continue;
    }
    if (kind === 'equals') {
      const sv = v.value, ov = rule.value;
      if (ov == null) continue;
      compared = true;
      const a = num(sv), b = num(ov);
      const same = a != null && b != null ? a === b : String(sv).trim().toLowerCase() === String(ov).trim().toLowerCase();
      if (!same) res.conflicts.push({ attribute: v.attribute, spec: sv, observed: ov, unit: v.unit ?? null, direction: null, source: 'rule_engine' });
      continue;
    }
    const specV = num(v.value);
    let [obsV, confirmed, obsUnit] = findingSide(rule, kind);
    if (specV == null) { res.not_comparable_reasons.push(`${v.attribute}: spec value missing`); res.missing_aspects.push('rule_value'); continue; }
    if (obsV == null) { res.notes.push(`${v.attribute}: finding has no observed ${kind}`); continue; }
    if (!confirmed) { res.not_comparable_reasons.push(`${v.attribute}: observed ${kind} side not confirmed on both sides (unconfirmed boundary)`); continue; }
    let specUnit = v.unit;
    if (kind === 'max_length' || kind === 'min_length') { specUnit = specUnit || 'chars'; obsUnit = obsUnit || 'chars'; }
    if (specUnit && obsUnit && !sameDimension(specUnit, obsUnit)) { res.not_comparable_reasons.push(`${v.attribute}: units differ (${specUnit} vs ${obsUnit})`); continue; }
    if (unitInfo(specUnit)[0] === 'currency' && !obsUnit) res.notes.push(`${v.attribute}: spec currency ${specUnit}, finding has no currency; compared as numbers`);
    const sBase = obsUnit ? toBase(specV, specUnit) : specV;
    const oBase = obsUnit ? toBase(obsV, obsUnit) : obsV;
    const incl = v.inclusive === undefined ? null : v.inclusive;
    const upper = kind === 'max' || kind === 'max_length';
    let expected = null;
    if (incl === true) expected = sBase;
    else if (incl === false && isInt(sBase, oBase)) expected = upper ? sBase - 1 : sBase + 1;
    compared = true;
    let ref;
    if (expected == null) {
      const alt = isInt(sBase, oBase) ? (upper ? sBase - 1 : sBase + 1) : sBase;
      if (oBase === sBase || oBase === alt || (!isInt(sBase, oBase) && isclose(oBase, sBase))) {
        if (oBase !== sBase || incl == null) {
          res.missing_aspects.push('spec_ambiguous');
          res.notes.push(`${v.attribute}: observed ${obsV} matches the spec value only under one reading of inclusive/exclusive (inclusive not stated)`);
        }
        continue;
      }
      const lo = Math.min(sBase, alt), hi = Math.max(sBase, alt);
      if (!(oBase < lo || oBase > hi)) continue;
      ref = sBase;
    } else {
      if (isclose(oBase, expected)) continue;
      ref = expected;
    }
    const direction = upper ? (oBase < ref ? 'app_stricter' : 'spec_stricter') : (oBase > ref ? 'app_stricter' : 'spec_stricter');
    res.conflicts.push({ attribute: v.attribute, spec: specV, spec_inclusive: incl, observed: obsV, unit: specUnit || obsUnit || null, direction, source: 'rule_engine',
      ...(v._from_text ? { from_text: v._from_text } : {}) });
  }
  return finish(res, compared);
}

// --------------------------------------------------------------------------------- timing check
const METRIC_WORDS = {
  ttfb: ['ttfb', 'time to first byte', 'first byte', 'server response time'],
  dom_content_loaded: ['domcontentloaded', 'dom content loaded', 'dom ready'],
  load: ['page load', 'load time', 'loading time', 'page loads', 'load within', 'loads within', 'fully load', 'page to load', 'screen load', 'screens load'],
  lcp: ['lcp', 'largest contentful paint'],
  cls: ['cls', 'cumulative layout shift', 'layout shift'],
  page_weight: ['page weight', 'page size', 'transfer size', 'payload size', 'download size'],
  request_count: ['request count', 'number of requests', 'http requests'],
  api_response: ['api response', 'response time', 'api latency', 'server response', 'request latency', 'respond within', 'responds within'],
};
const PCT = /\b(?:p\s?(\d{2})|(\d{2})(?:th|st|nd|rd)?\s*percentile)\b/i;
function specPercentile(text) {
  if (!text) return [null, null];
  const t = String(text).toLowerCase();
  const m = t.match(PCT);
  if (m) { const n = m[1] || m[2]; return [n === '50' ? 'p50' : 'p' + n, m[0]]; }
  if (/\bmedian\b/.test(t)) return ['p50', 'median'];
  const avg = t.match(/\b(average|mean|avg)\b/);
  if (avg) return ['mean', avg[0]];
  return [null, null];
}
function thresholdFrom(req, threshold) {
  req = req || {};
  if (threshold) return { req_id: threshold.req_id || req.req_id, metric: threshold.metric || '', value: num(threshold.value), unit: threshold.unit, percentile: threshold.percentile,
    inclusive: threshold.inclusive ?? null, conditions: threshold.conditions, bound: 'max',
    text: [threshold.metric, threshold.conditions, req.source_text].filter(Boolean).join(' ') };
  for (const v of req.values || []) {
    const dim = unitInfo(v.unit)[0];
    if (['time', 'bytes', 'score', 'count'].includes(dim) && num(v.value) != null)
      return { req_id: req.req_id, metric: v.attribute || '', value: num(v.value), unit: v.unit, percentile: null, inclusive: v.inclusive ?? null, conditions: null,
        bound: attrKind(v.attribute) === 'min' ? 'min' : 'max', text: [v.attribute, req.statement, req.source_text].filter(Boolean).join(' ') };
  }
  for (const p of parseSpecText(req.source_text))
    if (['time', 'bytes'].includes(unitInfo(p.unit)[0]))
      return { req_id: req.req_id, metric: '', value: p.value, unit: p.unit, percentile: null, inclusive: p.inclusive, conditions: null, bound: p.kind,
        text: [req.statement, req.source_text].filter(Boolean).join(' ') };
  return null;
}
const median = a => { const s = [...a].sort((x, y) => x - y), m = s.length >> 1; return !s.length ? null : s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const sameUnit = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();

function checkTiming(f, req, threshold) {
  const res = newResult(f, req, 'timing');
  res.environment_caveat = true;
  const ob = f.observed_baseline || {};
  const check = String(ob.check || '').toLowerCase();
  const th = thresholdFrom(req, threshold);
  if (!Object.keys(ob).length) { res.not_comparable_reasons.push('finding has no observed_baseline'); return finish(res, false); }
  if (!th || th.value == null) { res.not_comparable_reasons.push('spec states no numeric threshold for this metric'); res.missing_aspects.push('rule_value'); return finish(res, false); }
  const tc = { req_id: th.req_id, metric: th.metric, spec_value: th.value, spec_unit: th.unit, percentile: null, observed: null, observed_unit: ob.unit, result: 'not_comparable', source: 'rule_engine' };
  res.threshold_comparison = tc;
  const words = METRIC_WORDS[check] || [], hay = (th.text || '').toLowerCase();
  if (!words.length || !words.some(w => hay.includes(w))) {
    res.not_comparable_reasons.push(`different metric: spec ${JSON.stringify(th.metric || th.text.slice(0, 80))} vs observed ${JSON.stringify(check)}`);
    res.notes.push('metric match is by keyword; the Auditor decides same-metric, and a mismatch here means code cannot confirm it');
    return finish(res, false);
  }
  if (NON_CONVERTIBLE.test(String(th.unit || ''))) { res.not_comparable_reasons.push(`spec unit ${JSON.stringify(th.unit)} is a calendar/process duration, not a page measurement`); return finish(res, false); }
  if (!sameDimension(th.unit, ob.unit)) { res.not_comparable_reasons.push(`units differ (${th.unit} vs ${ob.unit})`); return finish(res, false); }
  const runs = (ob.runs || []).map(num).filter(x => x != null);
  if (runs.length < 3) { res.not_comparable_reasons.push(`fewer than 3 runs (${runs.length})`); res.missing_aspects.push('not_comparable'); return finish(res, false); }
  let [pct] = th.percentile ? specPercentile(th.percentile) : specPercentile(th.text);
  if (pct == null && th.percentile) pct = String(th.percentile).toLowerCase();
  let observed;
  if (pct == null) { observed = num(ob.median); tc.percentile = 'median'; res.missing_aspects.push('percentile_unstated'); res.notes.push('spec names no percentile; compared the observed median'); }
  else if (pct === 'p50') { observed = num(ob.median); tc.percentile = 'median'; }
  else if (pct === 'p95') { observed = num(ob.p95); tc.percentile = 'p95'; }
  else if (pct === 'mean') { observed = runs.reduce((s, x) => s + x, 0) / runs.length; tc.percentile = 'mean'; }
  else { res.not_comparable_reasons.push(`spec percentile ${pct} was not measured (only median and p95 are)`); res.missing_aspects.push('not_comparable'); return finish(res, false); }
  if (observed == null) { res.not_comparable_reasons.push(`observed ${tc.percentile} missing`); return finish(res, false); }
  tc.observed = observed;
  const sBase = th.unit ? toBase(th.value, th.unit) : th.value, oBase = ob.unit ? toBase(observed, ob.unit) : observed;
  const incl = th.inclusive;
  if (incl == null && isclose(oBase, sBase)) {
    res.not_comparable_reasons.push("observed equals the threshold and the spec doesn't say whether the limit is inclusive");
    res.missing_aspects.push('spec_ambiguous');
    return finish(res, false);
  }
  const exceeds = th.bound === 'max' ? (incl === false ? oBase >= sBase : oBase > sBase) : (incl === false ? oBase <= sBase : oBase < sBase);
  tc.result = exceeds ? 'exceeds' : 'within';
  if (exceeds) {
    res.conflicts.push({ attribute: `${check}.${tc.percentile}`, spec: th.value, spec_inclusive: incl, observed, unit: sameUnit(th.unit, ob.unit) ? th.unit : null,
      spec_unit: th.unit, observed_unit: ob.unit, direction: 'spec_stricter', source: 'rule_engine' });
    res.needs_human_review = true;
    res.notes.push('test-environment timing exceeds the spec threshold: always human review before it reaches the client');
  }
  if (ob.cold_or_warm) res.notes.push(`observed ${ob.cold_or_warm} loads; the spec may mean the other case`);
  return finish(res, true);
}

// ----------------------------------------------------------------------------------- WCAG check
const LEVEL_RANK = { a: 1, aa: 2, aaa: 3 };
const WCAG_SPEC = /\bWCAG\s*(2(?:\.[0-2])?)?(?:[\s,]*(?:level|conformance level)?\s*)?\b(AAA|AA|A)\b/i;
const WCAG_ANY = /\bWCAG\b|\bweb content accessibility guidelines\b/i;
const LEVEL_ONLY = /\blevel\s+(AAA|AA|A)\b/i;
const VERSION_ONLY = /\bWCAG\s*(2(?:\.[0-2])?)\b/i;
const AXE_TAG = /^wcag(2)(\d)?(a{1,3})$/i;
const ver = s => (s.includes('.') ? parseFloat(s) : 2.0);

function specWcag(text) {
  if (!text) return null;
  const t = String(text);
  const m = t.match(WCAG_SPEC);
  if (m) return { version: m[1] ? ver(m[1]) : null, level: m[2].toLowerCase(), quote: m[0] };
  if (WCAG_ANY.test(t)) {
    const v = t.match(VERSION_ONLY), lv = t.match(LEVEL_ONLY);
    return { version: v ? ver(v[1]) : null, level: lv ? lv[1].toLowerCase() : null, quote: (v || t.match(WCAG_ANY))[0] };
  }
  return null;
}
function tagScope(tag) {
  const m = String(tag).trim().match(AXE_TAG);
  if (!m) return null;
  return [m[2] == null ? 2.0 : parseFloat('2.' + m[2]), m[3].toLowerCase()];
}
function tagsOf(v) {
  const w = v.wcag;
  const tags = Array.isArray(w) ? [...w] : String(w || '').split(',').filter(Boolean);
  for (const t of v.tags || []) if (!tags.includes(t)) tags.push(t);
  return tags.map(t => String(t).trim().toLowerCase());
}
const within = ([v, l], spec) => v <= spec.version + 1e-9 && LEVEL_RANK[l] <= LEVEL_RANK[spec.level];
const fmtLevel = (v, l) => `WCAG ${Number.isInteger(v) ? v.toFixed(1) : v} ${l.toUpperCase()}`;

function checkWcag(f, req, nfrRecords) {
  const res = newResult(f, req, 'wcag');
  res.missing_aspects.push('manual_wcag_checks');
  req = req || {};
  const spec = specWcag([req.source_text, req.statement].filter(Boolean).join(' '));
  if (!spec) { res.not_comparable_reasons.push('requirement names no WCAG standard'); res.missing_aspects.push('rule_value', 'spec_ambiguous'); return finish(res, false); }
  if (spec.version == null || spec.level == null) {
    res.not_comparable_reasons.push('WCAG named without ' + [['version', spec.version], ['level', spec.level]].filter(x => x[1] == null).map(x => x[0]).join(' and '));
    res.missing_aspects.push('rule_value', 'spec_ambiguous');
    return finish(res, false);
  }
  res.notes.push(`spec standard: ${fmtLevel(spec.version, spec.level)} (${JSON.stringify(spec.quote)})`);
  const ids = new Set((f.claims || []).flatMap(c => c.nfr_ids || []));
  const axe = (nfrRecords || []).filter(r => ids.has(r.nfr_id) && r.check === 'axe');
  if (!axe.length) { res.not_comparable_reasons.push('finding cites no axe records in nfr/results.json'); return finish(res, false); }
  if (axe.some(r => r.contaminated)) { res.not_comparable_reasons.push('an axe record is contaminated'); return finish(res, false); }
  let compared = false;
  for (const r of axe) {
    const vals = r.values || {}, violations = vals.violations || [];
    if (!violations.length) {
      const runScopes = (vals.rules_run || []).map(tagScope).filter(Boolean).map(s => s.join('|'));
      const needed = [];
      for (const v of [2.0, 2.1, 2.2]) for (const l of ['a', 'aa', 'aaa']) if (v <= spec.version + 1e-9 && LEVEL_RANK[l] <= LEVEL_RANK[spec.level]) needed.push([v, l]);
      const missing = needed.filter(([v, l]) => !runScopes.includes(`${v}|${l}`) && !(v === 2.2 && l === 'a'));
      if (missing.length) { res.not_comparable_reasons.push(`${r.nfr_id}: axe ran without tags for ${missing.map(([v, l]) => fmtLevel(v, l)).join(', ')}`); continue; }
      compared = true;
      res.notes.push(`${r.nfr_id}: no axe violations on ${r.screen} (${r.state}) for tags up to ${fmtLevel(spec.version, spec.level)}`);
      continue;
    }
    for (const v of violations) {
      const scopes = tagsOf(v).map(tagScope).filter(Boolean);
      if (!scopes.length) { res.needs_human_review = true; res.notes.push(`${r.nfr_id} rule ${v.rule} has no WCAG level tag (best practice?): cannot place it against the spec`); continue; }
      compared = true;
      if (scopes.some(s => within(s, spec))) {
        res.conflicts.push({ attribute: `wcag.${v.rule}`, spec: fmtLevel(spec.version, spec.level), observed: `axe ${v.rule} (${v.impact}) violated on ${r.screen}, state ${r.state}`,
          unit: null, wcag_tags: tagsOf(v), nfr_id: r.nfr_id, direction: 'spec_stricter', source: 'rule_engine' });
      } else {
        const lowest = scopes.sort((a, b) => a[0] - b[0] || LEVEL_RANK[a[1]] - LEVEL_RANK[b[1]])[0];
        res.notes.push(`${r.nfr_id} rule ${v.rule} is ${fmtLevel(lowest[0], lowest[1])}, outside the stated ${fmtLevel(spec.version, spec.level)}: not a conflict`);
      }
    }
  }
  return finish(res, compared);
}

// ------------------------------------------------------------------------------------- dispatch
function pickKind(f) {
  const rule = f.rule || {};
  if (f.observed_baseline || String(rule.type || '').toLowerCase() === 'observed_baseline') return 'timing';
  if (f.category === 'nfr_accessibility' || ((f.claims || []).some(c => (c.nfr_ids || []).length) && JSON.stringify(f).toLowerCase().includes('axe'))) return 'wcag';
  return 'value';
}
function run(f, req, threshold, nfrRecords, kind) {
  kind = kind || pickKind(f);
  if (kind === 'timing') return checkTiming(f, req, threshold);
  if (kind === 'wcag') return checkWcag(f, req, nfrRecords || []);
  return checkValues(f, req || {});
}

const loadJson = (p, def) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return def; throw e; } };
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
  if (a.kind && !['value', 'timing', 'wcag'].includes(a.kind)) { print({ ok: false, error: '--kind value|timing|wcag' }); return 2; }
  if (a.input) {
    const data = a.input === '-' ? JSON.parse(fs.readFileSync(0, 'utf8')) : loadJson(a.input, null);
    if (!data || !data.finding) { print({ ok: false, error: 'input needs a finding (and a requirement or threshold)' }); return 2; }
    print(run(data.finding, data.requirement || {}, data.threshold, data.nfr_records, a.kind));
    return 0;
  }
  if (!a.dr || !a.req) { process.stderr.write('give --dr and --req, or --input, or --self-test\n'); return 2; }
  // run folder (--run or GAP_RUN): output/ and nfr/ come from it; baseline/ stays shared
  const RUN = a.run || process.env.GAP_RUN ? path.resolve(ROOT, a.run || process.env.GAP_RUN) : ROOT;
  const findingsPath = a.findings || path.join(RUN, 'output', 'discovered_requirements.json');
  let f = (loadJson(findingsPath, []) || []).find(x => x.dr_id === a.dr);
  if (!f) { print({ ok: false, error: `${a.dr} not in ${findingsPath}` }); return 2; }
  const ver = (loadJson(a.verification || path.join(RUN, 'output', 'verification.json'), []) || []).find(x => x.dr_id === a.dr);
  if (ver && ver.revised_statement) f = { ...f, statement: ver.revised_statement };
  const baselinePath = a.baseline || path.join(ROOT, 'baseline', 'baseline.json');
  const used = fs.existsSync(baselinePath) ? baselinePath : path.join(ROOT, 'baseline', 'baseline_draft.json');
  const req = (loadJson(used, []) || []).find(r => r.req_id === a.req);
  const threshold = (loadJson(a.thresholds || path.join(ROOT, 'baseline', 'nfr_thresholds.json'), []) || []).find(t => t.req_id === a.req);
  if (!req && !threshold) { print({ ok: false, error: `${a.req} not in ${used} or nfr_thresholds.json` }); return 2; }
  const out = run(f, req || { req_id: a.req }, threshold, loadJson(a.nfrResults || path.join(RUN, 'nfr', 'results.json'), []), a.kind);
  if (used !== baselinePath) out.notes.push('baseline.json not found; used baseline_draft.json (not QA-approved)');
  print(out);
  return 0;
}

// ------------------------------------------------------------------------------------ self-test
function selfTest() {
  const cases = [];
  const kase = (name, got, expect) => { const bad = Object.entries(expect).filter(([k, v]) => got[k] !== v); cases.push([name, !bad.length, bad.map(([k, v]) => [k, got[k], v])]); };
  const ok = (name, cond, detail) => cases.push([name, !!cond, detail]);

  const rng = { type: 'range', min: 1, max: 50, min_confirmed: true, max_confirmed: true };
  const f = { dr_id: 'DR-1', rule: rng };
  let r = checkValues(f, { req_id: 'US-07', values: [{ attribute: 'quantity.max', value: 100, unit: 'units', inclusive: true }] });
  kase('max 100 vs observed 50 -> conflict app_stricter', r, { result: 'conflict' });
  ok('  direction app_stricter', r.conflicts[0] && r.conflicts[0].direction === 'app_stricter', r.conflicts);
  r = checkValues(f, { req_id: 'US-07', values: [{ attribute: 'quantity.max', value: 50, unit: null, inclusive: true }] });
  kase('max 50 inclusive vs 50 -> no conflict', r, { result: 'no_conflict' });
  r = checkValues(f, { req_id: 'US-07', values: [{ attribute: 'quantity.max', value: 51, unit: null, inclusive: false }] });
  kase('less than 51 vs 50 -> no conflict', r, { result: 'no_conflict' });
  r = checkValues(f, { req_id: 'US-07', values: [{ attribute: 'quantity.max', value: 51, unit: null, inclusive: null }] });
  kase('inclusive unknown, within ambiguity -> no conflict + spec_ambiguous', r, { result: 'no_conflict' });
  ok('  spec_ambiguous recorded', r.missing_aspects.includes('spec_ambiguous'), r.missing_aspects);
  r = checkValues({ dr_id: 'DR-2', rule: { ...rng, max_confirmed: false } }, { values: [{ attribute: 'quantity.max', value: 100, inclusive: true }] });
  kase('unconfirmed max -> not comparable', r, { result: 'not_comparable' });
  r = checkValues(f, { req_id: 'X', values: [], source_text: 'Users can order up to 100 units per item.' });
  kase("wording 'up to 100' parsed -> conflict", r, { result: 'conflict' });
  r = checkValues(f, { req_id: 'X', values: [], source_text: 'Quantity must be at least 1 and no more than 50.' });
  kase("wording 'at least 1 / no more than 50' -> no conflict", r, { result: 'no_conflict' });
  r = checkValues({ dr_id: 'DR-3', rule: { type: 'enum', allowed_values: ['PAN', 'Aadhaar'] } }, { values: [{ attribute: 'id_type.allowed', value: ['PAN', 'Aadhaar', 'Passport'] }] });
  kase('enum subset -> conflict app_stricter', r, { result: 'conflict' });
  r = checkValues(f, { req_id: 'X', values: [], source_text: 'Quantity can be no more than 50 and not less than 1 item.' });
  kase('negated wording not misread as min/max exclusive', r, { result: 'no_conflict' });
  ok('  thousands separator', num('1,000') === 1000 && num('2,5') === 2.5, [num('1,000'), num('2,5')]);
  r = checkValues({ dr_id: 'DR-4', rule: { type: 'range', max: 5, max_confirmed: true, unit: 'MB' } }, { values: [{ attribute: 'upload.max', value: 5000, unit: 'KB', inclusive: true }] });
  kase('5 MB vs 5000 KB -> no conflict (units)', r, { result: 'no_conflict' });
  r = checkValues({ dr_id: 'DR-5', rule: { type: 'range', min: 21, max: 60, min_confirmed: true, max_confirmed: true } }, { req_id: 'BR-H01', values: [], source_text: 'Applicant age must be between 21 and 60 years.' });
  kase("BRD 'between 21 and 60' vs observed 21-60 -> no conflict, spec_ambiguous", r, { result: 'no_conflict' });
  r = checkValues({ dr_id: 'DR-6', field: 'mobile', rule: { type: 'max_length', max: 10, max_confirmed: true } },
    { req_id: 'BR-H01', field: 'age', values: [{ attribute: 'applicant.age.max', value: 60, unit: 'years', inclusive: null }] });
  kase('different fields (mobile vs age) -> not comparable, never a conflict', r, { result: 'not_comparable' });
  r = checkValues({ dr_id: 'DR-7', field: 'Monthly income', rule: { type: 'range', min: 25000, min_confirmed: true } },
    { req_id: 'BR-H02.1', field: 'monthly_income', values: [{ attribute: 'applicant.monthly_income.min', value: 25000, inclusive: true }] });
  kase('same field, different spelling -> compared', r, { result: 'no_conflict' });

  const ob = { check: 'load', median: 1315, p95: 1402, runs: [1290, 1315, 1402], unit: 'ms', cold_or_warm: 'cold' };
  const tf = { dr_id: 'DR-10', category: 'nfr_performance', rule: { type: 'observed_baseline' }, observed_baseline: ob };
  r = checkTiming(tf, { req_id: 'NFR-1' }, { req_id: 'NFR-1', metric: 'page load time', value: 2, unit: 's', percentile: 'p95', inclusive: true });
  kase('p95 1.4 s vs page load 2 s -> within', r, { result: 'no_conflict', environment_caveat: true });
  r = checkTiming(tf, { req_id: 'NFR-1' }, { req_id: 'NFR-1', metric: 'page load time', value: 1, unit: 's', percentile: '95th percentile', inclusive: true });
  kase('p95 1.4 s vs 1 s -> conflict, human review', r, { result: 'conflict', needs_human_review: true });
  r = checkTiming(tf, { req_id: 'NFR-1' }, { req_id: 'NFR-1', metric: 'page load time', value: 2, unit: 's', percentile: null });
  kase('no percentile -> median, percentile_unstated', r, { result: 'no_conflict' });
  ok('  percentile_unstated recorded', r.missing_aspects.includes('percentile_unstated'), r.missing_aspects);
  r = checkTiming(tf, { req_id: 'BO-01' }, { req_id: 'BO-01', metric: 'time from application submission to automated decision', value: 24, unit: 'hours' });
  kase('different metric -> not comparable', r, { result: 'not_comparable' });
  r = checkTiming(tf, { req_id: 'BO-02' }, { req_id: 'BO-02', metric: 'page load', value: 3, unit: 'working days' });
  kase('working days -> not comparable', r, { result: 'not_comparable' });
  r = checkTiming({ ...tf, observed_baseline: { ...ob, runs: [1315] } }, { req_id: 'NFR-1' }, { metric: 'page load', value: 2, unit: 's' });
  kase('1 run -> not comparable', r, { result: 'not_comparable' });
  r = checkTiming(tf, { req_id: 'NFR-1' }, { metric: 'page load', value: 2, unit: 's', percentile: 'p99' });
  kase('p99 not measured -> not comparable', r, { result: 'not_comparable' });
  r = checkTiming(tf, { req_id: 'BL-0b818a6089' }, { req_id: 'BL-0b818a6089', metric: 'responsiveness during submission and review', value: null });
  kase('vague NFR, no value -> not comparable', r, { result: 'not_comparable' });
  r = checkTiming(tf, { req_id: 'R', values: [{ attribute: 'page_load.max', value: 1000, unit: 'ms', inclusive: true }], source_text: 'Each page shall load within 1000 ms.' }, null);
  kase('threshold from requirement values -> conflict', r, { result: 'conflict' });

  const viol = { nfr_id: 'NFR-0047', check: 'axe', screen: '/applicant.html', state: 'form_initial',
    values: { violations: [{ rule: 'label', impact: 'critical', wcag: 'wcag2a,wcag412' }], rules_run: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] } };
  const af = { dr_id: 'DR-20', category: 'nfr_accessibility', claims: [{ text: 'x', evidence: ['EV-6'], nfr_ids: ['NFR-0047'] }] };
  r = checkWcag(af, { req_id: 'A1', source_text: 'The portal shall conform to WCAG 2.1 Level AA.' }, [viol]);
  kase('label (2.0 A) vs WCAG 2.1 AA -> conflict', r, { result: 'conflict' });
  const aaa = { ...viol, nfr_id: 'NFR-0048', values: { violations: [{ rule: 'color-contrast-enhanced', impact: 'serious', wcag: 'wcag2aaa,wcag146' }] } };
  r = checkWcag({ ...af, claims: [{ nfr_ids: ['NFR-0048'] }] }, { source_text: 'Meets WCAG 2.1 AA.' }, [aaa]);
  kase('AAA rule vs AA spec -> no conflict', r, { result: 'no_conflict' });
  const v22 = { ...viol, nfr_id: 'NFR-0049', values: { violations: [{ rule: 'target-size', impact: 'serious', wcag: 'wcag22aa,wcag258' }] } };
  r = checkWcag({ ...af, claims: [{ nfr_ids: ['NFR-0049'] }] }, { source_text: 'WCAG 2.1 AA compliant' }, [v22]);
  kase('2.2 rule vs 2.1 spec -> no conflict', r, { result: 'no_conflict' });
  r = checkWcag(af, { source_text: 'The portal should be accessible to users with disabilities.' }, [viol]);
  kase('no WCAG named -> not comparable', r, { result: 'not_comparable' });
  r = checkWcag(af, { source_text: 'The portal shall follow WCAG guidelines.' }, [viol]);
  kase('WCAG without version/level -> not comparable', r, { result: 'not_comparable' });
  const bp = { ...viol, nfr_id: 'NFR-0050', values: { violations: [{ rule: 'region', impact: 'moderate', wcag: '' }] } };
  r = checkWcag({ ...af, claims: [{ nfr_ids: ['NFR-0050'] }] }, { source_text: 'WCAG 2.1 AA' }, [bp]);
  kase('best-practice rule -> human review', r, { needs_human_review: true });
  const clean = { ...viol, nfr_id: 'NFR-0051', values: { violations: [], rules_run: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] } };
  r = checkWcag({ ...af, claims: [{ nfr_ids: ['NFR-0051'] }] }, { source_text: 'WCAG 2.1 AA' }, [clean]);
  kase('no violations, rules reach AA -> no conflict + manual_wcag_checks', r, { result: 'no_conflict' });
  r = checkWcag({ ...af, claims: [{ nfr_ids: ['NFR-0051'] }] }, { source_text: 'WCAG 2.2 AA' }, [clean]);
  kase('no violations but 2.2 AA tags not run -> not comparable', r, { result: 'not_comparable' });

  const failed = cases.filter(c => !c[1]);
  for (const [name, pass, detail] of cases) console.log((pass ? 'PASS ' : 'FAIL ') + name + (pass ? '' : '  ' + JSON.stringify(detail)));
  console.log(`${cases.length - failed.length}/${cases.length} passed`);
  return failed.length ? 1 : 0;
}

module.exports = { run, checkValues, checkTiming, checkWcag, parseSpecText, num };
if (require.main === module) process.exitCode = main();
