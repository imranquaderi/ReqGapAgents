#!/usr/bin/env python3
"""Rule-based conflict check for the Auditor (design.md §8 step 5 and step 3b).

Compares a discovered requirement (finding) with a baseline requirement and says, in code, whether
their values conflict. The Auditor's LLM label is overridden by a code-confirmed mismatch, and an LLM
"conflicting" that code can't confirm goes to human review. Standard library only.

Three kinds of check (picked automatically, or with --kind):
  value   finding.rule (min/max/length/allowed values) vs requirement.values
          (attribute, value, unit, inclusive). Units normalized; inclusive/exclusive respected;
          a side of a limit that wasn't confirmed (min_confirmed / max_confirmed false) is not compared.
  timing  finding.observed_baseline (test-environment measurement) vs an NFR threshold
          (baseline/nfr_thresholds.json, or a requirement value with a time/size unit). Same metric,
          the spec's percentile, >= 3 runs. Exceeding is a conflict that ALWAYS needs human review
          (environment_caveat: a test-environment timing is not production performance).
  wcag    axe violations from nfr/results.json (via the finding's claims[].nfr_ids) vs the WCAG
          version + level stated in the requirement text. A violated rule whose WCAG tags fall within
          the stated level is a conflict; outside it is not. Axe never proves full WCAG conformance.

Usage:
  python scripts/conflict_rules.py --dr DR-0042 --req US-07
  python scripts/conflict_rules.py --dr DR-0051 --req BL-0b818a6089 --kind timing
  python scripts/conflict_rules.py --input pair.json        # {"finding": {...}, "requirement": {...},
                                                             #  "threshold": {...}, "nfr_records": [...]}
  python scripts/conflict_rules.py --self-test

Paths default to the project layout (override with --findings, --baseline, --thresholds, --nfr-results).
Output (stdout, JSON):
  {"dr_id", "req_id", "kind", "result": "conflict | no_conflict | not_comparable",
   "conflicts": [{"attribute", "spec", "observed", "unit", "direction", "source": "rule_engine"}],
   "not_comparable_reasons": [], "missing_aspects": [], "needs_human_review": bool,
   "environment_caveat": bool, "threshold_comparison": {...} | null, "notes": []}
Exit code: 0 = ran (whatever the result), 2 = bad input.
"""
import argparse
import json
import math
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

# --------------------------------------------------------------------------------------------- units
# Each unit maps to (dimension, factor to the base unit). Base units: ms, bytes, chars, count, percent.
UNITS = {
    "ms": ("time", 1.0), "millisecond": ("time", 1.0), "milliseconds": ("time", 1.0), "msec": ("time", 1.0),
    "s": ("time", 1000.0), "sec": ("time", 1000.0), "secs": ("time", 1000.0), "second": ("time", 1000.0), "seconds": ("time", 1000.0),
    "min": ("time", 60000.0), "mins": ("time", 60000.0), "minute": ("time", 60000.0), "minutes": ("time", 60000.0),
    "h": ("time", 3600000.0), "hr": ("time", 3600000.0), "hrs": ("time", 3600000.0), "hour": ("time", 3600000.0), "hours": ("time", 3600000.0),
    "d": ("time", 86400000.0), "day": ("time", 86400000.0), "days": ("time", 86400000.0),
    "b": ("bytes", 1.0), "byte": ("bytes", 1.0), "bytes": ("bytes", 1.0),
    "kb": ("bytes", 1000.0), "kib": ("bytes", 1024.0), "mb": ("bytes", 1e6), "mib": ("bytes", 1048576.0),
    "gb": ("bytes", 1e9), "gib": ("bytes", 1073741824.0),
    "char": ("chars", 1.0), "chars": ("chars", 1.0), "character": ("chars", 1.0), "characters": ("chars", 1.0),
    "digit": ("chars", 1.0), "digits": ("chars", 1.0),
    "%": ("percent", 1.0), "percent": ("percent", 1.0), "pct": ("percent", 1.0),
    "score": ("score", 1.0),
    "requests": ("count", 1.0), "request": ("count", 1.0),
}
# "working days" etc. are calendar concepts, never converted to wall-clock time.
NON_CONVERTIBLE = re.compile(r"working|business|calendar", re.I)
CURRENCY = re.compile(r"^(usd|eur|gbp|inr|jpy|aud|cad|chf|cny|rs\.?|rupees?|dollars?|euros?|pounds?|[$€£₹¥])$", re.I)


def unit_info(unit):
    """-> (dimension, factor) | ("currency", code) | (None, None) for unitless / unknown."""
    if unit is None:
        return (None, None)
    u = str(unit).strip().lower()
    if not u:
        return (None, None)
    if NON_CONVERTIBLE.search(u):
        return ("calendar:" + u, 1.0)
    if CURRENCY.match(u):
        return ("currency", u.upper().rstrip("."))
    if u in UNITS:
        return UNITS[u]
    return ("other:" + u, 1.0)


def to_base(value, unit):
    dim, f = unit_info(unit)
    if value is None or dim is None or dim == "currency" or not isinstance(f, float):
        return value
    return value * f


def same_dimension(u1, u2):
    """True if both units can be compared (same dimension; currency must be the same code)."""
    d1, f1 = unit_info(u1)
    d2, f2 = unit_info(u2)
    if d1 is None or d2 is None:
        return d1 == d2 or d1 is None or d2 is None   # unitless on one side: compare raw numbers
    if d1 == "currency" or d2 == "currency":
        return d1 == d2 and f1 == f2
    return d1 == d2


def num(v):
    if isinstance(v, bool):
        return None
    if isinstance(v, (int, float)):
        return float(v)
    if isinstance(v, str):
        t = v.strip()
        if re.fullmatch(r"-?\d{1,3}(?:,\d{3})+(?:\.\d+)?", t):   # 1,000 / 12,500.5 (thousands separators)
            return float(t.replace(",", ""))
        m = re.fullmatch(r"(-?\d+(?:[.,]\d+)?)", t)
        if m:
            return float(m.group(1).replace(",", "."))
    return None


