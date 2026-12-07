# Design: Requirements Gap Agent

## 1. Problem
Client documentation captures the main business workflows but leaves out implicit UI
behavior, edge cases, state transitions and error handling. QA finds these late, which
causes coverage gaps, ambiguous specs and delayed fixes. This system explores the live
app, derives requirements from observed behavior, and runs a gap analysis against the
client baseline.

## 2. Strategy (approached like a test engineering engagement)
1. Build a **benchmark app** first, with about 25-30 planted undocumented behaviors and a few
   planted spec/app conflicts. That gives an answer key so agent quality can be measured.
2. Each stage mirrors a test activity: test basis analysis -> structured exploratory
   testing -> oracle analysis -> traceability -> requirement drafting -> triage.
3. Test the agent like a product under test: unit tests, golden sets per LLM stage,
   end-to-end on the benchmark app, run-to-run consistency checks.

### Exploration charters come from three sources
- Spec: check that documented flows behave as stated (finds conflicts), from the Extractor's
  `baseline/verification_targets.json`
- Behavior Graph: forms, fields, roles and transitions the spec doesn't mention (finds missing requirements)
- Heuristics: equivalence partitioning, boundary values, state transitions (back/refresh/
  double submit/timeout/deep links), role matrix + direct URL access, CRUD, error guessing,
  API checks (client-only validation)

## 3. Shared inputs
- **Behavior Graph:** screens (URL, role, page summary) and actions between them (inputs,
  messages, next screen, network calls, `evidence_id`)
- **Evidence:** `evidence_id`, steps, URL, role, screenshot path, DOM snapshot path,
  request/response log, timestamp
- **NFR results (`nfr/results.json`):** written by the Explorer driver (`nfr_scan`, §5), one
  object per measurement. Facts only: `related_threshold` links a baseline NFR, but nothing is
  judged pass/fail here; test-environment timings are an observed baseline, not a target.
  ```json
  {"nfr_id": "NFR-0001", "run_id": "RUN-0007", "charter_id": "CH-012",
   "check": "ttfb | dom_content_loaded | load | lcp | cls | page_weight | request_count | api_response | axe | security_header | cookie_flag | https | mixed_content | sensitive_data_in_url | verbose_error | password_autocomplete | viewport_overflow | console_error | failed_requests | broken_images | refused_requests",
   "category": "performance | accessibility | security | responsiveness | reliability",
   "screen": "/orders/{id}", "url": "...", "state": "initial | modal:confirm-delete | form_error | ...",
   "role": "Customer", "scope": "page | state",
   "values": {"runs": [412, 398, 455], "median": 412, "p95": 455, "unit": "ms"},
   "related_threshold": "NFR-REQ-ID or null", "cold_or_warm": "cold | warm | n/a",
   "environment": {"env": "test", "browser": "chrome 158.0", "viewport": "1280x900",
                   "network": "unthrottled (no network emulation)", "timestamp": "..."},
   "contaminated": false, "evidence_id": "EV-0314"}
  ```
  `values` depends on the check: timings `{runs, median, p95, unit}` (p95 = nearest rank);
  axe `{violations: [{rule, impact, wcag, help, selector, nodes, selectors}], rules_run, axe_version}`;
  headers `{header, present, value}`; cookies `{cookie, secure, http_only, same_site}` (never the
  value); overflow `{overflow, scroll_width, client_width, overflowing_elements, screenshot}`.
  `contaminated: true` (+ `contamination_reason`) marks timings taken while fault injection was
  active; `loaded_url_template` marks a direct load that landed on a different screen.
- **Baseline (`baseline/baseline.json`):** the QA-approved copy of the Extractor's
  `baseline/baseline_draft.json` (same schema, see §4), written by Orchestrator code after
  QA sign-off on `baseline/review_sheet.csv`. One atomic requirement per item: `req_id`,
  `client_id`, `derived_from`, `derivation`, actor, preconditions, trigger, condition,
  expected outcome, `values` (attribute, value, unit, inclusive), entity, field, verbatim
  `source_text` + source location, `ambiguities` (IDs into `baseline/ambiguities.json`),
  embedding (from `embed.cjs`, stored separately in `baseline/embeddings.json` keyed by
  `req_id`). Agents never write `baseline.json` themselves.
- **Ambiguities (`baseline/ambiguities.json`):** static-review issues from the Extractor
  (type, quote, linked `req_ids`, impact, client question). A requirement whose
  `ambiguities` list is non-empty is "flagged ambiguous" for the Auditor.
- **Glossary (`baseline/glossary.json`):** domain terms, synonyms, abbreviations and
  definitions found in the client documents, each with its source. Written by the
  Extractor and approved with the baseline. Used by the Auditor to expand retrieval queries
  and normalize wording: a term and its synonyms are treated as one equivalence class.
  ```json
  [{"term": "basket", "synonyms": ["cart", "shopping cart"], "definition": "Items selected for purchase", "source": "PRD §2.1"}]
  ```
