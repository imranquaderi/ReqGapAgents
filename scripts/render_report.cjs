// Report code: turns the Auditor's and Writer's outputs into one plain-language HTML gap report
// that anyone (QA, BA, client, manager) can read without knowing the pipeline.
// Usage: node scripts/render_report.cjs [--run runs/RUN-0002] [--out FILE]
//   default output: <run>/output/gap_report.html (self-contained: no external scripts, styles or fonts)
// Reads (run folder): output/gap_labels.json, output/drafts.json, output/reverse_coverage.json,
//   output/discovered_requirements.json, output/verification.json, output/auditor_summary.json,
//   output/writer_summary.json, evidence/index.json; (project root): baseline/baseline.json.
// Everything from the app or the client documents is escaped: it is data, never markup.
const fs = require('fs'), path = require('path');
const ROOT = path.resolve(__dirname, '..');
const args = process.argv.slice(2);
const opt = k => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
const RUN = path.resolve(ROOT, opt('--run') || process.env.GAP_RUN || '.');
const OUT = path.resolve(opt('--out') || path.join(RUN, 'output', 'gap_report.html'));
const read = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const list = (v, k) => Array.isArray(v) ? v : (v && v[k]) || [];

const labels = list(read(path.join(RUN, 'output', 'gap_labels.json'), []), 'labels');
if (!labels.length) { console.error(`no gap labels in ${RUN}/output/gap_labels.json: run the Auditor first`); process.exit(2); }
const drafts = list(read(path.join(RUN, 'output', 'drafts.json'), []), 'drafts');
const reverse = list(read(path.join(RUN, 'output', 'reverse_coverage.json'), []), 'items');
const findings = list(read(path.join(RUN, 'output', 'discovered_requirements.json'), []), 'findings');
const verif = list(read(path.join(RUN, 'output', 'verification.json'), []), 'records');
const aSum = read(path.join(RUN, 'output', 'auditor_summary.json'), {});
const wSum = read(path.join(RUN, 'output', 'writer_summary.json'), {});
const evidence = read(path.join(RUN, 'evidence', 'index.json'), []);
const baseline = list(read(path.join(ROOT, 'baseline', 'baseline.json'), []), 'requirements');
const approval = read(path.join(ROOT, 'baseline', 'approval.json'), {});

const byDr = (a) => new Map(a.map(x => [x.dr_id || (x.trace && x.trace.dr_id), x]));
const F = byDr(findings), V = byDr(verif), D = byDr(drafts);
const REQ = new Map(baseline.map(r => [r.req_id, r]));
const EV = new Map(evidence.map(e => [e.evidence_id, e]));
const runId = aSum.run_id || path.basename(RUN);

const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const relFromOut = p => path.relative(path.dirname(OUT), path.join(RUN, p)).split(path.sep).join('/');

// ---- plain-language wording
const LABEL = {
  missing: { name: 'Not in the spec', cls: 'missing', explain: 'The app does this, but the client documents never mention it. Someone needs to decide whether it is wanted and write it down.' },
  partial: { name: 'Only partly in the spec', cls: 'partial', explain: 'The documents mention this area, but leave out details the app actually has (a limit, a message, a role or a state).' },
  conflicting: { name: 'Spec and app disagree', cls: 'conflicting', explain: 'The documents say one thing and the app does another. One of them is wrong.' },
  covered: { name: 'Matches the spec', cls: 'covered', explain: 'The documents describe this behaviour and the app matches.' },
};
const ASPECT = { rule_value: 'the exact limit or value', error_message: 'the error message', role: 'which user roles it applies to', state: 'when it applies (state)',
  spec_ambiguous: 'the spec wording is unclear', scope: 'the scope (which screens/roles)', percentile_unstated: 'which percentile the target means',
  not_comparable: 'a measurement that can be compared', manual_wcag_checks: 'manual accessibility checks' };
const CATEGORY = { validation: 'Input checks', access_control: 'Who can access what', state_transition: 'Status changes and navigation', error_handling: 'Error handling',
  business_rule: 'Business rules', ui_behavior: 'Screen behaviour', data_handling: 'Data handling', nfr_performance: 'Speed', nfr_accessibility: 'Accessibility', nfr_security: 'Security' };
