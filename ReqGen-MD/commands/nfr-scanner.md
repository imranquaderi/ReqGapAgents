# NFR Scanner (Phase 2, per-URL)

For every URL of the project, it checks HTTPS, the HTTP→HTTPS redirect, security headers and Lighthouse performance.
It runs the live-page checks on any page the Explorer never scanned, then writes the combined NFR report.

Best run **after** `/explore`, so it covers every URL the Explorer found.

## Command

```
/nfr [project] [desktop | no-lighthouse | report-only]
```

| Command | What it does |
|---|---|
| `/nfr Loan-Application` | Full scan (Lighthouse mobile preset) and the report |
| `/nfr Loan-Application desktop` | Full scan with the Lighthouse desktop preset |
| `/nfr Loan-Application no-lighthouse` | Headers and HTTPS only (fast) |
| `/nfr Loan-Application report-only` | No scanning. Rebuilds `report.md` from the existing findings |

You can also just ask: `run the NFR scan`, `show the NFR report`, `check security headers`

## Output

| File | Contents |
|---|---|
| `output/Loan-Application/nfr/findings.jsonl` | Every NFR check, passed or failed |
| `output/Loan-Application/nfr/lighthouse/` | Lighthouse JSON reports |
| `output/Loan-Application/nfr/report.md` | NFR summary |

You'll get permission prompts for `curl` and `npx lighthouse`. Choose "always allow".
