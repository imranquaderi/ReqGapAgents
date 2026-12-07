// Explorer run for the Loan Application prototype. Writes evidence/, segments/, nfr/, run_config.json
// into the project folder given as argv[2]. Each charter runs in a fresh browser context.
const { chromium } = require('playwright-core');
const fs = require('fs'), path = require('path');

const OUT = process.argv[2];
const BASE = 'https://a-yadav-bakki.github.io/Loan-Application-Approval-System-BA-case-study';
const RUN_ID = 'RUN-0001';
for (const d of ['evidence/screens', 'evidence/dom', 'segments', 'nfr', 'output']) fs.mkdirSync(path.join(OUT, d), { recursive: true });

const evidence = [];
const segments = {};
const coverage = { screens: {}, flows: {}, not_reached: [] };
const errors = [];
let evN = 0;

function pad(n) { return String(n).padStart(4, '0'); }
function isoDate(d) { return d.toISOString().slice(0, 10); }
function dobForAge(age, dayOffset = 0) { // date of birth making the applicant exactly `age` today, shifted by dayOffset days
  const t = new Date(); const d = new Date(Date.UTC(t.getFullYear() - age, t.getMonth(), t.getDate() + dayOffset)); return isoDate(d);
}

async function newSession(browser) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const net = [];
  page.on('request', r => net.push({ method: r.method(), url: r.url(), type: r.resourceType() }));
  return { context, page, net, steps: [] };
}

async function panelText(s, title) { return s.page.evaluate(t => { const h = [...document.querySelectorAll("#detail .panel h3")].find(x => x.textContent.trim() === t); return h ? h.parentElement.innerText.trim() : null; }, title); }
async function text(page, sel) { try { const l = page.locator(sel).first(); if (!(await l.count())) return null; return (await l.innerText()).trim(); } catch { return null; } }
async function toastText(page) { return (await page.locator('#toast').textContent() || '').trim(); }

// Record one evidence item.
async function ev(s, { segment, role, charter, observed, action }) {
  const id = 'EV-' + pad(++evN);
  const shot = `evidence/screens/${id}.png`, dom = `evidence/dom/${id}.txt`;
  await s.page.screenshot({ path: path.join(OUT, shot), fullPage: true });
  const bodyText = await s.page.evaluate(() => document.body.innerText);
  const html = await s.page.evaluate(() => (document.querySelector('main') || document.body).outerHTML);
  fs.writeFileSync(path.join(OUT, dom), `URL: ${s.page.url()}\n\n=== VISIBLE TEXT ===\n${bodyText}\n\n=== MAIN HTML ===\n${html}\n`);
  const appRequests = s.net.filter(r => !(r.method === 'GET' && ['document', 'stylesheet', 'script', 'font', 'image'].includes(r.type)));
  const rec = {
    evidence_id: id, run_id: RUN_ID, charter, role, url: s.page.url(), steps: [...s.steps],
    observed, screenshot: shot, dom_snapshot: dom,
    network: { app_requests: appRequests, static_requests: s.net.length - appRequests.length,
      note: appRequests.length ? 'Non-static requests observed' : 'No XHR/fetch or non-GET requests observed during this charter (only static page assets)' },
    timestamp: new Date().toISOString()
  };
  evidence.push(rec);
  (segments[segment] ||= []).push({ action: action || charter, evidence_id: id, role, url: rec.url, observed });
  return id;
}
function step(s, t) { s.steps.push(t); }

// ---------- applicant helpers ----------
async function openApplicant(s) { await s.page.goto(BASE + '/applicant.html'); step(s, 'Open applicant.html'); }
async function sendOtp(s, mobile) { await s.page.fill('#mobile', mobile); await s.page.click('#loginStep1 button.primary'); step(s, `Enter mobile "${mobile}" and click "Send OTP"`); }
async function demoOtp(s) { return (await s.page.locator('#demoOtp').textContent()).trim(); }
async function enterOtp(s, otp) { await s.page.fill('#otp', otp); await s.page.click('#loginStep2 button.primary'); step(s, `Enter OTP "${otp}" and click "Verify and continue"`); }
async function login(s, mobile) { await openApplicant(s); await sendOtp(s, mobile); await enterOtp(s, await demoOtp(s)); }
const DEFAULTS = { name: 'Priya Sharma', dob: '1994-03-12', pan: 'ABCDE1234F', addr: '14, Marine Lines, Mumbai 400002', emp: 'Salaried', employer: 'Meridian Software Pvt Ltd', years: '4', income: '80000', emi0: '5000' };
async function fillStep1(s, o = {}) {
  const v = { ...DEFAULTS, ...o };
  if (v.emp !== 'Salaried') await s.page.selectOption('#emp', v.emp);
  for (const k of ['name', 'dob', 'pan', 'addr', 'employer', 'years', 'income', 'emi0']) await s.page.fill('#' + k, v[k]);
  const changed = Object.keys(o).map(k => `${k}="${o[k]}"`).join(', ');
  step(s, 'Fill step 1 (Personal & KYC) with defaults' + (changed ? `, overriding ${changed}` : ''));
}
async function cont(s, n) { await s.page.click(`#step${n} .actions button.primary`); step(s, `Click "Continue" on step ${n}`); }
async function setRange(s, id, val) {
  await s.page.$eval('#' + id, (el, v) => { el.value = v; el.dispatchEvent(new Event('input', { bubbles: true })); }, String(val));
  step(s, `Set ${id} slider to ${val}`);
}
async function uploadAll(s) {
  let n = 0; while (await s.page.locator('#docList button.primary').count()) { await s.page.locator('#docList button.primary').first().click(); n++; }
  step(s, `Click "Upload" on all ${n} required documents`);
}
async function submit(s) { await s.page.check('#consent'); await s.page.click('#step4 .actions button.primary'); step(s, 'Tick bureau consent and click "Submit application"'); }
async function fullApply(s, mobile, o = {}, loan = {}) {
  await login(s, mobile); await fillStep1(s, o); await cont(s, 1);
  if (loan.amount) await setRange(s, 'amount', loan.amount);
  if (loan.tenure) await setRange(s, 'tenure', loan.tenure);
  await cont(s, 2); await uploadAll(s); await cont(s, 3); await submit(s);
}
async function trackerObs(s) {
  return { reference: await text(s.page, '#refNo'), tracker: await text(s.page, '#tracker'), outcome: await text(s.page, '#outcome'),
    toast: await toastText(s.page), start_new_button_visible: await s.page.locator('#newAppBtn').isVisible() };
}
async function storedApp(s, ref) { return s.page.evaluate(r => { const l = JSON.parse(localStorage.getItem('laas.apps.v1') || '[]'); const a = l.find(x => x.ref === r); return a ? { ref: a.ref, status: a.status, reason: a.reason || null, queue: a.queue, grade: a.grade } : null; }, ref); }

