# Extraction report: Loan-Application

## Documents
- Processed: `Loan_Application_Approval_System_BRD_v1.0.pdf` (10 pages; marked "Draft for review - Not a client-approved specification")
- Skipped: none

Notes on scope:
- Extracted: sections 6 (role responsibilities not already stated as BRs), 7 (BR-001 to BR-043), 8 (business rules), 9 step 7, 10 (statuses), 11 (NFRs), 12 (integrations adding new behaviour), 13 (acceptance criteria), and objectives BO-01 and BO-02.
- Not extracted: executive summary, background, scope lists, stakeholders, BO-03/05/06 (restate BR-018/BR-035/BR-042), BO-04 (business KPI, not app behaviour), process-flow steps that restate BRs, assumptions, open questions (used as ambiguity reasons), approval table, appendix.
- Section 8 states its thresholds are "illustrative values ... must be confirmed by the business before production use". Treat ELIG, EVAL-013..016 and DEC-004..008 values as provisional.
- The currency symbol in section 8 did not extract from the PDF (shown as "■"). It is kept verbatim in `original_text` and left out of the outcome fields.

## Totals
- Requirements: 142
- FR / NFR: 127 / 15 (security 2, performance 5, reliability 2, usability 1, compatibility 2, other 3)
- Ambiguous: 63

## Count per feature area
| Area | Code | Count |
|---|---|---|
| Authentication | AUTH | 6 |
| Loan Application | APP | 18 |
| KYC | KYC | 3 |
| Documents | DOC | 4 |
| Credit Evaluation | EVAL | 20 |
| Eligibility Rules | ELIG | 11 |
| Loan Decision | DEC | 13 |
| Credit Officer Review | REV | 20 |
| Application Tracking | TRACK | 14 |
| Notifications | NOTIF | 5 |
| Administration | ADMIN | 12 |
| Audit and Reporting | AUDIT | 7 |
| Non-Functional | NFR | 9 |

## Count per priority
| Priority | Count |
|---|---|
| High | 55 |
| Medium | 3 |
| null (not stated) | 84 |

