// Report code: turns the Explorer's outputs into one plain-language HTML exploration report
// ("what did the tool look at, what did it notice, what did it not reach") that anyone can read.
// Usage: node scripts/render_explorer_report.cjs [--run runs/RUN-0002] [--out FILE]
//   default output: <run>/output/exploration_report.html (self-contained: no external scripts, styles or fonts)
// Reads (run folder): output/behavior_graph_coverage.json, output/explorer_summary.json, charters/*.json,
//   session_reports/*.md, nfr/results.json, evidence/index.json, run_config.json.
// Facts only, as the Explorer recorded them: nothing is judged pass/fail here.
// Everything from the app is escaped: it is data, never markup.
const fs = require('fs'), path = require('path');
const ROOT = path.resolve(__dirname, '..');
const args = process.argv.slice(2);
const opt = k => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : null; };
const RUN = path.resolve(ROOT, opt('--run') || process.env.GAP_RUN || '.');
const OUT = path.resolve(opt('--out') || path.join(RUN, 'output', 'exploration_report.html'));
const read = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const arr = v => v == null ? [] : Array.isArray(v) ? v : [v];

const cov = read(path.join(RUN, 'output', 'behavior_graph_coverage.json'), null);
if (!cov) { console.error(`no ${RUN}/output/behavior_graph_coverage.json: run (and merge) the Explorer first`); process.exit(2); }
const sum = read(path.join(RUN, 'output', 'explorer_summary.json'), {});
const cfg = read(path.join(RUN, 'run_config.json'), {});
const evidence = read(path.join(RUN, 'evidence', 'index.json'), []);
const nfrAll = arr(read(path.join(RUN, 'nfr', 'results.json'), []));
const nfr = nfrAll.filter(n => !n.contaminated);
const chDir = path.join(RUN, 'charters');
const charterDefs = new Map((fs.existsSync(chDir) ? fs.readdirSync(chDir).filter(f => f.endsWith('.json')) : [])
  .map(f => read(path.join(chDir, f), null)).filter(Boolean).map(c => [c.charter_id || c.id, c]));
const rules = arr(read(path.join(RUN, 'output', 'business_rules_observed.json'), []));
const EV = new Map(evidence.map(e => [e.evidence_id, e]));
const runId = cov.run_id || sum.run_id || path.basename(RUN);

const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const rel = p => path.relative(path.dirname(OUT), path.join(RUN, p)).split(path.sep).join('/');
const evLink = id => { const e = EV.get(id); return e && e.screenshot ? `<a href="${esc(rel(e.screenshot))}" target="_blank" title="Open the screenshot">${esc(id)}</a>` : esc(id); };
// escape first, then turn evidence IDs inside free text into screenshot links
const withLinks = t => esc(t).replace(/EV-\d{4,}/g, id => evLink(id));
const evList = ids => arr(ids).map(evLink).join(', ');
const count = (a, fn) => a.reduce((m, x) => { const k = fn(x); m[k] = (m[k] || 0) + 1; return m; }, {});

// ---- plain-language wording
const STATUS = { done: ['Done', 'ok'], completed: ['Completed', 'ok'], partial: ['Partly done', 'part'], blocked: ['Blocked', 'bad'], not_reached: ['Not reached', 'bad'] };
const badge = s => { const [t, c] = STATUS[s] || [s || '-', '']; return `<span class="badge ${c}">${esc(t)}</span>`; };
const REASON = { auth: 'needs a login the tool did not have', possible_destructive: 'could change or delete real data, so it was not done', budget: 'ran out of the time or action budget',
  missing_data: 'needed test data that did not exist', driver_refused: 'the browser tool refused it for safety' };
const reason = r => REASON[r] || r;

// ---- non-functional facts in plain words (no pass/fail: these are observations from a test environment)
const nfrBy = (check) => nfr.filter(n => n.check === check);
const screensScanned = [...new Set(nfr.map(n => `${n.screen} (${n.role})`))];
const speedRows = nfrBy('load').concat(nfrBy('lcp'), nfrBy('ttfb')).map(n => ({ screen: n.screen, role: n.role, check: n.check, cw: n.cold_or_warm,
  median: n.values && n.values.median, unit: n.values && n.values.unit, runs: n.values && arr(n.values.runs).length, ev: n.evidence_id }));
