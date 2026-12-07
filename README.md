# Requirements Gap Agent

An AI agent system that explores a web application, reverse-engineers its observed behavior
into requirements, and compares them with the client's documentation (PRDs, user stories,
tickets, spreadsheets). It finds **undocumented, partially documented and conflicting
requirements**, each backed by replayable evidence, so QA starts testing with full coverage.

- Each stage is a Claude Code subagent in `.claude/agents/`.
- Mechanical work (browser actions, replays, measurements, quote and conflict checks, report
  rendering) is plain code in `scripts/` that the agents call.
- Agents pass results to each other through JSON files; each output is validated by code
  before the next agent runs.

More detail: [docs/agents.md](docs/agents.md) (each agent in depth) and
[docs/design.md](docs/design.md) (full design and schemas).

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
| 0 | Orchestrator (plain code) | Run plan, budgets, safety rules, human approval steps | – | not built |
| 1 | [Extractor](.claude/agents/extractor.md) | What does the spec say, exactly? | Opus | run on the loan BRD; draft awaiting QA sign-off |
| 2 | [Explorer](.claude/agents/explorer.md) | What does the app actually do (functional + non-functional)? | Sonnet | run as RUN-0002 (functional); NFR checks added since |
| 3 | [Synthesizer](.claude/agents/synthesizer.md) | Which requirements does that behavior imply? | Opus | run on RUN-0001 |
| 4 | [Verifier](.claude/agents/verifier.md) | Can each finding be trusted? | Sonnet | run on RUN-0001 |
| 5 | [Auditor](.claude/agents/auditor.md) | How does each finding compare with the spec? | Opus | scripts written (Python + Node fallback); needs approved baseline |
| 6 | [Writer](.claude/agents/writer.md) | How should each gap be written for the client? | Opus | defined; not run yet (needs Auditor output) |
| – | Report code | CSV, Markdown, HTML gap report | – | not built |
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

### Report code (not built yet)

| Inputs | Outputs |
|---|---|
| `gap_labels.json`, `reverse_coverage.json`, `auditor_summary.json`, `drafts.json` | CSV, Markdown and HTML gap report with a coverage matrix, for QA triage |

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
scripts/           driver, parsers, embeddings, replay, retrieval, quote and conflict checks
client_docs/       client documents (not in git)
baseline/          Extractor outputs
evidence/, nfr/    Explorer evidence and measurements
segments/, output/ graph slices and agent outputs
runs/              per-run folders with their own charters/, evidence/, segments/, output/ (e.g. runs/RUN-0002)
```
