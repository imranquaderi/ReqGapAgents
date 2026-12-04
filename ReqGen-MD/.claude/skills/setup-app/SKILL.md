---
name: setup-app
description: Run the App Mapper - reads the URL and credentials in input/apps/<project>.json, maps the live app's role start pages, sign-in details and dangerous controls, and writes input/apps/<project>.mapped.json for the Explorer and NFR Scanner. Use for "set up the app", "map the app", or after filling in the URL.
argument-hint: "[project]"
---

# /setup-app

Project: `$ARGUMENTS` (default `Loan-Application`).

1. Need `output/<project>/spec/charters.json`. If it's missing, tell the user to run `/extract <project>` first.
2. Read `input/apps/<project>.json`. If it's missing or `base_url` is empty, tell the user to fill in `base_url`
   (and credentials for any role whose sign-in the app doesn't display) in that file, and stop. Never fill these
   values yourself.
3. Delegate to the **app-mapper** subagent with the task: `Map the app for project <project>.`
4. Run `pwsh -NoProfile -File tools/validate.ps1 <project> app`, and close the browser (`browser_close`) in case the
   mapper left it open.
5. Relay: each role with its start page and where its sign-in came from (`none`/`user`/`app`/`missing`), the deny
   entries, the validator result, and the unresolved list as what to add to `input/apps/<project>.json`. If roles are
   unresolved, say to re-run `/setup-app <project>` after filling them in. Otherwise suggest
   `/explore <project> <first charter> <role>`.