const SPEED = { ttfb: 'First response from the server', lcp: 'Main content visible', load: 'Page fully loaded' };
const axeIssues = nfrBy('axe').flatMap(n => arr(n.values && n.values.violations).map(v => ({ screen: n.screen, state: n.state, role: n.role, ...v, ev: n.evidence_id })));
const headers = nfrBy('security_header').map(n => ({ screen: n.screen, ...(n.values || {}), ev: n.evidence_id }));
const overflow = nfrBy('viewport_overflow').filter(n => n.values && n.values.overflow);
const viewports = [...new Set(nfrBy('viewport_overflow').map(n => n.values && n.values.client_width).filter(Boolean))];
const countIssues = (check, label) => nfrBy(check).filter(n => n.values && n.values.count > 0).map(n => ({ label, screen: n.screen, count: n.values.count, ev: n.evidence_id }));
const otherIssues = [...countIssues('console_error', 'Errors in the browser console'), ...countIssues('failed_requests', 'Requests that failed'), ...countIssues('broken_images', 'Broken images'),
  ...nfrBy('verbose_error').filter(n => n.values && n.values.found).map(n => ({ label: 'Technical error text shown to the user', screen: n.screen, count: 1, ev: n.evidence_id })),
  ...nfrBy('https').filter(n => n.values && (n.values.document_protocol !== 'https' || arr(n.values.http_app_requests).length)).map(n => ({ label: 'Insecure (http) traffic', screen: n.screen, count: 1, ev: n.evidence_id })),
  ...nfrBy('sensitive_data_in_url').filter(n => n.values && arr(n.values.keys || n.values.found).length).map(n => ({ label: 'Sensitive-looking data in the web address', screen: n.screen, count: 1, ev: n.evidence_id }))];

// ---- sections
const charters = arr(cov.charters).map(c => ({ ...c, def: charterDefs.get(c.id) || {} }));
const chStat = count(charters, c => c.status);
const anomalies = arr(sum.anomalies);
const unreached = arr(cov.screens && cov.screens.unreached);
const blocked = arr(cov.blocked);
const items = arr(cov.screens && cov.screens.items);
const roles = arr(cov.roles_explored);
const nfrCov = cov.nfr || null;

const SIDES = { both: ['Both sides of the limit seen', 'ok'], one: ['Only one side seen', 'part'], not_applicable: ['', ''] };
const rulesByArea = rules.reduce((m, r) => { (m[r.area || 'Other'] = m[r.area || 'Other'] || []).push(r); return m; }, {});
const rulesSection = rules.length ? Object.entries(rulesByArea).map(([area, rs]) => `<h3>${esc(area)} (${rs.length})</h3>
<div class="box"><table><thead><tr><th style="width:42%">What the app does</th><th>Details</th><th>Who</th><th>Proof</th></tr></thead><tbody>
${rs.map(r => { const [st, sc] = SIDES[r.sides_seen] || ['', ''];
  return `<tr><td><b>${esc(r.rule)}</b>${r.notes ? `<div class="mut">${esc(r.notes)}</div>` : ''}</td>
  <td>${arr(r.values).map(v => `<div>${esc(v.name)}: <b>${esc(v.value)}</b>${v.unit ? ' ' + esc(v.unit) : ''}</div>`).join('')}
  ${st ? `<span class="badge ${sc}">${esc(st)}</span>` : ''}${r.spec_hint ? `<div class="mut">Looks related to spec item ${esc(r.spec_hint)}</div>` : ''}</td>
  <td>${esc(arr(r.roles).join(', '))}</td><td>${evList(r.evidence)}<div class="mut">${esc(r.obr_id)}</div></td></tr>`; }).join('')}
</tbody></table></div>`).join('') : '<div class="box"><p class="mut">No business rules were recorded in this run (the Explorer records them from now on).</p></div>';

const charterRows = charters.map(c => {
  const md = path.join(RUN, 'session_reports', `${c.id}.md`);
  return `<tr><td><b>${esc(c.id)}</b>${c.def.follow_up ? ' <span class="badge info">follow-up</span>' : ''}</td><td>${esc(c.def.area || '')}${c.def.role ? `<div class="mut">as ${esc(c.def.role)}</div>` : ''}</td>
  <td>${esc(c.def.mission || '')}</td><td>${badge(c.status)}</td><td>${esc(c.remaining && !/^none$/i.test(c.remaining) ? c.remaining : 'Nothing')}</td>
  <td>${fs.existsSync(md) ? `<a href="${esc(rel(path.join('session_reports', `${c.id}.md`)))}" target="_blank">notes</a>` : ''}</td></tr>`;
}).join('');