def fmt(v):
    if isinstance(v, float) and v.is_integer():
        return int(v)
    return v


# ------------------------------------------------------------------------- spec wording -> limit
# For requirements whose `values` are empty: "up to 50" = "maximum 50" = "no more than 50" (max,
# inclusive); "less than 50" (max, exclusive); "at least 1" (min, inclusive); "more than 0" (min,
# exclusive); "between 1 and 50" (both, inclusive unknown).
# Only known unit words count as a unit, so "at least 1 and ..." doesn't read "and" as a unit.
UNIT_WORDS = (r"milliseconds?|msecs?|ms|seconds?|secs?|s|minutes?|mins?|hours?|hrs?|h|working days?|business days?|days?|d|"
              r"bytes?|kib|kb|mib|mb|gib|gb|b|characters?|chars?|digits?|units?|items?|requests?|percent|%|"
              r"usd|eur|gbp|inr|rs\.?|rupees?|dollars?|euros?|pounds?")
NUM = r"[$€£₹]?\s?(-?\d{1,3}(?:,\d{3})+(?:\.\d+)?|-?\d+(?:[.,]\d+)?)\s*(" + UNIT_WORDS + r")?(?![a-z0-9])"
NOT_NEGATED = r"(?<!\bno )(?<!\bnot )"   # "no more than 50" must not also read as "more than 50"
WORDING = [
    (r"\b(?:up to|maximum(?: of)?|max\.?|at most|no more than|not more than|not exceed(?:ing)?|cannot exceed|must not exceed|no greater than|limited to)\s+" + NUM, "max", True),
    (r"\b" + NOT_NEGATED + r"(?:less than|fewer than|under|below|lower than|shorter than)\s+" + NUM, "max", False),
    (r"\b(?:at least|minimum(?: of)?|min\.?|no less than|not less than|no fewer than)\s+" + NUM, "min", True),
    (r"\b" + NOT_NEGATED + r"(?:more than|greater than|over|above|longer than|exceeding)\s+" + NUM, "min", False),
]
BETWEEN = re.compile(r"\bbetween\s+" + NUM + r"\s+and\s+" + NUM, re.I)


def parse_spec_text(text):
    """-> list of {attribute_kind, value, unit, inclusive} found in the text (may be empty)."""
    out = []
    if not text:
        return out
    t = str(text)
    for m in BETWEEN.finditer(t):
        unit = m.group(4) or m.group(2)
        out.append({"kind": "min", "value": num(m.group(1)), "unit": unit, "inclusive": None, "from_text": m.group(0)})
        out.append({"kind": "max", "value": num(m.group(3)), "unit": unit, "inclusive": None, "from_text": m.group(0)})
    for pat, kind, incl in WORDING:
        for m in re.finditer(pat, t, re.I):
            if any(m.start() >= b.start() and m.end() <= b.end() for b in BETWEEN.finditer(t)):
                continue
            out.append({"kind": kind, "value": num(m.group(1)), "unit": m.group(2), "inclusive": incl, "from_text": m.group(0)})
    return [o for o in out if o["value"] is not None]


# ------------------------------------------------------------------------------- result helpers
def new_result(finding, req, kind):
    return {"dr_id": finding.get("dr_id"), "req_id": (req or {}).get("req_id"), "kind": kind,
            "result": "no_conflict", "conflicts": [], "not_comparable_reasons": [], "missing_aspects": [],
            "needs_human_review": False, "environment_caveat": False, "threshold_comparison": None, "notes": []}


def finish(res, compared):
    if res["conflicts"]:
        res["result"] = "conflict"
    elif not compared:
        res["result"] = "not_comparable"
    else:
        res["result"] = "no_conflict"
    res["missing_aspects"] = sorted(set(res["missing_aspects"]))
    return res


# ---------------------------------------------------------------------------------- value check
KIND_OF_ATTR = [
    (re.compile(r"(^|[._])(max_?length|maxlen|length\.max|max_chars)$", re.I), "max_length"),
    (re.compile(r"(^|[._])(min_?length|minlen|length\.min|min_chars)$", re.I), "min_length"),
    (re.compile(r"(^|[._])(max|maximum|upper|limit)$", re.I), "max"),
    (re.compile(r"(^|[._])(min|minimum|lower)$", re.I), "min"),
    (re.compile(r"(^|[._])(allowed|allowed_values|values|options|enum|one_of)$", re.I), "enum"),
    (re.compile(r"(^|[._])(equals|value|exact|fixed)$", re.I), "equals"),
]


def norm_field(s):
    return re.sub(r"[\W_]+", "", str(s or "").lower())


def attr_kind(attribute):
    for rx, kind in KIND_OF_ATTR:
        if rx.search(attribute or ""):
            return kind
    return None


def finding_side(rule, kind):
    """Observed limit for a kind from the finding's rule -> (value, confirmed, unit)."""
    unit = rule.get("unit")
    if kind in ("max", "max_length"):
        v = rule.get("max_length") if kind == "max_length" and rule.get("max_length") is not None else rule.get("max")
        return num(v), rule.get("max_confirmed", False) is True, unit
    if kind in ("min", "min_length"):
        v = rule.get("min_length") if kind == "min_length" and rule.get("min_length") is not None else rule.get("min")
        return num(v), rule.get("min_confirmed", False) is True, unit
    return None, False, unit


def is_integer_domain(*vals):
    return all(v is not None and float(v).is_integer() for v in vals)