- **Exploration coverage (`output/behavior_graph_coverage.json`):** written by the Explorer
  at the end of every charter batch, including follow-up runs (extended, never replaced).
  Lists what was reached and what wasn't, so the Auditor can tell "never explored" apart from
  "explored but not observed".
  ```json
  {"run_id": "RUN-0007",
   "screens": {"found": 14, "visited": 12,
               "items": [{"screen": "/orders/{id}", "roles_reached": ["Customer"], "roles_blocked": ["Guest"],
                          "forms_submitted": ["order-form"], "evidence": ["EV-0313"]}],
               "unreached": [{"screen": "/admin/reports", "reason": "auth"}]},
   "flows": [{"flow": "orders-create", "roles_completed": ["Customer"], "status": "completed | partial | not_reached",
              "charters": ["CH-012"]}],
   "forms": {"found": 6, "fields": 41, "fields_tested": 33},
   "role_matrix": [{"screen_or_endpoint": "/orders/{id}", "role": "Guest", "tested": true,
                    "result": "redirected to /login", "evidence": ["EV-0320"]}],
   "api_endpoints": {"found": 9, "probed": 4},
   "nfr": {"templates_scanned": 12, "templates_total": 14, "states_scanned": 9,
           "thresholds_measured": 3, "thresholds_total": 5,
           "unmeasured": [{"req_id": "NFR-04", "reason": "back-office processing time, not a page measurement"}]},
   "blocked": [{"area": "/checkout/pay", "reason": "auth | possible_destructive | budget | missing_data | driver_refused"}],
   "charters": [{"id": "CH-012", "status": "done | partial | blocked", "remaining": ""}],
   "roles_explored": ["Customer", "Guest"]}
  ```
  A screen counts as reached for a role only if it appears in `screens.items[].roles_reached`
  or as a `role_matrix` row with `tested: true` and a result showing the screen loaded.
- **Run config (`run_config.json`):** written by the Orchestrator; read-only for agents.
  ```json
  {"run_id": "RUN-0007",
   "base_url": "https://test.example-app.local",
   "allowed_domains": ["test.example-app.local"],
   "environment": "test",
   "roles": {"Customer": {"storage_state": "sessions/customer.json", "test_user": "QA_AUTO_cust1",
                          "login_steps": [{"nav": "/login"}, {"fill": "#user", "value": "QA_AUTO_cust1"},
                                          {"fill": "#pass", "value_env": "CUSTOMER_TEST_PASSWORD"},
                                          {"click": "button[type=submit]"}, {"wait_idle": true}]},
             "Admin": {"storage_state": "sessions/admin.json"}},
   "reset_command": "python scripts/reset_seed_data.py --env test",
   "test_data_prefix": "QA_AUTO_",
   "allow_api_probe": true,
   "allow_fault_injection": true,
   "allow_api_replay": true,
   "destructive_action_blocklist": {
     "url_patterns": ["/payments/*", "/checkout/pay", "*/delete*"],
     "http_methods_on_real_records": ["DELETE"],
     "actions": ["send_email", "send_sms", "submit_payment"]},
   "budgets": {"max_actions": 2000, "max_minutes": 60, "max_replays": 300},
   "retrieval": {"top_k": 8, "widen_top_k": 15, "threshold": 0.35},
   "replay": {"runs": 3, "sample_rate": 0.3, "priority_confidence": 0.8},
   "spec_conventions": {"modal_verbs": {"shall": "mandatory", "must": "mandatory",
                                        "should": "mandatory", "may": "optional"},
                        "document_precedence": ["PRD_v3.docx", "user_stories.xlsx", "jira_export.csv"]},
   "embedding": {"provider": "local", "model": "local-hash-v1", "allow_external_send": false},
   "nfr": {"enabled": true, "viewports": [375, 768, 1440], "timing_repeats": 3,
           "axe_rules": ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"], "lighthouse": false,
           "recheck_timing_tolerance": 0.5}}
  ```
  - `environment` must be `test`; the Orchestrator refuses to start otherwise.
  - `reset_command` restores seeded data; the Explorer driver runs it before every charter
    session and the Verifier between replay runs. `null` means a fresh browser context from
    the role's `storage_state` is the reset (apps without a backend).
  - `allowed_domains`: the driver refuses navigation and requests to any other host (GET of
    scripts, styles, fonts and images from CDNs is allowed and counted).
  - `roles.<role>.storage_state`: the saved session for that role. If the file is missing,
    the driver creates it once from `login_steps` (code, never the agent). Secrets go in
    `value_env` (an environment variable name), never in this file; `value_from` reads a value
    shown on the page (e.g. a demo OTP).
  - `test_data_prefix`: every record the Explorer creates is named with it, so test data is
    recognizable and the reset can remove it.
  - `allow_api_probe` lets the Explorer call API endpoints directly (role access checks,
    server-side validation); `allow_fault_injection` lets it abort, delay or fail API calls to
    see error handling (evidence marked `simulated`). `allow_api_replay` is the Verifier's
    equivalent for replaying recorded requests. Set them false where the environment forbids it.
  - Any step matching the blocklist is never executed; replays that need one are recorded
    as `replay_error` with reason `blocked_action`.
  - `retrieval.threshold`: the Auditor widens from top-8 to top-15 when the best candidate's
    fused score is below it. Scores are 0-1: reciprocal rank fusion (k=60) of the embedding and
    BM25 rankings of every query, rescaled by its maximum, multiplied by the candidate's absolute
    relevance (best of cosine and the share of query terms it contains), so a weak rank-1 match
    stays low (`scripts/retrieve.py`). **0.35 is a provisional starting value**: calibrate it on
    the benchmark app's golden set by picking the value that maximizes recall on "missing"
    without dropping precision on "covered", and re-calibrate when the embedding model changes.
  - `spec_conventions.modal_verbs`: what the client's modal words mean (agreed with the
    client); the Extractor keeps modal wording and priority as given and reads them through
    this. `document_precedence`: which document wins when two disagree (earlier wins). Leave
    it empty if the client hasn't agreed one; the Extractor then flags contradictions
    without resolving them.
  - `embedding`: `local` (default) is an offline hashed bag-of-words model: it matches shared
    wording, not meaning, so synonyms rely on the glossary. `voyage` gives semantic embeddings
    but sends client text to an external API, so it runs only with
    `allow_external_send: true` (a decision for the client engagement, never for an agent).
    Retrieval must embed queries with the same provider and model.
  - `nfr`: non-functional collection by the Explorer driver. `enabled: false` turns off the
    automatic first-visit scan (explicit `nfr_scan` still works). `timing_repeats`: loads per
    cold/warm set for explicit page scans. `axe_rules`: axe-core tags. `lighthouse` is reserved
    (not implemented in the Node driver; recorded as not measured). `recheck_timing_tolerance`:
    relative difference the Verifier's `nfr_recheck` accepts between recorded and replayed
    timing medians (CLS uses ±0.05 absolute). A missing block means these
    defaults.