const screenRows = items.map(i => `<tr><td><code>${esc(i.screen)}</code></td><td>${esc(arr(i.roles_reached).join(', ') || '-')}</td>
  <td>${esc(arr(i.roles_blocked).join(', ') || '-')}</td><td>${esc(arr(i.forms_submitted).join(', ') || '-')}</td><td>${evList(arr(i.evidence).slice(0, 4))}</td></tr>`).join('');

const roleRows = arr(cov.role_matrix).map(r => `<tr><td><code>${esc(r.screen_or_endpoint)}</code></td><td>${esc(r.role)}</td><td>${r.tested ? 'Yes' : 'No'}</td><td>${esc(r.result || '')}</td><td>${evList(r.evidence)}</td></tr>`).join('');

const flowRows = arr(cov.flows).map(f => `<tr><td>${esc(String(f.flow).replace(/-/g, ' '))}</td><td>${badge(f.status)}</td><td>${esc(arr(f.roles_completed).join(', ') || '-')}</td><td>${esc(arr(f.charters).join(', '))}</td></tr>`).join('');

const speedTable = speedRows.length ? `<table><thead><tr><th>Screen</th><th>As</th><th>What was timed</th><th>Typical time</th><th>Loads</th><th>Proof</th></tr></thead><tbody>
  ${speedRows.map(s => `<tr><td><code>${esc(s.screen)}</code></td><td>${esc(s.role)}</td><td>${esc(SPEED[s.check] || s.check)}${s.cw && s.cw !== 'n/a' ? ` (${s.cw === 'cold' ? 'first visit' : 'repeat visit'})` : ''}</td>
  <td>${s.median != null ? esc(s.unit === 'ms' && s.median >= 1000 ? (s.median / 1000).toFixed(1) + ' s' : s.median + ' ' + (s.unit || '')) : '-'}</td><td>${esc(s.runs)}</td><td>${evLink(s.ev)}</td></tr>`).join('')}</tbody></table>
  <p class="mut">Measured once or a few times on a test server without network throttling. Treat these as a starting point, not as what real users will see.</p>` : '<p class="mut">No timings recorded.</p>';

const axeTable = axeIssues.length ? `<table><thead><tr><th>Screen</th><th>Problem</th><th>How serious</th><th>Where on the page</th><th>Proof</th></tr></thead><tbody>
  ${axeIssues.map(a => `<tr><td><code>${esc(a.screen)}</code>${a.state && a.state !== 'initial' ? `<div class="mut">${esc(a.state)}</div>` : ''}</td><td>${esc(a.help)}</td><td>${esc(a.impact)}</td><td><code>${esc(arr(a.selectors).slice(0, 3).join(' '))}</code></td><td>${evLink(a.ev)}</td></tr>`).join('')}</tbody></table>
  <p class="mut">Automatic checks find only part of the accessibility problems; a manual review is still needed.</p>` : '<p>No automatic accessibility problems were found on the screens checked.</p>';

const HEADER = { 'strict-transport-security': 'Always use a secure connection (HSTS)', 'content-security-policy': 'Limit which scripts can run (CSP)', 'x-content-type-options': 'Stop file-type guessing',
  'x-frame-options': 'Stop the page being embedded in other sites', 'referrer-policy': 'Limit what is shared with other sites' };
const headerTable = headers.length ? `<table><thead><tr><th>Protection</th><th>Present?</th><th>Screen</th><th>Proof</th></tr></thead><tbody>
  ${headers.map(h => `<tr><td>${esc(HEADER[h.header] || h.header)}<div class="mut"><code>${esc(h.header)}</code></div></td><td>${h.present ? 'Yes' : '<b class="bad-t">No</b>'}</td><td><code>${esc(h.screen)}</code></td><td>${evLink(h.ev)}</td></tr>`).join('')}</tbody></table>` : '<p class="mut">No security headers recorded.</p>';

const otherList = [...overflow.map(n => ({ label: `Page wider than a ${n.values.client_width}px screen (sideways scrolling)`, screen: n.screen, count: arr(n.values.overflowing_elements).length, ev: n.evidence_id })), ...otherIssues];