def check_values(finding, req):
    res = new_result(finding, req, "value")
    rule = finding.get("rule") or {}
    f_field, r_field = norm_field(finding.get("field")), norm_field(req.get("field"))
    if f_field and r_field and f_field not in r_field and r_field not in f_field:
        res["not_comparable_reasons"].append("different fields: finding %s vs requirement %s (glossary synonyms are the Auditor's call)"
                                             % (json.dumps(finding.get("field")), json.dumps(req.get("field"))))
        return finish(res, False)
    values = list(req.get("values") or [])
    if not values:
        for p in parse_spec_text(req.get("source_text")):
            values.append({"attribute": p["kind"], "value": p["value"], "unit": p["unit"], "inclusive": p["inclusive"], "_from_text": p["from_text"]})
        if values:
            res["notes"].append("requirement has no structured values; limits parsed from source_text wording")
    if not values:
        res["not_comparable_reasons"].append("requirement states no value")
        res["missing_aspects"].append("rule_value")
        return finish(res, False)

    compared = False
    rtype = (rule.get("type") or "").lower()
    for v in values:
        kind = attr_kind(v.get("attribute"))
        if kind is None:
            res["notes"].append("attribute %r not understood by the rule engine" % v.get("attribute"))
            continue
        if kind in ("max_length", "min_length") and rtype and "length" not in rtype and rule.get(kind) is None:
            # spec limits length, finding limits value (or vice versa): different rule, not a conflict
            res["notes"].append("%s: spec limits length, finding rule type %r does not" % (v.get("attribute"), rtype))
            continue

        if kind == "enum":
            spec_set = {str(x).strip().lower() for x in (v.get("value") if isinstance(v.get("value"), list) else [v.get("value")]) if x is not None}
            obs = rule.get("allowed_values") or rule.get("values") or rule.get("options")
            if not obs:
                res["notes"].append("finding has no allowed-value list to compare with %s" % v.get("attribute"))
                continue
            obs_set = {str(x).strip().lower() for x in obs}
            compared = True
            if spec_set != obs_set:
                direction = "app_stricter" if obs_set < spec_set else "spec_stricter" if obs_set > spec_set else None
                res["conflicts"].append({"attribute": v.get("attribute"), "spec": sorted(spec_set), "observed": sorted(obs_set), "unit": None,
                                         "direction": direction, "only_in_spec": sorted(spec_set - obs_set), "only_observed": sorted(obs_set - spec_set),
                                         "source": "rule_engine"})
            continue

        if kind == "equals":
            sv, ov = v.get("value"), rule.get("value")
            if ov is None:
                continue
            compared = True
            a, b = num(sv), num(ov)
            same = (a == b) if a is not None and b is not None else str(sv).strip().lower() == str(ov).strip().lower()
            if not same:
                res["conflicts"].append({"attribute": v.get("attribute"), "spec": sv, "observed": ov, "unit": v.get("unit"), "direction": None, "source": "rule_engine"})
            continue

        spec_v = num(v.get("value"))
        obs_v, confirmed, obs_unit = finding_side(rule, kind)
        if spec_v is None:
            res["not_comparable_reasons"].append("%s: spec value missing" % v.get("attribute"))
            res["missing_aspects"].append("rule_value")
            continue
        if obs_v is None:
            res["notes"].append("%s: finding has no observed %s" % (v.get("attribute"), kind))
            continue
        if not confirmed:
            res["not_comparable_reasons"].append("%s: observed %s side not confirmed on both sides (unconfirmed boundary)" % (v.get("attribute"), kind))
            continue
        spec_unit = v.get("unit")
        if kind in ("max_length", "min_length"):
            spec_unit = spec_unit or "chars"
            obs_unit = obs_unit or "chars"
        if spec_unit and obs_unit and not same_dimension(spec_unit, obs_unit):
            res["not_comparable_reasons"].append("%s: units differ (%s vs %s)" % (v.get("attribute"), spec_unit, obs_unit))
            continue
        if unit_info(spec_unit)[0] == "currency" and not obs_unit:
            res["notes"].append("%s: spec currency %s, finding has no currency; compared as numbers" % (v.get("attribute"), spec_unit))
        s_base = to_base(spec_v, spec_unit) if obs_unit else spec_v
        o_base = to_base(obs_v, obs_unit) if obs_unit else obs_v

        incl = v.get("inclusive")
        upper = kind in ("max", "max_length")
        # Observed limits are the extreme ACCEPTED values (both sides confirmed).
        if incl is True:
            expected = s_base
        elif incl is False:
            if is_integer_domain(s_base, o_base):
                expected = s_base - 1 if upper else s_base + 1
            else:
                expected = None
        else:
            expected = None
        compared = True
        if expected is None:
            # inclusive unknown (or exclusive on a continuous scale): only a difference beyond the
            # inclusive/exclusive ambiguity is a conflict; within it -> spec_ambiguous.
            alt = (s_base - 1 if upper else s_base + 1) if is_integer_domain(s_base, o_base) else s_base
            if o_base in (s_base, alt) or (not is_integer_domain(s_base, o_base) and math.isclose(o_base, s_base)):
                if o_base != s_base or incl is None:
                    res["missing_aspects"].append("spec_ambiguous")
                    res["notes"].append("%s: observed %s matches the spec value only under one reading of inclusive/exclusive (inclusive not stated)" % (v.get("attribute"), fmt(obs_v)))
                continue
            expected_range = sorted({s_base, alt})
            off = o_base < expected_range[0] or o_base > expected_range[-1]
            if not off:
                continue
            ref = s_base
        else:
            if math.isclose(o_base, expected):
                continue
            ref = expected
        if upper:
            direction = "app_stricter" if o_base < ref else "spec_stricter"
        else:
            direction = "app_stricter" if o_base > ref else "spec_stricter"
        res["conflicts"].append({"attribute": v.get("attribute"), "spec": fmt(spec_v), "spec_inclusive": incl,
                                 "observed": fmt(obs_v), "unit": spec_unit or obs_unit, "direction": direction, "source": "rule_engine",
                                 **({"from_text": v["_from_text"]} if v.get("_from_text") else {})})
    return finish(res, compared)