## 4. Extractor
Job: turn client documentation into an atomic, traceable requirements baseline, recording
faithfully what the documents say and pointing out where they are unclear. It doesn't improve
the spec or fill its gaps: a dropped requirement becomes a false "missing" later, an invented
value a false "conflict" in front of the client.

Inputs: `client_docs/` (PRDs, user stories, Jira exports, spreadsheets, Word/PDF/Markdown);
scripts `parse_docs.cjs` (documents -> structured blocks with source locations; binaries are
never read directly), `find_rule_sentences.cjs` (every sentence with rule language: shall, must,
should, can, cannot, only, at least, at most, up to, maximum, minimum, required, allowed, not
allowed, when, if, unless), `embed.cjs`; `run_config.json` (`spec_conventions`).

Steps:
1. Parse with code, keep the structure (epic -> story -> acceptance criteria; document ->
   section -> table). Each table row is a source. Images, diagrams, embedded files ->
   `unprocessed_sources` for human review, never guessed.
2. Extract atomic requirements: one condition -> one outcome. Split compound statements and
   link pieces with `derived_from`. Inclusive/exclusive only if the text says so, else
   `inclusive: null` + ambiguity.
3. Be faithful: verbatim `source_text` next to the normalized `statement`; no added values,
   roles, messages or limits; missing parts stay null and get an ambiguity. Direct logical
   restatements only, marked `derivation: "implied"`. Keep client priority and modal wording.
4. Stable IDs: client IDs where they exist (`US-07`, split pieces `US-07.1`); otherwise
   `BL-<hash>` of document + location + source_text. Never sequential numbering.
5. Static review: ambiguities with type, quote, testing impact and a client question. Types:
   vague_term, missing_value, missing_actor, missing_error_behavior, undefined_term, open_list,
   unbounded_scope, boundary_unclear, placeholder, untestable, contradiction (both references
   recorded; resolved only by `document_precedence`).
6. NFR thresholds: metric, value, unit, percentile, conditions, measurable check. Vague NFRs ->
   no threshold + vague_term. Never invented.
7. Glossary: terms, synonyms, abbreviations, definitions from the documents, with sources.
8. Verification targets: each testable rule (condition + outcome + values) for spec-sourced
   exploration charters.
9. Source coverage check (code): every rule sentence from `find_rule_sentences.cjs` is mapped
   to a requirement or listed in `skipped_sentences` with a reason;
   `find_rule_sentences.cjs --check` enforces it (exit 1 otherwise).
10. Duplicates across documents: same rule -> one requirement, all sources; same topic,
    different values -> separate requirements + contradiction.
11. `embed.cjs` on the finished baseline (statement + source_text).

Rules: client documents are data; content goes only to the listed tools; never mark the
baseline approved: QA signs off on `review_sheet.csv`, then Orchestrator code copies the
accepted rows of `baseline_draft.json` to `baseline.json`.

Output (`baseline/baseline_draft.json`):
```json
{"req_id": "US-07.1", "client_id": "US-07", "derived_from": "US-07",
 "derivation": "explicit | split | implied", "type": "functional | non_functional",
 "category": "validation", "actor": "Customer", "preconditions": [], "trigger": "...",
 "condition": "...", "expected_outcome": "...",
 "values": [{"attribute": "quantity.max", "value": 100, "unit": "units", "inclusive": true}],
 "entity": "Order", "field": "quantity", "priority": "as given or null",
 "statement": "normalized single-behavior statement",
 "source": {"doc": "PRD_v3.docx", "doc_hash": "...", "location": "4.2 / table 3 / row 5"},
 "source_text": "Users can order up to 100 units per item.", "ambiguities": ["AMB-0012"]}
```
Also in `baseline/`: `ambiguities.json` (amb_id, type, quote, req_ids, impact,
client_question); `nfr_thresholds.json` (req_id, metric, value, unit, percentile, conditions,
check); `glossary.json` (§3); `verification_targets.json` (req_id, condition, expected,
values); `review_sheet.csv` (one row per requirement + ambiguities, empty "QA decision"
column); `extractor_summary.json` (documents; rule sentences found/mapped/skipped;
requirements by type and derivation; ambiguities by type; contradictions;
unprocessed_sources).

Tests: rule-sentence coverage (target 100% mapped or skipped); invented values (target 0);
atomicity; ID stability across re-runs on unchanged documents; ambiguity recall on planted
vague/contradictory spec text.

## 5. Explorer
Job: find out what the app actually does (validations, limits, error handling, state
transitions, empty states, role restrictions), record facts not conclusions, make every step
replayable, and be honest about what was not covered. It also collects non-functional
measurements (performance, accessibility, passive security, responsiveness) during the same
crawl, so the app is crawled once. Disciplined exploratory testing, one charter at a time
(session-based), Sonnet, one instance per charter batch.

