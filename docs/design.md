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
- Spec: check that documented flows behave as stated (finds conflicts)
- Behavior Graph: forms, fields, roles and transitions the spec doesn't mention (finds missing requirements)
- Heuristics: equivalence partitioning, boundary values, state transitions (back/refresh/
  double submit/timeout/deep links), role matrix + direct URL access, CRUD, error guessing,
  API checks (client-only validation)

## 3. Shared inputs
- **Behavior Graph:** screens (URL, role, page summary) and actions between them (inputs,
  messages, next screen, network calls, `evidence_id`)
- **Evidence:** `evidence_id`, steps, URL, role, screenshot path, DOM snapshot path,
  request/response log, timestamp
- **NFR results:** check, page, metric, value, threshold, tool
- **Baseline (`baseline/baseline.json`):** `req_id`, actor, preconditions, trigger, expected
  outcome, rules, source reference, parent story, acceptance criteria, ambiguity flags
  (from the Extractor), embedding
- **Glossary (`baseline/glossary.json`):** client term <-> UI term mappings, written by the
  Extractor and approved with the baseline. Used by the Auditor to build retrieval queries
  and normalize wording.
  ```json
  [{"client_term": "basket", "ui_terms": ["cart", "shopping cart"], "source": "PRD §2.1"}]
  ```
- **Exploration coverage (`output/behavior_graph_coverage.json`):** written by the Explorer
  (code, derived from the Behavior Graph) at the end of every run, including follow-up runs.
  Lists what was reached, so the Auditor can tell "never explored" apart from "explored but
  not observed".
  ```json
  {"run_id": "RUN-0007",
   "screens": [{"url": "/orders/new", "roles_reached": ["Customer"], "roles_blocked": ["Guest"],
                "forms_submitted": ["order-form"], "evidence": ["EV-313"]}],
   "flows": [{"flow": "orders-create", "roles_completed": ["Customer"], "status": "completed | partial | not_reached"}],
   "roles_explored": ["Customer", "Guest"],
   "not_reached": [{"url": "/admin/reports", "reason": "no_admin_session | budget_exhausted | blocked_action | error"}]}
  ```
- **Run config (`run_config.json`):** written by the Orchestrator; read-only for agents.
  ```json
  {"run_id": "RUN-0007",
   "base_url": "https://test.example-app.local",
   "environment": "test",
   "roles": {"Customer": {"session_file": "sessions/customer.json"},
             "Admin": {"session_file": "sessions/admin.json"}},
   "reset_command": "python scripts/reset_seed_data.py --env test",
   "allow_api_replay": true,
   "destructive_action_blocklist": {
     "url_patterns": ["/payments/*", "/checkout/pay", "*/delete*"],
     "http_methods_on_real_records": ["DELETE"],
     "actions": ["send_email", "send_sms", "submit_payment"]},
   "budgets": {"max_actions": 2000, "max_minutes": 60, "max_replays": 300},
   "retrieval": {"top_k": 8, "widen_top_k": 15, "threshold": 0.35},
   "replay": {"runs": 3, "sample_rate": 0.3, "priority_confidence": 0.8}}
  ```
  - `environment` must be `test`; the Orchestrator refuses to start otherwise.
  - `reset_command` restores seeded data; the Verifier runs it between replay runs.
  - `allow_api_replay` lets the Verifier send recorded API requests directly (server-side
    enforcement check). Set false where the environment forbids direct API calls.
  - Any step matching the blocklist is never executed; replays that need one are recorded
    as `replay_error` with reason `blocked_action`.
  - `retrieval.threshold`: the Auditor widens from top-8 to top-15 when the best candidate's
    fused score is below it. Scores are normalized 0-1 (reciprocal rank fusion of embedding
    and BM25 rankings, rescaled). **0.35 is a provisional starting value**: calibrate it on
    the benchmark app's golden set by picking the value that maximizes recall on "missing"
    without dropping precision on "covered", and re-calibrate when the embedding model changes.

## 4. Synthesizer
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
7. NFR: a pattern seen everywhere -> requirement; a violation -> defect; timings -> observed baseline (never a target).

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
  "claims": [{"text": "rejects 51", "evidence": ["EV-314"]}],
  "source_segments": ["SEG-orders-create-customer"],
  "confidence": 0.86,
  "follow_up_charters": [],
  "open_questions": []
}
```
Tests: boundary inference accuracy, limits reported without both sides seen (target 0), duplicates merged, defect flag accuracy.

## 5. Verifier
Job: catch made-up, unsupported, unreproducible and duplicate findings. Independent: sees
outputs and raw evidence only; uses a different prompt and a different model (Sonnet).
Stance: try to prove each finding wrong. Letting a bad finding through is the worse mistake,
so unclear evidence -> flag with a reason; but clearly supported findings must not be flagged.

Inputs: `output/discovered_requirements.json`; evidence (screenshots, DOM snapshots, network
logs); `run_config.json` (base URL, role sessions, `reset_command`, `allow_api_replay`,
destructive-action blocklist); `scripts/replay.cjs` (Playwright replay by evidence_id; Node stand-in until Python is available).

Order of work: the Verifier forms its own intended/defect view from the evidence BEFORE reading
the Synthesizer's flag, flag_reasons and confidence (avoids anchoring), then compares.

Checks:
1. Evidence integrity (code): IDs exist, files exist, steps not empty. Failure -> no_evidence.
2. Claim-by-claim grounding (LLM): each claim checked on its own. Evidence trust order:
   network > DOM text > screenshot > step log. Quoted UI text must match exactly (after
   whitespace normalization). Scope words ("all", "always", "every role") need evidence across
   the whole scope, otherwise trim. Unsupported and not central -> trim into revised_statement;
   unsupported and central -> unsupported_claim.
3. Replay (code, Playwright, never improvised): every finding with confidence >= 0.8 or in
   access_control / data_handling / nfr_security, plus a 30% sample of the rest. 3 runs, each
   with a fresh session for the recorded role and a data reset in between. Normalize changing
   values (IDs, timestamps, tokens, dates); compare message, status code, final URL.
   3/3 = reproducible, 1-2/3 = flaky, 0/3 = not_reproducible. A broken replay (login failed,
   timeout, selector missing, environment down) = replay_error, NOT not_reproducible.
   Recorded steps are never changed to make a replay pass.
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
- not_reproducible / no_evidence / unsupported_claim / control_failed -> `rejected` (kept with reason)
- flaky / unconfirmed_boundary -> `explorer_followup` once, then `human_review`
- replay_error -> retry once, then `human_review`

Output (`output/verification.json`):
```json
{"dr_id": "DR-0042", "status": "verified", "flag_reasons": [], "route": "auditor",
 "own_assessment": {"flag": "intended", "reason": "Explicit message; client and server both reject 51."},
 "replay": {"runs": 3, "passed": 3, "errors": 0, "control": "passed"},
 "grounding": {"claims_supported": 3, "claims_total": 3, "trimmed": []},
 "defect_flag_review": "agree", "confidence": 0.93, "revised_statement": null,
 "evidence_checked": ["EV-313", "EV-314"],
 "rationale": "Both sides of the limit replayed 3/3 and the message matches the DOM text."}
