---
name: nfr
description: Run the NFR Scanner's per-URL checks (HTTPS, security headers, Lighthouse) and write the combined NFR report, or just show the report. Use for "run the NFR scan", "NFR report", "check performance/security headers".
argument-hint: "[project] [desktop|no-lighthouse|report-only]"
---

# /nfr

Arguments: `$ARGUMENTS`. The default project is `Loan-Application`.

1. Pass the options through: `desktop` (Lighthouse desktop preset), `no-lighthouse` (headers only, fast), or
   `report-only` (no scanning, just rebuild `report.md` from the existing findings).
2. Delegate to the **nfr-scanner** subagent with the task: `Project <project>. <options>`.
3. Save the text between `---- report.md ----` and `---- end report.md ----` in the scanner's reply as
   `output/<project>/nfr/report.md` (Write tool, overwriting the old one). The scanner never writes it itself. If the
   markers are missing, say the report is missing.
4. Run `pwsh -NoProfile -File tools/validate.ps1 <project> nfr` and close the browser (`browser_close`) in case the
   scanner left it open.
5. Relay the headline, the counts by severity and the top issues, the validator result, and point to
   `output/<project>/nfr/report.md`.