// ---------- officer helpers ----------
async function officerLogin(s, uid, pwd = 'demo') {
  await s.page.goto(BASE + '/officer.html'); step(s, 'Open officer.html');
  await s.page.fill('#uid', uid); await s.page.fill('#pwd', pwd); await s.page.click('#login button.primary');
  step(s, `Sign in with User ID "${uid}" and password "${pwd === 'demo' ? 'demo' : pwd}"`);
}
async function filter(s, f) { await s.page.click(`#qfilters [data-f=${f}]`); step(s, `Click queue filter "${f}"`); }
async function pick(s, name) { await s.page.click(`#queueBody tr.item:has-text("${name}")`); step(s, `Select application of "${name}" in the queue`); }
async function decide(s, { outcome, reason, amount, tenure, doc, notes }) {
  await s.page.selectOption('#dOutcome', outcome); let d = `Choose outcome "${outcome}"`;
  if (reason !== undefined) { await s.page.selectOption('#dReason', reason); d += `, reason "${reason || '(none)'}"`; }
  if (amount !== undefined) { await s.page.fill('#cAmount', String(amount)); d += `, revised amount ${amount}`; }
  if (tenure !== undefined) { await s.page.fill('#cTenure', String(tenure)); d += `, revised tenure ${tenure}`; }
  if (doc) { await s.page.selectOption('#dDoc', doc); d += `, document ${doc}`; }
  if (notes) { await s.page.fill('#dNotes', notes); d += `, notes "${notes}"`; }
  await s.page.click('#detail button:has-text("Save decision")'); step(s, d + ' and click "Save decision"');
}
async function detailObs(s) { return { banner: await text(s.page, '#detail .banner'), decision_error: await text(s.page, '#dErr'), toast: await toastText(s.page), header: await text(s.page, '#detail h2') }; }
async function outcomeOptions(s) { return s.page.$$eval('#dOutcome option', os => os.map(o => ({ value: o.value, label: o.textContent, disabled: o.disabled }))); }

// ---------- charters ----------
const charters = [];
const C = (name, fn) => charters.push({ name, fn });

const AP = 'Applicant', OF = 'Credit Officer', SR = 'Senior Credit Officer', AN = 'Anonymous';

// Landing
C('landing page', async b => { const s = await newSession(b); await s.page.goto(BASE + '/index.html'); step(s, 'Open index.html');
  await ev(s, { segment: 'SEG-landing-view-anonymous', role: AN, charter: 'Landing page entry points', observed: { heading: await text(s.page, 'h1'), links: await s.page.$$eval('a.door', as => as.map(a => ({ text: a.querySelector('h2').textContent, href: a.getAttribute('href') }))) } });
  return s; });

// Login: mobile validation
for (const [mobile, label] of [['5876543210', 'starts with 5'], ['987654321', '9 digits'], ['6000000000', 'starts with 6'], ['9876543210', 'starts with 9'], ['98765abcde', 'contains letters'], ['', 'empty']]) {
  C('mobile ' + label, async b => { const s = await newSession(b); await openApplicant(s); await sendOtp(s, mobile);
    await ev(s, { segment: 'SEG-login-otp-applicant', role: AN, charter: `Mobile number validation: ${label}`,
      observed: { mobile_input: mobile, mobile_error: await text(s.page, '#e-mobile'), otp_screen_visible: await s.page.locator('#loginStep2').isVisible(), otp_sent_to: await text(s.page, '#otpTo'), otp_screen_lede: await s.page.locator('#loginStep2').isVisible() ? await text(s.page, '#loginStep2 .lede') : null, toast: await toastText(s.page) } });
    return s; });
}
C('mobile maxlength', async b => { const s = await newSession(b); await openApplicant(s);
  await s.page.fill('#mobile', ''); await s.page.type('#mobile', '987654321012'); step(s, 'Type "987654321012" (12 digits) into mobile field');
  await ev(s, { segment: 'SEG-login-otp-applicant', role: AN, charter: 'Mobile number length cap', observed: { typed: '987654321012', field_value: await s.page.inputValue('#mobile'), maxlength_attr: await s.page.getAttribute('#mobile', 'maxlength') } });
  return s; });

// OTP attempts and lockout
C('otp lockout', async b => { const s = await newSession(b); await openApplicant(s); await sendOtp(s, '9876543210');
  for (let i = 1; i <= 3; i++) { await enterOtp(s, '000000');
    await ev(s, { segment: 'SEG-login-otp-applicant', role: AN, charter: `Wrong OTP attempt ${i}`, observed: { attempt: i, otp_error: await text(s.page, '#e-otp'), still_on_otp_screen: await s.page.locator('#loginStep2').isVisible() } }); }
  const right = await demoOtp(s); await enterOtp(s, right);
  await ev(s, { segment: 'SEG-login-otp-applicant', role: AN, charter: 'Correct OTP after 3 wrong attempts', observed: { otp_entered_is_demo_otp: true, otp_error: await text(s.page, '#e-otp'), still_on_otp_screen: await s.page.locator('#loginStep2').isVisible(), app_visible: await s.page.locator('#app').isVisible() } });
  await s.page.click('#loginStep2 .actions button:nth-child(2)'); step(s, 'Click "Resend OTP"');
  await enterOtp(s, right);
  await ev(s, { segment: 'SEG-login-otp-applicant', role: AP, charter: 'Resend OTP after lockout, then correct OTP', observed: { otp_error: await text(s.page, '#e-otp'), app_visible: await s.page.locator('#app').isVisible(), signed_in_as: await text(s.page, '#userMobile'), toast: await toastText(s.page) } });
  return s; });