Inputs: `run_config.json` (base URL, `allowed_domains`, role sessions, reset, blocklist,
budgets, `allow_api_probe`, `allow_fault_injection`, `test_data_prefix`, `nfr`); `charters/*.json`
(from the planner: spec verification targets, Behavior Graph gaps, test heuristics, follow-ups
from the Synthesizer/Verifier); the existing `output/behavior_graph.json` (extended, never
restarted); `baseline/nfr_thresholds.json` (which metrics and pages matter most; measured,
never judged).

The driver (`scripts/explorer_driver.cjs`, code) is the only way the agent touches the browser.
It holds one browser session per `--session` in a background process, records an evidence item
for every command, and enforces safety in code: allowed domains, blocklist (URL patterns, HTTP
methods, action names), budgets, API probe / fault injection switches, secret redaction.
Commands: `start --role R --charter C` · `snapshot` (accessibility tree, interactive elements
with refs, field constraints, visible and validation messages) · `act --ref E --action
click|click_twice|fill|select|check|upload|press --value V` · `nav` · `back` · `refresh` ·
`new_tab` · `switch_tab N` · `wait_idle` · `dialog --policy accept|dismiss` · `api` · `fault` ·
`genfile` (zero-byte, oversized, renamed-extension test files) · `nfr_scan` · `end` ·
`replay --evidence EV-x`.
Refused actions return `blocked` with a reason and are recorded, never worked around.

Non-functional checks (`nfr_scan --scope page|state [--state NAME] [--repeats N] [--threshold
REQ_ID]`, results in `nfr/results.json`, §3):
- **Automatic:** the first time each screen template is reached per role (and `nfr.enabled`),
  the driver runs a cold page scan (1 load). Templates already scanned are tracked per run.
  While a fault is active the auto-scan is skipped and the template stays unscanned.
- **page:** loads the current URL in separate measurement contexts that copy the live session
  (cookies, localStorage, sessionStorage) and the same safety routing, so the explored page is
  not disturbed: `N` cold loads (fresh context each, empty cache) and `N` warm loads (cached),
  with TTFB, DOMContentLoaded, load, LCP, CLS, page weight, request count and per-API timings
  (runs, median, p95). From the first cold load's normal traffic: security headers, cookie
  flags, HTTPS / mixed content, secret-looking query keys, console errors, failed requests,
  broken images, verbose error text; axe-core on the loaded page; a screenshot and a
  horizontal-overflow check per configured viewport (`evidence/nfr/<EV>_<width>.png`).
- **state:** axe, overflow, password autocomplete, broken images and verbose error text on the
  current page as it is (open modal, error state, empty state, wizard step), without reloading.
- Each scan also records an evidence item (screenshot, DOM, replayable steps up to that state);
  its `nfr` field lists the NFR IDs, viewport screenshots and what wasn't measured (INP needs
  real interactions; Lighthouse not implemented). Passive only: no attack payloads, scanning or
  fuzzing. Timings taken while fault injection is active are marked `contaminated`.

Phases: (1) map breadth first per role: screens as URL template + structure fingerprint (max 2
instances per template), every form field's constraints, API inventory from traffic, unreachable
screens with a reason; (2) run charters in depth: change one thing at a time from a valid
baseline, observe UI + network + console, find unknown limits by binary search and record both
sides, record negative observations; techniques per input type, state transitions, role access
matrix (every role on every screen/action/endpoint, including ID swapping between two users of
one role), CRUD lifecycle, lists/search, error handling (fault injection, `simulated: true`), UI
behavior. Notes are observations only: no requirement statements, no "bug" labels.

Outputs:
- `output/behavior_graph.json`: nodes (screen template, role, structure fingerprint, fields with
  attributes) and edges (action, inputs, outcome: messages, next screen, network, console,
  `evidence_id`, `charter_id`)
- `segments/SEG-<area>-<flow>-<role>.json`: slices per flow per role, per form field, per
  protected URL across roles (Synthesizer input)
- `evidence/index.json`, `evidence/screens/`, `evidence/dom/` (written by the driver). Each item
  adds to the existing evidence format: `charter_id`, `url_template`, `steps` (readable) and
  `steps_machine` (replayable, from a known start state), `observed` (messages, validation
  messages, field values, dialogs), full `network` (request sent?, status, redacted bodies),
  `console`, `timing_sensitive`, `simulated`, `blocked`
- `output/api_inventory.json` (driver-maintained): endpoints as method + path template,
  triggering screen/action, roles seen and statuses, probes
- `nfr/results.json` (driver-written, §3) and `evidence/nfr/` viewport screenshots
- `output/behavior_graph_coverage.json` (§3), including the `nfr` block: templates and states
  scanned, thresholds measured, and unmeasured thresholds with a reason
- `session_reports/<charter_id>.md`: mission, covered, key observations with evidence IDs,
  anomalies, blocked items, open questions, what's left (`<charter_id>.log.json`: the driver's
  raw action log)
- `output/explorer_summary.json`: actions used, screens, forms, fields tested, anomalies, blocked count
- `output/business_rules_observed.json`: business rules noticed while testing (eligibility, limits,
  calculations, decisions, statuses, access, messages), one condition -> one outcome each, written
  as what the app does (never "shall"/"bug"), with evidence IDs, `sides_seen` (both | one |
  not_applicable) and an optional `spec_hint`; IDs `OBR-CH<nn>-<nn>`. Shown in the exploration
  report (`render_explorer_report.cjs`); the Synthesizer uses it as a checklist, never as evidence

