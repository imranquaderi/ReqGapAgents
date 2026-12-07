# Client requirement format: Loan Application & Approval System (LAAS)

Used by the Writer (`.claude/agents/writer.md`) to write drafts in the client's own format.

- **Derived from:** `Loan_Application_Approval_System_BRD_v1.0.pdf` (doc hash `a85465df353048da`),
  "Loan Application & Approval System (LAAS) BRD v1.0 - Draft for Review", via
  `baseline/parsed_blocks.json`.
- **Status:** draft, pending QA confirmation. Everything marked **[from BRD]** copies the
  document's own conventions; everything marked **[proposed]** is not in the BRD and needs QA
  (and ideally the client) to confirm before drafts go out.
- Examples are quoted verbatim from the BRD. Do not edit them to "improve" the style.

---

## 1. Language and wording [from BRD]

| Element | BRD convention | Example (verbatim) |
|---|---|---|
| System behavior | "The system shall ..." | "The system shall allow customers to initiate a new personal loan application." (BR-005) |
| User capability | "<Role> shall be able to ..." | "Customers shall be able to track the current status of their loan applications." (BR-035) |
| Business rule | "<subject> must ..." | "Applicant age must be between 21 and 60 years." (BR-H01) |
| Non-functional expectation | "The application should ..." | "The application should provide a responsive experience during application submission and review." (section 11) |
| Acceptance criterion | "AC-##. <capability statement>" | "AC-01. Customers can successfully authenticate and submit personal loan applications." |

Rules for drafts:
- New system behavior: "The system shall ...". New business rule (limit, eligibility,
  validation value): "... must ...". Keep the BRD's sentence shape: one sentence, active voice,
  no conditions stacked with "and".
- `run_config.json` has no `spec_conventions`, so "should" is NOT confirmed as mandatory. Do
  not use "should" in new drafts; use "shall" / "must" as above.
- Roles and terms: use the BRD's role names (section 6): **Applicant**, **Credit Officer**,
  **Senior Credit Officer**, **System Administrator**, **Credit Risk Manager**. The BRD uses
  "customer" and "Applicant / Customer" interchangeably for the Applicant; follow
  `baseline/glossary.json` and prefer the word the matched requirement uses.
- Abbreviations as in the BRD: EMI, FOIR, KYC, LAAS, NBFC (see the glossary).

Known extraction quirk: in `parsed_blocks.json` the currency symbol in amounts appears as "s"
(e.g. BR-H02 "s20,000"); it is most likely the rupee sign lost in PDF extraction. When quoting
original text, copy it verbatim (the quote check compares character for character) and add an
open question; in new draft text, use the currency exactly as the app displays it in the
evidence. **[QA to confirm the symbol]**

---

## 2. Draft types and their format

### 2.1 New requirement -> BRD section 7 table row [from BRD, ID proposed]

The BRD lists business requirements in tables per subsection with the columns:

| Requirement ID | Business Requirement | Priority |
|---|---|---|

- **ID [proposed]:** `BR-NEW-###` (numbered in `dr_id` order). Final `BR-###` numbers are
  assigned by the client; never reuse or continue the BRD's numbering yourself.
- **Placement:** name the subsection it belongs to, using the BRD's headings:
  7.1 Customer Registration and Authentication · 7.2 Loan Application Management ·
  7.3 KYC and Document Management · 7.4 Credit Evaluation and Eligibility ·
  7.5 Credit Officer Management · 7.6 Application Tracking and Notifications ·
  7.7 Administration and Audit. If none fits, "Placement: To be confirmed by client".
- **Priority:** High or Medium only (section 4 below).

Real example (verbatim, section 7.2):

| Requirement ID | Business Requirement | Priority |
|---|---|---|
| BR-005 | The system shall allow customers to initiate a new personal loan application. | High |

### 2.2 New business rule -> BRD section 8 table row [from BRD, ID proposed]

Limits, eligibility thresholds and validation values found in the app are business rules in
this BRD, listed with the columns:

| Rule ID | Business Rule |
|---|---|

- **ID [proposed]:** `BR-H-NEW-##`.
- **Placement:** 8.1 Mandatory Eligibility Rules · 8.2 Credit Risk Assessment · 8.3 Loan
  Decision Rules, or "To be confirmed by client".
- Business rules have no Priority column in the BRD; still give the draft a priority for QA.