C('otp lockout via change number', async b => { const s = await newSession(b); await openApplicant(s); await sendOtp(s, '9876543210');
  for (let i = 1; i <= 3; i++) await enterOtp(s, '000000');
  await s.page.click('#loginStep2 .actions button:nth-child(1)'); step(s, 'Click "Change number"'); await sendOtp(s, '9876543210');
  await enterOtp(s, await demoOtp(s));
  await ev(s, { segment: 'SEG-login-otp-applicant', role: AP, charter: 'Lockout after "Change number" and re-sending OTP to the same number', observed: { otp_error: await text(s.page, '#e-otp'), app_visible: await s.page.locator('#app').isVisible() } });
  return s; });
C('otp success new number + session', async b => { const s = await newSession(b); await login(s, '9876543210');
  await ev(s, { segment: 'SEG-login-otp-applicant', role: AP, charter: 'Correct OTP for a number with no application', observed: { app_visible: await s.page.locator('#formView').isVisible(), heading: await text(s.page, '#step1 h1'), user_bar: await text(s.page, '#userMobile'), mobile_field_value: await s.page.inputValue('#mobileRO'), mobile_field_disabled: await s.page.isDisabled('#mobileRO') } });
  await s.page.reload(); step(s, 'Reload the page');
  await ev(s, { segment: 'SEG-login-session-applicant', role: AP, charter: 'Session survives reload', observed: { form_visible_after_reload: await s.page.locator('#formView').isVisible(), login_visible: await s.page.locator('#login').isVisible() } });
  await s.page.click('#userBar button'); step(s, 'Click "Sign out"'); await s.page.waitForLoadState();
  await ev(s, { segment: 'SEG-login-session-applicant', role: AN, charter: 'Sign out', observed: { login_visible: await s.page.locator('#login').isVisible(), form_visible: await s.page.locator('#app').isVisible() } });
  return s; });

// Step 1 validation
async function step1Case(b, name, o, segment = 'SEG-application-personal-applicant') {
  const s = await newSession(b); await login(s, '9876543210'); await fillStep1(s, o); await cont(s, 1);
  const errs = {}; for (const k of ['name', 'dob', 'pan', 'addr', 'income']) errs[k] = await text(s.page, '#e-' + k);
  await ev(s, { segment, role: AP, charter: `Step 1 validation: ${name}`, observed: { inputs: o, field_errors: errs, advanced_to_step2: await s.page.locator('#step2').isVisible(), aria_invalid: Object.fromEntries(await Promise.all(Object.keys(o).filter(k => ['name','dob','pan','addr','income'].includes(k)).map(async k => [k, await s.page.getAttribute('#' + k, 'aria-invalid')]))) } });
  return s;
}
C('all empty', b => step1Case(b, 'all required fields empty', { name: '', dob: '', pan: '', addr: '', income: '' }));
C('name spaces', b => step1Case(b, 'name of spaces only', { name: '    ' }));
C('age 20', b => step1Case(b, 'age 20 (turns 21 tomorrow)', { dob: dobForAge(21, 1) }));
C('age 21', b => step1Case(b, 'age exactly 21 today', { dob: dobForAge(21) }));
C('age 60', b => step1Case(b, 'age 60 (turns 61 tomorrow)', { dob: dobForAge(61, 1) }));
C('age 61', b => step1Case(b, 'age exactly 61 today', { dob: dobForAge(61) }));
C('dob future', b => step1Case(b, 'date of birth in the future', { dob: '2030-01-01' }));
C('pan digits', b => step1Case(b, 'PAN "ABCDE12345"', { pan: 'ABCDE12345' }));
C('pan short', b => step1Case(b, 'PAN "ABCD1234F"', { pan: 'ABCD1234F' }));
C('pan lower', b => step1Case(b, 'PAN lowercase "abcde1234f"', { pan: 'abcde1234f' }));
C('income 0', b => step1Case(b, 'income 0', { income: '0' }));
C('income -5000', b => step1Case(b, 'income -5000', { income: '-5000' }));
C('income 1', b => step1Case(b, 'income 1', { income: '1' }));
C('employer empty', b => step1Case(b, 'employer empty', { employer: '' }));
C('years negative', b => step1Case(b, 'years with employer -3', { years: '-3' }));
C('emi negative', async b => { const s = await step1Case(b, 'existing EMIs -5000', { emi0: '-5000' });
  await cont(s, 2); await uploadAll(s); await cont(s, 3);
  await ev(s, { segment: 'SEG-application-review-applicant', role: AP, charter: 'Review page with existing EMIs -5000', observed: { review: await text(s.page, '#reviewList') } });
  return s; });
C('pan max length', async b => { const s = await newSession(b); await login(s, '9876543210'); await s.page.fill('#pan', ''); await s.page.type('#pan', 'ABCDE1234FGH'); step(s, 'Type "ABCDE1234FGH" into PAN');
  await ev(s, { segment: 'SEG-application-personal-applicant', role: AP, charter: 'PAN length cap', observed: { typed: 'ABCDE1234FGH', field_value: await s.page.inputValue('#pan'), maxlength_attr: await s.page.getAttribute('#pan', 'maxlength') } }); return s; });