## Ambiguous requirements
| ID | Reason |
|---|---|
| SPEC-AUTH-003 | Authorization boundary for customer information not stated |
| SPEC-AUTH-005 | Registration listed but no registration flow described |
| SPEC-APP-008 | Min/max loan amount undefined (OQ-01) |
| SPEC-APP-009 | Allowed tenure values not stated |
| SPEC-APP-010 | EMI formula and interest rates undefined (OQ-02) |
| SPEC-APP-012 | Pre-check content and result not stated |
| SPEC-APP-014 | Mandatory personal fields not enumerated |
| SPEC-APP-015 | Mandatory employment fields not enumerated |
| SPEC-APP-016 | Mandatory loan fields not enumerated |
| SPEC-APP-017 | No validation rules stated |
| SPEC-APP-018 | "Defined formulas" not in document |
| SPEC-KYC-003 | Fields compared and match tolerance not stated |
| SPEC-DOC-001 | Document types, formats, size limits undefined |
| SPEC-DOC-003 | "When required" undefined |
| SPEC-EVAL-003 | FOIR formula not stated |
| SPEC-EVAL-007 | Repayment capacity measure undefined |
| SPEC-EVAL-008 | "Recent" undefined (BR-H04 uses 24 months) |
| SPEC-EVAL-010 | Scoring weights not given |
| SPEC-EVAL-012 | Input weights and "stability" undefined |
| SPEC-EVAL-017 | "Defined formulas" not in document |
| SPEC-EVAL-018 | "Correctly" uncheckable without weights |
| SPEC-ELIG-001 | Inclusive bounds and age reference date not stated |
| SPEC-ELIG-007 | Name-match source and tolerance not stated |
| SPEC-ELIG-009 | Post-loan FOIR formula not stated |
| SPEC-DEC-003 | "Appropriate" queue undefined |
| SPEC-DEC-005 | Overlaps Grade C/D row; precedence not stated |
| SPEC-DEC-007 | Overlaps Grade C/D row; precedence not stated |
| SPEC-DEC-008 | Overlaps auto-approval and senior rows |
| SPEC-DEC-011 | "Appropriate credit officer" undefined |
| SPEC-DEC-013 | LMS integration not yet agreed; may not be visible in UI |
| SPEC-REV-005 | Officer approval limits undefined (OQ-06) |
| SPEC-REV-006 | "Appropriate rejection reason" undefined |
| SPEC-REV-010 | Officer approval limits undefined (OQ-06) |
| SPEC-REV-011 | Assignment mechanism vs centralized queue unclear |
| SPEC-REV-012 | Standard approval limits undefined |
| SPEC-REV-013 | "High-value" undefined |
| SPEC-REV-014 | "High-value" undefined |
| SPEC-REV-020 | Operational target; start point and system role not stated |
| SPEC-TRACK-002 | "Important processing events" not listed |
| SPEC-NOTIF-001 | Channels undefined (OQ-07) |
| SPEC-NOTIF-002 | Channels undefined (OQ-07) |
| SPEC-NOTIF-003 | Channels undefined (OQ-07) |
| SPEC-NOTIF-004 | OTP channel, expiry and retry limits not stated |
| SPEC-NOTIF-005 | Triggering statuses and channels not stated |
| SPEC-ADMIN-001 | Ownership conflict: System Administrator (s.6) vs Credit Risk Manager (s.14) |
| SPEC-ADMIN-006 | System settings not listed |
| SPEC-ADMIN-009 | "Risk outcomes" undefined |
| SPEC-AUDIT-001 | "Important" activities and entry fields not stated |
| SPEC-AUDIT-002 | "Important" activities and entry fields not stated |
| SPEC-AUDIT-003 | Authorized roles and report content not stated |
| SPEC-AUDIT-004 | Authorized roles and report content not stated |
| SPEC-AUDIT-005 | "Relevant" decisions undefined |
| SPEC-AUDIT-006 | "Relevant" activities undefined |
| SPEC-AUDIT-007 | "Important" undefined; traceability level not stated |
| SPEC-NFR-001 | No controls or measurable criteria |
| SPEC-NFR-002 | "Responsive" has no threshold |
| SPEC-NFR-003 | "Responsive" has no threshold |
| SPEC-NFR-004 | Operating hours and uptime target undefined |
| SPEC-NFR-005 | No target volume |
| SPEC-NFR-006 | "Simple" is vague |
| SPEC-NFR-007 | "Accessible" undefined; no browsers/standard named |
| SPEC-NFR-008 | "Accessible" undefined; no devices/standard named |
| SPEC-NFR-009 | "Consistent" undefined |

## Charters
| ID | Roles | Budget | Linked |
|---|---|---|---|
| CH-AUTH-01 | applicant, guest | 40 | 8 |
| CH-APP-01 | applicant | 50 | 13 |
| CH-APP-02 | applicant | 40 | 6 |
| CH-KYC-01 | applicant | 40 | 5 |
| CH-ELIG-01 | applicant | 50 | 14 |
| CH-EVAL-01 | applicant, credit_officer | 40 | 20 |
| CH-DEC-01 | applicant, credit_officer, senior_credit_officer | 40 | 10 |
| CH-REV-01 | credit_officer | 50 | 18 |
| CH-REV-02 | credit_officer, senior_credit_officer | 30 | 5 |
| CH-TRACK-01 | applicant | 40 | 14 |
| CH-NOTIF-01 | applicant | 25 | 4 |
| CH-ADMIN-01 | system_administrator, credit_risk_manager | 40 | 9 |
| CH-ADMIN-02 | system_administrator | 30 | 3 |
| CH-AUDIT-01 | system_administrator, credit_officer | 30 | 7 |
| CH-NFR-01 | applicant, credit_officer, guest | 30 | 9 |

## Coverage check
- Every one of the 142 requirement IDs appears in at least one charter: PASS
- Every linked ID refers to an existing requirement: PASS
- 145 links in total. SPEC-NFR-001, SPEC-NFR-002 and SPEC-NFR-003 are linked twice on purpose (from CH-NFR-01 and from a feature charter).
