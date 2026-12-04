# Requirements Discovery Agent

This folder holds four agents (Extractor, App Mapper, Explorer, NFR Scanner) built only from Markdown and JSON,
with **no application code and no API key**:

- **Agents** are Claude Code subagents in `.claude/agents/*.md`.
- **Entry points** are skills (slash commands) in `.claude/skills/`.
- **The browser** is the Playwright MCP server configured in `.mcp.json`.
- **Data** is JSON / JSONL files in `output/` whose shapes are defined in `schemas/`.
- **Shared procedures** (edge-case catalogue, NFR checks and thresholds) are in `playbooks/`.

**Stay inside this folder.** Never read from or write to anything outside it, including sibling folders under
`../`.

## Inputs

| What | Where |
|---|---|
| Client BRD/PRD/user stories | `input/client_docs/<project>/` |
| App URL and credentials (the user edits this; the Extractor creates it) | `input/apps/<project>.json` (`schemas/app-input.schema.json`) |
| App map: role start pages, sign-in, deny list (App Mapper writes it; Explorer and NFR read it) | `input/apps/<project>.mapped.json` (`schemas/app-map.schema.json`) |

App settings come only from the user's file or from the live app, with evidence. Never fill them from memory, an
earlier session or another app.

All inputs are under this folder's `input/` and all outputs under its `output/`. Never use any other `input/` or
`output/` folder.

## Outputs

```
output/<project>/
  spec/requirements.json        Extractor: atomic spec requirements   (schemas/spec-requirement.schema.json)
  spec/charters.json            Extractor: exploration charters       (schemas/charter.schema.json)
  spec/extraction-report.md     Extractor: counts, ambiguous items, coverage check
  explore/run-NNN-<charter>-<role>/
    session.json                Explorer: run metadata and outcome    (schemas/explore-session.schema.json)
    steps.jsonl                 Explorer: one line per action         (schemas/step.schema.json)
    states.json                 Explorer: unique page states          (schemas/state.schema.json)
    notes.jsonl                 Explorer: findings                    (schemas/note.schema.json)
    evidence/                   screenshots, snapshots, axe output
  nfr/findings.jsonl            NFR checks, passed and failed         (schemas/nfr-finding.schema.json)
  nfr/lighthouse/               Lighthouse JSON reports
  nfr/report.md                 NFR summary
```

## Pipeline

`/extract <project>` → the user fills in `input/apps/<project>.json` → `/setup-app <project>` →
`/explore <project> <charter> <role>` (repeat per charter × role) → `/nfr <project>`

Each step is started by the user. No step starts another agent's step.

## Rules for every agent

- **Evidence or it didn't happen.** Record only what a document said or the app actually showed. Never invent behaviour.
- **Validate before saving.** Every JSON / JSONL record must match its schema in `schemas/`. Check with
  `pwsh -NoProfile -File tools/validate.ps1 <project> [spec|explore|nfr|all] [run folder]` (no dependencies).
- **Append, don't rewrite** `*.jsonl` files. Each line is one complete JSON object.
- **Never copy personal data values** (PAN, Aadhaar, phone, email, card numbers) from browser storage into any
  file. Record only key names and the kind of data found.
- **Keep run numbers unique:** the next explore run number is one more than the highest `run-NNN` folder in
  `output/<project>/explore/`.

## Shell and file commands (avoids permission prompts)

Only commands that start with an allowed prefix (in `.claude/settings.local.json`) run without asking the user.

- **One plain command per call.** The shell already starts in the project root: no `cd`, no `&&` / `;` / `|`
  chains, no shell variables (`S=...`), no heredocs. Make several separate calls instead.
- **Use relative paths** (`output/<project>/...`, `input/...`, `schemas/...`), never absolute ones.
- **Prefer the file tools** (Read, Write, Edit, Glob, Grep) over `cat`, `ls`, `grep`, `echo >`. Write creates any
  missing folders, so `mkdir` isn't needed.
- **Temporary files go in `output/<project>/.tmp/`,** never in the system Temp or session scratchpad folder. This
  overrides Claude Code's default advice to use the scratchpad: reads outside the project are blocked here, so the
  scratchpad always triggers a permission prompt.
- **Browser checks are inline.** Pass JavaScript straight to `browser_evaluate` / `browser_run_code`. Never build
  script files for them.
- Allowed shell commands: `pwsh -NoProfile -File tools/validate.ps1 ...`, `curl ...`, `npx -y lighthouse@13.7.0 ...`,
  and `cp` / `mv` / `Copy-Item` / `Move-Item` whose first path is under `output/`.