C('emp label', async b => { const s = await newSession(b); await login(s, '9876543210'); await s.page.selectOption('#emp', 'SelfEmployed'); step(s, 'Select employment type "Self-employed"');
  await ev(s, { segment: 'SEG-application-personal-applicant', role: AP, charter: 'Employment type changes labels', observed: { employer_label: await text(s.page, '#employerLbl'), years_label: await text(s.page, '#yearsLbl') } });
  await s.page.selectOption('#emp', 'Salaried'); step(s, 'Select employment type "Salaried"');
  await ev(s, { segment: 'SEG-application-personal-applicant', role: AP, charter: 'Employment type changes labels back', observed: { employer_label: await text(s.page, '#employerLbl'), years_label: await text(s.page, '#yearsLbl') } });
  return s; });

// Step 2 loan details
C('loan sliders', async b => { const s = await newSession(b); await login(s, '9876543210'); await fillStep1(s); await cont(s, 1);
  const attrs = await s.page.evaluate(() => ['amount', 'tenure'].map(id => { const e = document.getElementById(id); return { id, min: e.min, max: e.max, step: e.step, value: e.value }; }));
  await ev(s, { segment: 'SEG-application-loan-applicant', role: AP, charter: 'Loan sliders default state', observed: { slider_attributes: attrs, amount_label: await text(s.page, '#amountLbl'), tenure_label: await text(s.page, '#tenureLbl'), emi: await text(s.page, '#emiBig'), rate: await text(s.page, '#rateLbl'), foir: await text(s.page, '#foirBig'), eligibility: await text(s.page, '#elig'), purposes: await s.page.$$eval('#purpose option', os => os.map(o => o.textContent)) } });
  for (const [a, t] of [[2000000, 6], [10000, 100]]) { await setRange(s, 'amount', a); await setRange(s, 'tenure', t);
    await ev(s, { segment: 'SEG-application-loan-applicant', role: AP, charter: `Loan sliders out of range (${a}, ${t})`, observed: { requested_amount: a, requested_tenure: t, amount_value: await s.page.inputValue('#amount'), amount_label: await text(s.page, '#amountLbl'), tenure_value: await s.page.inputValue('#tenure'), tenure_label: await text(s.page, '#tenureLbl') } }); }
  for (const t of [24, 25, 48, 49]) { await setRange(s, 'amount', 300000); await setRange(s, 'tenure', t);
    await ev(s, { segment: 'SEG-application-loan-applicant', role: AP, charter: `Indicative rate at tenure ${t}`, observed: { tenure: t, rate_label: await text(s.page, '#rateLbl'), emi: await text(s.page, '#emiBig') } }); }
  for (const [a, t, lbl] of [[300000, 36, 'low FOIR'], [1000000, 36, 'mid FOIR'], [1500000, 12, 'high FOIR']]) { await setRange(s, 'amount', a); await setRange(s, 'tenure', t);
    await ev(s, { segment: 'SEG-application-loan-applicant', role: AP, charter: `Eligibility hint: ${lbl}`, observed: { income: 80000, existing_emis: 5000, amount: a, tenure: t, emi: await text(s.page, '#emiBig'), foir: await text(s.page, '#foirBig'), eligibility: await text(s.page, '#elig'), eligibility_class: await s.page.getAttribute('#elig', 'class') } }); }
  await s.page.click('#step2 .actions button:not(.primary)'); step(s, 'Click "Back" on step 2');
  await ev(s, { segment: 'SEG-application-navigation-applicant', role: AP, charter: 'Back from step 2 keeps step 1 values', observed: { step1_visible: await s.page.locator('#step1').isVisible(), name: await s.page.inputValue('#name'), income: await s.page.inputValue('#income'), saved_indicator: await text(s.page, '#saved1') } });
  return s; });

// Step 3 documents
C('documents', async b => { const s = await newSession(b); await login(s, '9876543210'); await fillStep1(s); await cont(s, 1); await cont(s, 2);
  await ev(s, { segment: 'SEG-application-documents-applicant', role: AP, charter: 'Documents list for Salaried', observed: { docs: await text(s.page, '#docList'), lede: await text(s.page, '#step3 .lede') } });
  await cont(s, 3);
  await ev(s, { segment: 'SEG-application-documents-applicant', role: AP, charter: 'Continue with no documents uploaded', observed: { docs_error: await text(s.page, '#e-docs'), still_on_step3: await s.page.locator('#step3').isVisible() } });
  await s.page.locator('#docList button.primary').first().click(); step(s, 'Click "Upload" on the first document');
  await ev(s, { segment: 'SEG-application-documents-applicant', role: AP, charter: 'Upload one document', observed: { docs: await text(s.page, '#docList'), toast: await toastText(s.page), docs_error: await text(s.page, '#e-docs') } });
  await cont(s, 3);
  await ev(s, { segment: 'SEG-application-documents-applicant', role: AP, charter: 'Continue with 1 of 4 documents uploaded', observed: { docs_error: await text(s.page, '#e-docs'), still_on_step3: await s.page.locator('#step3').isVisible() } });
  await s.page.locator('#docList button:not(.primary)').first().click(); step(s, 'Click "Remove" on the uploaded document');
  await ev(s, { segment: 'SEG-application-documents-applicant', role: AP, charter: 'Remove an uploaded document', observed: { docs: await text(s.page, '#docList') } });
  await uploadAll(s); await s.page.click('#step3 .actions button:not(.primary)'); step(s, 'Click "Back" to step 2'); await s.page.click('#step2 .actions button:not(.primary)'); step(s, 'Click "Back" to step 1');
  await s.page.selectOption('#emp', 'SelfEmployed'); step(s, 'Change employment type to "Self-employed"'); await cont(s, 1); await cont(s, 2);
  await ev(s, { segment: 'SEG-application-documents-applicant', role: AP, charter: 'Documents after switching to Self-employed (all 4 had been uploaded as Salaried)', observed: { docs: await text(s.page, '#docList') } });
  await uploadAll(s); await cont(s, 3);
  await s.page.click('#step4 .actions button.primary'); step(s, 'Click "Submit application" without ticking consent');
  await ev(s, { segment: 'SEG-application-submit-applicant', role: AP, charter: 'Submit without bureau consent', observed: { still_on_step4: await s.page.locator('#step4').isVisible(), consent_box_class: await s.page.getAttribute('#consentBox', 'class'), consent_text: await text(s.page, '#consentBox label'), tracker_visible: await s.page.locator('#trackerView').isVisible(), review: await text(s.page, '#reviewList') } });
  return s; });

