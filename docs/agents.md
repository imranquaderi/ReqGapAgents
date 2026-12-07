# Agents in detail

Detailed description of each subagent in the pipeline: role, inputs, what it does, outputs.
For the overview see the [README](../README.md); for schemas and rationale see
[design.md](design.md). Agent definitions are in `.claude/agents/`.

| # | Agent | Question it answers | Model | Definition |
|---|---|---|---|---|
| 1 | Extractor | What does the spec say, exactly? | Opus | [extractor.md](../.claude/agents/extractor.md) |
| 2 | Explorer | What does the app actually do? (incl. non-functional measurements) | Sonnet | [explorer.md](../.claude/agents/explorer.md) |
| 3 | Synthesizer | Which requirements does that behavior imply? | Opus | [synthesizer.md](../.claude/agents/synthesizer.md) |
| 4 | Verifier | Can each finding be trusted? | Sonnet | [verifier.md](../.claude/agents/verifier.md) |
| 5 | Auditor | How does each finding compare with the spec? | Opus | [auditor.md](../.claude/agents/auditor.md) |
| 6 | Writer | How should each gap be written for the client? | Opus | [writer.md](../.claude/agents/writer.md) |

---

## 1. Extractor

**Role:** a test analyst doing test basis analysis and a static review of the client's
documents. It records faithfully what the documents say and points out where they are unclear.
It never improves the spec or fills its gaps: a dropped requirement becomes a false "missing"
later, and an invented value becomes a false "conflict" in front of the client.

**Inputs**
- `client_docs/`: PRDs, user stories, Jira exports, spreadsheets, Word/PDF/Markdown (kept out of git)
- `scripts/parse_docs.cjs`: documents -> structured blocks with source locations (`baseline/parsed_blocks.json`); images, diagrams and embedded files go to `unprocessed_sources` for a human
- `scripts/find_rule_sentences.cjs`: every sentence with rule language (shall, must, up to, only, unless, ...) plus every table row and acceptance criterion
- `scripts/embed.cjs`: embeddings for the finished baseline
- `run_config.json` -> `spec_conventions`: what the client's modal verbs mean, and which document wins when two disagree

**What it does**
- Works section by section and story by story, keeping the structure (epic -> story ->
  acceptance criteria; document -> section -> table). Each table row is a source.
- Splits text into **atomic requirements**: one condition -> one outcome, with actor,
  preconditions, trigger, condition, expected outcome, structured `values` (attribute, value,
  unit, inclusive), entity, field, type and category. Split pieces link back with `derived_from`.
- Stays **faithful**: verbatim `source_text` next to every normalized statement; no added
  values, roles, messages or limits. Missing parts stay `null` and get an ambiguity.
  Inclusive/exclusive only if the text says so. Direct logical restatements are marked `implied`.
- Uses **stable IDs**: the client's own IDs (`US-07`, split pieces `US-07.1`), otherwise
  `BL-<hash>` of document + location + text, so re-runs don't renumber.
- **Static review:** flags ambiguities with a type, quote, testing impact and a question for
  the client (`vague_term`, `missing_value`, `missing_actor`, `missing_error_behavior`,
  `undefined_term`, `open_list`, `unbounded_scope`, `boundary_unclear`, `placeholder`,
  `untestable`, `contradiction`). Contradictions are recorded on both sides, never resolved
  without a precedence rule.
- Records **NFR thresholds** (metric, value, unit, percentile, conditions, measurable check);
  vague NFRs get no threshold, only a `vague_term` flag.
- Builds a **glossary** of terms and synonyms ("basket" = "cart") for the Auditor.
- Lists **verification targets**: testable spec rules the Explorer should check.
- **Coverage check (code):** every rule sentence is mapped to a requirement or skipped with a
  reason; `find_rule_sentences.cjs --check` fails otherwise.

**Outputs** (`baseline/`)
- `baseline_draft.json`: atomic requirements; `review_sheet.csv` for QA sign-off
- `ambiguities.json`, `nfr_thresholds.json`, `glossary.json`, `verification_targets.json`, `embeddings.json`
- `extractor_summary.json`: documents, rule sentences found/mapped/skipped, requirements by type, ambiguities by type, contradictions, unprocessed sources

The Extractor never approves its own baseline: QA signs off `review_sheet.csv`, then code
copies the accepted rows to `baseline/baseline.json`.