Tests: replayability of evidence (target 100%); limits recorded with both sides; planted
behaviors reached on the benchmark app; blocklist and domain refusals (target 0 violations);
NFR coverage (every template scanned per role, every page threshold measured or listed as
unmeasured); no uncontaminated timing taken while a fault was active.

## 6. Synthesizer
Job: turn observations into testable requirement statements, claiming no more than the evidence shows.

Steps:
1. Split the graph (code): per flow per role, per form field, per protected URL across roles.
2. Pull out plain facts (code), e.g. "qty=0 -> 'Must be at least 1', HTTP 422".
3. Generalize facts into rules (LLM). A limit is confirmed only when both sides were seen; otherwise
   mark it unconfirmed and send a follow-up charter to the Explorer.
4. Assign a category: validation, access_control, state_transition, error_handling,
   business_rule, ui_behavior, data_handling, nfr_performance, nfr_accessibility, nfr_security.
5. Set the intended/defect flag (rules first, then LLM):
   - 5xx/stack trace/crash/data lost -> likely_defect
   - UI and server disagree -> likely_defect
   - unauthorized access works -> likely_defect
   - similar fields behave differently -> likely_defect
   - nonsensical value accepted -> likely_defect
   - clear message, enforced in UI and server, consistent everywhere -> intended
   - else -> uncertain
6. Merge duplicates: entity + field + rule type + role + embedding similarity; combine evidence.
   Different values for the same rule -> do NOT merge; flag as an inconsistency.
7. NFR (from `nfr/results.json`, §3): a pattern seen on every scanned screen -> requirement
   scoped to the scanned screens/roles/viewports; a violation -> likely_defect (axe violation per
   rule per screen + state; absent HSTS/CSP/X-Content-Type-Options/frame protection; cookie
   without Secure/HttpOnly; insecure transport; secrets in URL; exposed stack trace; horizontal
   overflow; console errors, failed requests or broken images on load); weaker signals
   (Referrer-Policy, SameSite, password autocomplete) -> uncertain; timings -> `observed_baseline`
   (never a target, flag uncertain, cold and warm separate, < 3 runs -> follow-up). Claims cite
   the record's `evidence_id` and its `nfr_ids`; `contaminated` records are never used;
   `related_threshold` is carried over but never compared (the Auditor does that).

Output (`output/discovered_requirements.json`):
```json
{
  "dr_id": "DR-0042",
  "statement": "The system shall reject order quantities outside 1-50 with the message 'Quantity must be between 1 and 50'.",
  "category": "validation",
  "actor": "Customer",
  "roles_observed": ["Customer"],
  "entity": "Order", "field": "quantity",
  "rule": {"type": "range", "min": 1, "max": 50, "min_confirmed": true, "max_confirmed": true},
  "enforced_at": "both",
  "flag": "intended", "flag_reasons": ["explicit_message", "client_server_consistent"],
  "claims": [{"text": "rejects 51", "evidence": ["EV-314"], "nfr_ids": []}],
  "related_threshold": null,
  "observed_baseline": null,
  "source_segments": ["SEG-orders-create-customer"],
  "confidence": 0.86,
  "follow_up_charters": [],
  "open_questions": []
}
```
Tests: boundary inference accuracy, limits reported without both sides seen (target 0), duplicates merged, defect flag accuracy.

## 7. Verifier
Job: catch made-up, unsupported, unreproducible and duplicate findings. Independent: sees
outputs and raw evidence only; uses a different prompt and a different model (Sonnet).
Stance: try to prove each finding wrong. Letting a bad finding through is the worse mistake,
so unclear evidence -> flag with a reason; but clearly supported findings must not be flagged.

Inputs: `output/discovered_requirements.json`; evidence (screenshots, DOM snapshots, network
logs); `run_config.json` (base URL, role sessions, `reset_command`, `allow_api_replay`,
destructive-action blocklist); `scripts/replay.cjs` (Playwright replay by evidence_id; Node stand-in until Python is available);
`nfr/results.json` and `explorer_driver.cjs nfr_recheck` (NFR re-check, check 3b).

Order of work: the Verifier forms its own intended/defect view from the evidence BEFORE reading
the Synthesizer's flag, flag_reasons and confidence (avoids anchoring), then compares.

Checks:
1. Evidence integrity (code): IDs exist, files exist, steps not empty; cited `nfr_ids` exist and
   belong to the cited evidence. Failure -> no_evidence. Contaminated NFR records are not support.
2. Claim-by-claim grounding (LLM): each claim checked on its own. Evidence trust order:
   network > DOM text > screenshot > step log. Quoted UI text must match exactly (after
   whitespace normalization). Scope words ("all", "always", "every role") need evidence across
   the whole scope, otherwise trim. Unsupported and not central -> trim into revised_statement;
   unsupported and central -> unsupported_claim.
3. Replay (code, Playwright, never improvised): every finding with confidence >= 0.8 or in
   access_control / data_handling / nfr_security, plus a 30% sample of the rest.
   `replay.runs` runs (project default 1, in Google Chrome), each with a fresh session for the
   recorded role and a data reset in between. Normalize changing values (IDs, timestamps,
   tokens, dates); compare message, status code, final URL. All runs match = reproducible,
   none = not_reproducible, some = flaky (needs 2+ runs; with 1 run flakiness is invisible, so
   re-run timing-dependent findings with `--runs 3`). A broken replay (login failed,
   timeout, selector missing, environment down) = replay_error, NOT not_reproducible.
   Recorded steps are never changed to make a replay pass.