# --------------------------------------------------------------------------------- timing check
# Which words in a threshold's metric text name the same metric as the Explorer's check. A threshold
# whose metric text shares none of these is a different metric (e.g. "time from submission to
# automated decision" is not a page load time).
METRIC_WORDS = {
    "ttfb": ["ttfb", "time to first byte", "first byte", "server response time"],
    "dom_content_loaded": ["domcontentloaded", "dom content loaded", "dom ready"],
    "load": ["page load", "load time", "loading time", "page loads", "load within", "loads within", "fully load", "page to load", "screen load", "screens load"],
    "lcp": ["lcp", "largest contentful paint"],
    "cls": ["cls", "cumulative layout shift", "layout shift"],
    "page_weight": ["page weight", "page size", "transfer size", "payload size", "download size"],
    "request_count": ["request count", "number of requests", "http requests"],
    "api_response": ["api response", "response time", "api latency", "server response", "request latency", "respond within", "responds within"],
}
PCT = re.compile(r"\b(?:p\s?(\d{2})|(\d{2})(?:th|st|nd|rd)?\s*percentile)\b", re.I)


def spec_percentile(text):
    """-> ("p95"|"p50"|"pNN"|"mean"|None, raw)."""
    if not text:
        return None, None
    t = str(text).lower()
    m = PCT.search(t)
    if m:
        n = m.group(1) or m.group(2)
        return ("p50" if n == "50" else "p" + n), m.group(0)
    if re.search(r"\bmedian\b", t):
        return "p50", "median"
    if re.search(r"\b(average|mean|avg)\b", t):
        return "mean", re.search(r"\b(average|mean|avg)\b", t).group(0)
    return None, None


def threshold_from(req, threshold):
    """Normalize the spec side: prefer the nfr_thresholds.json entry, else a time/size value on the requirement."""
    if threshold:
        return {"req_id": threshold.get("req_id") or (req or {}).get("req_id"), "metric": threshold.get("metric") or "",
                "value": num(threshold.get("value")), "unit": threshold.get("unit"), "percentile": threshold.get("percentile"),
                "inclusive": threshold.get("inclusive"), "conditions": threshold.get("conditions"), "bound": "max",
                "text": " ".join(str(x) for x in [threshold.get("metric"), threshold.get("conditions"), (req or {}).get("source_text")] if x)}
    for v in (req or {}).get("values") or []:
        dim = unit_info(v.get("unit"))[0]
        if dim in ("time", "bytes", "score", "count") and num(v.get("value")) is not None:
            kind = attr_kind(v.get("attribute"))
            return {"req_id": req.get("req_id"), "metric": v.get("attribute") or "", "value": num(v.get("value")), "unit": v.get("unit"),
                    "percentile": None, "inclusive": v.get("inclusive"), "conditions": None,
                    "bound": "min" if kind == "min" else "max",
                    "text": " ".join(str(x) for x in [v.get("attribute"), req.get("statement"), req.get("source_text")] if x)}
    for p in parse_spec_text((req or {}).get("source_text")):
        if unit_info(p["unit"])[0] in ("time", "bytes"):
            return {"req_id": req.get("req_id"), "metric": "", "value": p["value"], "unit": p["unit"], "percentile": None,
                    "inclusive": p["inclusive"], "conditions": None, "bound": p["kind"],
                    "text": " ".join(str(x) for x in [req.get("statement"), req.get("source_text")] if x)}
    return None


