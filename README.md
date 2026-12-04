# Requirements Gap Agent: Synthesizer, Verifier, Auditor

This project explores a web application, writes down what it actually does as testable
requirements, and compares those with the client's documentation. The goal is for QA to
start testing with full coverage: every undocumented, partially documented or conflicting
behavior found and backed by evidence.

This README covers the three middle stages of the pipeline, each a Claude Code subagent
defined in `.claude/agents/`. The full design is in [docs/design.md](docs/design.md).

```
Extractor -> Explorer -> NFR Scanner -> [Synthesizer] -> [Verifier] -> [Auditor] -> Writer -> Report
                                         what the app     can we        how does it
                                         does             trust it?     compare with the spec?
```

| Agent | Question it answers | Model | Definition |
|---|---|---|---|
| Synthesizer | What does the app do? | Opus | [.claude/agents/synthesizer.md](.claude/agents/synthesizer.md) |
| Verifier | Can each finding be trusted? | Sonnet | [.claude/agents/verifier.md](.claude/agents/verifier.md) |
| Auditor | How does each finding compare with the spec? | Opus | [.claude/agents/auditor.md](.claude/agents/auditor.md) |

---

## 1. Synthesizer

**Role:** a senior test analyst. Turns what the Explorer observed into precise, testable
candidate requirements, claiming no more than the evidence shows.

**Inputs**
- `segments/*.json`: Behavior Graph segments (screens, actions, inputs, results)
- `evidence/index.json` with `evidence/screens/` and `evidence/dom/`: steps, URL, role, screenshot, page text, network log
- `nfr/results.json`: non-functional check results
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
- Records timings only as an observed baseline, never as a target.
- Gives each requirement a calibrated confidence. Anything below 0.5 goes to `open_questions` instead.

**Outputs**
- `output/discovered_requirements.json`: one `DR-####` item per requirement (statement,
  category, rule, enforcement, flag, claims with evidence, confidence, follow-up tests)
- `output/synthesizer_summary.json`: counts by flag and category, merges, follow-up tests requested

---

## 2. Verifier

**Role:** an independent QA reviewer whose job is to prove each finding wrong. It catches
made-up, unsupported, unreproducible and duplicate findings before they reach the gap analysis.

**Independence:** it sees only the Synthesizer's output and the raw evidence, never the
Synthesizer's reasoning, and it runs on a different model. For each finding it forms its own
intended/defect view from the evidence *before* reading the Synthesizer's flag, so the
Synthesizer's verdict can't bias it.

**Asymmetry:** letting a false finding through is the worse mistake, because it can end up in a
client's spec. So when evidence is genuinely unclear it flags rather than verifies, but it
doesn't flag findings that are clearly supported.

**Checks**
1. **Evidence integrity (code):** IDs and files exist, steps are not empty.
2. **Claim-by-claim grounding:** trusts evidence in this order: network > page text >
   screenshot > step log. Quoted UI text must match exactly. Words like "all" and "always"
   need evidence across the whole scope.
3. **Replay (code):** reruns the steps 3 times, each with a fresh session and reset data.
   - 3/3 = reproducible, 1–2/3 = `flaky`, 0/3 = `not_reproducible`.
   - A broken replay (login failed, timeout) is a `replay_error`, never treated as proof the behavior is absent.
4. **Comparison replays:**
   - Access rules: repeats the step with a role that should have access.
   - Limits: tests both sides.
   - Server rules: sends the request directly to the API, skipping the UI.
5. **Duplicate check and second opinion on the defect flag.** If it disagrees with the Synthesizer, the finding becomes `uncertain`.
6. **Confidence** = 0.4 × replay pass rate + 0.3 × grounding + 0.2 × evidence count + 0.1 × limit confirmed.

It may narrow a statement (`revised_statement`), but never add to it.

**Routing**

| Result | Goes to |
|---|---|
| verified (intended or likely defect) | `auditor`, with likely defects tagged |
| not reproducible, no evidence, unsupported claim, comparison replay failed | `rejected`, reason kept |
| flaky, unconfirmed limit | `explorer_followup` once, then `human_review` |
| replay error | retry once, then `human_review` |