```
Plus `output/verifier_summary.json`: totals by status, flag reason and route; replays run; replay errors.

Tests: catch rate on planted fakes; false-flag rate on real findings; replay_error vs
not_reproducible separation.

## 6. Auditor
Job: label each verified requirement against the baseline, with verbatim spec text a reviewer
can check in seconds. A false "conflicting" damages client trust; a false "covered" hides the
gap the product exists to find. The Auditor only labels and explains: it doesn't draft
requirements (Writer), judge app correctness (Verifier) or change any text.

Inputs: findings with `route = auditor` (using the Verifier's `revised_statement` when set);
`baseline/baseline.json` (with Extractor ambiguity flags); `baseline/glossary.json` (client term
<-> UI term); `output/behavior_graph_coverage.json` (screens/flows/roles the Explorer reached);
scripts `retrieve.py` (embeddings + BM25), `conflict_rules.py` (numbers, enumerated values, units,
limit types), `check_quote.py` (verbatim quote check).

Steps per finding:
1. Retrieve broadly (code): 3 queries (statement; entity + field + rule type; key values and
   exact message text), glossary applied, merged to top-8 unique candidates. Role/category is a
   ranking boost, not a hard filter. Best score below the retrieval threshold -> widen to top-15
   before concluding "missing". Include each candidate's parent story and acceptance criteria.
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
   different rule -> missing. Spec item flagged ambiguous -> at most partial, + "spec_ambiguous".
   Candidate order means nothing.
4. Quote and verify (code): exact spec sentence(s) in `spec_quote`, checked by `check_quote.py`.
   No supporting text -> the label can only be missing.
5. Conflict check (code) on every covered/conflicting label, after normalizing wording ("up to 50"
   = "maximum 50" = "no more than 50"), units and currency:
   - code finds a value mismatch -> conflicting (code overrides the LLM)
   - LLM says conflicting, code finds none -> keep label, `needs_human_review: true`
   - inclusive/exclusive differences are a conflict only if the spec wording is clear;
     otherwise partial + "spec_ambiguous"
   - record direction: spec_stricter or app_stricter
   - no conflicting label reaches the client without code confirmation or human review
6. Combine with the defect flag: likely_defect + spec says otherwise -> defect_confirmed_vs_spec;
   likely_defect + spec silent -> needs_clarification; intended + spec silent -> none (label missing).
7. Risk, recorded per component: weight (access_control/nfr_security 1.0;
   money/data_handling/business_rule 0.9; validation/state_transition/error_handling 0.7;
   ui_behavior/nfr_performance/nfr_accessibility 0.5) x confidence (from the Verifier) x reach,
   where reach = max(0.34, min(segments or roles affected / 3, 1)); +0.1 (cap 1.0) for
   conflicting or defect_confirmed_vs_spec.

Reverse coverage (after all findings): every baseline requirement no finding matched is split
using `behavior_graph_coverage.json` into `not_explored` (area never reached: an exploration gap,
back to the Explorer) and `explored_not_observed` (reached, behavior not seen: QA should look).
Without the split, an exploration gap looks like an app defect.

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
 "rationale": "Same condition; spec max 100, observed 50."}
```
`output/reverse_coverage.json`:
```json
[{"req_id": "US-12", "status": "explored_not_observed", "related_screens": ["/orders/new"]}]
```
`output/auditor_summary.json`: counts per label; spec coverage % (baseline items matched by at
least one finding); conflicts confirmed by code vs pending human review; top 10 risks.

Report code turns these into the coverage matrix, CSV, Markdown and HTML.
Tests: confusion matrix per label; precision on conflicting; recall on missing; label agreement
over 3 runs; not_explored vs explored_not_observed accuracy.

## 7. Common pitfalls
- Synthesizer reports limits it only half-saw -> both-sides rule + follow-up charters
- Verifier rubber-stamps everything -> independence + track catch rate on planted fakes
- Auditor marks "covered" because the topic is similar -> require same condition + outcome + quote
- Wording differences look like conflicts -> normalize before the rule check
- Coverage checked one way only -> run the reverse check

## 8. Phased rollout
1. MVP: one role, forms + validations, markdown/Word PRD, HTML report
2. V2: multiple roles, API capture, state transitions, spreadsheet/Jira input, API Prober
3. V3: non-functional checks (timings, axe, security headers), Jira/TestRail export