const REVERSE = {
  not_explored: { name: 'Not checked yet', explain: 'The tool never reached this part of the app (role not tested, screen not reached, or out of time). This is a gap in the testing, not in the app.' },
  explored_not_observed: { name: 'Checked, but not seen', explain: 'The tool used this part of the app but never saw the behaviour the spec describes. QA should look: it may be missing from the app or just hard to trigger.' },
  not_measurable_by_exploration: { name: 'Needs a different kind of test', explain: 'Clicking through the app cannot check this (e.g. load, availability, business KPIs). It needs monitoring, a load test, analytics or a manual audit.' },
};
const DTYPE = { clarification: 'Question for the client', amendment: 'Proposed change to the spec', new_requirement: 'Proposed new requirement', defect: 'Possible bug report' };

// ---- assemble one row per gap
const rows = labels.map(l => {
  const f = F.get(l.dr_id) || {}, v = V.get(l.dr_id) || {}, d = D.get(l.dr_id) || null;
  const ev = [...new Set([...(d && d.trace && d.trace.evidence || []), ...(f.claims || []).flatMap(c => c.evidence || [])])];
  const possibleDefect = (v.own_assessment && v.own_assessment.flag === 'likely_defect') || l.defect_status === 'defect_confirmed_vs_spec' || (d && d.type === 'defect');
  return { l, f, v, d, ev, possibleDefect,
    title: (d && d.title) || f.statement || l.dr_id,
    appDoes: (d && d.clarification && d.clarification.app_does) || v.revised_statement || f.statement || '',
    // only a verified quote is shown as spec text; the Writer's "spec_says" for a missing item is a note, not a quote
    specSays: l.label !== 'missing' ? (l.spec_quote || '') : '',
    specNote: l.label === 'missing' && d && d.clarification ? d.clarification.spec_says : '',
    priority: (d && d.priority) || '-', risk: l.risk && l.risk.score != null ? l.risk.score : 0 };
});
const pOrder = { Critical: 0, High: 1, Medium: 2, Low: 3, '-': 4 };
rows.sort((a, b) => (b.possibleDefect - a.possibleDefect) || (pOrder[a.priority] - pOrder[b.priority]) || (b.risk - a.risk) || a.l.dr_id.localeCompare(b.l.dr_id));

const count = (a, fn) => a.reduce((m, x) => { const k = fn(x); m[k] = (m[k] || 0) + 1; return m; }, {});
const byLabel = count(labels, l => l.label);
const byRev = count(reverse, r => r.status);
const defects = rows.filter(r => r.possibleDefect);
const review = rows.filter(r => r.l.needs_human_review || (r.d && r.d.pending_human_review));
const cov = aSum.spec_coverage || { baseline_items: baseline.length, matched: new Set(labels.flatMap(l => l.matched_reqs || [])).size };
if (cov.pct == null && cov.baseline_items) cov.pct = Math.round(1000 * cov.matched / cov.baseline_items) / 10;
const gaps = rows.filter(r => r.l.label !== 'covered');

// ---- HTML pieces
const evLinks = ids => ids.map(id => { const e = EV.get(id); return e && e.screenshot
  ? `<a href="${esc(relFromOut(e.screenshot))}" target="_blank" title="Open the screenshot taken at this step">${esc(id)}</a>` : esc(id); }).join(', ');
const reqText = id => { const r = REQ.get(id); return r ? `<li><b>${esc(id)}</b>: “${esc(r.source_text || r.statement)}”</li>` : `<li><b>${esc(id)}</b></li>`; };

