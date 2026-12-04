# Extractor (Phase 1)

Reads the client documents and writes atomic requirements, ambiguity flags and exploration charters.

## Command

```
/extract                      # default project: Loan-Application
/extract Loan-Application
```

You can also just ask: `extract requirements for Loan-Application`

## Input

`input/client_docs/Loan-Application/` (currently `Loan_Application_Approval_System_BRD_v1.0.pdf`)

To add a new client document, drop it into that folder and run `/extract` again.

## Output

| File | Contents |
|---|---|
| `output/Loan-Application/spec/requirements.json` | Atomic spec requirements |
| `output/Loan-Application/spec/charters.json` | Exploration charters (IDs like `CH-AUTH-01`). The Explorer needs this file |
| `output/Loan-Application/spec/extraction-report.md` | Counts, ambiguous items, coverage check |

## Next

Run `/explore`. Find the charter IDs in `charters.json` or `extraction-report.md`.