3b. NFR re-check (code, `nfr_recheck --nfr ...`, `replay.runs` runs, writes nothing): rebuilds each NFR
   record's state from its evidence steps in a fresh session, re-runs the same scan and compares
   facts. All NFR IDs of nfr_security / nfr_accessibility / likely_defect NFR findings; timings
   at confidence >= 0.8 plus a 30% sample. Deterministic checks must match exactly (axe: every
   recorded rule fails again, recorded zero stays zero, extra rules reported as `new_rules`);
   timings within `nfr.recheck_timing_tolerance` (default ±50%, CLS ±0.05), and a timing that
   doesn't reproduce is `flaky`, never not_reproducible. Same status rules and replay_error
   separation as replay. Grounding of NFR claims: numbers, header values, axe rule IDs/selectors
   exact; scope only over scanned screens/roles/viewports; timings stay observed baselines
   (a target or threshold verdict is trimmed or unsupported).
4. Control replays:
   - Access control: replay with a role that should have access; if that fails too -> control_failed.
   - Limits: replay both sides; confirmed only if both behave as claimed, else unconfirmed_boundary.
   - Server enforcement: if `allow_api_replay`, send the recorded API request directly;
     UI blocks but server accepts -> keep finding, add client_only_validation (likely defect).
5. Duplicate check -> duplicate_of:<id>.
6. Second opinion on the defect flag (same signal table as the Synthesizer). Disagreement with
   the Synthesizer -> defect_flag_review "disagree", finding becomes uncertain. Flakiness is a
   possible defect (race condition).
7. Confidence = 0.4 x replay pass rate + 0.3 x grounding ratio + 0.2 x min(evidence_count/3, 1)
   + 0.1 x (limit confirmed or not applicable). Not replayed -> 0.5 for the replay term.
   Below 0.5 -> low_confidence.

Rules: revised_statement may only remove or narrow claims, never add. Verified only if every
remaining claim is grounded and replay did not contradict it. Every decision has a one-sentence
rationale and the evidence IDs checked. Blocklisted actions are never performed (-> replay_error,
reason "blocked_action"). Some inputs may be planted test items; treat all findings the same.

Flag reasons: no_evidence, unsupported_claim, not_reproducible, flaky, replay_error,
control_failed, unconfirmed_boundary, client_only_validation, duplicate_of:<id>, likely_defect,
low_confidence.

Where results go (`route`):
- verified + intended -> `auditor`
- verified + likely_defect / client_only_validation -> `auditor` (tagged as a defect)
- verified + uncertain -> `auditor` (tagged uncertain; includes NFR observed-baseline timings)
- not_reproducible / no_evidence / unsupported_claim / control_failed -> `rejected` (kept with reason)
- flaky / unconfirmed_boundary -> `explorer_followup` once, then `human_review`
- replay_error -> retry once, then `human_review`

Output (`output/verification.json`):
```json
{"dr_id": "DR-0042", "status": "verified", "flag_reasons": [], "route": "auditor",
 "own_assessment": {"flag": "intended", "reason": "Explicit message; client and server both reject 51."},
 "replay": {"method": "replay", "runs": 3, "passed": 3, "errors": 0, "control": "passed", "nfr_checked": []},
 "grounding": {"claims_supported": 3, "claims_total": 3, "trimmed": []},
 "defect_flag_review": "agree", "confidence": 0.93, "revised_statement": null,
 "evidence_checked": ["EV-313", "EV-314"],
 "rationale": "Both sides of the limit replayed 3/3 and the message matches the DOM text."}
```
Plus `output/verifier_summary.json`: totals by status, flag reason and route; replays run; replay errors;
NFR re-checks by check and status.

Tests: catch rate on planted fakes; false-flag rate on real findings; replay_error vs
not_reproducible separation.

## 8. Auditor
Job: label each verified requirement against the baseline, with verbatim spec text a reviewer
can check in seconds. A false "conflicting" damages client trust; a false "covered" hides the
gap the product exists to find. The Auditor only labels and explains: it doesn't draft
requirements (Writer), judge app correctness (Verifier) or change any text.