// Submissions and outcomes
async function submission(b, mobile, label, o, loan, extra) {
  const s = await newSession(b); await fullApply(s, mobile, o, loan);
  const obs = await trackerObs(s); obs.stored = await storedApp(s, obs.reference);
  await ev(s, { segment: 'SEG-application-outcome-applicant', role: AP, charter: `Submit: ${label}`, observed: { inputs: { ...o, ...loan }, ...obs } });
  if (extra) await extra(s, obs);
  return s;
}
C('happy', b => submission(b, '9000000001', 'income 80000, EMIs 5000, 300000 over 36 months, PAN ABCDE1234F', {}, {}));
C('pan Z', b => submission(b, '9000000002', 'PAN ending in Z', { pan: 'ABCDE1234Z' }, {}, async s => {
  await s.page.click('#newAppBtn'); step(s, 'Click "Start a new application"'); await fillStep1(s); await cont(s, 1); await cont(s, 2); await uploadAll(s); await cont(s, 3); await submit(s);
  await ev(s, { segment: 'SEG-tracker-history-applicant', role: AP, charter: 'Second application after a rejection', observed: { ...(await trackerObs(s)), earlier_applications: await text(s.page, '#pastBox') } }); }));
C('pan X', b => submission(b, '9000000003', 'PAN ending in X', { pan: 'ABCDE1234X' }, {}));
C('sal 19999', b => submission(b, '9000000004', 'Salaried income 19999', { income: '19999', emi0: '0' }, { amount: 50000, tenure: 60 }));
C('sal 20000', b => submission(b, '9000000005', 'Salaried income 20000', { income: '20000', emi0: '0' }, { amount: 50000, tenure: 60 }, async s => {
  await officerLogin(s, 'm.iyer'); await filter(s, 'all'); await pick(s, 'Priya Sharma');
  await ev(s, { segment: 'SEG-console-review-officer', role: OF, charter: 'Applicant submission appears in officer console', observed: { header: await text(s.page, '#detail h2'), sub: await text(s.page, '#detail .sub'), documents: await panelText(s, "Documents"), rules: await text(s.page, '#detail table.rules') } });
  await decide(s, { outcome: 'Approve' });
  await ev(s, { segment: 'SEG-console-decision-officer', role: OF, charter: 'Approve with documents still pending', observed: await detailObs(s) });
  const n = await s.page.locator('#detail .doc button').count(); for (let i = 0; i < n; i++) await s.page.locator('#detail .doc button').first().click(); step(s, `Click "Verify" on all ${n} pending documents`);
  await ev(s, { segment: 'SEG-console-decision-officer', role: OF, charter: 'Verify documents', observed: { documents: await panelText(s, "Documents") } });
  await decide(s, { outcome: 'Approve' });
  await ev(s, { segment: 'SEG-console-decision-officer', role: OF, charter: 'Approve after all documents verified', observed: { ...(await detailObs(s)), decision_panel_present: await s.page.locator('#dOutcome').count() > 0 } });
  await s.page.goto(BASE + '/applicant.html'); step(s, 'Open applicant.html in the same browser (applicant still signed in)');
  await ev(s, { segment: 'SEG-tracker-status-applicant', role: AP, charter: 'Applicant sees officer approval', observed: await trackerObs(s) }); }));
C('self 29999', b => submission(b, '9000000006', 'Self-employed income 29999', { emp: 'SelfEmployed', employer: 'Sharma Traders', income: '29999', emi0: '0' }, { amount: 50000, tenure: 60 }));
C('self 30000', b => submission(b, '9000000007', 'Self-employed income 30000', { emp: 'SelfEmployed', employer: 'Sharma Traders', income: '30000', emi0: '0' }, { amount: 50000, tenure: 60 }));
C('foir high', b => submission(b, '9000000008', 'FOIR above 60% (income 30000, EMIs 15000, 500000 over 12 months)', { income: '30000', emi0: '15000' }, { amount: 500000, tenure: 12 }));
C('stp 500000', b => submission(b, '9000000009', 'income 200000, 500000 over 60 months', { income: '200000', emi0: '0' }, { amount: 500000, tenure: 60 }));
C('stp 505000', b => submission(b, '9000000010', 'income 200000, 505000 over 60 months', { income: '200000', emi0: '0' }, { amount: 505000, tenure: 60 }, async s => {
  await officerLogin(s, 'm.iyer'); await pick(s, 'Priya Sharma');
  await ev(s, { segment: 'SEG-console-review-officer', role: OF, charter: 'Application above 500000 in officer queue', observed: { queue_row: await text(s.page, '#queueBody tr.item:has-text("Priya Sharma")'), sub: await text(s.page, '#detail .sub'), banner: await text(s.page, '#detail .banner'), outcome_options: await outcomeOptions(s) } }); }));
C('xss probe', b => submission(b, '9000000011', 'name containing HTML markup', { name: '<i id="xss-probe">Probe</i> Sharma' }, {}, async s => {
  await officerLogin(s, 'm.iyer'); await filter(s, 'all');
  await ev(s, { segment: 'SEG-console-queue-officer', role: OF, charter: 'Applicant name with HTML markup shown in officer queue', observed: { probe_element_rendered: await s.page.locator('#xss-probe').count() > 0, rendered_tag: await s.page.evaluate(() => { const e = document.getElementById('xss-probe'); return e ? e.tagName : null; }), queue_text_for_row: await text(s.page, '#queueBody tr.item:has-text("Probe")') } }); }));
C('xss review', async b => { const s = await newSession(b); await login(s, '9876543210'); await fillStep1(s, { name: '<i id="xss-probe">Probe</i> Sharma' }); await cont(s, 1); await cont(s, 2); await uploadAll(s); await cont(s, 3);
  await ev(s, { segment: 'SEG-application-review-applicant', role: AP, charter: 'Applicant name with HTML markup on review page', observed: { probe_element_rendered: await s.page.locator('#xss-probe').count() > 0, review_name_text: await text(s.page, '#reviewList dd') } }); return s; });