Real examples (verbatim, section 8.1):

| Rule ID | Business Rule |
|---|---|
| BR-H01 | Applicant age must be between 21 and 60 years. |
| BR-H03 | Credit bureau score must be at least 650. |

### 2.3 Non-functional expectation -> BRD section 11 [from BRD]

Section 11 lists expectations by category: Security, Performance, Availability,
Auditability, Scalability, Usability, Maintainability, Data Integrity. Name the category. Use
the same table shape (Category | Business Expectation). Never turn an observed timing into an
expectation value (see the Writer's rule on observed baselines).

### 2.4 Amendment to an existing requirement [proposed: the BRD has no change format]

| Field | Content |
|---|---|
| Change to | `<BR-### / BR-H## / AC-##>` |
| Current text | verbatim `spec_quote` (`original_text`) |
| Proposed text | current text + only the `missing_aspects`, in the BRD's wording |
| Reason | one sentence naming the missing aspect and the evidence |

### 2.5 Clarification -> BRD section 15 "Open Business Questions" row [from BRD, ID proposed]

The BRD records open questions with the columns:

| ID | Business Question | Responsible Stakeholder |
|---|---|---|

- **ID [proposed]:** `OQ-NEW-##` (the BRD already uses OQ-01 to OQ-10).
- **Business Question:** one question, ending with "?", neutral. Put the side-by-side facts
  (spec says / app does) in the draft's `clarification` block; the question itself stays short.
- **Responsible Stakeholder:** only a stakeholder named in the BRD: Business Management,
  Credit Risk Manager, Credit Management, Product Owner, Compliance Team, Technology Team (as
  used in section 15), or the section 5 stakeholders. If unclear: "To be confirmed by client".
- Check the existing OQ-01 to OQ-10 first: if the finding answers or relates to one (e.g.
  OQ-01 loan amount limits, OQ-03 bureau unavailable, OQ-04 editing submitted applications),
  reference that OQ ID in the draft instead of asking the same question again.

Real example (verbatim, section 15):

| ID | Business Question | Responsible Stakeholder |
|---|---|---|
| OQ-03 | What should happen when credit bureau information cannot be retrieved? | Credit Risk Manager |

### 2.6 Defect report [proposed: QA tracker format, not a client document]

Defects go to QA's defect tracker, not into the BRD. Fields: Title · Steps (from recorded
evidence) · Expected (from the spec quote, else "To be confirmed by client") · Actual
(observed, exactly as recorded) · Severity · Related requirement (`BR-###` / `BR-H##`) ·
Evidence IDs.

---

## 3. Acceptance criteria [from BRD + proposed detail]

The BRD's section 13 states acceptance criteria as one capability sentence each:

> AC-01. Customers can successfully authenticate and submit personal loan applications.

For drafts:
- Give one **business acceptance criterion** in that style when the draft is a new
  requirement (ID `AC-NEW-##` **[proposed]**), so it can be added to section 13.
- Add the detailed Given / When / Then criteria the Writer produces (2-6, concrete values)
  for QA and test design **[proposed]**; the BRD has no GWT format.

---

## 4. Priority and severity

**Priority [from BRD]:** "Priority is indicated as High or Medium." (section 7 introduction).
There is no Critical or Low in the client's scale.

**Mapping from the Auditor's risk score [proposed, QA to confirm]:**

| Risk score | Client priority |
|---|---|
| >= 0.60 | High |
| < 0.60 | Medium |

Floor: security, access control and money (loan amounts, income, EMI, FOIR, interest, fees)
are always High. Write the score and any floor in `priority_reason`.

**Defect severity [proposed]:** QA tracker scale Critical / High / Medium / Low, from the risk
score (>= 0.80 Critical, 0.60-0.79 High, 0.40-0.59 Medium, < 0.40 Low), same floor as above.

---

## 5. To confirm with QA / the client

- [ ] Currency symbol shown as "s" in the extracted BRD text
- [ ] ID schemes for new items: `BR-NEW-###`, `BR-H-NEW-##`, `OQ-NEW-##`, `AC-NEW-##`
- [ ] Risk-to-priority mapping onto High / Medium, and the High floor
- [ ] Amendment format (section 2.4) and whether Given/When/Then detail is welcome in the BRD
- [ ] Whether "should" in the BRD (e.g. section 11) means mandatory (`run_config.json` -> `spec_conventions.modal_verbs`)