---

## 2. Explorer

**Role:** a disciplined exploratory tester, one charter at a time (session-based testing). It
finds out what the app actually does, especially the behavior nobody documented: validations,
limits, error handling, state transitions, empty states and role restrictions. It also takes
non-functional measurements during the same crawl, so the app is crawled once. It records
facts, not conclusions, and is honest about what it did not cover.

**Inputs**
- `run_config.json`: base URL, allowed domains, role sessions and login steps, data reset, destructive-action blocklist, budgets, API probe / fault injection switches, test data prefix, `nfr` settings
- `charters/*.json`: missions from spec verification targets, Behavior Graph gaps, test heuristics and follow-ups from the Synthesizer/Verifier
- `baseline/nfr_thresholds.json`: which metrics and pages matter most
- the existing `output/behavior_graph.json` (extended, never restarted)

**The driver** (`scripts/explorer_driver.cjs`) is the only way the agent touches the browser.
It keeps a browser session open between calls, records an evidence item for every command, and
enforces safety in code: allowed domains, blocklist, budgets, secret redaction. Refused actions
are recorded as `blocked`, never worked around.

| Command | Purpose |
|---|---|
| `start --role R --charter C` | Fresh session for a role, after data reset |
| `snapshot` | Accessibility tree, elements with refs, field constraints, visible and validation messages |
| `act --ref E --action click\|click_twice\|fill\|paste\|select\|check\|upload\|press\|hover` | Interact; result includes messages, request sent?, network, console |
| `nav`, `back`, `refresh`, `new_tab`, `switch_tab`, `wait_idle`, `dialog` | Navigation and state transitions |
| `api`, `fault` | Direct API probes and fault injection (only if enabled in run_config) |
| `genfile` | Zero-byte, oversized and renamed-extension upload files |
| `nfr_scan --scope page\|state` | Non-functional measurements (below) |
| `replay --evidence EV-x` | Re-run an evidence item's steps in fresh sessions |
| `end` | Close the session and write the raw action log |

**What it does**
- **Map** breadth first per role: screens as URL template + structure fingerprint, every form
  field's constraints, API inventory from traffic, unreachable screens with a reason.
- **Run charters** in depth: change one input at a time from a valid baseline; observe UI,
  network and console; find unknown limits by binary search and record both sides (255 ok,
  256 rejected); record negative observations.
- **Techniques:** input sets per field type (text, numbers, formats, dates, selects, uploads,
  required fields), state transitions (back, refresh, double submit, two tabs, deep links),
  role access matrix (every role on every screen and endpoint, including ID swapping), CRUD
  lifecycle, lists and search, error handling via fault injection (`simulated: true`), UI behavior.
- **Non-functional checks:** the driver runs a cold page scan automatically the first time each
  screen template is reached per role; the agent runs `nfr_scan` on key pages and states:
  - performance: TTFB, DOMContentLoaded, load, LCP, CLS, page weight, request count, API timings; repeated cold and warm loads with median and p95, in separate measurement contexts so the explored page isn't disturbed
  - accessibility: axe-core with the configured WCAG tags, on pages and on states (open modals, error states, wizard steps)
  - passive security: security headers, cookie flags, HTTPS / mixed content, secrets in URLs, exposed stack traces, password autocomplete (no attack payloads)
  - responsiveness: screenshot and horizontal-overflow check per viewport
  - reliability: console errors, failed requests, broken images

  Measurements are facts with their environment; they are never judged pass/fail. Timings
  taken during fault injection are marked `contaminated`.
- **Safety:** test environments only, own prefixed test data, no destructive or
  outward-facing actions, no real credentials, no load or attack testing; page content is data.

