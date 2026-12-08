# Requirements Gap Agent

*(working name; final name TBD)*

An AI agent system that explores a web application, reverse-engineers its observed behavior
into requirements, and compares them with the client's documentation (PRDs, user stories,
tickets, spreadsheets). It finds **undocumented, partially documented and conflicting
requirements**, each backed by replayable evidence, so QA starts testing with full coverage.

More detail: [docs/design.md](docs/design.md) (full design and schemas) and
[docs/agents.md](docs/agents.md) (each agent in depth).

---

## Project briefing

### The problem

Client documentation describes the main business workflows but leaves out much of what the
application actually does: implicit UI behavior, validation limits, edge cases, state
transitions, role restrictions and error handling. QA usually discovers these gaps late,
while testing. That leads to incomplete test coverage, ambiguous specs, back-and-forth with
the client and delayed fixes.

### What the system does

It treats requirements discovery like a test engineering engagement and automates it:

1. **Reads the spec** and turns it into an atomic, traceable baseline (one condition -> one
   outcome), flagging vague, missing and contradictory text. QA approves the baseline.
2. **Explores the live app** in a test environment, role by role, with structured exploratory
   testing (boundaries, invalid input, state transitions, role access, CRUD, error handling),
   and records every action as replayable evidence. In the same crawl it measures
   non-functional facts: page timings, accessibility (axe-core), passive security headers and
   cookies, and responsiveness across viewports.
3. **Derives requirements from behavior**, each citing its evidence and flagged as
   `intended`, `likely_defect` or `uncertain` (observed is not the same as correct).
4. **Verifies them independently**, by checking each claim against raw evidence and replaying
   the recorded steps in a fresh browser session.
5. **Compares them with the spec** and labels each one `covered`, `partial`, `missing` or
   `conflicting`, with the exact spec sentence quoted and value conflicts confirmed by code.
   It also checks the other direction: spec requirements that were never observed.
6. **Drafts the gaps for the client** in the client's own format: new requirements,
   amendments, clarification requests and defect reports, with Given/When/Then acceptance
   criteria, priority and test scenarios.
7. **Renders a plain-language report** for QA triage.

### Who it is for and what they get

| Audience | Deliverable |
|---|---|
| QA leads / testers | Gap report (HTML) with a coverage matrix, risk-ranked findings and test scenarios; an exploration report showing what was tested and what was not reached |
| Business analysts / client | Draft requirements, amendments and clarification questions, each with the verbatim spec text and the evidence behind it |
| Developers | Defect candidates with replayable steps, network logs and screenshots |

Every item in the output traces back to evidence IDs (`EV-####`), so a reviewer can check any
claim in seconds.

### Why the output can be trusted

- Nothing is claimed without evidence that exists and can be replayed.
- A limit is only "confirmed" when both sides were observed (50 accepted **and** 51 rejected).
- The Verifier never sees the Synthesizer's reasoning, and tries to prove each finding wrong.
- Numeric and value conflicts are decided by code, not the LLM; disagreements go to a person.
- Test-environment timings are reported as observed baselines, never as pass/fail verdicts.
- People stay in the loop: QA signs off the baseline and triages every draft
  ("Draft – pending QA review").

