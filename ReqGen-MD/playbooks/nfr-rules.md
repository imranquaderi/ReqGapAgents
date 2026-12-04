# NFR rules and thresholds

Every check outcome becomes one line in `output/<project>/nfr/findings.jsonl`
(schema: `schemas/nfr-finding.schema.json`), **whether it passed or failed**. The Auditor needs the passes as
evidence that NFR requirements are met.

Severity scale (from axe): `critical` > `serious` > `moderate` > `minor` > `info`. Use `info` for passed checks.

## Accessibility (check `axe`, category `accessibility`)

- One finding per violated axe rule: `rule_id` = axe rule id, `severity` = axe `impact`,
  summary = `<help> (<n> elements)`. Put the WCAG tags, up to 10 targets and the help URL in `details`.
- Plus one `axe-run` summary finding: passed when there are no violations. Put the violation, pass and incomplete counts in `details`.

## Responsive layout (check `responsive`)

| rule_id | Category | Fails when | Severity |
|---|---|---|---|
| `no-horizontal-scroll:<mobile\|tablet\|desktop>` | compatibility | `scroll_width > inner_width + 1` | moderate |
| `target-size:mobile` | accessibility | any interactive element under 24×24 CSS px (inline text links are exempt; WCAG 2.5.8) | minor |

Viewports: mobile 390×844, tablet 768×1024, desktop 1280×900.

## Cookies (check `cookies`, category `security`)

One finding per cookie, `rule_id` = `cookie-flags:<name>`:
- missing `Secure` on an HTTPS page → serious
- `SameSite=None` without `Secure` → serious
- missing `HttpOnly` → moderate
- `SameSite` not set or `None` → minor

No cookies at all → one passed `cookies` finding: "No cookies set".

## Browser storage (check `client_storage`, category `security`)

| rule_id | Fails when | Severity |
|---|---|---|
| `pii-in-client-storage` | email, PAN, Aadhaar, Indian mobile or card number found in localStorage/sessionStorage | serious |
| `token-in-client-storage` | a JWT (`eyJ...`) in storage | moderate |

Report only the **kinds** found and the **key names**, never the values. Numbers must stand alone. A digit run
that follows a decimal point, or continues into another digit group, isn't an ID. This rules out false matches
such as `21661.058362840147` or ms timestamps.

## HTTPS (check `https`, category `security`)

| rule_id | Fails when | Severity |
|---|---|---|
| `https` | page served over plain HTTP | critical |
| `http-redirect` | the `http://` version doesn't answer 301/302/307/308 with an `https://` Location | serious |

## Security headers (check `headers`, category `security`)

| rule_id | Passes when | Severity if failed |
|---|---|---|
| `hsts` | `Strict-Transport-Security` with max-age ≥ 15552000 (180 days); HTTPS only | serious if missing, moderate if short |
| `csp` | `Content-Security-Policy` present and its script-src/default-src has no `'unsafe-inline'`, `'unsafe-eval'` or `*` | serious if missing, moderate if weak or report-only |
| `x-content-type-options` | `X-Content-Type-Options: nosniff` | moderate |
| `clickjacking` | `X-Frame-Options` DENY/SAMEORIGIN, or CSP `frame-ancestors` | moderate |
| `referrer-policy` | header present | minor |
| `permissions-policy` | header present | minor |
| `version-disclosure-<header>` | fails when `Server`, `X-Powered-By` or `X-AspNet-Version` contains a version number | minor |

## Performance (check `lighthouse`)

Category scores, `rule_id` = `score:<category>:<mobile|desktop>`. Passed ≥ 0.90, moderate below 0.90, serious
below 0.50. The performance score has category `performance`, accessibility has `accessibility`, best-practices has `other`.

Metrics, `rule_id` = `<metric>:<form factor>`, category `performance`:

| Metric (Lighthouse audit) | rule | Good ≤ | Poor > |
|---|---|---|---|
| largest-contentful-paint | `lcp` | 2500 ms | 4000 ms |
| cumulative-layout-shift | `cls` | 0.1 | 0.25 |
| total-blocking-time | `tbt` | 200 ms | 600 ms |
| first-contentful-paint | `fcp` | 1800 ms | 3000 ms |
| speed-index | `speed-index` | 3400 ms | 5800 ms |

Good → passed / info. Between the two → "needs improvement" / moderate. Above poor → serious.

Best-practices audits with `scoreDisplayMode: binary` and `score: 0` → `best-practice:<audit id>`, category `reliability`, minor.
