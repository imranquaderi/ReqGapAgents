#!/usr/bin/env python3
"""Verbatim quote check for the Auditor (design.md §8 step 4). Standard library only.

A label other than "missing" must rest on spec text a reviewer can find in seconds, so `spec_quote`
must be copied from the matched requirements' verbatim `source_text`, never from the Extractor's
normalized `statement`.

Rules:
- A quote may hold several segments (several sentences, or sentences from several matched
  requirements) separated by a newline, " ... ", " … " or " | ". EVERY segment must appear in the
  `source_text` of one of the given requirements.
- Matching is exact after Unicode NFC and whitespace collapsing (line breaks in a PDF/Word source
  don't count). Nothing else is normalized: a curly vs straight quote or a different dash fails,
  with a hint, so the Auditor copies the text exactly.
- A segment found only in a requirement's normalized `statement` fails ("quotes the statement").
- Warnings (don't fail): segment is not a whole sentence; segment shorter than 4 words.
- When a segment isn't found, the closest source sentence is suggested.

Usage:
  python scripts/check_quote.py --req US-07 --quote "Users can order up to 100 units per item."
  python scripts/check_quote.py --req US-07,US-07.1 --quote-file q.txt
  python scripts/check_quote.py --labels output/gap_labels.json [--update]   # every label's spec_quote
                                                                              # against its matched_reqs
  python scripts/check_quote.py --self-test
Output: JSON. Single mode: {"quote_verified": bool, "segments": [...], "reason", "suggestions"}.
Labels mode: one result per dr_id; --update writes quote_verified back into the labels file.
Exit code: 0 = ran (single mode: 0 if verified, 1 if not), 2 = bad input.
"""
import argparse
import difflib
import json
import os
import re
import sys
import unicodedata

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SPLIT = re.compile(r"\s*(?:\n+|\s\.\.\.\s|\s…\s|\s\|\s)\s*")
SENT_END = re.compile(r"[.!?:;)\]\"'”’]$")
LOOKALIKE = str.maketrans({"“": '"', "”": '"', "„": '"', "‘": "'", "’": "'", "‚": "'", "–": "-", "—": "-", "‑": "-",
                           "−": "-", " ": " ", "…": "..."})


def norm(s):
    return re.sub(r"\s+", " ", unicodedata.normalize("NFC", str(s or ""))).strip()


def loose(s):
    return norm(norm(s).translate(LOOKALIKE)).lower()


def sentences(text):
    t = norm(text)
    parts = re.split(r"(?<=[.!?])\s+(?=[A-Z0-9\"“(])", t)
    return [p for p in parts if p]


def segments_of(quote):
    q = str(quote or "").strip()
    return [norm(s) for s in SPLIT.split(q) if norm(s)]


def check(quote, reqs):
    """reqs: list of requirement dicts (req_id, source_text, statement)."""
    segs = segments_of(quote)
    out = {"quote_verified": False, "segments": [], "reason": None, "suggestions": []}
    if not segs:
        out["reason"] = "empty quote"
        return out
    if not reqs:
        out["reason"] = "no requirements to check against"
        return out
    ok_all = True
    for seg in segs:
        res = {"text": seg, "found_in": None, "match": None, "warnings": []}
        for r in reqs:
            src = norm(r.get("source_text"))
            if seg and seg in src:
                res["found_in"] = r.get("req_id")
                res["match"] = "exact" if str(r.get("source_text") or "").find(seg) >= 0 else "whitespace_normalized"
                i = src.find(seg)
                starts = i == 0 or re.search(r"[.!?:;]\s*$", src[:i]) is not None or src[i - 1] in "\"“(•-–*"
                ends = SENT_END.search(seg) is not None or i + len(seg) == len(src)
                if not (starts and ends):
                    res["warnings"].append("not a whole sentence (quote whole sentences where possible)")
                if len(seg.split()) < 4:
                    res["warnings"].append("very short quote (fewer than 4 words)")
                break
        if not res["found_in"]:
            ok_all = False
            in_statement = next((r.get("req_id") for r in reqs if seg in norm(r.get("statement")) or loose(seg) in loose(r.get("statement"))), None)
            lookalike = next((r.get("req_id") for r in reqs if loose(seg) in loose(r.get("source_text"))), None)
            if lookalike:
                res["reason"] = "matches %s only after normalizing quotes/dashes/case: copy the source_text exactly" % lookalike
            elif in_statement:
                res["reason"] = "quotes the normalized statement of %s, not its verbatim source_text" % in_statement
            else:
                res["reason"] = "not found in the source_text of %s" % ", ".join(str(r.get("req_id")) for r in reqs)
            best = None
            for r in reqs:
                for s in sentences(r.get("source_text")):
                    ratio = difflib.SequenceMatcher(None, loose(seg), loose(s)).ratio()
                    if best is None or ratio > best[0]:
                        best = (ratio, r.get("req_id"), s)
            if best and best[0] >= 0.5:
                out["suggestions"].append({"for": seg, "req_id": best[1], "closest_source_sentence": best[2], "similarity": round(best[0], 2)})
        out["segments"].append(res)
    out["quote_verified"] = ok_all
    if not ok_all:
        out["reason"] = "; ".join(s["reason"] for s in out["segments"] if s.get("reason"))
    return out


def load_json(path, default=None):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except FileNotFoundError:
        return default


def load_baseline(path):
    p = path if os.path.exists(path) else os.path.join(ROOT, "baseline", "baseline_draft.json")
    data = load_json(p, [])
    reqs = data if isinstance(data, list) else data.get("requirements", [])
    return {r.get("req_id"): r for r in reqs}, p