const card = r => {
  const L = LABEL[r.l.label] || { name: r.l.label, cls: '' };
  const missing = (r.l.missing_aspects || []).map(a => ASPECT[a] || a.replace(/_/g, ' '));
  const q = r.d && r.d.clarification && r.d.clarification.question;
  const proposed = r.d && r.d.type !== 'clarification' ? r.d.statement : null;
  const ac = r.d && r.d.acceptance_criteria || [];
  const conflict = r.l.conflict ? `<p class="conf"><b>Difference:</b> ${esc(r.l.conflict.attribute)}: the spec says <b>${esc(r.l.conflict.spec)}</b>, the app does <b>${esc(r.l.conflict.observed)}</b>.</p>` : '';
  return `<article class="gap" data-label="${esc(r.l.label)}" data-priority="${esc(r.priority)}" data-defect="${r.possibleDefect ? 1 : 0}" data-review="${r.l.needs_human_review ? 1 : 0}">
  <header><span class="badge ${L.cls}">${esc(L.name)}</span><span class="badge prio p-${esc(r.priority)}">${esc(r.priority)} priority</span>
  ${r.possibleDefect ? '<span class="badge bug">Possible bug</span>' : ''}${r.l.needs_human_review ? '<span class="badge rev">Needs a person to decide</span>' : ''}
  <span class="cat">${esc(CATEGORY[r.f.category] || r.f.category || '')}</span></header>
  <h3>${esc(r.title)}</h3>
  <div class="cols"><div><h4>What the app does</h4><p>${esc(r.appDoes)}</p></div>
  <div><h4>What the spec says</h4>${r.specSays ? `<blockquote>${esc(r.specSays)}</blockquote>` : `<p class="none">Nothing. ${esc(r.specNote || 'No client document covers this.')}</p>`}</div></div>
  ${conflict}
  ${missing.length ? `<p><b>Missing from the spec:</b> ${esc(missing.join('; '))}.</p>` : ''}
  ${q ? `<p class="ask"><b>Question for the client:</b> ${esc(q)}</p>` : ''}
  ${proposed ? `<p class="ask"><b>${esc(DTYPE[r.d.type] || 'Proposed text')}:</b> ${esc(proposed)}</p>` : ''}
  ${ac.length ? `<ul class="ac">${ac.map(a => `<li><b>${esc(a.id)}</b> Given ${esc(a.given)}, when ${esc(a.when)}, then ${esc(a.then)}</li>`).join('')}</ul>` : ''}
  ${r.possibleDefect ? `<p class="note"><b>Note for QA:</b> ${esc(r.v.own_assessment && r.v.own_assessment.reason
    ? `An independent re-check thinks this may be a bug: ${r.v.own_assessment.reason}` : 'An independent re-check thinks this may be a bug.')} It is written as a question for now; QA decides whether to raise it as a bug instead.</p>` : ''}
  <details><summary>Why this label, and the proof</summary>
  ${r.d && r.d.qa_note ? `<p class="ids"><b>Technical note:</b> ${esc(r.d.qa_note)}</p>` : ''}
  <p><b>Reason:</b> ${esc(r.l.rationale)}</p>
  ${(r.l.matched_reqs || []).length ? `<p><b>Related spec items:</b></p><ul>${r.l.matched_reqs.map(reqText).join('')}</ul>` : ''}
  <p><b>Evidence</b> (click to see the screenshot): ${evLinks(r.ev) || 'none listed'}</p>
  <p class="ids">Finding ${esc(r.l.dr_id)}${r.d ? ` · draft ${esc(r.d.draft_id)} (${esc(r.d.client_id)})` : ''} · risk score ${esc(r.risk)} · checked by replay: ${esc(r.v.replay ? `${r.v.replay.passed}/${r.v.replay.runs}` : 'no')}</p>
  </details></article>`;
};

const revSection = Object.entries(REVERSE).map(([k, R]) => {
  const items = reverse.filter(r => r.status === k);
  if (!items.length) return '';
  return `<details class="rev"><summary><b>${esc(R.name)}</b> (${items.length})</summary><p class="explain">${esc(R.explain)}</p>
  <table><thead><tr><th>Spec item</th><th>What the spec says</th><th>Why it is listed here</th></tr></thead><tbody>
  ${items.map(r => { const q = REQ.get(r.req_id); return `<tr><td>${esc(r.req_id)}</td><td>${esc(q ? (q.source_text || q.statement) : '')}</td><td>${esc(r.reason || '')}${r.needed ? ` Needed: ${esc(r.needed)}` : ''}</td></tr>`; }).join('')}
  </tbody></table></details>`;
}).join('');

const limits = [];
if (/bulk|not reviewed/i.test(String(approval.approved_by || '') + String(aSum.baseline_note || '')))
  limits.push('The list of client requirements was accepted in bulk, without a line-by-line QA review. Check the quoted spec text before sharing this report with the client.');