def check_timing(finding, req, threshold):
    res = new_result(finding, req, "timing")
    res["environment_caveat"] = True
    ob = finding.get("observed_baseline") or {}
    check = (ob.get("check") or "").lower()
    th = threshold_from(req, threshold)
    if not ob:
        res["not_comparable_reasons"].append("finding has no observed_baseline")
        return finish(res, False)
    if not th or th["value"] is None:
        res["not_comparable_reasons"].append("spec states no numeric threshold for this metric")
        res["missing_aspects"].append("rule_value")
        return finish(res, False)

    tc = {"req_id": th["req_id"], "metric": th["metric"], "spec_value": fmt(th["value"]), "spec_unit": th["unit"],
          "percentile": None, "observed": None, "observed_unit": ob.get("unit"), "result": "not_comparable", "source": "rule_engine"}
    res["threshold_comparison"] = tc

    # same metric?
    words = METRIC_WORDS.get(check, [])
    hay = (th["text"] or "").lower()
    if not words or not any(w in hay for w in words):
        res["not_comparable_reasons"].append("different metric: spec %r vs observed %r" % (th["metric"] or th["text"][:80], check))
        res["notes"].append("metric match is by keyword; the Auditor decides same-metric, and a mismatch here means code cannot confirm it")
        return finish(res, False)

    # units
    if NON_CONVERTIBLE.search(str(th["unit"] or "")):
        res["not_comparable_reasons"].append("spec unit %r is a calendar/process duration, not a page measurement" % th["unit"])
        return finish(res, False)
    if not same_dimension(th["unit"], ob.get("unit")):
        res["not_comparable_reasons"].append("units differ (%s vs %s)" % (th["unit"], ob.get("unit")))
        return finish(res, False)

    # runs
    runs = [num(r) for r in (ob.get("runs") or []) if num(r) is not None]
    if len(runs) < 3:
        res["not_comparable_reasons"].append("fewer than 3 runs (%d)" % len(runs))
        res["missing_aspects"].append("not_comparable")
        return finish(res, False)

    # percentile
    pct = th["percentile"]
    pct_norm, raw = (spec_percentile(pct) if pct else spec_percentile(th["text"]))
    if pct_norm is None and pct:
        pct_norm = str(pct).lower()
    if pct_norm is None:
        observed = num(ob.get("median"))
        tc["percentile"] = "median"
        res["missing_aspects"].append("percentile_unstated")
        res["notes"].append("spec names no percentile; compared the observed median")
    elif pct_norm == "p50":
        observed = num(ob.get("median"))
        tc["percentile"] = "median"
    elif pct_norm == "p95":
        observed = num(ob.get("p95"))
        tc["percentile"] = "p95"
    elif pct_norm == "mean":
        observed = sum(runs) / len(runs)
        tc["percentile"] = "mean"
    else:
        res["not_comparable_reasons"].append("spec percentile %s was not measured (only median and p95 are)" % pct_norm)
        res["missing_aspects"].append("not_comparable")
        return finish(res, False)
    if observed is None:
        res["not_comparable_reasons"].append("observed %s missing" % tc["percentile"])
        return finish(res, False)
    tc["observed"] = fmt(observed)

    s_base = to_base(th["value"], th["unit"]) if th["unit"] else th["value"]
    o_base = to_base(observed, ob.get("unit")) if ob.get("unit") else observed
    incl = th["inclusive"]
    if th["bound"] == "max":
        if incl is None and math.isclose(o_base, s_base):
            res["not_comparable_reasons"].append("observed equals the threshold and the spec doesn't say whether the limit is inclusive")
            res["missing_aspects"].append("spec_ambiguous")
            return finish(res, False)
        exceeds = o_base >= s_base if incl is False else o_base > s_base
    else:   # a minimum (e.g. throughput at least N)
        if incl is None and math.isclose(o_base, s_base):
            res["not_comparable_reasons"].append("observed equals the threshold and the spec doesn't say whether the limit is inclusive")
            res["missing_aspects"].append("spec_ambiguous")
            return finish(res, False)
        exceeds = o_base <= s_base if incl is False else o_base < s_base
    tc["result"] = "exceeds" if exceeds else "within"
    if exceeds:
        res["conflicts"].append({"attribute": "%s.%s" % (check, tc["percentile"]), "spec": fmt(th["value"]), "spec_inclusive": incl,
                                 "observed": fmt(observed), "unit": th["unit"] if same_unit(th["unit"], ob.get("unit")) else None,
                                 "spec_unit": th["unit"], "observed_unit": ob.get("unit"),
                                 "direction": "spec_stricter", "source": "rule_engine"})
        res["needs_human_review"] = True
        res["notes"].append("test-environment timing exceeds the spec threshold: always human review before it reaches the client")
    if ob.get("cold_or_warm"):
        res["notes"].append("observed %s loads; the spec may mean the other case" % ob["cold_or_warm"])
    return finish(res, True)


def same_unit(a, b):
    return str(a or "").strip().lower() == str(b or "").strip().lower()


# ----------------------------------------------------------------------------------- WCAG check
LEVEL_RANK = {"a": 1, "aa": 2, "aaa": 3}
WCAG_SPEC = re.compile(r"\bWCAG\s*(2(?:\.[0-2])?)?(?:[\s,]*(?:level|conformance level)?\s*)?\b(AAA|AA|A)\b", re.I)
WCAG_ANY = re.compile(r"\bWCAG\b|\bweb content accessibility guidelines\b", re.I)
LEVEL_ONLY = re.compile(r"\blevel\s+(AAA|AA|A)\b", re.I)
VERSION_ONLY = re.compile(r"\bWCAG\s*(2(?:\.[0-2])?)\b", re.I)
AXE_TAG = re.compile(r"^wcag(2)(\d)?(a{1,3})$", re.I)   # wcag2a, wcag2aa, wcag21aa, wcag22aa, wcag2aaa


def spec_wcag(text):
    """-> {"version": 2.0|2.1|2.2|None, "level": "a"|"aa"|"aaa"|None, "quote": str} | None if WCAG/accessibility standard not named."""
    if not text:
        return None
    t = str(text)
    m = WCAG_SPEC.search(t)
    if m:
        ver = m.group(1)
        return {"version": float(ver) if ver and "." in ver else (2.0 if ver else None), "level": m.group(2).lower(), "quote": m.group(0)}
    if WCAG_ANY.search(t):
        v = VERSION_ONLY.search(t)
        lv = LEVEL_ONLY.search(t)
        return {"version": (float(v.group(1)) if "." in v.group(1) else 2.0) if v else None,
                "level": lv.group(1).lower() if lv else None, "quote": (v or WCAG_ANY.search(t)).group(0)}
    return None


def tag_scope(tag):
    """axe tag -> (version, level) or None for criterion/best-practice tags."""
    m = AXE_TAG.match(tag.strip())
    if not m:
        return None
    minor = m.group(2)
    return (2.0 if minor is None else float("2." + minor), m.group(3).lower())


def tags_of(v):
    w = v.get("wcag")
    tags = list(w) if isinstance(w, list) else [x for x in str(w or "").split(",") if x]
    tags += [t for t in (v.get("tags") or []) if t not in tags]
    return [t.strip().lower() for t in tags]


def within(scope, spec):
    ver, lvl = scope
    return ver <= spec["version"] + 1e-9 and LEVEL_RANK[lvl] <= LEVEL_RANK[spec["level"]]


