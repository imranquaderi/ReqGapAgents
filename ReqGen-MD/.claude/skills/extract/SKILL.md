---
name: extract
description: Run the Extractor on a project's client documents - atomic requirements, ambiguity flags, exploration charters, and the user's app file with the roles. Use when the user asks to extract requirements or process client docs.
argument-hint: "[project]"
---

# /extract

Project: `$ARGUMENTS` (default `Loan-Application`).

1. Check that `input/client_docs/<project>/` exists and has documents. If not, tell the user where to put them and stop.
2. Delegate to the **extractor** subagent with the task: `Extract requirements and charters for project <project>.`
   It also creates or updates the user's app file `input/apps/<project>.json` with the charter roles.
3. The extractor has no shell, so validate its files yourself: `pwsh -NoProfile -File tools/validate.ps1 <project> spec`
   and `pwsh -NoProfile -File tools/validate.ps1 <project> app`. If either lists invalid records, send them back to
   the extractor to fix, then run it again.
4. Relay its summary to the user: documents, requirement count (ambiguous), areas, charters, skipped files, the
   validator result, and the path `output/<project>/spec/extraction-report.md`.
5. **Next step.** Don't run the App Mapper. Tell the user to fill in `base_url` in `input/apps/<project>.json`, plus
   `username`/`password`/`notes` for any role whose sign-in details the app doesn't show on screen (if `base_url` is
   already filled, just say to check it), then run `/setup-app <project>`.