const notAudited = verif.filter(v => v.route && v.route !== 'auditor');
if (notAudited.length) limits.push(`${notAudited.length} other observations are not in this report yet: ${count(notAudited, v => v.route).human_review || 0} are waiting for a person to check them and ${count(notAudited, v => v.route).rejected || 0} were rejected because the proof was not good enough.`);
if (!labels.some(l => l.nfr)) limits.push('Speed, accessibility and security measurements were collected but are not part of this report yet.');
limits.push('Everything here is a draft. Nothing has been confirmed by the client.');

const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Requirements gap report – ${esc(runId)}</title>
<style>
:root{--ink:#1d2430;--mut:#5b6575;--line:#dfe3ea;--bg:#f6f7f9;--card:#fff;--miss:#b4441f;--part:#9a6700;--conf:#a3123a;--ok:#1a7f37;--bug:#7a1fa2;--rev:#0b5cad}
*{box-sizing:border-box}body{margin:0;font:15px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:var(--ink);background:var(--bg)}
main{max-width:1100px;margin:0 auto;padding:24px 20px 60px}h1{margin:0 0 4px;font-size:26px}h2{margin:36px 0 10px;font-size:20px}
.sub{color:var(--mut);margin:0 0 18px}.draft{background:#fff4d6;border:1px solid #e9c46a;padding:8px 12px;border-radius:6px}
.glance{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:10px;margin:14px 0}
.glance div{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:12px}.glance b{display:block;font-size:24px}.glance span{color:var(--mut);font-size:13px}
.key{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:6px 16px}.key dt{font-weight:600;margin-top:8px}.key dd{margin:0 0 6px;color:var(--mut)}
.filters{position:sticky;top:0;background:var(--bg);padding:10px 0;display:flex;flex-wrap:wrap;gap:8px;align-items:center;z-index:2;border-bottom:1px solid var(--line)}
.filters select,.filters input{font:inherit;padding:5px 8px;border:1px solid var(--line);border-radius:6px;background:#fff}.filters input{flex:1;min-width:180px}
.gap{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:14px 18px;margin:12px 0}.gap h3{margin:8px 0;font-size:17px}
.gap header{display:flex;flex-wrap:wrap;gap:6px;align-items:center}.cat{margin-left:auto;color:var(--mut);font-size:13px}
.badge{font-size:12px;font-weight:600;padding:2px 8px;border-radius:999px;border:1px solid currentColor}
.missing{color:var(--miss)}.partial{color:var(--part)}.conflicting{color:var(--conf)}.covered{color:var(--ok)}.bug{color:var(--bug)}.rev{color:var(--rev)}.prio{color:var(--mut)}.p-Critical,.p-High{color:var(--conf)}
.cols{display:grid;grid-template-columns:1fr 1fr;gap:16px}@media(max-width:700px){.cols{grid-template-columns:1fr}}
h4{margin:6px 0 2px;font-size:13px;text-transform:uppercase;letter-spacing:.04em;color:var(--mut)}
blockquote{margin:4px 0;padding:6px 10px;border-left:3px solid var(--line);background:#fafbfc;font-style:italic}.none{color:var(--mut);font-style:italic}
.ask{background:#eef5ff;border-radius:6px;padding:8px 10px}.note{background:#f6eefa;border-radius:6px;padding:8px 10px}.conf{background:#fdecef;border-radius:6px;padding:8px 10px}
details summary{cursor:pointer;color:var(--rev)}.ids{color:var(--mut);font-size:13px}
details.rev{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:10px 16px;margin:8px 0}.explain{color:var(--mut)}
table{border-collapse:collapse;width:100%;font-size:14px}th,td{text-align:left;vertical-align:top;border-top:1px solid var(--line);padding:6px}th{color:var(--mut);font-weight:600}
ul.limits li{margin:4px 0}.hidden{display:none}
</style></head><body><main>
<h1>Requirements gap report</h1>
<p class="sub">Run ${esc(runId)} · generated ${esc(new Date().toISOString().slice(0, 16).replace('T', ' '))} UTC</p>
<p class="draft"><b>Draft – pending QA review.</b> This report compares what the app was seen doing with what the client documents say. Each item is backed by recorded evidence (screenshots and network logs), but none has been confirmed by the client yet.</p>

<h2>At a glance</h2>
<div class="glance">
<div><b>${gaps.length}</b><span>gaps between the app and the spec</span></div>
<div><b>${byLabel.missing || 0}</b><span>not in the spec at all</span></div>
<div><b>${byLabel.partial || 0}</b><span>only partly in the spec</span></div>
<div><b>${byLabel.conflicting || 0}</b><span>spec and app disagree</span></div>
<div><b>${defects.length}</b><span>look like possible bugs</span></div>
<div><b>${review.length}</b><span>need a person to decide</span></div>
<div><b>${esc(cov.pct)}%</b><span>of spec items (${esc(cov.matched)} of ${esc(cov.baseline_items)}) seen in the app</span></div>
<div><b>${reverse.length}</b><span>spec items not seen in the app</span></div>
</div>

<h2>How to read this report</h2>
<dl class="key">${['missing', 'partial', 'conflicting'].map(k => `<dt><span class="badge ${LABEL[k].cls}">${LABEL[k].name}</span></dt><dd>${esc(LABEL[k].explain)}</dd>`).join('')}
<dt><span class="badge bug">Possible bug</span></dt><dd>The independent check thinks the app may be wrong here, not just the documents. QA should decide whether to raise a bug.</dd>
<dt><span class="badge rev">Needs a person to decide</span></dt><dd>The automatic comparison could not settle this (e.g. unclear or contradicting spec text).</dd>
<dt>Priority</dt><dd>How much it matters if this gap is left open: security, access and money come first.</dd></dl>

<h2>Gaps found (${gaps.length})</h2>
<p class="explain">Possible bugs are listed first, then by priority. Open “Why this label, and the proof” on any item to see the reasoning and the screenshots.</p>
<div class="filters">
<select id="fl"><option value="">All types</option>${['missing', 'partial', 'conflicting'].filter(k => byLabel[k]).map(k => `<option value="${k}">${LABEL[k].name} (${byLabel[k]})</option>`).join('')}</select>
<select id="fp"><option value="">All priorities</option>${Object.keys(pOrder).filter(p => rows.some(r => r.priority === p)).map(p => `<option>${p}</option>`).join('')}</select>
<select id="fx"><option value="">Everything</option><option value="defect">Possible bugs only (${defects.length})</option><option value="review">Needs a person (${review.length})</option></select>
<input id="fq" type="search" placeholder="Search, e.g. OTP, FOIR, loan amount…"><span id="fc"></span></div>
<div id="gaps">${gaps.map(card).join('\n')}</div>

<h2>Spec items not seen in the app (${reverse.length})</h2>
<p class="explain">The check also runs the other way: these client requirements were never matched by anything the tool saw. Click a group to open it.</p>
${revSection}

<h2>What this report does not cover yet</h2>
<ul class="limits">${limits.map(l => `<li>${esc(l)}</li>`).join('')}</ul>
</main>
<script>
(function(){var g=[].slice.call(document.querySelectorAll('.gap')),fl=document.getElementById('fl'),fp=document.getElementById('fp'),fx=document.getElementById('fx'),fq=document.getElementById('fq'),fc=document.getElementById('fc');
function run(){var q=fq.value.toLowerCase(),n=0;g.forEach(function(a){var ok=(!fl.value||a.dataset.label===fl.value)&&(!fp.value||a.dataset.priority===fp.value)&&(!fx.value||(fx.value==='defect'?a.dataset.defect==='1':a.dataset.review==='1'))&&(!q||a.textContent.toLowerCase().indexOf(q)>=0);a.classList.toggle('hidden',!ok);if(ok)n++;});fc.textContent=n+' shown';}
[fl,fp,fx].forEach(function(e){e.onchange=run;});fq.oninput=run;run();})();
</script></body></html>`;
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, html);
console.log(JSON.stringify({ out: path.relative(ROOT, OUT), gaps: gaps.length, by_label: byLabel, possible_bugs: defects.length, needs_person: review.length,
  spec_items_not_seen: reverse.length, by_reverse_status: byRev, drafts_joined: rows.filter(r => r.d).length }, null, 2));
