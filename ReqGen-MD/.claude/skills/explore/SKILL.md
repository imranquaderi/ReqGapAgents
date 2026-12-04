---
name: explore
description: Run the Explorer on the live app - one subagent session per charter x role, with live-page NFR checks on every new screen. Use for "explore CH-XXX as <role>", "explore CH-XXX", "explore the next charter" or "explore everything".
argument-hint: "[project] [charter-id|next|all] [role] [keep-data]"
---

# /explore

Arguments: `$ARGUMENTS`. The default project is `Loan-Application`.

## 1. Work out the sessions

- Need `output/<project>/spec/charters.json`. If it's missing, tell the user to run `/extract <project>` first.
- Configured roles come from the app map `input/apps/<project>.mapped.json` (`roles` + `role_aliases`). If it's
  missing, tell the user to fill in `input/apps/<project>.json` and run `/setup-app <project>`, and stop. A role is
  configured only when its `start_path` is non-empty and `credentials` isn't `missing`; for the others, point to the
  map's `unresolved` list. Never fill app settings from memory or an earlier session.
- Explored so far: each `output/<project>/explore/run-*/session.json` with `status: completed` (charter_id + role).
- Then:
  - **charter + role** → that one session.
  - **charter only** → one session per charter role that's configured; skip the others and say so.
  - **next** → the first charter × configured role not yet explored.
  - **all** → every unexplored charter × configured role. Say how many sessions that is and confirm before starting.
- Order: when a charter has an applicant-type role and a reviewing role (officer, admin), run the applicant first
  and pass **keep data** to the later sessions of that charter, so the reviewer can see what was submitted.

## 2. Run them, one at a time

The browser is shared, so **never run explorer sessions in parallel**. For each session, delegate to the
**explorer** subagent with the task:
`Project <project>. Explore charter <ID> as role "<role>". <"Keep data from the previous session." if applicable> <"Keep the browser open for the next session." if the next session is the same charter with keep data>`

The explorer closes the browser when its session ends unless told to keep it open, so the browser is always closed
once a charter's last session is done. If a session fails before it can close the browser, close it yourself
(`browser_close`) before the next charter.`

After each one, relay its report briefly (steps, states, blocked, NFR issues, suspected gaps first).

## 3. Finish

After the last session, suggest `/nfr <project>` for the per-URL checks (headers, HTTPS, Lighthouse) and the
combined NFR report.
