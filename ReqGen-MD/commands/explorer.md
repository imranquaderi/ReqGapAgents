# Explorer (Phase 2)

Explores the live app in a real browser for **one charter as one role**. It records steps, page states and findings,
and runs live-page NFR checks on every new screen.

**Requires:** `/extract` must have run first, because the Explorer reads `spec/charters.json`.

## Command

```
/explore [project] [charter-id | next | all] [role] [keep-data]
```

| Command | What it does |
|---|---|
| `/explore Loan-Application CH-APP-01 Applicant` | One charter as one role |
| `/explore Loan-Application CH-APP-01` | One charter, every configured role it lists |
| `/explore Loan-Application next` | The next charter × role not explored yet |
| `/explore Loan-Application all` | Every unexplored charter × role. Asks you to confirm first |
| `/explore Loan-Application CH-APP-01 "Credit Officer" keep-data` | Keeps the data from the previous session, so the officer can see what the applicant submitted |

The charter IDs above are examples. Use the real IDs from `output/Loan-Application/spec/charters.json`.

You can also just ask: `explore CH-AUTH-01 as Applicant`, `explore the next charter`, `explore everything`

## Roles (from `input/apps/Loan-Application.mapped.json`)

Roles are the charter roles. Their start pages, sign-in details and deny list come from `/setup-app`, which maps
them from the live app plus the URL and credentials you put in `input/apps/Loan-Application.json`. A role whose
start page or sign-in wasn't found is skipped and listed under `unresolved` in the map.

## Rules

- Sessions run **one at a time**, because the browser is shared.
- For a charter with an applicant and a reviewer, run `Applicant` first, then the officer role with `keep-data`.

## Output

`output/Loan-Application/explore/run-NNN-<charter>-<role>/` contains:
`session.json`, `steps.jsonl`, `states.json`, `notes.jsonl`, `evidence/`

## Next

Run `/nfr` when you've finished exploring.
