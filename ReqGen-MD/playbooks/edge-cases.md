# Edge-case input catalogue

Pick values from here by field type. Record the class name in the step's `input_kind`. Submit **one bad value at
a time** so each validation message can be traced to its cause. Today's date comes from your environment.

## Every text-like field

| input_kind | Value | Probes |
|---|---|---|
| `empty` | *(clear the field)* | required-field check |
| `whitespace_only` | `   ` (three spaces) | spaces accepted as a value? |
| `padded` | `  test  ` | trimming |
| `very_long` | 5,000 × `x` | missing length limit |
| `unicode` | `Zoë Ångström 測試 😀` | non-ASCII and emoji |
| `rtl` | `مرحبا` | right-to-left text |
| `html` | `<b>bold</b>` | markup echoed raw or rendered? |
| `xss` | `<img src=x onerror=alert(1)>` | script injection (watch for a dialog) |
| `sql` | `' OR '1'='1` | SQL injection string |

## Fields with constraints (read them from the snapshot: maxlength, min, max, pattern)

| input_kind | Value |
|---|---|
| `max_length` | exactly maxlength × `A` |
| `max_length_plus_1` | maxlength + 1 × `A`. **Type it** with `browser_type` (slowly), so the browser enforces maxlength the way a keyboard would |
| `min_minus_1`, `min`, `min_plus_1` | around the `min` attribute (step 1, or 0.01 for decimals) |
| `max_minus_1`, `max`, `max_plus_1` | around the `max` attribute |
| `pattern_violation` | `!!@@##` if the pattern contains letters, else `abc` |

## Numbers (type=number, or names like amount, income, salary, tenure, age, quantity, price)

`zero` 0 · `negative` -1 · `decimal` 1000.55 · `non_numeric` abc · `exponent` 1e5 · `huge` 999999999999

## Dates (type=date, or names containing date, dob, birth)

`today` · `future` (today + 1 year) · `far_past` 1900-01-01 · `invalid_date` 2023-02-30 · `leap_day` 2000-02-29

For **date of birth**, also test the common age limits. Use one day short of the birthday, then exactly the birthday:
`age_18_minus_1_day`, `age_18`, `age_21_minus_1_day`, `age_21`, `age_60_minus_1_day`, `age_60`, `age_65_minus_1_day`, `age_65`.
Example for today = 2026-12-04: `age_21` = 2005-12-04, `age_21_minus_1_day` = 2005-12-05.

## Email

`email_no_at` user.example.com · `email_no_tld` user@example · `email_plus` user+tag@example.com · `email_upper` USER@EXAMPLE.COM

## Phone / mobile

`phone_short` 98765 · `phone_long` 987654321012 · `phone_leading_zero` 0123456789 · `phone_letters` 98765abcde · `phone_spaces` 98765 43210

## Password

`short_password` a1

## File uploads

The Playwright MCP upload tool needs real files. Use only files inside this folder (`playbooks/fixtures/` if
present). If none exist, record the upload tests as not run in a `question` note. Don't create executable files.

| input_kind | Intent |
|---|---|
| `valid_pdf` / `valid_png` | happy path |
| `empty` | zero-byte file |
| `wrong_type` | disallowed extension |
| `double_extension` | `statement.pdf.exe` |
| `oversized` | larger than the stated limit |
| `fake_pdf` | text content with a .pdf name |

## Sliders, selects, checkboxes

No free text. Test the ends of the range and each option, and note when the control prevents out-of-range values
(for example a slider snapping to steps).