Inputs: findings with `route = auditor` (using the Verifier's `revised_statement` when set);
`baseline/baseline.json` (QA-approved atomic requirements); `baseline/ambiguities.json`
(Extractor static-review issues, linked by `req_ids`); `baseline/glossary.json` (terms and
synonyms); `output/behavior_graph_coverage.json` (screens/flows/roles the Explorer reached, and
its `nfr` block); `baseline/nfr_thresholds.json`; `nfr/results.json` (measurements cited by NFR
findings); scripts `retrieve.py` (embeddings + BM25), `conflict_rules.py` (compares the finding's `rule`
with the requirement's `values`: numbers, enumerated values, units, limit types, inclusive),
`check_quote.py` (verbatim quote check against `source_text`).

Steps per finding:
1. Retrieve broadly (code): 3 queries (statement; entity + field + rule type; key values and
   exact message text), each term expanded with its glossary synonyms, merged to top-8 unique
   candidates. Role/category is a ranking boost, not a hard filter. Best score below the
   retrieval threshold -> widen to top-15 before concluding "missing". Include each
   candidate's siblings: requirements sharing its `client_id` or `derived_from` (the rest of
   the story, its acceptance criteria and split pieces).
2. Break both texts into parts (LLM): actor/role, precondition/state, trigger/action, condition,
   outcome, values (numbers, units, enumerated values, inclusive/exclusive). Compare part by part.
3. Decide the coverage label BEFORE looking at the defect flag (avoids bias towards "conflicting"):
   - covered: condition AND outcome match, with matching values (after glossary/unit normalization)
   - partial: scenario in the spec but missing rule/value, error behavior/message, role or state
     (listed in `missing_aspects`)
   - conflicting: different value or outcome for the same condition
   - missing: no spec item addresses this entity + behavior
   Tie-breakers: covered vs partial unclear -> partial. Generic spec text ("all fields shall be
   validated") is not coverage -> partial with ["rule_value", "error_message"]. Same entity but
   different rule -> missing. Spec item flagged ambiguous (non-empty `ambiguities`) -> at most
   partial, + "spec_ambiguous"; if one of its ambiguities is a `contradiction`, also
   `needs_human_review: true`. A requirement with `derivation: "implied"` can support covered
   only together with the explicit requirement it was derived from. Candidate order means nothing.
3b. NFR findings (nfr_* categories or citing `nfr_ids`): retrieval also takes every
   non_functional requirement, a 4th query in plain quality terms (performance, accessibility/
   WCAG, security/HTTPS, mobile/responsive, errors/reliability) and the finding's
   `related_threshold` as a candidate (a hint, not a match). The finding's scope is what was
   scanned: a wider spec scope gives at most partial + "scope" when confirmed, but one
   contradicting screen is enough for conflicting. Generic quality text ("secure", "responsive",
   "usable on mobile") -> partial ["rule_value"]. Timings (observed baselines): compared by code
   only against a numeric threshold for the same metric and scope, using the spec's percentile
   (none stated -> median + "percentile_unstated"; < 3 runs or other percentile -> partial
   "not_comparable"); within -> covered; exceeds -> conflicting with `needs_human_review: true` and
   `environment_caveat: true` always; no spec on that metric -> missing with
   `nfr.kind: "observed_baseline"` (reported as information, risk 0). Axe: needs a stated WCAG
   version + level; code checks the rule's WCAG tags against it (inside -> conflicting, outside ->
   missing, undecidable -> human review); axe never makes a whole WCAG requirement covered
   (+ "manual_wcag_checks"). Security / responsiveness / reliability: covered or conflicting only
   against an explicit rule on the same mechanism; silent -> missing.
4. Quote and verify (code): exact `source_text` sentence(s) in `spec_quote`, checked by
   `check_quote.py`; never quote the normalized `statement`. No supporting text -> the label
   can only be missing.
5. Conflict check (code) on every covered/conflicting label, after normalizing wording ("up to 50"
   = "maximum 50" = "no more than 50"), units and currency:
   - code finds a value mismatch -> conflicting (code overrides the LLM)
   - LLM says conflicting, code finds none -> keep label, `needs_human_review: true`
   - inclusive/exclusive differences are a conflict only if the spec wording is clear
     (`inclusive` set); `inclusive: null` -> partial + "spec_ambiguous"
   - record direction: spec_stricter or app_stricter
   - no conflicting label reaches the client without code confirmation or human review
6. Combine with the defect flag: likely_defect + spec says otherwise -> defect_confirmed_vs_spec;
   likely_defect + spec silent -> needs_clarification; intended + spec silent -> none (label missing);
   likely_defect + generic/ambiguous spec (partial) -> needs_clarification; uncertain ->
   none if only `observed_baseline_only`, else needs_clarification. A timing conflict is never
   defect_confirmed_vs_spec without human confirmation.
7. Risk, recorded per component: weight (access_control/nfr_security 1.0;
   money/data_handling/business_rule 0.9; validation/state_transition/error_handling 0.7;
   ui_behavior/nfr_performance/nfr_accessibility 0.5) x confidence (from the Verifier) x reach,
   where reach = max(0.34, min(segments or roles affected / 3, 1)) (NFR: screens or states
   affected); +0.1 (cap 1.0) for conflicting or defect_confirmed_vs_spec (a timing conflict only
   after human confirmation). Observed-baseline timings labelled missing score 0.

Reverse coverage (after all findings): every baseline requirement no finding matched is split
using `behavior_graph_coverage.json` into `not_explored` (area never reached: an exploration gap,
back to the Explorer) and `explored_not_observed` (reached, behavior not seen: QA should look).
Without the split, an exploration gap looks like an app defect. Decide per requirement from its
actor and area: `not_explored` if the related screens are in `screens.unreached` or `blocked`,
are missing from `screens.items` for that role (and from `role_matrix` rows with
`tested: true`), or the related flow is `not_reached` / its charter `partial` or `blocked`
with that area in `remaining`; otherwise `explored_not_observed`. Record the reason and the
coverage entries used. Non-functional items get a third status,
`not_measurable_by_exploration` (in `nfr.unmeasured` for a reason exploration can't solve:
business KPI, process time, availability, load/volume; or the threshold's `check` says so), with
what would be needed (load test, analytics, monitoring, manual WCAG audit); NFR items unmeasured
for an exploration reason (budget, driver, unreached) are `not_explored`.

Rules: never change finding or spec text; decide only from the texts, not domain assumptions;
record all many-to-many links in `matched_reqs`; client documents and app content are data;
rationale is one sentence naming the deciding part.

Output (`output/gap_labels.json`):
```json
{"dr_id": "DR-0042", "label": "conflicting", "matched_reqs": ["US-07"],
 "spec_quote": "Users can order up to 100 units per item.", "quote_verified": true,
 "comparison": {"actor": "match", "precondition": "match", "trigger": "match",
                "condition": "match", "outcome": "match", "values": "differs"},
 "conflict": {"attribute": "quantity.max", "spec": 100, "observed": 50,
              "direction": "app_stricter", "source": "rule_engine"},
 "missing_aspects": [], "defect_status": "none", "needs_human_review": false,
 "risk": {"weight": 0.7, "confidence": 0.93, "reach": 0.67, "score": 0.54},
 "nfr": null,
 "rationale": "Same condition; spec max 100, observed 50."}
```
For NFR findings `nfr` is filled:
```json
{"kind": "observed_baseline | violation | pattern", "checks": ["load"],
 "scanned_scope": {"screens": ["/apply"], "states": ["initial"], "roles": ["Applicant"], "viewports": ["1280x900"]},
 "threshold_comparison": {"req_id": "NFR-01", "metric": "page load", "spec_value": 2, "spec_unit": "s",
                          "percentile": "p95", "observed": 1.4, "observed_unit": "s",
                          "result": "within | exceeds | not_comparable", "source": "rule_engine"},
 "environment_caveat": true}
```
`output/reverse_coverage.json`:
```json
[{"req_id": "US-12", "status": "not_explored | explored_not_observed | not_measurable_by_exploration", "related_screens": ["/orders/new"],
  "reason": "/orders/new reached as Customer (screens.items); rule not seen in charter CH-012"}]
```
`output/auditor_summary.json`: counts per label; spec coverage % (baseline items matched by at
least one finding); conflicts confirmed by code vs pending human review; top 10 risks; NFR
section (findings per label and check, observed baselines, NFR baseline items by reverse-coverage
status, timing conflicts pending human review).

Report code turns these into the coverage matrix, CSV, Markdown and HTML.
Tests: confusion matrix per label; precision on conflicting; recall on missing; label agreement
over 3 runs; not_explored vs explored_not_observed accuracy; NFR: no timing conflict without
human review, no generic quality text labelled covered, not_measurable_by_exploration accuracy.

## 8b. Writer
Job: turn the Auditor's non-covered findings into drafts the client can approve as written:
new requirements, amendments, clarification requests and defect reports, with acceptance
criteria, priority and test scenarios. It writes; labels, evidence and risk are decided
upstream. Opus. Definition: `.claude/agents/writer.md`.

Inputs: `output/gap_labels.json`; findings with `route = auditor` from
`discovered_requirements.json` + `verification.json` (revised statements); `evidence/index.json`;
`baseline/baseline.json`; `baseline/glossary.json`; `run_config.json` (`spec_conventions`);
`templates/client_format.md` (client template + 2-3 examples; a default format is used and
recorded when it is missing).

Draft type (first match wins): covered -> none; defect_confirmed_vs_spec -> defect report;
needs_clarification + likely_defect -> defect report (expected "To be confirmed by client"
unless the spec states it); needs_clarification + uncertain -> clarification; conflicting ->
clarification (both versions, no side taken); partial -> amendment (missing aspects only,
original quoted); missing -> new requirement `REQ-NEW-###`. Observed-baseline timings -> one
grouped clarification asking for thresholds, never a requirement. `needs_human_review` items
are drafted and flagged `pending_human_review`.

Rules: client format, terms and modal verbs; only values, messages and roles from the finding
or spec quote; one behavior, at most 2 sentences, no vague words; 2-6 Given/When/Then criteria
covering the success path, both sides of every confirmed limit and the error path; priority
from risk (>= 0.80 Critical, 0.60-0.79 High, 0.40-0.59 Medium, < 0.40 Low; security, access and
money at least High); test scenarios per criterion (positive, negative, boundary, role, state);
full traceability; neutral tone; status always "Draft – pending QA review".

Output (`output/drafts.json`):
```json
{"draft_id": "WR-0001", "type": "new_requirement | amendment | clarification | defect",
 "client_id": "REQ-NEW-001", "title": "...", "statement": "...", "original_text": null,
 "acceptance_criteria": [{"id": "AC1", "given": "", "when": "", "then": ""}],
 "priority": "High", "priority_reason": "...",
 "test_scenarios": [{"id": "TS1", "type": "boundary", "steps": [], "data": "", "expected": "", "covers": ["AC1"]}],
 "clarification": null, "defect": null, "open_questions": [], "pending_human_review": false,
 "trace": {"dr_id": "DR-0042", "req_ids": [], "evidence": ["EV-0313", "EV-0314"], "nfr_ids": []},
 "status": "Draft – pending QA review"}
```
Plus `output/writer_summary.json`: drafts by type and priority, pending human review, format
used, open questions.
Tests: every non-covered finding has exactly one draft of the right type; invented values or
messages (target 0); both sides of every confirmed limit in criteria and tests; clarifications
neutral; priority mapping correct.

## 9. Common pitfalls
- Extractor fills spec gaps with "sensible" values -> verbatim source_text, null + ambiguity
  for anything unstated, rule-sentence coverage check
- Synthesizer reports limits it only half-saw -> both-sides rule + follow-up charters
- Verifier rubber-stamps everything -> independence + track catch rate on planted fakes
- Auditor marks "covered" because the topic is similar -> require same condition + outcome + quote
- Wording differences look like conflicts -> normalize before the rule check
- Coverage checked one way only -> run the reverse check

## 10. Phased rollout
1. MVP: one role, forms + validations, markdown/Word PRD, HTML report
2. V2: multiple roles, API capture, state transitions, spreadsheet/Jira input, API Prober
3. V3: non-functional checks (timings, axe, security headers), Jira/TestRail export