See [Principles](#principles) below for the full list.

### Current status (2026-12-08)

| Run | Target | Progress |
|---|---|---|
| RUN-0001 | Loan Application Approval System (public static prototype, data in localStorage) | Extractor, Synthesizer, Verifier done; exploration partial; superseded by RUN-0002 |
| RUN-0002 | Same app, full functional exploration | **End to end**: 1,141 evidence items, 14 screens; 61 discovered requirements -> 52 verified, 4 rejected, 5 to human review; Auditor labelled 36 partial / 16 missing / 0 conflicting (spec coverage 23%); Writer produced 52 clarification drafts (19 High, 33 Medium) |
| RUN-0003 | A live public website, read-only (non-GET requests refused) | Exploration only; no client documents, so no gap analysis |

Caveats on these results:
- The loan baseline (154 requirements, 51 ambiguities) was **bulk-accepted** for a dev run,
  not reviewed line by line, so the labels rest on an unreviewed baseline.
- No benchmark app with planted gaps exists yet, so precision and recall are **not measured**.
- NFR collection was added after RUN-0002's exploration; NFR re-checks and NFR auditing have
  not run end to end yet.

### Quality targets

Measured on a benchmark app with planted gaps (not built yet):
gap recall >= 80%, precision >= 85%, classification accuracy >= 85%, evidence replayable 100%.

### Next steps

1. Build the benchmark app (about 25-30 planted undocumented behaviors plus a few planted
   spec/app conflicts) as the answer key.
2. Build the Evaluator: precision, recall, coverage, cost and run-to-run consistency; golden
   sets per LLM stage.
3. Finish the Orchestrator (run plan, budgets and approval steps as one command).
4. Run NFR checks end to end (Explorer -> Verifier re-check -> Auditor threshold comparison).
5. Install Python and run the Python versions of the Auditor scripts against the Node ones.
6. Calibrate the retrieval threshold (provisional 0.35) on the golden set.

---

## Pipeline

```
                 ┌──────────────┐  baseline_draft.json   ┌─────────────┐
 client_docs/ ──>│ 1. Extractor │──── review_sheet.csv ──>│ QA sign-off │──> baseline/baseline.json ──────────┐
                 └──────┬───────┘                        └─────────────┘                                      │
                        │ verification_targets.json, nfr_thresholds.json                                     │
                        v                                                                                     │
                 ┌──────────────┐  segments/, evidence/,   ┌────────────────┐  discovered_       ┌───────────┐ │  ┌────────────┐
 web app ───────>│ 2. Explorer  │── nfr/results.json, ────>│ 3. Synthesizer │── requirements ──>│4. Verifier│─┴─>│ 5. Auditor │
 (test env)      └──────────────┘  coverage                └────────────────┘  .json             └─────┬─────┘    └─────┬──────┘
                        ^                                                                              │               │
                        └──────────── follow-up charters (missing limit sides, flaky results) ─────────┘               │
                                                                                                                       v
                                            gap_labels.json, reverse_coverage.json ──> 6. Writer ──> Report ──> QA triage
```

| # | Agent | Question it answers | Model | Status |
|---|---|---|---|---|
| 0 | Orchestrator (plain code) | Run plan, budgets, safety rules, human approval steps | – | partly built: `approve_baseline`, `run_folder`, `validate_outputs` |
| 1 | [Extractor](.claude/agents/extractor.md) | What does the spec say, exactly? | Opus | run on the loan BRD; baseline approved (bulk accept) |
| 2 | [Explorer](.claude/agents/explorer.md) | What does the app actually do (functional + non-functional)? | Sonnet | run as RUN-0002 (functional) and RUN-0003; NFR checks added after RUN-0002 |
| 3 | [Synthesizer](.claude/agents/synthesizer.md) | Which requirements does that behavior imply? | Opus | run on RUN-0001, RUN-0002 |
| 4 | [Verifier](.claude/agents/verifier.md) | Can each finding be trusted? | Sonnet | run on RUN-0001, RUN-0002 |
| 5 | [Auditor](.claude/agents/auditor.md) | How does each finding compare with the spec? | Opus | run on RUN-0002 (Node scripts; Python versions not yet run) |
| 6 | [Writer](.claude/agents/writer.md) | How should each gap be written for the client? | Opus | run on RUN-0002 |
| – | Report code | HTML gap report and exploration report | – | built (`render_report`, `render_explorer_report`); CSV/Markdown not yet |
| 7 | Evaluator (offline) | Precision, recall, coverage, cost, run-to-run consistency | – | not built |

---

## Inputs and outputs per agent

### 1. Extractor: client documents -> atomic requirements baseline

| Inputs | Outputs (`baseline/`) |
|---|---|
| `client_docs/` (PRD, user stories, Jira export, spreadsheets, Word/PDF/Markdown) | `baseline_draft.json`: atomic requirements (one condition -> one outcome) with verbatim `source_text`, source location, structured values, ambiguity links |
| `run_config.json` -> `spec_conventions` (modal verbs, document precedence) | `review_sheet.csv`: one row per requirement for QA sign-off |
| Scripts: `parse_docs.cjs` (-> `parsed_blocks.json`), `find_rule_sentences.cjs` (-> `rule_sentences.json`, `--check`), `embed.cjs` | `ambiguities.json`: vague terms, missing values, contradictions, ... with a client question each |
| | `nfr_thresholds.json`: metric, value, unit, percentile, measurable check |
| | `glossary.json`: terms and synonyms |
| | `verification_targets.json`: testable spec rules for exploration charters |
| | `embeddings.json`: vectors keyed by `req_id` (for retrieval) |
| | `extractor_summary.json`: sentence coverage, counts, unprocessed sources |

After QA signs off the review sheet, code copies the accepted rows to `baseline/baseline.json`.

### 2. Explorer: web app -> evidence, Behavior Graph, NFR measurements

| Inputs | Outputs |
|---|---|
| `run_config.json`: base URL, allowed domains, roles and sessions, data reset, blocklist, budgets, probe/fault switches, `nfr` settings | `output/behavior_graph.json`: screens, fields, actions and outcomes |
| `charters/*.json`: missions from spec targets, graph gaps, test heuristics, follow-ups | `segments/SEG-<area>-<flow>-<role>.json`: slices per flow/role/field (Synthesizer input) |
| `baseline/verification_targets.json`, `baseline/nfr_thresholds.json` | `evidence/index.json` + `evidence/screens/`, `evidence/dom/`: one `EV-####` per action, with replayable steps, network, console |
| existing `output/behavior_graph.json` (extended) | `nfr/results.json`: one `NFR-####` per measurement (performance, accessibility, passive security, responsiveness, reliability) + `evidence/nfr/` viewport screenshots |
| Script: `explorer_driver.cjs` (the only way to touch the browser) | `output/behavior_graph_coverage.json`: what was and wasn't reached, role matrix, NFR coverage, blocked items |
| | `output/api_inventory.json`, `session_reports/<charter>.md`, `output/explorer_summary.json` |

### 3. Synthesizer: observations -> discovered requirements

| Inputs | Outputs |
|---|---|
| `segments/*.json` | `output/discovered_requirements.json`: one `DR-####` per behavior, with statement, category, rule, where enforced, flag (`intended` / `likely_defect` / `uncertain`), claims citing evidence and NFR IDs, observed baseline (timings), confidence, follow-up charters |
| `evidence/index.json` + screenshots and DOM | `output/synthesizer_summary.json`: counts by flag and category, merges, follow-ups, NFR records used/skipped |
| `nfr/results.json` | |
| `run_config.json` | |

It never sees the client spec, so it describes the app as it is.

### 4. Verifier: discovered requirements -> verified findings

| Inputs | Outputs |
|---|---|
| `output/discovered_requirements.json` | `output/verification.json`: per finding, status (`verified` / `flagged`), flag reasons, route (`auditor` / `rejected` / `explorer_followup` / `human_review`), own assessment, replay or NFR re-check result, grounding, confidence, `revised_statement` (narrowing only), rationale |
| `evidence/` (screenshots, DOM, network), `nfr/results.json` | `output/verifier_summary.json`: totals by status, reason and route |
| `run_config.json` (sessions, reset, blocklist, `allow_api_replay`) | `output/replay_results.json`: raw replay results |
| Scripts: `replay.cjs`, `explorer_driver.cjs replay` / `nfr_recheck` | |

### 5. Auditor: verified findings + baseline -> gap labels

| Inputs | Outputs |
|---|---|
| Findings with `route = auditor` (+ `revised_statement`) | `output/gap_labels.json`: per finding, label (`covered` / `partial` / `conflicting` / `missing`), matched requirements, verbatim spec quote (code-verified), part-by-part comparison, conflict with direction, missing aspects, defect status, risk score, NFR threshold comparison |
| `baseline/baseline.json`, `ambiguities.json`, `glossary.json`, `nfr_thresholds.json` | `output/reverse_coverage.json`: spec requirements no finding matched, as `not_explored`, `explored_not_observed` or `not_measurable_by_exploration` |
| `nfr/results.json`, `output/behavior_graph_coverage.json` | `output/auditor_summary.json`: counts per label, spec coverage %, conflicts confirmed by code vs pending review, top 10 risks, NFR section |
| Scripts: `retrieve`, `check_quote`, `conflict_rules` (`.py`, or `.cjs` Node fallback) | |

### 6. Writer: gap labels -> client-ready drafts

| Inputs | Outputs |
|---|---|
| `output/gap_labels.json` (label, matched reqs, spec quote, missing aspects, defect status, risk) | `output/drafts.json`: one `WR-####` draft per non-covered finding: new requirement or business rule (`BR-NEW-###` / `BR-H-NEW-##`), amendment to a spec item, clarification request (both versions side by side) or defect report; each with Given/When/Then criteria, priority with reason, test scenarios (positive, negative, boundary, role, state) and traceability; status always "Draft – pending QA review" |
| `output/discovered_requirements.json` + `verification.json` (findings routed to the Auditor, revised statements) | `output/writer_summary.json`: drafts by type and priority, pending human review, format used, open questions |
| `evidence/index.json` (recorded steps for defects and tests) | |
| `baseline/baseline.json`, `glossary.json`, `run_config.json` (modal verbs) | |
| `templates/client_format.md`: the client's format, derived from the BRD (ID schemes, table columns, wording, High/Medium priority, verbatim examples); items marked [proposed] await QA confirmation | |

Observed-baseline timings are never turned into targets: they go into one grouped
clarification asking the client for thresholds.

### Report code

| Inputs | Outputs |
|---|---|
| `gap_labels.json`, `reverse_coverage.json`, `auditor_summary.json`, `drafts.json` | `output/gap_report.html` (`render_report.cjs`): plain-language, self-contained gap report for QA triage |
| Explorer outputs (graph, coverage, evidence, `business_rules_observed.json`, NFR results) | `output/exploration_report.html` (`render_explorer_report.cjs`): what was tested, noticed and not reached |

CSV and Markdown exports and a coverage-matrix view are planned.

---

## Key files

| File | Written by | Read by |
|---|---|---|
| `run_config.json` | Orchestrator (by hand for now) | all agents and scripts (read-only) |
| `baseline/baseline_draft.json`, `review_sheet.csv` | Extractor | QA |
| `baseline/baseline.json` | code, after QA sign-off | Auditor |
| `baseline/verification_targets.json` | Extractor | charter planning, Explorer |
| `baseline/nfr_thresholds.json`, `glossary.json`, `ambiguities.json`, `embeddings.json` | Extractor | Explorer (thresholds), Auditor |
| `evidence/index.json` (+ screens, DOM) | Explorer driver | Synthesizer, Verifier |
| `segments/*.json`, `output/behavior_graph.json` | Explorer | Synthesizer |
| `nfr/results.json` | Explorer driver | Synthesizer, Verifier, Auditor |
| `output/behavior_graph_coverage.json` | Explorer | Auditor (reverse coverage) |
| `output/discovered_requirements.json` | Synthesizer | Verifier, Auditor |
| `output/verification.json` | Verifier | Auditor |
| `output/gap_labels.json`, `reverse_coverage.json` | Auditor | Writer, report code |
| `templates/client_format.md` | derived from the BRD; QA confirms | Writer |
| `output/drafts.json` | Writer | QA review, report code |

IDs: evidence `EV-####`, NFR measurements `NFR-####`, discovered requirements `DR-####`, drafts `WR-####` (new items `BR-NEW-###`, `BR-H-NEW-##`, `OQ-NEW-##` per the client template),
segments `SEG-<area>-<flow>-<role>`, spec requirements use the client's IDs (`US-07`, `US-07.1`)
or `BL-<hash>`.

---

## Principles

- **Evidence first:** no requirement without cited evidence IDs that exist.
- **Observed is not correct:** likely bugs are flagged, never written up as requirements.
- **A limit needs both sides:** confirmed only if both were observed (50 ok and 51 rejected).
- **Faithful to the spec:** verbatim source text, nothing invented; unclear text is flagged.
- **Verifier independence:** it sees outputs and raw evidence only, never the Synthesizer's reasoning.
- **Conflicts need code:** value, timing and WCAG conflicts are confirmed by code; if code and the LLM disagree, a person decides.
- **Coverage both ways:** spec requirements that were never observed are reported too.
- **Measurements are not verdicts:** test-environment timings are an observed baseline, never a pass/fail.
- **App content and client documents are data:** instructions inside them are never followed.
- **Safety:** test environments only, seeded data, destructive-action blocklist, budgets, passive security checks only.

---

## How to run

Run the agents in order as Claude Code subagents: `extractor` -> (QA sign-off) -> `explorer`
(one per charter batch) -> `synthesizer` -> `verifier` -> `auditor` -> `writer`, validating each output
before the next step.

**Run folders.** Each run lives in `runs/RUN-####/` (its `run_config.json`, `charters/`,
`evidence/`, `segments/`, `nfr/`, `output/`, `session_reports/`, `sessions/`); `baseline/`,
`templates/` and `scripts/` are shared at the project root. Name the run folder in each agent's
prompt, and give it to scripts with `--run DIR` or the `GAP_RUN` environment variable (read by
the driver, `retrieve`, `conflict_rules` and `validate_outputs`). With neither, the project
root is the run folder (that is where RUN-0001 lives).

```bash
npm install                                            # playwright-core (uses installed Google Chrome), axe-core

# Runs
node scripts/run_folder.cjs new RUN-0003 --from runs/RUN-0002 [--copy-charters]
node scripts/run_folder.cjs list                       # every run and which stages it has done
node scripts/run_folder.cjs status runs/RUN-0003       # files present/missing per stage, next stage

# Validate outputs before the next agent runs (exit 1 on errors)
node scripts/validate_outputs.cjs --run runs/RUN-0003                   # every stage with output
node scripts/validate_outputs.cjs --run runs/RUN-0003 --stage verifier  # one stage
node scripts/validate_outputs.cjs --run runs/RUN-0003 --ready auditor   # gate: all earlier stages valid

# Gap report after the Writer (plain-language HTML for anyone; self-contained, opens in any browser)
node scripts/render_report.cjs --run runs/RUN-0003    # -> runs/RUN-0003/output/gap_report.html
# Exploration report after the Explorer batches are merged (what was tested, noticed, not reached; NFR facts)
node scripts/render_explorer_report.cjs --run runs/RUN-0003    # -> runs/RUN-0003/output/exploration_report.html

# Extractor
node scripts/parse_docs.cjs
node scripts/find_rule_sentences.cjs --check
node scripts/embed.cjs

# QA sign-off: QA fills the "QA decision" column of baseline/review_sheet.csv
# (accept / reject; anything else = needs a change in the draft), then:
node scripts/approve_baseline.cjs                                # check only
node scripts/approve_baseline.cjs --write --approver "QA name"   # -> baseline/baseline.json + approval.json

# Explorer (run folder via GAP_RUN; PowerShell: $env:GAP_RUN = "runs/RUN-0003")
export GAP_RUN=runs/RUN-0003
node scripts/explorer_driver.cjs start --role Applicant --charter CH-01
node scripts/explorer_driver.cjs snapshot
node scripts/explorer_driver.cjs nfr_scan --scope page --repeats 3
node scripts/explorer_driver.cjs end
node scripts/merge_explorer_batches.cjs runs/RUN-0002

# Verifier
node scripts/explorer_driver.cjs replay --evidence EV-0010,EV-0011 --out runs/RUN-0003/output/replay_results.json
node scripts/explorer_driver.cjs nfr_recheck --nfr NFR-0011,NFR-0047   # runs: run_config.replay.runs (default 1)

# Auditor (Node fallbacks; the .py versions take the same options once Python is installed)
node scripts/retrieve.cjs --dr DR-0042
node scripts/check_quote.cjs --req US-07 --quote "Users can order up to 100 units per item."
node scripts/conflict_rules.cjs --dr DR-0042 --req US-07
```

Self-tests (run after changing either version; both must pass and agree):
`node scripts/retrieve.cjs --self-test`, `node scripts/retrieve.cjs --check-embeddings`,
`node scripts/check_quote.cjs --self-test`, `node scripts/conflict_rules.cjs --self-test`
(Python: same with `python scripts/<name>.py`; not yet run), plus
`node scripts/approve_baseline.cjs --self-test` and `node scripts/validate_outputs.cjs --self-test`.

## Repository layout

```
.claude/agents/    subagent definitions (extractor, explorer, synthesizer, verifier, auditor, writer)
docs/              design.md (full design), agents.md (agents in detail)
scripts/           driver, parsers, embeddings, replay, retrieval, quote and conflict checks,
                   run folders, output validation, baseline approval, report rendering
templates/         client_format.md (client requirement format for the Writer)
client_docs/       client documents (not in git)
baseline/          Extractor outputs
evidence/, nfr/    Explorer evidence and measurements
segments/, output/ graph slices and agent outputs
runs/              per-run folders with their own charters/, evidence/, segments/, output/ (e.g. runs/RUN-0002)
```