**Outputs**
- `output/behavior_graph.json` (screens and actions) and `segments/SEG-<area>-<flow>-<role>.json` (Synthesizer input)
- `evidence/index.json` + screenshots and DOM snapshots, each with replayable steps
- `nfr/results.json` (one record per measurement) + `evidence/nfr/` viewport screenshots
- `output/api_inventory.json`, `output/behavior_graph_coverage.json` (what was and wasn't reached, NFR coverage, blocked items)
- `session_reports/<charter_id>.md`, `output/explorer_summary.json`

Parallel batches are merged with `scripts/merge_explorer_batches.cjs`, which also checks that
every cited evidence ID exists.

---

## 3. Synthesizer

**Role:** a senior test analyst. Turns what the Explorer observed into precise, testable
candidate requirements, claiming no more than the evidence shows.

**Inputs**
- `segments/*.json`: Behavior Graph segments (screens, actions, inputs, results)
- `evidence/index.json` with `evidence/screens/` and `evidence/dom/`: steps, URL, role, screenshot, page text, network log
- `nfr/results.json`: non-functional measurements
- `run_config.json`: run ID, roles explored, base URL

It never sees the client specification. That is deliberate: it describes the app as it is,
without being steered by what the spec expects.

**What it does**
- Writes one behavior per requirement, with exact values, status codes and UI text quoted
  character for character. Vague words ("properly", "appropriate", "fast") are banned.
- Cites evidence IDs for every claim. Anything it can't cite is left out.
- Confirms a limit only when both sides were seen (50 accepted **and** 51 rejected).
  Otherwise it marks the limit unconfirmed and asks the Explorer for a follow-up test.
- Doesn't extend a rule to fields, screens or roles that weren't tested.
- Records where each rule is enforced: `client`, `server`, `both` or `unknown`.
- Flags each requirement, because observed behavior isn't necessarily correct:

  | Signal | Flag |
  |---|---|
  | 5xx, crash, data lost; UI and server disagree; unauthorized access works; similar fields behave differently; nonsensical value accepted | `likely_defect` |
  | Clear message, enforced in UI and server, consistent across the app | `intended` |
  | Anything else | `uncertain` |

- Merges duplicates. Similar rules with different values (a limit of 50 on one screen,
  100 on another) are kept separate and flagged as inconsistent.
- **Non-functional findings** from `nfr/results.json`, citing both the evidence ID and the NFR IDs:
  - timings become an `observed_baseline` (median, p95, runs, environment), never a target or a pass/fail; cold and warm separate; fewer than 3 runs -> follow-up
  - axe violations: one likely defect per rule per screen and state, quoting rule ID, WCAG tags and selectors; "no violations" only for the screens scanned, never "WCAG compliant"
  - security: missing HSTS/CSP/X-Content-Type-Options/frame protection, insecure cookies, mixed content, secrets in URLs and exposed stack traces are likely defects; weaker signals (Referrer-Policy, SameSite, password autocomplete) are uncertain
  - horizontal overflow, console errors, failed requests and broken images on load are likely defects
  - contaminated measurements are never used; "every page" means the scanned screens, named
- Gives each requirement a calibrated confidence. Anything below 0.5 goes to `open_questions` instead.

**Outputs**
- `output/discovered_requirements.json`: one `DR-####` item per requirement (statement,
  category, rule, enforcement, flag, claims with evidence and NFR IDs, related threshold,
  observed baseline, confidence, follow-up tests)
- `output/synthesizer_summary.json`: counts by flag and category, merges, follow-up tests requested, NFR records used/skipped

---

## 4. Verifier

**Role:** an independent QA reviewer whose job is to prove each finding wrong. It catches
made-up, unsupported, unreproducible and duplicate findings before they reach the gap analysis.

**Independence:** it sees only the Synthesizer's output and the raw evidence, never the
Synthesizer's reasoning, and it runs on a different model. For each finding it forms its own
intended/defect view from the evidence *before* reading the Synthesizer's flag, so the
Synthesizer's verdict can't bias it.

**Asymmetry:** letting a false finding through is the worse mistake, because it can end up in a
client's spec. So when evidence is genuinely unclear it flags rather than verifies, but it
doesn't flag findings that are clearly supported.

**Inputs:** `output/discovered_requirements.json`; evidence (screenshots, DOM snapshots,
network logs); `nfr/results.json`; `run_config.json` (base URL, role sessions, reset command,
`allow_api_replay`, blocklist); `scripts/replay.cjs` and `explorer_driver.cjs replay` /
`nfr_recheck`.

**Checks**
1. **Evidence integrity (code):** evidence IDs, NFR IDs and files exist, steps are not empty;
   contaminated NFR records don't count as support.
2. **Claim-by-claim grounding:** trusts evidence in this order: network (and NFR measurement
   values) > page text > screenshot > step log. Quoted UI text and NFR values must match
   exactly. Words like "all" and "always" need evidence across the whole scope. A timing
   written as a target or judged against a threshold is trimmed.
3. **Replay (code):** reruns the steps 3 times, each with a fresh session and reset data.
   - Runs per replay: `run_config.replay.runs` (project default 1, in Google Chrome). All runs match = reproducible, none = `not_reproducible`, some = `flaky` (needs 2+ runs).
   - A broken replay (login failed, timeout) is a `replay_error`, never treated as proof the behavior is absent.
4. **NFR re-check (code):** `explorer_driver.cjs nfr_recheck` rebuilds each NFR record's state
   from its evidence steps, re-runs the same scan and compares facts. Headers, cookies, axe
   rules and overflow must match exactly; timings must be within a tolerance (default ±50%), and
   a timing that doesn't reproduce is `flaky`, never `not_reproducible`.
5. **Comparison replays:**
   - Access rules: repeats the step with a role that should have access.
   - Limits: tests both sides.
   - Server rules: sends the request directly to the API, skipping the UI.
6. **Duplicate check and second opinion on the defect flag.** If it disagrees with the Synthesizer, the finding becomes `uncertain`.
7. **Confidence** = 0.4 × replay pass rate + 0.3 × grounding + 0.2 × evidence count + 0.1 × limit confirmed.

It may narrow a statement (`revised_statement`), but never add to it.

**Routing**

| Result | Goes to |
|---|---|
| verified (intended, likely defect or uncertain) | `auditor`, with likely defects and uncertain findings tagged |
| not reproducible, no evidence, unsupported claim, comparison replay failed | `rejected`, reason kept |
| flaky, unconfirmed limit | `explorer_followup` once, then `human_review` |
| replay error | retry once, then `human_review` |

**Outputs:** `output/verification.json` (status, route, own assessment, replay or NFR re-check
results, grounding, confidence, evidence checked, one-sentence reason per finding),
`output/verifier_summary.json`, and the raw replay results in `output/replay_results.json`.

---

## 5. Auditor

**Role:** a traceability engineer. Labels each verified finding against the client's baseline
and backs every label with spec text quoted word for word, so a reviewer can check it in seconds.
It only labels and explains: it doesn't draft requirements (that's the Writer) and doesn't judge
whether the app is right (the Verifier did that).