// Existing applications
C('seeded under review', async b => { const s = await newSession(b); await login(s, '9820011111');
  await ev(s, { segment: 'SEG-tracker-status-applicant', role: AP, charter: 'Sign in with a number that has an application under review', observed: await trackerObs(s) }); return s; });
C('seeded docs requested', async b => { const s = await newSession(b); await login(s, '9820044444');
  await ev(s, { segment: 'SEG-tracker-docs-applicant', role: AP, charter: 'Sign in with a number whose application has a document re-upload request', observed: await trackerObs(s) });
  await s.page.click('#outcome button'); step(s, 'Click "Upload again"');
  await ev(s, { segment: 'SEG-tracker-docs-applicant', role: AP, charter: 'Re-upload requested document', observed: { ...(await trackerObs(s)), stored: await storedApp(s, 'LN-2026-000127') } }); return s; });

// Officer login + access
C('officer bad pwd', async b => { const s = await newSession(b); await officerLogin(s, 'm.iyer', 'wrong');
  await ev(s, { segment: 'SEG-console-login-officer', role: AN, charter: 'Officer sign-in with wrong password', observed: { error: await text(s.page, '#e-login'), console_visible: await s.page.locator('#console').isVisible() } }); return s; });
C('officer unknown', async b => { const s = await newSession(b); await officerLogin(s, 'a.nobody');
  await ev(s, { segment: 'SEG-console-login-officer', role: AN, charter: 'Officer sign-in with unknown user ID', observed: { error: await text(s.page, '#e-login'), console_visible: await s.page.locator('#console').isVisible() } }); return s; });
C('officer upper', async b => { const s = await newSession(b); await officerLogin(s, 'M.IYER');
  await ev(s, { segment: 'SEG-console-login-officer', role: OF, charter: 'Officer sign-in with upper-case user ID', observed: { console_visible: await s.page.locator('#console').isVisible(), user_bar: await text(s.page, '#userName') } }); return s; });
C('officer direct url', async b => { const s = await newSession(b); await s.page.goto(BASE + '/officer.html'); step(s, 'Open officer.html directly without signing in');
  await ev(s, { segment: 'SEG-console-access-anonymous', role: AN, charter: 'Direct URL to officer console without sign-in', observed: { login_visible: await s.page.locator('#login').isVisible(), console_visible: await s.page.locator('#console').isVisible() } });
  await login(s, '9876543210'); await s.page.goto(BASE + '/officer.html'); step(s, 'Sign in as applicant, then open officer.html in the same tab');
  await ev(s, { segment: 'SEG-console-access-applicant', role: AP, charter: 'Applicant session opens officer console URL', observed: { login_visible: await s.page.locator('#login').isVisible(), console_visible: await s.page.locator('#console').isVisible() } }); return s; });
C('officer session tamper', async b => { const s = await newSession(b); await s.page.goto(BASE + '/officer.html'); step(s, 'Open officer.html');
  await s.page.evaluate(() => sessionStorage.setItem('laas.officer.session', 'r.kulkarni')); step(s, 'Set sessionStorage "laas.officer.session" to "r.kulkarni" in the browser');
  await s.page.reload(); step(s, 'Reload the page');
  await ev(s, { segment: 'SEG-console-access-anonymous', role: AN, charter: 'Officer console with a session value set in the browser (no password)', observed: { console_visible: await s.page.locator('#console').isVisible(), user_bar: await text(s.page, '#userName') } }); return s; });

// Officer queue
C('queue', async b => { const s = await newSession(b); await officerLogin(s, 'm.iyer');
  await ev(s, { segment: 'SEG-console-queue-officer', role: OF, charter: 'Default queue view', observed: { user_bar: await text(s.page, '#userName'), count: await text(s.page, '#queueCount'), active_filter: await text(s.page, '#qfilters [aria-pressed=true]'), rows: await s.page.$$eval('#queueBody tr.item', rs => rs.map(r => r.innerText.replace(/\s+/g, ' ').trim())), detail: await text(s.page, '#detail') } });
  for (const f of ['docs', 'decided', 'all']) { await filter(s, f);
    await ev(s, { segment: 'SEG-console-queue-officer', role: OF, charter: `Queue filter "${f}"`, observed: { active_filter: await text(s.page, '#qfilters [aria-pressed=true]'), rows: await s.page.$$eval('#queueBody tr.item', rs => rs.map(r => r.innerText.replace(/\s+/g, ' ').trim())), empty_message_visible: await s.page.locator('#queueEmpty').isVisible(), empty_message: await text(s.page, '#queueEmpty') } }); }
  await s.page.click('th:has-text("Amount")'); step(s, 'Click "Amount" column header');
  await ev(s, { segment: 'SEG-console-queue-officer', role: OF, charter: 'Sort by amount ascending', observed: { rows: await s.page.$$eval('#queueBody tr.item', rs => rs.map(r => r.innerText.replace(/\s+/g, ' ').trim())) } });
  await s.page.click('th:has-text("Amount")'); step(s, 'Click "Amount" column header again');
  await ev(s, { segment: 'SEG-console-queue-officer', role: OF, charter: 'Sort by amount descending', observed: { rows: await s.page.$$eval('#queueBody tr.item', rs => rs.map(r => r.innerText.replace(/\s+/g, ' ').trim())) } });
  await pick(s, 'Rohan Mehta');
  await ev(s, { segment: 'SEG-console-review-officer', role: OF, charter: 'Credit Officer opens 800000 application', observed: { header: await text(s.page, '#detail h2'), banner: await text(s.page, '#detail .banner'), outcome_options: await outcomeOptions(s), rules: await text(s.page, '#detail table.rules'), rule_panel_title: await text(s.page, '#detail .panel:has(table.rules) h3') } });
  await decide(s, { outcome: 'Escalate', notes: 'Above my limit' });
  await ev(s, { segment: 'SEG-console-decision-officer', role: OF, charter: 'Escalate to senior officer', observed: { toast: await toastText(s.page), header: await text(s.page, '#detail h2'), queue_row: await text(s.page, '#queueBody tr.item:has-text("Rohan Mehta")'), activity: await text(s.page, '#detail .history') } });
  await s.page.click('#userBar button'); step(s, 'Sign out'); await s.page.waitForLoadState(); await officerLogin(s, 'r.kulkarni'); await pick(s, 'Rohan Mehta');
  await ev(s, { segment: 'SEG-console-review-senior', role: SR, charter: 'Senior Credit Officer opens escalated 800000 application', observed: { user_bar: await text(s.page, '#userName'), banner: await text(s.page, '#detail .banner'), outcome_options: await outcomeOptions(s) } });
  await decide(s, { outcome: 'Approve' });
  await ev(s, { segment: 'SEG-console-decision-senior', role: SR, charter: 'Senior Credit Officer approves 800000 application', observed: { ...(await detailObs(s)), decision_panel_present: await s.page.locator('#dOutcome').count() > 0 } });
  return s; });