const html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Exploration report – ${esc(runId)}</title>
<style>
:root{--ink:#1d2430;--mut:#5b6575;--line:#dfe3ea;--bg:#f6f7f9;--card:#fff;--ok:#1a7f37;--part:#9a6700;--bad:#a3123a;--info:#0b5cad}
*{box-sizing:border-box}body{margin:0;font:15px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:var(--ink);background:var(--bg)}
main{max-width:1150px;margin:0 auto;padding:24px 20px 60px}h1{margin:0 0 4px;font-size:26px}h2{margin:36px 0 8px;font-size:20px}h3{margin:20px 0 6px;font-size:16px}
.sub,.mut{color:var(--mut)}.mut{font-size:13px}.intro{background:#eef5ff;border:1px solid #c9dcf5;padding:8px 12px;border-radius:6px}
.glance{display:grid;grid-template-columns:repeat(auto-fit,minmax(165px,1fr));gap:10px;margin:14px 0}
.glance div{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:12px}.glance b{display:block;font-size:24px}.glance span{color:var(--mut);font-size:13px}
.box{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:6px 16px 12px;margin:10px 0;overflow-x:auto}
table{border-collapse:collapse;width:100%;font-size:14px}th,td{text-align:left;vertical-align:top;border-top:1px solid var(--line);padding:6px}th{color:var(--mut);font-weight:600;border-top:0}
.badge{font-size:12px;font-weight:600;padding:2px 8px;border-radius:999px;border:1px solid currentColor;white-space:nowrap}.ok{color:var(--ok)}.part{color:var(--part)}.bad{color:var(--bad)}.info{color:var(--info)}.bad-t{color:var(--bad)}
ul.obs li{margin:6px 0}code{font-size:13px}details summary{cursor:pointer;color:var(--info);margin:6px 0}
</style></head><body><main>
<h1>Exploration report</h1>
<p class="sub">Run ${esc(runId)} · app: ${esc(cfg.base_url || '')} · generated ${esc(new Date().toISOString().slice(0, 16).replace('T', ' '))} UTC</p>
<p class="intro">An automated tester used the app the way people would, one task (“charter”) at a time, and recorded every step with a screenshot. This report lists <b>what it looked at, what it noticed and what it could not reach</b>. It records facts only: whether those facts are right or wrong is decided later, in the gap report.</p>

<h2>At a glance</h2>
<div class="glance">
<div><b>${charters.length}</b><span>testing tasks (${chStat.done || 0} done, ${chStat.partial || 0} partly, ${chStat.blocked || 0} blocked)</span></div>
<div><b>${roles.length}</b><span>user roles tried: ${esc(roles.join(', '))}</span></div>
<div><b>${items.length}</b><span>screens reached</span></div>
<div><b>${unreached.length + blocked.length}</b><span>screens or areas not reached or not finished</span></div>
<div><b>${esc(cov.forms ? `${cov.forms.fields_tested} of ${cov.forms.fields}` : '-')}</b><span>form fields tested</span></div>
<div><b>${rules.length}</b><span>business rules seen in the app</span></div>
<div><b>${anomalies.length}</b><span>odd things noticed</span></div>
<div><b>${esc(sum.evidence_items || evidence.length)}</b><span>recorded steps with screenshots</span></div>
<div><b>${esc(sum.evidence_blocked || 0)}</b><span>actions refused for safety</span></div>
</div>

<h2>Business rules seen in the app (${rules.length})</h2>
<p class="mut">The rules the app was seen applying while it was used: limits, eligibility, calculations, status changes, who may do what, and the messages shown. They describe what the app <b>does</b>, not what it should do: each one is checked against the client documents later, in the gap report.</p>
${rulesSection}

<h2>Odd things the tester noticed (${anomalies.length})</h2>
<p class="mut">Things that looked unusual while testing. They are observations, not confirmed bugs. Click an ID to see the screenshot.</p>
<div class="box"><ul class="obs">${anomalies.map(a => `<li>${withLinks(a.text || a.description || JSON.stringify(a))}${a.batch ? ` <span class="mut">(batch ${esc(a.batch)})</span>` : ''}</li>`).join('') || '<li>None recorded.</li>'}</ul></div>

<h2>What was tested</h2>
<div class="box"><table><thead><tr><th>Task</th><th>Area</th><th>What the tester set out to do</th><th>Result</th><th>Left to do</th><th></th></tr></thead><tbody>${charterRows}</tbody></table></div>

<h3>User journeys</h3>
<div class="box"><table><thead><tr><th>Journey</th><th>Result</th><th>Completed as</th><th>Tasks</th></tr></thead><tbody>${flowRows}</tbody></table></div>

<h3>Screens reached</h3>
<div class="box"><table><thead><tr><th>Screen</th><th>Reached as</th><th>Kept out</th><th>Forms submitted</th><th>Proof</th></tr></thead><tbody>${screenRows}</tbody></table></div>

<h3>Who can open what</h3>
<p class="mut">Screens tried with a role that might not be allowed in.</p>
<div class="box"><table><thead><tr><th>Screen</th><th>Role</th><th>Tried?</th><th>What happened</th><th>Proof</th></tr></thead><tbody>${roleRows || '<tr><td colspan="5">Not tested.</td></tr>'}</tbody></table></div>

<h2>What was NOT tested</h2>
<p class="mut">Gaps in the testing itself. A requirement in these areas that looks “not seen” may simply not have been checked.</p>
<div class="box"><table><thead><tr><th>Screen or area</th><th>Why not</th></tr></thead><tbody>
${unreached.map(u => `<tr><td>${esc(u.screen)}</td><td>${esc(reason(u.reason))}</td></tr>`).join('')}
${blocked.map(b => `<tr><td>${esc(b.area)}</td><td>${esc(reason(b.reason))}</td></tr>`).join('')}
${!unreached.length && !blocked.length ? '<tr><td colspan="2">Nothing listed.</td></tr>' : ''}
</tbody></table>
${cov.api_endpoints && !cov.api_endpoints.found ? '<p class="mut">The app’s server calls were not inventoried or tested directly in this run.</p>' : ''}
${roles.length && cfg.roles ? (() => { const notTried = Object.keys(cfg.roles).filter(r => !roles.includes(r)); return notTried.length ? `<p><b>Roles never tried:</b> ${esc(notTried.join(', '))}.</p>` : ''; })() : ''}
</div>

<h2>Speed, accessibility and security checks</h2>
<p class="mut">Measured automatically while testing, on ${esc(screensScanned.length)} screen${screensScanned.length === 1 ? '' : 's'}: ${esc(screensScanned.join('; ') || 'none')}.${viewports.length ? ` Screen widths tried: ${esc(viewports.sort((a, b) => a - b).join(', '))} px.` : ''}${nfrAll.length - nfr.length ? ` ${nfrAll.length - nfr.length} measurements taken during simulated errors were left out.` : ''}</p>
${nfrCov && arr(nfrCov.unmeasured).length ? `<p><b>Not measured:</b> ${esc(nfrCov.unmeasured.map(u => `${u.req_id} (${u.reason})`).join('; '))}</p>` : ''}
<h3>Speed</h3><div class="box">${speedTable}</div>
<h3>Accessibility (for people using screen readers, keyboards, etc.)</h3><div class="box">${axeTable}</div>
<h3>Security protections sent by the server</h3><div class="box">${headerTable}</div>
<h3>Other problems on load</h3><div class="box">${otherList.length ? `<table><thead><tr><th>What</th><th>Screen</th><th>How many</th><th>Proof</th></tr></thead><tbody>
${otherList.map(o => `<tr><td>${esc(o.label)}</td><td><code>${esc(o.screen)}</code></td><td>${esc(o.count)}</td><td>${evLink(o.ev)}</td></tr>`).join('')}</tbody></table>`
  : '<p>No console errors, failed requests, broken images, sideways scrolling or insecure traffic were seen on the screens checked.</p>'}</div>

<h2>How the testing was done</h2>
<div class="box"><ul>
<li>Browser: ${esc((nfr[0] && nfr[0].environment && nfr[0].environment.browser) || 'Google Chrome')}; environment: ${esc(cfg.environment || 'test')}.</li>
<li>Every step was recorded so it can be replayed later to check the result again.</li>
<li>Safety: only the allowed test site was visited${cfg.destructive_action_blocklist ? ', and actions that could delete data, take payments or send messages were blocked' : ''}. Test data is named with the prefix <code>${esc(cfg.test_data_prefix || '')}</code>.</li>
${sum.batches ? `<li>Work was split into ${esc(arr(sum.batches).length)} batches (${esc(arr(sum.batches).join(', '))}) and merged.</li>` : ''}
</ul></div>
</main></body></html>`;
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, html);
console.log(JSON.stringify({ out: path.relative(ROOT, OUT), charters: charters.length, by_status: chStat, screens_reached: items.length, not_reached: unreached.length + blocked.length,
  anomalies: anomalies.length, nfr_records: nfr.length, accessibility_issues: axeIssues.length, headers_missing: headers.filter(h => !h.present).length, other_issues: otherList.length }, null, 2));
