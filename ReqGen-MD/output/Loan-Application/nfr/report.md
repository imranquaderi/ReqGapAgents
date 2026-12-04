# NFR report: Loan-Application

Generated 2026-12-04 from `output/Loan-Application/nfr/findings.jsonl`. It has 99 records: 45 from `explore run-001` and 54 from `nfr-scan 2026-12-04`.

**11 distinct issues** (1 critical, 2 serious, 5 moderate, 3 minor) and **18 distinct checks passed**.

URLs scanned for HTTPS, headers and Lighthouse (mobile):
- `https://a-yadav-bakki.github.io/Loan-Application-Approval-System-BA-case-study/index.html`
- `https://a-yadav-bakki.github.io/Loan-Application-Approval-System-BA-case-study/applicant.html`
- `https://a-yadav-bakki.github.io/Loan-Application-Approval-System-BA-case-study/officer.html`

All three URLs already had live-page checks during exploration (`nfr_scanned: true`), so no extra live-page checks were needed.

## Counts

### By category (records)

| Category | Failed | Passed |
|---|---|---|
| security | 19 | 15 |
| accessibility | 6 | 14 |
| performance | 3 | 15 |
| reliability | 3 | 0 |
| compatibility | 0 | 21 |
| other | 0 | 3 |

### By severity

| Severity | Records | Distinct issues |
|---|---|---|
| critical | 1 | 1 |
| serious | 7 | 2 |
| moderate | 14 | 5 |
| minor | 9 | 3 |
| info (passed) | 68 | 18 checks |

## Issues (worst first)

| Severity | Category | Check | Summary | Rule | Where |
|---|---|---|---|---|---|
| critical | accessibility | axe | Form elements must have labels (1 element: `#mobileRO`), WCAG 4.1.2 | `label` | 1 state (S3): applicant.html |
| serious | security | client_storage | Personal data in browser storage: Indian mobile number and PAN in `localStorage.laas.apps.v1`; Indian mobile number also in `sessionStorage.laas.applicant.session` (values not recorded) | `pii-in-client-storage` | 4 states (S1, S3, S5, S7): applicant.html, officer.html, index.html |
| serious | security | headers | Content-Security-Policy header missing | `csp` | index.html, applicant.html, officer.html |
| moderate | accessibility | axe | axe run found 1 violation per state | `axe-run` | 3 states (S3, S4, S6): applicant.html |
| moderate | accessibility | axe | Heading levels should only increase by one (`h3`) | `heading-order` | 2 states (S4, S6): applicant.html |
| moderate | security | headers | X-Content-Type-Options header missing (nosniff not set) | `x-content-type-options` | index.html, applicant.html, officer.html |
| moderate | security | headers | No X-Frame-Options and no CSP frame-ancestors, so the page can be framed | `clickjacking` | index.html, applicant.html, officer.html |
| moderate | performance | lighthouse | First Contentful Paint needs improvement (mobile): 2119 ms index, 1877 ms applicant, 1852 ms officer (good is 1800 ms or less) | `fcp:mobile` | index.html, applicant.html, officer.html |
| minor | security | headers | Referrer-Policy header missing | `referrer-policy` | index.html, applicant.html, officer.html |
| minor | security | headers | Permissions-Policy header missing | `permissions-policy` | index.html, applicant.html, officer.html |
| minor | reliability | lighthouse | Browser errors logged to the console: 404 on `https://a-yadav-bakki.github.io/favicon.ico` | `best-practice:errors-in-console` | index.html, applicant.html, officer.html |

Note: the app is hosted on GitHub Pages (`Server: GitHub.com`). The host sets the response headers, so the app cannot change CSP, nosniff, framing, Referrer-Policy or Permissions-Policy there. These need checking again on the production host.

## Passed checks

**Security**
- `https`: all 3 URLs are served over HTTPS (200).
- `http-redirect`: `http://` answers 301 with the matching `https://` Location on all 3 URLs.
- `hsts`: `Strict-Transport-Security: max-age=31556952` (about 1 year) on all 3 URLs.
- `version-disclosure-server`: `Server: GitHub.com`, no version number. No `X-Powered-By` or `X-AspNet-Version` header was sent.
- `cookies`: no cookies set (states S1, S5, S7, read through `context.cookies()`).

**Accessibility**
- `axe-run`: 0 violations on 4 states (S1, S2, S5, S7).
- `target-size:mobile`: every interactive target is at least 24x24 px on all 7 states.
- `score:accessibility:mobile`: Lighthouse accessibility score 1.00 on all 3 URLs.

**Compatibility**
- `no-horizontal-scroll:mobile`, `:tablet` and `:desktop`: no horizontal scroll at 390, 768 or 1280 px on all 7 states.

**Performance (Lighthouse mobile)**
- `score:performance:mobile`: 0.96 index, 0.98 applicant, 0.98 officer.
- `lcp:mobile`: 2119 / 1877 / 1852 ms (good is 2500 ms or less).
- `cls:mobile`: 0 on all 3.
- `tbt:mobile`: 0 ms on all 3.
- `speed-index:mobile`: 3367 / 1982 / 1852 ms (good is 3400 ms or less; index.html is close to the limit).

**Other**
- `score:best-practices:mobile`: 0.96 on all 3 URLs. The 0.04 shortfall is the favicon 404 listed under Issues.

## Not measured

- **Lighthouse desktop:** not requested, so only the mobile preset was run.
- **axe `color-contrast`:** axe could not decide it (*incomplete*) on states S4 and S6 (applicant.html). It needs a manual check.
- **State S8 (`about:blank`):** not a web URL, so it was skipped.
- **Roles `system_administrator` and `credit_risk_manager`:** the app map has no `start_path` for either role, because no page in the prototype names them. No pages for these roles were scanned.
- **Lighthouse errors:** none. All 3 runs finished without a `runtimeError`.

Evidence: the Lighthouse reports are `output/Loan-Application/nfr/lighthouse/1-mobile.json` (index), `2-mobile.json` (applicant) and `3-mobile.json` (officer). Live-page evidence is in `output/Loan-Application/explore/run-001-CH-AUTH-01-applicant/evidence/`.