def main(argv=None):
    ap = argparse.ArgumentParser(description="Check that spec quotes are verbatim source_text.")
    ap.add_argument("--req", help="req_id(s), comma-separated")
    ap.add_argument("--quote")
    ap.add_argument("--quote-file")
    ap.add_argument("--labels", help="gap_labels.json: check every label's spec_quote against its matched_reqs")
    ap.add_argument("--update", action="store_true", help="with --labels: write quote_verified back")
    ap.add_argument("--baseline", default=os.path.join(ROOT, "baseline", "baseline.json"))
    ap.add_argument("--self-test", action="store_true")
    a = ap.parse_args(argv)
    if a.self_test:
        return self_test()

    by_id, used = load_baseline(a.baseline)
    note = [] if used == a.baseline else ["baseline.json not found; checked against baseline_draft.json (not QA-approved)"]

    if a.labels:
        labels = load_json(a.labels)
        if not isinstance(labels, list):
            print(json.dumps({"ok": False, "error": "%s is not a JSON array" % a.labels}))
            return 2
        results = []
        for lab in labels:
            if lab.get("label") == "missing" and not lab.get("spec_quote"):
                results.append({"dr_id": lab.get("dr_id"), "skipped": "label missing, no quote needed"})
                continue
            ids = lab.get("matched_reqs") or []
            unknown = [i for i in ids if i not in by_id]
            res = check(lab.get("spec_quote"), [by_id[i] for i in ids if i in by_id])
            if unknown:
                res["quote_verified"] = False
                res["reason"] = ("unknown req_id(s) %s; " % ", ".join(unknown)) + (res["reason"] or "")
            if not res["quote_verified"] and lab.get("label") != "missing":
                res["consequence"] = "label must be missing unless a verified quote is supplied"
            results.append({"dr_id": lab.get("dr_id"), "label": lab.get("label"), **res})
            if a.update:
                lab["quote_verified"] = res["quote_verified"]
        if a.update:
            with open(a.labels, "w", encoding="utf-8") as f:
                json.dump(labels, f, indent=2, ensure_ascii=False)
        checked = [r for r in results if "skipped" not in r]
        print(json.dumps({"checked": len(checked), "verified": sum(1 for r in checked if r["quote_verified"]),
                          "failed": [r["dr_id"] for r in checked if not r["quote_verified"]], "notes": note,
                          "results": results}, indent=2, ensure_ascii=False))
        return 0

    if not a.req or not (a.quote or a.quote_file):
        ap.error("give --req and --quote/--quote-file, or --labels, or --self-test")
    quote = a.quote
    if a.quote_file:
        with open(a.quote_file, encoding="utf-8") as f:
            quote = f.read()
    ids = [i.strip() for i in a.req.split(",") if i.strip()]
    unknown = [i for i in ids if i not in by_id]
    if unknown:
        print(json.dumps({"ok": False, "error": "unknown req_id(s): %s (in %s)" % (", ".join(unknown), used)}))
        return 2
    res = check(quote, [by_id[i] for i in ids])
    res["notes"] = note
    print(json.dumps(res, indent=2, ensure_ascii=False))
    return 0 if res["quote_verified"] else 1


def self_test():
    reqs = [{"req_id": "US-07", "statement": "The system shall limit order quantity to 100 units per item.",
             "source_text": "Users can order up to 100 units per item. Orders above this\nlimit are rejected with a message."},
            {"req_id": "US-07.1", "statement": "x", "source_text": "The customer’s basket is saved for 30 days."}]
    cases = []

    def case(name, cond, detail=None):
        cases.append((name, bool(cond), detail))

    r = check("Users can order up to 100 units per item.", reqs)
    case("exact sentence verified", r["quote_verified"] and r["segments"][0]["found_in"] == "US-07", r)
    r = check("Orders above this limit are rejected with a message.", reqs)
    case("line break in source -> whitespace_normalized", r["quote_verified"] and r["segments"][0]["match"] == "whitespace_normalized", r)
    r = check("Users can order up to 100 units per item.\nThe customer’s basket is saved for 30 days.", reqs)
    case("two segments from two reqs", r["quote_verified"] and [s["found_in"] for s in r["segments"]] == ["US-07", "US-07.1"], r)
    r = check("The system shall limit order quantity to 100 units per item.", reqs)
    case("normalized statement rejected", not r["quote_verified"] and "statement" in r["reason"], r)
    r = check("The customer's basket is saved for 30 days.", reqs)
    case("straight vs curly apostrophe rejected with hint", not r["quote_verified"] and "normalizing" in r["reason"], r)
    r = check("Users can order up to 50 units per item.", reqs)
    case("changed value rejected with suggestion", not r["quote_verified"] and r["suggestions"] and r["suggestions"][0]["req_id"] == "US-07", r)
    r = check("up to 100", reqs)
    case("fragment verified with warnings", r["quote_verified"] and len(r["segments"][0]["warnings"]) == 2, r)
    r = check("", reqs)
    case("empty quote fails", not r["quote_verified"], r)
    r = check("Users can order up to 100 units per item. ... The customer’s basket is saved for 30 days.", reqs)
    case("' ... ' separator", r["quote_verified"] and len(r["segments"]) == 2, r)

    failed = [c for c in cases if not c[1]]
    for name, ok, detail in cases:
        print(("PASS " if ok else "FAIL ") + name + ("" if ok else "  " + json.dumps(detail, default=str, ensure_ascii=False)))
    print("%d/%d passed" % (len(cases) - len(failed), len(cases)))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