C('senior direct', async b => { const s = await newSession(b); await officerLogin(s, 'r.kulkarni'); await pick(s, 'Rohan Mehta');
  await ev(s, { segment: 'SEG-console-review-senior', role: SR, charter: 'Senior Credit Officer opens 800000 application without escalation', observed: { banner: await text(s.page, '#detail .banner'), outcome_options: await outcomeOptions(s) } }); return s; });

// Officer decisions on Anjali Desai (350000, under review, docs verified)
async function anjali(b, label, d, after) { const s = await newSession(b); await officerLogin(s, 'm.iyer'); await pick(s, 'Anjali Desai'); if (d) await decide(s, d);
  const obs = { ...(await detailObs(s)), stored: await s.page.evaluate(() => { const a = JSON.parse(localStorage.getItem('laas.apps.v1')).find(x => x.name === 'Anjali Desai'); return { status: a.status, reason: a.reason || null, counter: a.counter || null, docs: a.docs }; }) };
  await ev(s, { segment: 'SEG-console-decision-officer', role: OF, charter: `Decision: ${label}`, observed: obs }); if (after) await after(s); return s; }
C('no outcome', async b => { const s = await newSession(b); await officerLogin(s, 'm.iyer'); await pick(s, 'Anjali Desai');
  await s.page.click('#detail button:has-text("Save decision")'); step(s, 'Click "Save decision" without choosing an outcome');
  await ev(s, { segment: 'SEG-console-decision-officer', role: OF, charter: 'Decision: no outcome chosen', observed: await detailObs(s) }); return s; });
C('reject no reason', b => anjali(b, 'Reject without reason', { outcome: 'Reject', reason: '' }));
C('counter no reason', b => anjali(b, 'Counter-offer without reason', { outcome: 'CounterOffer', reason: '', amount: 200000, tenure: 48 }));
C('reject with reason', b => anjali(b, 'Reject with reason Income could not be verified', { outcome: 'Reject', reason: 'INCOME_UNVERIFIABLE', notes: 'Bank credits do not match payslip' }, async s => {
  await ev(s, { segment: 'SEG-console-review-officer', role: OF, charter: 'Decided application detail', observed: { banner: await text(s.page, '#detail .banner'), decision_panel_present: await s.page.locator('#dOutcome').count() > 0 } });
  await login(s, '9820022222');
  await ev(s, { segment: 'SEG-tracker-status-applicant', role: AP, charter: 'Applicant sees officer rejection', observed: await trackerObs(s) }); }));
for (const [amt, ten] of [[45000, 48], [50000, 48], [500000, 48], [505000, 48], [200000, 11], [200000, 12], [200000, 60], [200000, 61]]) {
  C(`counter ${amt}/${ten}`, b => anjali(b, `Counter-offer amount ${amt}, tenure ${ten}`, { outcome: 'CounterOffer', reason: 'AMOUNT_ABOVE_RISK_APPETITE', amount: amt, tenure: ten }));
}
C('counter accept', b => anjali(b, 'Counter-offer 200000 over 48 months', { outcome: 'CounterOffer', reason: 'AMOUNT_ABOVE_RISK_APPETITE', amount: 200000, tenure: 48 }, async s => {
  await login(s, '9820022222'); await ev(s, { segment: 'SEG-tracker-counteroffer-applicant', role: AP, charter: 'Applicant sees counter-offer', observed: await trackerObs(s) });
  await s.page.click('#outcome button.primary'); step(s, 'Click "Accept revised offer"');
  await ev(s, { segment: 'SEG-tracker-counteroffer-applicant', role: AP, charter: 'Applicant accepts counter-offer', observed: await trackerObs(s) }); }));
C('counter decline', b => anjali(b, 'Counter-offer 200000 over 48 months (to decline)', { outcome: 'CounterOffer', reason: 'AMOUNT_ABOVE_RISK_APPETITE', amount: 200000, tenure: 48 }, async s => {
  await login(s, '9820022222'); await s.page.click('#outcome button:not(.primary)'); step(s, 'Click "Decline"');
  await ev(s, { segment: 'SEG-tracker-counteroffer-applicant', role: AP, charter: 'Applicant declines counter-offer', observed: await trackerObs(s) }); }));
C('request docs no reason', b => anjali(b, 'Request documents with no reason selected', { outcome: 'RequestDocuments', reason: '', doc: 'SalarySlip' }, async s => {
  await login(s, '9820022222'); await ev(s, { segment: 'SEG-tracker-docs-applicant', role: AP, charter: 'Applicant sees document request made without a reason', observed: await trackerObs(s) }); }));
C('request docs reason', b => anjali(b, 'Request documents with reason Documents inconsistent', { outcome: 'RequestDocuments', reason: 'DOCUMENT_INCONSISTENCY', doc: 'BankStatement' }, async s => {
  await login(s, '9820022222'); await ev(s, { segment: 'SEG-tracker-docs-applicant', role: AP, charter: 'Applicant sees document request with reason', observed: await trackerObs(s) }); }));
