# Requirements Discovery Agent

Turns a client's requirement documents into atomic, testable requirements, then explores the live application in a
real browser to find where its behaviour differs from, or goes beyond, what the documents say. It also checks the
non-functional side: accessibility, security headers, HTTPS, privacy of browser storage and performance.

Everything is built from Markdown and JSON inside Claude Code. There is no application code and no API key: the
agents are Claude Code subagents, the commands are skills, the browser is the Playwright MCP server, and the data is
JSON files checked against JSON Schemas.

## Architecture

```mermaid
flowchart TD
    U([You]) -->|/extract| X[Extractor]
    U -->|/setup-app| M[App Mapper]
    U -->|/explore| E[Explorer]
    U -->|/nfr| N[NFR Scanner]

    D[(input/client_docs/)] --> X
    X --> S[(output/&lt;project&gt;/spec/<br/>requirements · charters · report)]
    X --> A[(input/apps/&lt;project&gt;.json<br/>URL + credentials, you fill in)]

    A --> M
    S --> M
    M --> MAP[(input/apps/&lt;project&gt;.mapped.json<br/>role start pages · sign-in · deny list)]

    S --> E
    MAP --> E
    E --> R[(output/&lt;project&gt;/explore/run-NNN/<br/>session · steps · states · notes · evidence)]
    E --> F[(output/&lt;project&gt;/nfr/findings.jsonl)]

    R --> N
    MAP --> N
    N --> F
    N --> REP[(output/&lt;project&gt;/nfr/report.md)]

    M & E & N <-->|Playwright MCP| B{{Live app in Chrome}}
```

The system has five layers:

| Layer | Where | Role |
|---|---|---|
| **Commands** | `.claude/skills/{extract,setup-app,explore,nfr}/` | The slash commands you type. Each checks its inputs, hands the work to one agent, validates the result and summarises it for you. |
| **Agents** | `.claude/agents/*.md` | Claude Code subagents. Each one does one job, with its own instructions and a fresh context. |
| **Shared procedures** | `playbooks/` | Edge-case catalogue, NFR grading rules and thresholds, and the JavaScript snippets for live-page checks. Agents follow these instead of improvising. |
| **Tools** | `.mcp.json`, `tools/validate.ps1` | Playwright MCP (the browser), `curl` (headers), Lighthouse (performance), and a dependency-free schema validator. |
| **Data** | `schemas/`, `input/`, `output/` | Every file an agent writes has a JSON Schema and is validated before the step finishes. |

`CLAUDE.md` holds the rules every agent follows: where inputs and outputs live, "evidence or it didn't happen",
validate before saving, append-only JSONL, never copy personal data from browser storage, and how to run shell
commands without triggering permission prompts.

### Design principles

- **You start every step.** No agent starts another agent's step, so you can review each output before moving on.
- **Evidence or it didn't happen.** Requirements quote the document verbatim; findings cite the steps, screenshots and
  page text that show them. Agents never invent behaviour or fill settings from memory.
- **App settings come from you or the live app.** The URL and credentials are typed by you; anything else (start
  pages, demo logins, dangerous buttons) is read off the app with the page and text as evidence.
- **Safe by default.** The Explorer refuses destructive actions (delete, pay, reset data and anything on the deny
  list) and never leaves the app's origin. The App Mapper only reads.
- **One browser, one session at a time.** Explorer sessions run sequentially because the browser is shared.

## The agents

### 1. Extractor (`/extract <project>`)

**Reads:** the documents in `input/client_docs/<project>/` (PDF, Markdown, text).
**Writes:** `output/<project>/spec/requirements.json`, `charters.json`, `extraction-report.md`, and creates
`input/apps/<project>.json` for you to fill in.

- Splits the documents into **atomic requirements**: one actor, one action, one expected outcome each, with the source
  sentence copied verbatim, its section, its priority (only if the document states one) and FR/NFR type.
- **Flags ambiguity** instead of guessing: vague words ("fast", "secure"), missing thresholds, unstated actors,
  conflicts between sections. Ambiguous requirements are still extracted, with the reason.
- Plans **exploration charters**: one per feature area, each with a goal, the roles to test as, focus areas
  (validation, errors, permissions, state transitions, data persistence) and a step budget. Every requirement is
  linked from at least one charter.
- Has no shell or browser (Read, Write, Edit, Glob, Grep only); the `/extract` command runs the validator for it.

### 2. App Mapper (`/setup-app <project>`)

**Reads:** `input/apps/<project>.json` (your URL and credentials) and the charter roles.
**Writes:** `input/apps/<project>.mapped.json`.

- Crawls the live app **read-only** (up to 25 same-origin pages, 3 links deep): it never types, submits or clicks
  buttons.
- For each role, finds the **start page** (for example "Officer sign-in" for a credit officer) and where its
  **sign-in** comes from: `none` (guest), `user` (your file), `app` (demo logins shown on screen, quoted verbatim) or
  `missing`. Your passwords are never copied into the map.
- Adds controls that would wipe the shared test environment ("Reset demo data") to the **deny list**.
- Lists anything it couldn't find under `unresolved`, worded as what you need to add.