def check_wcag(finding, req, nfr_records):
    res = new_result(finding, req, "wcag")
    res["missing_aspects"].append("manual_wcag_checks")   # axe covers part of WCAG only
    text = " ".join(str(x) for x in [(req or {}).get("source_text"), (req or {}).get("statement")] if x)
    spec = spec_wcag(text)
    if not spec:
        res["not_comparable_reasons"].append("requirement names no WCAG standard")
        res["missing_aspects"] += ["rule_value", "spec_ambiguous"]
        return finish(res, False)
    if spec["version"] is None or spec["level"] is None:
        res["not_comparable_reasons"].append("WCAG named without %s" % (" and ".join(x for x, v in [("version", spec["version"]), ("level", spec["level"])] if v is None)))
        res["missing_aspects"] += ["rule_value", "spec_ambiguous"]
        return finish(res, False)
    res["notes"].append("spec standard: WCAG %s level %s (%r)" % (spec["version"], spec["level"].upper(), spec["quote"]))

    ids = sorted({i for c in finding.get("claims") or [] for i in (c.get("nfr_ids") or [])})
    axe = [r for r in nfr_records if r.get("nfr_id") in ids and r.get("check") == "axe"]
    if not axe:
        res["not_comparable_reasons"].append("finding cites no axe records in nfr/results.json")
        return finish(res, False)
    if any(r.get("contaminated") for r in axe):
        res["not_comparable_reasons"].append("an axe record is contaminated")
        return finish(res, False)

    compared = False
    for r in axe:
        vals = r.get("values") or {}
        violations = vals.get("violations") or []
        if not violations:
            # "no violations" pattern: comparable only if the rules run reach the spec's level
            run_scopes = [s for s in (tag_scope(t) for t in (vals.get("rules_run") or [])) if s]
            needed = [(v, l) for v in (2.0, 2.1, 2.2) for l in ("a", "aa", "aaa") if v <= spec["version"] + 1e-9 and LEVEL_RANK[l] <= LEVEL_RANK[spec["level"]]]
            missing = [s for s in needed if s not in run_scopes and s != (2.2, "a")]   # axe has no wcag22a tag
            if missing:
                res["not_comparable_reasons"].append("%s: axe ran without tags for %s" % (r.get("nfr_id"), ", ".join("WCAG %s %s" % (v, l.upper()) for v, l in missing)))
                continue
            compared = True
            res["notes"].append("%s: no axe violations on %s (%s) for tags up to WCAG %s %s" % (r.get("nfr_id"), r.get("screen"), r.get("state"), spec["version"], spec["level"].upper()))
            continue
        for v in violations:
            scopes = [s for s in (tag_scope(t) for t in tags_of(v)) if s]
            if not scopes:
                res["needs_human_review"] = True
                res["notes"].append("%s rule %s has no WCAG level tag (best practice?): cannot place it against the spec" % (r.get("nfr_id"), v.get("rule")))
                continue
            compared = True
            if any(within(s, spec) for s in scopes):
                res["conflicts"].append({"attribute": "wcag.%s" % v.get("rule"), "spec": "WCAG %s %s" % (spec["version"], spec["level"].upper()),
                                         "observed": "axe %s (%s) violated on %s, state %s" % (v.get("rule"), v.get("impact"), r.get("screen"), r.get("state")),
                                         "unit": None, "wcag_tags": tags_of(v), "nfr_id": r.get("nfr_id"),
                                         "direction": "spec_stricter", "source": "rule_engine"})
            else:
                lowest = min(scopes, key=lambda s: (s[0], LEVEL_RANK[s[1]]))
                res["notes"].append("%s rule %s is WCAG %s %s, outside the stated %s %s: not a conflict" % (r.get("nfr_id"), v.get("rule"), lowest[0], lowest[1].upper(), spec["version"], spec["level"].upper()))
    return finish(res, compared)


# ------------------------------------------------------------------------------------- dispatch
def pick_kind(finding):
    rule = finding.get("rule") or {}
    if finding.get("observed_baseline") or (rule.get("type") or "").lower() == "observed_baseline":
        return "timing"
    if finding.get("category") == "nfr_accessibility" or any((c.get("nfr_ids") or []) for c in finding.get("claims") or []) and "axe" in json.dumps(finding).lower():
        return "wcag"
    return "value"


def run(finding, req, threshold=None, nfr_records=None, kind=None):
    kind = kind or pick_kind(finding)
    if kind == "timing":
        return check_timing(finding, req, threshold)
    if kind == "wcag":
        return check_wcag(finding, req, nfr_records or [])
    return check_values(finding, req)


def load_json(path, default=None):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except FileNotFoundError:
        return default


def main(argv=None):
    ap = argparse.ArgumentParser(description="Rule-based conflict check (value / timing / WCAG) for the Auditor.")
    ap.add_argument("--dr", help="dr_id in the findings file")
    ap.add_argument("--req", help="req_id in the baseline")
    ap.add_argument("--kind", choices=["value", "timing", "wcag"])
    ap.add_argument("--input", help="JSON file (or - for stdin) with finding, requirement, threshold, nfr_records")
    ap.add_argument("--run", help="run folder (default: GAP_RUN or the project root): output/ and nfr/ come from it; baseline/ stays shared")
    ap.add_argument("--findings")
    ap.add_argument("--verification")
    ap.add_argument("--baseline", default=os.path.join(ROOT, "baseline", "baseline.json"))
    ap.add_argument("--thresholds", default=os.path.join(ROOT, "baseline", "nfr_thresholds.json"))
    ap.add_argument("--nfr-results")
    ap.add_argument("--self-test", action="store_true")
    a = ap.parse_args(argv)

    if a.self_test:
        return self_test()
    run_dir = os.path.join(ROOT, a.run or os.environ.get("GAP_RUN") or "")
    a.findings = a.findings or os.path.join(run_dir, "output", "discovered_requirements.json")
    a.verification = a.verification or os.path.join(run_dir, "output", "verification.json")
    a.nfr_results = a.nfr_results or os.path.join(run_dir, "nfr", "results.json")

    if a.input:
        data = json.load(sys.stdin) if a.input == "-" else load_json(a.input)
        if not data or "finding" not in data:
            print(json.dumps({"ok": False, "error": "input needs a finding (and a requirement or threshold)"}))
            return 2
        out = run(data["finding"], data.get("requirement") or {}, data.get("threshold"), data.get("nfr_records"), a.kind)
        print(json.dumps(out, indent=2, ensure_ascii=False))
        return 0

    if not a.dr or not a.req:
        ap.error("give --dr and --req, or --input, or --self-test")
    findings = load_json(a.findings, [])
    finding = next((f for f in findings if f.get("dr_id") == a.dr), None)
    if finding is None:
        print(json.dumps({"ok": False, "error": "%s not in %s" % (a.dr, a.findings)}))
        return 2
    ver = next((v for v in load_json(a.verification, []) or [] if v.get("dr_id") == a.dr), None)
    if ver and ver.get("revised_statement"):
        finding = dict(finding, statement=ver["revised_statement"])   # values come from rule/observed_baseline, not the text
    baseline_path = a.baseline if os.path.exists(a.baseline) else os.path.join(ROOT, "baseline", "baseline_draft.json")
    req = next((r for r in load_json(baseline_path, []) or [] if r.get("req_id") == a.req), None)
    threshold = next((t for t in load_json(a.thresholds, []) or [] if t.get("req_id") == a.req), None)
    if req is None and threshold is None:
        print(json.dumps({"ok": False, "error": "%s not in %s or %s" % (a.req, baseline_path, a.thresholds)}))
        return 2
    out = run(finding, req or {"req_id": a.req}, threshold, load_json(a.nfr_results, []), a.kind)
    if baseline_path != a.baseline:
        out["notes"].append("baseline.json not found; used baseline_draft.json (not QA-approved)")
    print(json.dumps(out, indent=2, ensure_ascii=False))
    return 0