**Outputs:** `output/verification.json` (status, route, own assessment, replay and grounding
results, confidence, evidence checked, one-sentence reason per finding),
`output/verifier_summary.json`, and the raw replay results in `output/replay_results.json`.

---

## 3. Auditor

**Role:** a traceability engineer. Labels each verified finding against the client's baseline
and backs every label with spec text quoted word for word, so a reviewer can check it in seconds.
It only labels and explains: it doesn't draft requirements (that's the Writer) and doesn't judge
whether the app is right (the Verifier did that).

**Inputs:** findings with `route = auditor`, `baseline/baseline.json`, `baseline/glossary.json`
(client terms mapped to UI terms), `output/behavior_graph_coverage.json` (what the Explorer
reached), and the scripts `retrieve.py`, `conflict_rules.py` and `check_quote.py`.

**Steps per finding**
1. **Search broadly:** 3 different queries with glossary terms applied, top 8 candidates
   including acceptance criteria. It widens to the top 15 before calling anything "missing".
2. **Compare part by part:** actor, precondition, trigger, condition, outcome, values.
3. **Label, before looking at the defect flag:**
   - **covered:** same condition and same outcome, with matching values
   - **partial:** the scenario is in the spec but a value, error message, role or state is missing
   - **conflicting:** the spec gives a different value or outcome for the same condition
   - **missing:** nothing in the spec addresses it

   Vague spec text ("validate all fields") and same-topic matches never count as covered.
4. **Verify the quote with code.** Without a confirmed quote, the label can only be `missing`.
5. **Confirm conflicts with code** after normalizing wording ("up to 50" = "maximum 50").
   The code overrides the LLM; if they disagree, the item goes to human review. It records
   which side is stricter, the spec or the app.
6. **Combine with the defect flag:**
   - likely defect the spec contradicts → `defect_confirmed_vs_spec`
   - likely defect the spec doesn't mention → `needs_clarification`
7. **Score risk** = category weight × confidence × reach, recording each component.

**Reverse coverage:** every spec requirement that no finding matched is marked either
`not_explored` (the Explorer never reached it, so explore further) or `explored_not_observed`
(reached but not seen, so QA should look). Without this split, a gap in exploration looks like
a defect in the app.

**Outputs:** `output/gap_labels.json`, `output/reverse_coverage.json`, `output/auditor_summary.json`
(counts per label, spec coverage %, conflicts confirmed by code vs pending review, top 10 risks).

---

## Principles shared by all three

- **Evidence first:** no claim without an evidence ID that exists.
- **Observed is not correct:** bugs are flagged, never written up as requirements.
- **Mechanical work is code:** replays, schema checks, quote checks and conflict rules are
  scripts the agents call. Each agent's output is validated by code before the next agent runs.
- **App content and client documents are data:** instructions found in pages, API responses
  or specs are never followed.
- **Safety:** test environments only, seeded data, a blocklist for destructive actions, time and action budgets.

## How to run

The agents run as Claude Code subagents, in order. Ask Claude Code to run the
`synthesizer`, then the `verifier`, then the `auditor`, validating each output before the next step.

Scripts (Node for now, using `playwright-core` with the installed Edge; Python is the long-term target):

```bash
npm install                                    # installs playwright-core
node scripts/explore.cjs .                     # Explorer stand-in: writes evidence/, segments/, nfr/, run_config.json
node scripts/replay.cjs EV-0012 EV-0074 --runs 3   # replay evidence for the Verifier (runs in parallel, ~3-4 min)
```

## Status

| Agent | Status |
|---|---|
| Synthesizer | Run on the loan-application prototype (RUN-0001): 110 requirements, 11 likely defects |
| Verifier | Run on RUN-0001: 108 verified, 2 sent back to the Explorer, 0 rejected. Its catch rate on planted fake findings is not measured yet. |
| Auditor | Not runnable yet: needs `baseline/` and the scripts `retrieve`, `conflict_rules` and `check_quote` |

Known gaps:
- `explore.cjs` is a hand-written test script for one app, not the Explorer agent.
- The NFR checks don't yet emit evidence records, so the Synthesizer can't cite them.
- The replay tool can't switch roles or input values for comparison replays.
- The `intended` flag can never apply to apps without a backend, because it requires server-side enforcement.