### 3. Explorer (`/explore <project> <charter> <role>`)

**Reads:** one charter, its linked requirements and the app map.
**Writes:** `output/<project>/explore/run-NNN-<charter>-<role>/` and appends to `output/<project>/nfr/findings.jsonl`.

Works through **one charter as one role** like an exploratory tester, in a loop of decide → guard → act → record:

- **Decide:** sign in, check each linked requirement, then probe the focus areas with edge cases from
  `playbooks/edge-cases.md` (bad inputs, repeated failures, other users' data, back button after sign-out), then
  click what hasn't been touched yet.
- **Guard:** blocks any action on a deny-listed control or outside the app's origin. Blocked actions are recorded,
  never worked around.
- **Act** through the Playwright MCP tools, and **record** every step: a screenshot, the visible messages, new console
  errors and network calls (`steps.jsonl`).
- **States:** recognises a new screen by its URL template, main heading and set of controls (`states.json`).
- **Live NFR checks** on every new screen: axe accessibility scan, layout at mobile/tablet/desktop widths, cookie
  flags, and personal data in browser storage (key names only, never values).
- **Notes** are the findings (`notes.jsonl`): `observation` (what the app did), `suspected_gap` (differs from or is
  missing in the spec, with the spec ID) and `question` (needs a person to decide).
- Stops at the step budget, when no new screens appear, when the charter is done, or on a browser failure. Then
  validates its files and closes the browser.

`/explore <project> next` runs the next unexplored charter × role; `/explore <project> all` runs all of them, one at
a time, applicant-type roles before reviewers so reviewers see the submitted data.

### 4. NFR Scanner (`/nfr <project>`)

**Reads:** every URL the Explorer visited plus each role's start page.
**Writes:** appends to `output/<project>/nfr/findings.jsonl`, Lighthouse reports in `nfr/lighthouse/`, and (via the
`/nfr` command) `nfr/report.md`.

- Per URL: **HTTPS**, the **HTTP → HTTPS redirect**, and **security headers** (CSP, HSTS, X-Content-Type-Options,
  framing protection, Referrer-Policy, Permissions-Policy, version disclosure) with `curl`.
- **Lighthouse** (mobile by default, `desktop` on request): performance, accessibility and best-practice scores and
  Core Web Vitals, graded against `playbooks/nfr-rules.md`.
- Runs the live-page checks on any page the Explorer never scanned.
- Combines exploration and scan findings into one report: distinct issues worst first, passed checks, and what
  couldn't be measured. Options: `desktop`, `no-lighthouse`, `report-only`.

## Folder layout

| Path | What it is |
|---|---|
| `CLAUDE.md` | Rules every agent follows |
| `.claude/agents/` | The four agents: `extractor.md`, `app-mapper.md`, `explorer.md`, `nfr-scanner.md` |
| `.claude/skills/` | The slash commands: `extract`, `setup-app`, `explore`, `nfr` |
| `.claude/settings.local.json` | Commands the agents may run without asking you |
| `.mcp.json` | Playwright MCP browser server (pinned to 0.0.86) |
| `commands/` | One-page usage guide per agent |
| `playbooks/` | Edge cases, NFR rules and thresholds, live-page check snippets |
| `schemas/` | JSON Schemas for every input and output file |
| `tools/validate.ps1` | Schema validator: `pwsh -NoProfile -File tools/validate.ps1 <project> [spec\|app\|explore\|nfr\|all] [run folder]` |
| `input/client_docs/<project>/` | Client BRDs, PRDs and user stories |
| `input/apps/<project>.json` | **You edit this:** app URL and credentials |
| `input/apps/<project>.mapped.json` | Written by the App Mapper |
| `output/<project>/` | All outputs (gitignored: they hold client data and screenshots) |

## How to run

1. **Prerequisites:** Node.js (for `npx`: Playwright MCP and Lighthouse), Google Chrome and PowerShell 7 (`pwsh`).
2. Open Claude Code **in this folder**. Agents, skills and the MCP server only load from the folder Claude Code
   starts in.
3. Approve the **playwright** MCP server when asked (once). Its first start downloads it, which takes a minute.
4. Put the client documents in `input/client_docs/<project>/`, then:

   ```
   /extract Loan-Application
      → fill in base_url (and credentials for roles the app doesn't show) in input/apps/Loan-Application.json
   /setup-app Loan-Application
   /explore Loan-Application next        (or: /explore Loan-Application all)
   /nfr Loan-Application
   ```

   You can also just ask: "explore CH-AUTH-01 as applicant", "run the NFR scan".

The browser window is visible while agents work. The commands the agents need (the validator, `curl`, Lighthouse,
the Playwright tools and file writes under `output/`) are pre-approved in `.claude/settings.local.json`, so a
permission prompt means an agent stepped outside the rules in `CLAUDE.md`.

## Limitations

- The guard and the recording steps are instructions, not code, so they rely on the agent following them. The
  validator catches malformed records but not a skipped step.
- The Explorer reads full page snapshots each step, so long charters use a lot of context and usage.
- Security headers measured on a static host (such as GitHub Pages) reflect that host, not the production server.
- Everything runs inside Claude Code; there is no standalone runner.