# ------------------------------------------------------------------------------------ self-test
def self_test():
    cases = []

    def case(name, got, **expect):
        bad = {k: (got.get(k), v) for k, v in expect.items() if got.get(k) != v}
        cases.append((name, not bad, bad))

    rng = {"type": "range", "min": 1, "max": 50, "min_confirmed": True, "max_confirmed": True}
    f = {"dr_id": "DR-1", "rule": rng}
    r = check_values(f, {"req_id": "US-07", "values": [{"attribute": "quantity.max", "value": 100, "unit": "units", "inclusive": True}]})
    case("max 100 vs observed 50 -> conflict app_stricter", r, result="conflict")
    cases.append(("  direction app_stricter", r["conflicts"] and r["conflicts"][0]["direction"] == "app_stricter", r["conflicts"]))
    r = check_values(f, {"req_id": "US-07", "values": [{"attribute": "quantity.max", "value": 50, "unit": None, "inclusive": True}]})
    case("max 50 inclusive vs 50 -> no conflict", r, result="no_conflict")
    r = check_values(f, {"req_id": "US-07", "values": [{"attribute": "quantity.max", "value": 51, "unit": None, "inclusive": False}]})
    case("less than 51 vs 50 -> no conflict", r, result="no_conflict")
    r = check_values(f, {"req_id": "US-07", "values": [{"attribute": "quantity.max", "value": 51, "unit": None, "inclusive": None}]})
    case("inclusive unknown, within ambiguity -> no conflict + spec_ambiguous", r, result="no_conflict")
    cases.append(("  spec_ambiguous recorded", "spec_ambiguous" in r["missing_aspects"], r["missing_aspects"]))
    r = check_values({"dr_id": "DR-2", "rule": dict(rng, max_confirmed=False)}, {"values": [{"attribute": "quantity.max", "value": 100, "inclusive": True}]})
    case("unconfirmed max -> not comparable", r, result="not_comparable")
    r = check_values(f, {"req_id": "X", "values": [], "source_text": "Users can order up to 100 units per item."})
    case("wording 'up to 100' parsed -> conflict", r, result="conflict")
    r = check_values(f, {"req_id": "X", "values": [], "source_text": "Quantity must be at least 1 and no more than 50."})
    case("wording 'at least 1 / no more than 50' -> no conflict", r, result="no_conflict")
    r = check_values({"dr_id": "DR-3", "rule": {"type": "enum", "allowed_values": ["PAN", "Aadhaar"]}}, {"values": [{"attribute": "id_type.allowed", "value": ["PAN", "Aadhaar", "Passport"]}]})
    case("enum subset -> conflict app_stricter", r, result="conflict")
    r = check_values(f, {"req_id": "X", "values": [], "source_text": "Quantity can be no more than 50 and not less than 1 item."})
    case("negated wording not misread as min/max exclusive", r, result="no_conflict")
    cases.append(("  thousands separator", num("1,000") == 1000.0 and num("2,5") == 2.5, [num("1,000"), num("2,5")]))
    r = check_values({"dr_id": "DR-4", "rule": {"type": "range", "max": 5, "max_confirmed": True, "unit": "MB"}}, {"values": [{"attribute": "upload.max", "value": 5000, "unit": "KB", "inclusive": True}]})
    case("5 MB vs 5000 KB -> no conflict (units)", r, result="no_conflict")
    r = check_values({"dr_id": "DR-6", "field": "mobile", "rule": {"type": "max_length", "max": 10, "max_confirmed": True}},
                     {"req_id": "BR-H01", "field": "age", "values": [{"attribute": "applicant.age.max", "value": 60, "unit": "years", "inclusive": None}]})
    case("different fields (mobile vs age) -> not comparable, never a conflict", r, result="not_comparable")
    r = check_values({"dr_id": "DR-7", "field": "Monthly income", "rule": {"type": "range", "min": 25000, "min_confirmed": True}},
                     {"req_id": "BR-H02.1", "field": "monthly_income", "values": [{"attribute": "applicant.monthly_income.min", "value": 25000, "inclusive": True}]})
    case("same field, different spelling -> compared", r, result="no_conflict")

    ob = {"check": "load", "median": 1315, "p95": 1402, "runs": [1290, 1315, 1402], "unit": "ms", "cold_or_warm": "cold"}
    tf = {"dr_id": "DR-10", "category": "nfr_performance", "rule": {"type": "observed_baseline"}, "observed_baseline": ob}
    r = check_timing(tf, {"req_id": "NFR-1"}, {"req_id": "NFR-1", "metric": "page load time", "value": 2, "unit": "s", "percentile": "p95", "inclusive": True})
    case("p95 1.4 s vs page load 2 s -> within", r, result="no_conflict", environment_caveat=True)
    r = check_timing(tf, {"req_id": "NFR-1"}, {"req_id": "NFR-1", "metric": "page load time", "value": 1, "unit": "s", "percentile": "95th percentile", "inclusive": True})
    case("p95 1.4 s vs 1 s -> conflict, human review", r, result="conflict", needs_human_review=True)
    r = check_timing(tf, {"req_id": "NFR-1"}, {"req_id": "NFR-1", "metric": "page load time", "value": 2, "unit": "s", "percentile": None})
    case("no percentile -> median, percentile_unstated", r, result="no_conflict")
    cases.append(("  percentile_unstated recorded", "percentile_unstated" in r["missing_aspects"], r["missing_aspects"]))
    r = check_timing(tf, {"req_id": "BO-01"}, {"req_id": "BO-01", "metric": "time from application submission to automated decision", "value": 24, "unit": "hours"})
    case("different metric -> not comparable", r, result="not_comparable")
    r = check_timing(tf, {"req_id": "BO-02"}, {"req_id": "BO-02", "metric": "page load", "value": 3, "unit": "working days"})
    case("working days -> not comparable", r, result="not_comparable")
    r = check_timing(dict(tf, observed_baseline=dict(ob, runs=[1315])), {"req_id": "NFR-1"}, {"metric": "page load", "value": 2, "unit": "s"})
    case("1 run -> not comparable", r, result="not_comparable")
    r = check_timing(tf, {"req_id": "NFR-1"}, {"metric": "page load", "value": 2, "unit": "s", "percentile": "p99"})
    case("p99 not measured -> not comparable", r, result="not_comparable")
    r = check_timing(tf, {"req_id": "BL-0b818a6089"}, {"req_id": "BL-0b818a6089", "metric": "responsiveness during submission and review", "value": None})
    case("vague NFR, no value -> not comparable", r, result="not_comparable")
    r = check_timing(tf, {"req_id": "R", "values": [{"attribute": "page_load.max", "value": 1000, "unit": "ms", "inclusive": True}], "source_text": "Each page shall load within 1000 ms."}, None)
    case("threshold from requirement values -> conflict", r, result="conflict")

    viol = {"nfr_id": "NFR-0047", "check": "axe", "screen": "/applicant.html", "state": "form_initial",
            "values": {"violations": [{"rule": "label", "impact": "critical", "wcag": "wcag2a,wcag412"}], "rules_run": ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]}}
    af = {"dr_id": "DR-20", "category": "nfr_accessibility", "claims": [{"text": "x", "evidence": ["EV-6"], "nfr_ids": ["NFR-0047"]}]}
    r = check_wcag(af, {"req_id": "A1", "source_text": "The portal shall conform to WCAG 2.1 Level AA."}, [viol])
    case("label (2.0 A) vs WCAG 2.1 AA -> conflict", r, result="conflict")
    aaa = dict(viol, nfr_id="NFR-0048", values={"violations": [{"rule": "color-contrast-enhanced", "impact": "serious", "wcag": "wcag2aaa,wcag146"}]})
    r = check_wcag(dict(af, claims=[{"nfr_ids": ["NFR-0048"]}]), {"source_text": "Meets WCAG 2.1 AA."}, [aaa])
    case("AAA rule vs AA spec -> no conflict", r, result="no_conflict")
    v22 = dict(viol, nfr_id="NFR-0049", values={"violations": [{"rule": "target-size", "impact": "serious", "wcag": "wcag22aa,wcag258"}]})
    r = check_wcag(dict(af, claims=[{"nfr_ids": ["NFR-0049"]}]), {"source_text": "WCAG 2.1 AA compliant"}, [v22])
    case("2.2 rule vs 2.1 spec -> no conflict", r, result="no_conflict")
    r = check_wcag(af, {"source_text": "The portal should be accessible to users with disabilities."}, [viol])
    case("no WCAG named -> not comparable", r, result="not_comparable")
    r = check_wcag(af, {"source_text": "The portal shall follow WCAG guidelines."}, [viol])
    case("WCAG without version/level -> not comparable", r, result="not_comparable")
    bp = dict(viol, nfr_id="NFR-0050", values={"violations": [{"rule": "region", "impact": "moderate", "wcag": ""}]})
    r = check_wcag(dict(af, claims=[{"nfr_ids": ["NFR-0050"]}]), {"source_text": "WCAG 2.1 AA"}, [bp])
    case("best-practice rule -> human review", r, needs_human_review=True)
    clean = dict(viol, nfr_id="NFR-0051", values={"violations": [], "rules_run": ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"]})
    r = check_wcag(dict(af, claims=[{"nfr_ids": ["NFR-0051"]}]), {"source_text": "WCAG 2.1 AA"}, [clean])
    case("no violations, rules reach AA -> no conflict + manual_wcag_checks", r, result="no_conflict")
    r = check_wcag(dict(af, claims=[{"nfr_ids": ["NFR-0051"]}]), {"source_text": "WCAG 2.2 AA"}, [clean])
    case("no violations but 2.2 AA tags not run -> not comparable", r, result="not_comparable")

    failed = [c for c in cases if not c[1]]
    for name, ok, detail in cases:
        print(("PASS " if ok else "FAIL ") + name + ("" if ok else "  " + json.dumps(detail, default=str)))
    print("%d/%d passed" % (len(cases) - len(failed), len(cases)))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