C('decision field labels', async b => { const s = await newSession(b); await officerLogin(s, 'm.iyer'); await pick(s, 'Anjali Desai');
  const out = {}; for (const o of ['Reject', 'CounterOffer', 'RequestDocuments', 'Approve']) { await s.page.selectOption('#dOutcome', o);
    out[o] = { reason_visible: await s.page.locator('#rf').isVisible(), reason_label: await text(s.page, '#rfLbl'), counter_fields_visible: await s.page.locator('#cf1').isVisible(), counter_amount_label: await text(s.page, '#cf1 label'), counter_amount_default: await s.page.inputValue('#cAmount'), document_field_visible: await s.page.locator('#df').isVisible() }; }
  step(s, 'Choose each outcome in turn: Reject, Counter-offer, Request documents, Approve');
  await ev(s, { segment: 'SEG-console-decision-officer', role: OF, charter: 'Decision form fields per outcome', observed: { per_outcome: out, notes_placeholder: await s.page.getAttribute('#dNotes', 'placeholder'), reasons: await s.page.$$eval('#dReason option', os => os.map(o => o.textContent)) } }); return s; });

// ---------- NFR ----------
async function nfr(browser) {
  const results = [];
  for (const p of ['index.html', 'applicant.html', 'officer.html']) {
    const times = [];
    for (let i = 0; i < 5; i++) { const s = await newSession(browser); await s.page.goto(BASE + '/' + p, { waitUntil: 'load' });
      times.push(await s.page.evaluate(() => { const n = performance.getEntriesByType('navigation')[0]; return Math.round(n.loadEventEnd - n.startTime); }));
      if (i === 0) {
        const a11y = await s.page.evaluate(() => [...document.querySelectorAll('input,select,textarea')].filter(e => e.offsetParent !== null || true).map(e => {
          const lbl = e.id && document.querySelector(`label[for="${e.id}"]`); const name = (lbl && lbl.textContent.trim()) || e.getAttribute('aria-label') || e.getAttribute('aria-labelledby') || (e.closest('label') && e.closest('label').textContent.trim()) || null;
          return { id: e.id || null, type: e.type, accessible_name: name }; }));
        const resp = await s.page.request.get(BASE + '/' + p); const h = resp.headers();
        results.push({ check: 'form_controls_without_label', page: p, metric: 'controls_without_accessible_name', value: a11y.filter(x => !x.accessible_name).map(x => x.id), threshold: null, tool: 'playwright-dom', detail: a11y });
        results.push({ check: 'html_lang', page: p, metric: 'lang_attribute', value: await s.page.getAttribute('html', 'lang'), threshold: null, tool: 'playwright-dom' });
        for (const hdr of ['strict-transport-security', 'content-security-policy', 'x-frame-options', 'x-content-type-options', 'referrer-policy'])
          results.push({ check: 'security_header', page: p, metric: hdr, value: h[hdr] || null, threshold: null, tool: 'http-response' });
      }
      await s.context.close(); }
    const sorted = [...times].sort((a, b) => a - b);
    results.push({ check: 'page_load', page: p, metric: 'load_event_ms', value: { samples: times, p50: sorted[2], p95: sorted[4] }, threshold: null, tool: 'playwright-navigation-timing' });
  }
  return results;
}

(async () => {
  const browser = await chromium.launch({ channel: process.env.DRIVER_CHANNEL || 'chrome', headless: true });
  for (const c of charters) {
    let s;
    try { s = await c.fn(browser); }
    catch (e) { errors.push({ charter: c.name, error: String(e).slice(0, 300) }); console.error('FAIL', c.name, String(e).slice(0, 200)); }
    finally { try { if (s) await s.context.close(); } catch {} }
  }
  const nfrResults = await nfr(browser);
  await browser.close();

  fs.writeFileSync(path.join(OUT, 'evidence/index.json'), JSON.stringify(evidence, null, 2));
  for (const [id, actions] of Object.entries(segments)) {
    const roles = [...new Set(actions.map(a => a.role))];
    fs.writeFileSync(path.join(OUT, 'segments', id + '.json'), JSON.stringify({ segment_id: id, run_id: RUN_ID, roles, screens: [...new Set(actions.map(a => a.url.split('#')[0]))], actions }, null, 2));
  }
  fs.writeFileSync(path.join(OUT, 'nfr/results.json'), JSON.stringify(nfrResults, null, 2));
  // An existing run_config.json is owned by the Orchestrator: only refresh explorer_errors in it.
  const cfgFile = path.join(OUT, 'run_config.json');
  if (fs.existsSync(cfgFile)) {
    const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8')); cfg.explorer_errors = errors;
    fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2));
  } else fs.writeFileSync(cfgFile, JSON.stringify({
    run_id: RUN_ID, base_url: BASE + '/', environment: 'test',
    environment_note: 'Public static clickable prototype; all data is kept in browser localStorage, no backend. Treated as a test environment.',
    roles: { Anonymous: {}, Applicant: { sign_in: 'mobile + demo OTP shown on page' }, 'Credit Officer': { user_id: 'm.iyer' }, 'Senior Credit Officer': { user_id: 'r.kulkarni' } },
    roles_explored: ['Anonymous', 'Applicant', 'Credit Officer', 'Senior Credit Officer'],
    reset_command: 'Fresh browser context per charter (empty localStorage reseeds demo data)', allow_api_replay: false,
    destructive_action_blocklist: { url_patterns: [], actions: [] },
    budgets: { max_actions: 2000, max_minutes: 30 }, retrieval: { top_k: 8, widen_top_k: 15, threshold: 0.35 },
    replay: { runs: 3, sample_rate: 0.3, priority_confidence: 0.8 },
    explorer_errors: errors
  }, null, 2));
  console.log(`charters=${charters.length} evidence=${evidence.length} segments=${Object.keys(segments).length} nfr=${nfrResults.length} errors=${errors.length}`);
})();