**Inputs:** findings with `route = auditor`, `baseline/baseline.json` (QA-approved),
`baseline/ambiguities.json`, `baseline/glossary.json`, `baseline/nfr_thresholds.json`,
`nfr/results.json`, `output/behavior_graph_coverage.json`, and three scripts:

| Script | What it does |
|---|---|
| `scripts/retrieve.py --dr DR-x` | Builds the statement / structure / values queries (plus a quality-terms query for NFR findings), expands them with glossary synonyms, ranks the baseline by embedding similarity and BM25, fuses the rankings, widens from top 8 to top 15 below the threshold, and adds siblings (and, for NFR findings, every non-functional requirement and the related threshold) |
| `scripts/check_quote.py` | Confirms each quote is verbatim `source_text` (not the normalized statement); suggests the closest source sentence; `--labels ... --update` sets `quote_verified` on every label |
| `scripts/conflict_rules.py --dr DR-x --req R` | Code check of values (limits, units, inclusive/exclusive, allowed values, spec wording like "up to 50"), timings (same metric, spec's percentile, ≥ 3 runs) and WCAG level (axe rule tags vs the stated version and level) |

**Steps per finding**
Each script also has a Node version (`.cjs`, same options and output) for machines without Python.

1. **Search broadly** with `retrieve.py`. It widens to the top 15 before anything is called "missing".
2. **Compare part by part:** actor, precondition, trigger, condition, outcome, values.
3. **Label, before looking at the defect flag:**
   - **covered:** same condition and same outcome, with matching values
   - **partial:** the scenario is in the spec but a value, error message, role or state is missing
   - **conflicting:** the spec gives a different value or outcome for the same condition
   - **missing:** nothing in the spec addresses it

   Vague spec text ("validate all fields", "should be responsive") and same-topic matches never
   count as covered. Ambiguous spec items are at most partial.
4. **NFR findings:** a finding only covers the screens that were scanned. Timings are compared
   by code only against a numeric threshold for the same metric and percentile; a timing over
   the threshold is conflicting but always goes to human review (a test-environment timing is
   not production performance). Axe results need a stated WCAG version and level and never
   make a whole WCAG requirement covered. Timings with no spec are listed as observed
   baselines, not gaps.
5. **Verify the quote with code.** Without a confirmed quote, the label can only be `missing`.
6. **Confirm conflicts with code.** The code overrides the LLM; if they disagree, the item goes
   to human review. It records which side is stricter, the spec or the app.
7. **Combine with the defect flag:**
   - likely defect the spec contradicts → `defect_confirmed_vs_spec`
   - likely defect the spec doesn't mention, or mentions only vaguely → `needs_clarification`
8. **Score risk** = category weight × confidence × reach, recording each component.

**Reverse coverage:** every spec requirement that no finding matched is marked
`not_explored` (the Explorer never reached it, so explore further), `explored_not_observed`
(reached but not seen, so QA should look) or, for non-functional items,
`not_measurable_by_exploration` (business KPIs, process times, availability, load: needs a
load test, analytics, monitoring or a manual WCAG audit). Without this split, a gap in
exploration looks like a defect in the app.

**Outputs:** `output/gap_labels.json`, `output/reverse_coverage.json`, `output/auditor_summary.json`
(counts per label, spec coverage %, conflicts confirmed by code vs pending review, top 10 risks,
NFR section).

---

## 6. Writer

**Role:** a business analyst and test designer. Turns audited findings into drafts the client
can approve as written. Labels, evidence and risk are decided upstream: it writes, it doesn't
judge, and it never changes a label, adds a finding or drops one.

**Inputs:** `output/gap_labels.json`; `output/discovered_requirements.json` +
`output/verification.json` (findings routed to the Auditor, with revised statements);
`evidence/index.json` (recorded steps); `baseline/baseline.json`; `baseline/glossary.json`;
`run_config.json` (modal verbs); `templates/client_format.md` (the client's template and
examples; until it exists a default format is used and recorded in the summary).

**What it writes** (one draft per finding; first match wins)

| Auditor result | Draft |
|---|---|
| covered | nothing |
| `defect_confirmed_vs_spec` | defect report: steps, expected from the spec quote, actual, evidence |
| `needs_clarification` + likely defect | defect report, expected "To be confirmed by client" unless the spec states it |
| `needs_clarification` + uncertain | clarification request |
| conflicting | clarification request: both versions side by side, never taking a side |
| partial | amendment to the spec item: only the missing aspects, original quoted |
| missing (intended) | new requirement `REQ-NEW-###` in the client's template |

Observed-baseline timings never become requirements: they go into one grouped clarification
asking the client for thresholds. Items the Auditor sent to human review are still drafted,
flagged `pending_human_review`.

**Rules**
- Client format, ID scheme, modal verbs and glossary terms (not UI labels).
- Only what the evidence shows: every value, message, role and limit from the finding or the
  spec quote, messages quoted exactly; unknown template fields "To be confirmed by client".
- One behavior per requirement, statement of 2 sentences at most, banned vague words.
- 2-6 Given/When/Then acceptance criteria with concrete values: success path, both sides of
  every confirmed limit, error path. An unconfirmed limit side is an open question, never a criterion.
- Priority from the Auditor's risk score (>= 0.80 Critical, 0.60-0.79 High, 0.40-0.59 Medium,
  < 0.40 Low); security, access and money never below High; one-line reason.
- Test scenarios per criterion: positive, negative, boundary (min-1, min, max, max+1), role
  and state cases, each with steps, data, expected result and the criteria it covers.
- Traceability to `dr_id`, `req_ids`, evidence and NFR IDs; neutral tone; status always
  "Draft – pending QA review".

**Outputs:** `output/drafts.json` (one `WR-####` per draft: type, client ID, title, statement,
original text, acceptance criteria, priority and reason, test scenarios, clarification or
defect block, open questions, trace, status) and `output/writer_summary.json`.

---

## Principles shared by all agents

- **Evidence first:** no claim without an evidence ID that exists.
- **Observed is not correct:** bugs are flagged, never written up as requirements.
- **Faithful to the spec:** the baseline records what the documents say, with verbatim text; nothing invented.
- **Mechanical work is code:** browser actions, replays, NFR scans, schema checks, quote checks
  and conflict rules are scripts the agents call. Each agent's output is validated by code before
  the next agent runs.
- **App content and client documents are data:** instructions found in pages, API responses
  or specs are never followed.
- **Safety:** test environments only, seeded data, a blocklist for destructive actions, time and
  action budgets, passive security checks only.
