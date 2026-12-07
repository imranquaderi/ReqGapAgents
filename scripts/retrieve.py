#!/usr/bin/env python3
"""Hybrid retrieval of baseline requirements for the Auditor (design.md §8 steps 1 and 3b).

For one finding it builds the Auditor's queries, expands them with glossary synonyms, ranks the
baseline with two rankers per query (embedding cosine and BM25), fuses the rankings, and returns the
top candidates plus their siblings. It only retrieves: the Auditor decides what matches.

Queries per finding:
  statement   the finding's statement (the Verifier's revised_statement when set)
  structure   entity + field + rule type + category
  values      key values (limits, units, allowed values) and exact quoted message text
  nfr         (NFR findings only) plain-language quality terms for the finding's checks
Each query is expanded with glossary synonyms: a term and its synonyms are one class.

Scores (all 0-1):
  rrf         reciprocal rank fusion (k=60) over every (query, ranker) list, divided by the maximum
              possible; a list only holds documents with some signal (cosine >= 0.1 or BM25 > 0)
  relevance   absolute match strength: best over queries of max(cosine, share of the query's
              distinct terms found in the requirement)
  score       rrf x relevance. A rank-1 document that barely matches stays low, so the threshold
              (run_config.retrieval.threshold) can tell "nothing relevant" apart from "best of the
              rest". The threshold is provisional: calibrate it on the golden set.
  rank_score  score with ranking boosts (+10% same actor/role, +10% same category, capped at 1);
              boosts change the order only, never the threshold decision.
If the best unboosted score is below the threshold, the result widens from top_k to widen_top_k.
Siblings (same client_id / derived_from) of every candidate are added after the top list. For NFR
findings every non_functional requirement and the finding's related_threshold are added too.

Embeddings: the query is embedded with the provider and model that made baseline/embeddings.json
(run_config.embedding). "local-hash-v1" is re-implemented here and must equal scripts/embed.cjs:
run --check-embeddings after changing either. "voyage" sends the query text to Voyage AI and runs only
with embedding.allow_external_send: true and VOYAGE_API_KEY set.

Usage:
  python scripts/retrieve.py --dr DR-0042
  python scripts/retrieve.py --query "order quantity limit" [--actor Customer] [--category validation]
  python scripts/retrieve.py --check-embeddings        # Python local-hash-v1 == stored vectors?
  python scripts/retrieve.py --self-test
Standard library only.
"""
import argparse
import hashlib
import json
import math
import os
import re
import sys
import unicodedata
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
LOCAL_DIM = 1024
RRF_K = 60
COS_FLOOR = 0.1

# ------------------------------------------------------------------ local-hash-v1 (port of embed.cjs)
WORD = re.compile(r"[^\W_]+(?:[.,]\d+)*")   # JS: /[\p{L}\p{N}]+(?:[.,][\p{N}]+)*/gu


def words_of(text):
    return WORD.findall(unicodedata.normalize("NFKC", str(text).lower()))


def code_units(s):
    """UTF-16 code units, as JavaScript strings index and hash them."""
    b = s.encode("utf-16-le", "surrogatepass")
    return [b[i] | (b[i + 1] << 8) for i in range(0, len(b), 2)]


def fnv1a_units(units):
    h = 0x811C9DC5
    for u in units:
        h ^= u
        h = (h * 0x01000193) & 0xFFFFFFFF
    return h


def fnv1a(s):
    return fnv1a_units(code_units(s))


def local_embed(text):
    ws = words_of(text)
    counts = {}

    def add(units, wt):
        k = tuple(units)
        counts[k] = counts.get(k, 0.0) + wt

    for i, w in enumerate(ws):
        add(code_units("w:" + w), 1.0)
        if i:
            add(code_units("b:%s %s" % (ws[i - 1], w)), 0.5)
        p = code_units("#" + w + "#")
        pre = code_units("c:")
        for j in range(0, len(p) - 2):
            add(pre + p[j:j + 3], 0.25)
    v = [0.0] * LOCAL_DIM
    for units, c in counts.items():
        h = fnv1a_units(units)
        v[h % LOCAL_DIM] += (-1 if h & 0x80000000 else 1) * (1 + math.log(c))
    n = math.hypot(*v) or 1.0
    return [round(x / n, 5) for x in v]


def embed_input(r):
    return "%s\n%s" % (str(r.get("statement") or "").strip(), str(r.get("source_text") or "").strip())


def text_sha(text):
    return hashlib.sha1(text.encode("utf-8")).hexdigest()[:16]


def voyage_embed(texts, model, input_type):
    key = os.environ.get("VOYAGE_API_KEY")
    if not key:
        raise RuntimeError("VOYAGE_API_KEY is not set")
    out = []
    for i in range(0, len(texts), 64):
        body = json.dumps({"input": texts[i:i + 64], "model": model, "input_type": input_type}).encode("utf-8")
        req = urllib.request.Request("https://api.voyageai.com/v1/embeddings", data=body, method="POST",
                                     headers={"content-type": "application/json", "authorization": "Bearer " + key})
        with urllib.request.urlopen(req, timeout=60) as resp:
            data = json.load(resp)
        out += [d["embedding"] for d in sorted(data["data"], key=lambda d: d["index"])]
    return out


def unit_vec(v):
    n = math.sqrt(sum(x * x for x in v)) or 1.0
    return [x / n for x in v]


def cosine(a, b):
    return sum(x * y for x, y in zip(a, b))


# ----------------------------------------------------------------------------------------- BM25
STOP = set("a an and are as at be been by can for from has have if in into is it its may must of on or shall "
           "should such that the their then there these this to was were when which will with within without "
           "system user users".split())


def terms(text):
    return [w for w in words_of(text) if w not in STOP and len(w) > 1 or w.isdigit()]


class BM25:
    def __init__(self, docs, k1=1.5, b=0.75):
        self.docs = [terms(d) for d in docs]
        self.k1, self.b = k1, b
        self.avg = (sum(len(d) for d in self.docs) / len(self.docs)) if self.docs else 0
        self.df = {}
        for d in self.docs:
            for t in set(d):
                self.df[t] = self.df.get(t, 0) + 1
        self.n = len(self.docs)

    def scores(self, query):
        q = set(terms(query))
        out = []
        for d in self.docs:
            tf = {}
            for t in d:
                if t in q:
                    tf[t] = tf.get(t, 0) + 1
            s = 0.0
            for t, f in tf.items():
                idf = math.log(1 + (self.n - self.df[t] + 0.5) / (self.df[t] + 0.5))
                s += idf * f * (self.k1 + 1) / (f + self.k1 * (1 - self.b + self.b * len(d) / (self.avg or 1)))
            out.append(s)
        return out


def coverage(query, doc_terms):
    q = set(terms(query))
    return (len(q & doc_terms) / len(q)) if q else 0.0


# -------------------------------------------------------------------------------------- glossary
def glossary_classes(glossary):
    classes = []
    for g in glossary or []:
        members = [g.get("term")] + list(g.get("synonyms") or [])
        members = [m.strip() for m in members if m and m.strip()]
        if len(members) > 1:
            classes.append(members)
    return classes


def expand(query, classes):
    """Append the other members of every glossary class that appears in the query."""
    added, hits = [], []
    low = query.lower()
    for members in classes:
        present = [m for m in members if re.search(r"(?<![\w])" + re.escape(m.lower()) + r"(?![\w])", low)]
        if present:
            extra = [m for m in members if m not in present and m.lower() not in low]
            if extra:
                added += extra
                hits.append({"found": present, "added": extra})
    return (query + (" " + " ".join(added) if added else "")), hits


# --------------------------------------------------------------------------------- query building
NFR_TERMS = {
    "timing": "response time load time page load performance responsive speed latency",
    "axe": "accessibility accessible WCAG screen reader disability assistive technology",
    "security": "security secure encryption HTTPS TLS session cookie data protection headers",
    "overflow": "mobile devices responsive design screen size viewport desktop tablet",
    "reliability": "errors error handling reliability availability failures",
}
CHECK_GROUP = {"ttfb": "timing", "dom_content_loaded": "timing", "load": "timing", "lcp": "timing", "cls": "timing",
               "page_weight": "timing", "request_count": "timing", "api_response": "timing", "axe": "axe",
               "security_header": "security", "cookie_flag": "security", "https": "security", "mixed_content": "security",
               "sensitive_data_in_url": "security", "verbose_error": "security", "password_autocomplete": "security",
               "viewport_overflow": "overflow", "console_error": "reliability", "failed_requests": "reliability",
               "broken_images": "reliability"}
CATEGORY_GROUP = {"nfr_performance": "timing", "nfr_accessibility": "axe", "nfr_security": "security"}
QUOTED = re.compile(r"[\"“]([^\"”]{2,200})[\"”]|(?<![\w])'([^']{2,200})'(?![\w])")


def is_nfr(f):
    return (str(f.get("category") or "").startswith("nfr_") or bool(f.get("observed_baseline"))
            or any(c.get("nfr_ids") for c in f.get("claims") or []))


def build_queries(f, nfr_records):
    rule = f.get("rule") or {}
    qs = []
    qs.append(("statement", f.get("statement") or ""))
    struct = " ".join(str(x) for x in [f.get("entity"), f.get("field"), (rule.get("type") or "").replace("_", " "),
                                        (f.get("category") or "").replace("_", " ").replace("nfr ", "")] if x)
    qs.append(("structure", struct))
    vals = []
    for k in ("min", "max", "min_length", "max_length", "value"):
        if rule.get(k) is not None:
            vals.append("%s %s" % (rule[k], rule.get("unit") or ""))
    for k in ("allowed_values", "values", "options"):
        if isinstance(rule.get(k), list):
            vals += [str(x) for x in rule[k]]
    texts = [f.get("statement") or ""] + [c.get("text") or "" for c in f.get("claims") or []]
    for t in texts:
        for m in QUOTED.finditer(t):
            vals.append(m.group(1) or m.group(2))
    ob = f.get("observed_baseline") or {}
    if ob.get("check"):
        vals.append(ob["check"].replace("_", " "))
    qs.append(("values", " ".join(v.strip() for v in vals if v and v.strip())))
    if is_nfr(f):
        ids = {i for c in f.get("claims") or [] for i in (c.get("nfr_ids") or [])}
        checks = {r.get("check") for r in nfr_records or [] if r.get("nfr_id") in ids}
        if ob.get("check"):
            checks.add(ob["check"])
        groups = {CHECK_GROUP[c] for c in checks if c in CHECK_GROUP}
        if f.get("category") in CATEGORY_GROUP:
            groups.add(CATEGORY_GROUP[f["category"]])
        if f.get("category") == "ui_behavior" and "viewport_overflow" in checks:
            groups.add("overflow")
        if groups:
            qs.append(("nfr", " ".join(NFR_TERMS[g] for g in sorted(groups))))
    return [(n, q) for n, q in qs if q.strip()]


# ------------------------------------------------------------------------------------ retrieval
def load_json(path, default=None):
    try:
        with open(path, encoding="utf-8") as fh:
            return json.load(fh)
    except FileNotFoundError:
        return default


class Index:
    def __init__(self, reqs, emb_file, cfg_embedding):
        self.reqs = reqs
        self.by_id = {r.get("req_id"): r for r in reqs}
        self.notes = []
        prov = (cfg_embedding or {}).get("provider") or "local"
        model = (cfg_embedding or {}).get("model") or ("voyage-3.5" if prov == "voyage" else "local-hash-v1")
        self.provider, self.model = prov, model
        self.allow_external = (cfg_embedding or {}).get("allow_external_send") is True
        emb = emb_file or {}
        if emb and (emb.get("provider") != prov or emb.get("model") != model):
            raise SystemExit(json.dumps({"ok": False, "error": "embeddings.json was made with %s/%s but run_config says %s/%s: re-run embed.cjs"
                                         % (emb.get("provider"), emb.get("model"), prov, model)}))
        stored = {it["req_id"]: it for it in emb.get("items", [])}
        self.vecs = {}
        stale = []
        for r in reqs:
            txt = embed_input(r)
            it = stored.get(r.get("req_id"))
            if it and it.get("text_sha") == text_sha(txt):
                self.vecs[r["req_id"]] = unit_vec(it["vector"])
            elif prov == "local":
                self.vecs[r["req_id"]] = local_embed(txt)
                stale.append(r.get("req_id"))
            else:
                stale.append(r.get("req_id"))
        if stale:
            self.notes.append(("embedded locally (stale or missing in embeddings.json): " if prov == "local"
                               else "no current embedding, BM25 only: ") + ", ".join(map(str, stale[:20])) + (" ..." if len(stale) > 20 else ""))
        docs = [" ".join(str(x) for x in [r.get("statement"), r.get("source_text"), r.get("entity"), r.get("field"),
                                          (r.get("category") or "").replace("_", " "), r.get("actor")] if x) for r in reqs]
        self.bm25 = BM25(docs)
        self.doc_terms = [set(d) for d in self.bm25.docs]

    def embed_query(self, q):
        if self.provider == "local":
            return local_embed(q)
        if not self.allow_external:
            raise SystemExit(json.dumps({"ok": False, "error": "embedding.provider is voyage but allow_external_send is not true"}))
        return unit_vec(voyage_embed([q], self.model, "query")[0])


def norm_name(s, classes):
    s = str(s or "").strip().lower()
    for members in classes:
        if s in [m.lower() for m in members]:
            return members[0].lower()
    return s


def retrieve(index, queries, classes, actor=None, roles=None, category=None, top_k=8, widen_top_k=15, threshold=0.35):
    lists, qinfo = [], []
    n = len(index.reqs)
    rel = [0.0] * n
    sim = [0.0] * n
    cov = [0.0] * n
    ranks = [dict() for _ in range(n)]
    for name, q in queries:
        qx, hits = expand(q, classes)
        qinfo.append({"name": name, "text": q, "expanded": qx if hits else None, "glossary": hits})
        qv = index.embed_query(qx)
        cos = [cosine(qv, index.vecs[r["req_id"]]) if r["req_id"] in index.vecs else 0.0 for r in index.reqs]
        bm = index.bm25.scores(qx)
        emb_list = sorted([i for i in range(n) if cos[i] >= COS_FLOOR], key=lambda i: (-cos[i], i))
        bm_list = sorted([i for i in range(n) if bm[i] > 0], key=lambda i: (-bm[i], i))
        for ranker, lst in (("embedding", emb_list), ("bm25", bm_list)):
            lists.append(lst)
            for rnk, i in enumerate(lst, 1):
                ranks[i].setdefault(name, {})[ranker] = rnk
        for i in range(n):
            c = coverage(qx, index.doc_terms[i])
            sim[i] = max(sim[i], cos[i])
            cov[i] = max(cov[i], c)
            rel[i] = max(rel[i], max(cos[i], c))
    rrf = [0.0] * n
    for lst in lists:
        for rnk, i in enumerate(lst, 1):
            rrf[i] += 1.0 / (RRF_K + rnk)
    max_rrf = (len(lists) / (RRF_K + 1.0)) or 1.0
    score = [min(1.0, rrf[i] / max_rrf) * min(1.0, max(0.0, rel[i])) for i in range(n)]

    want_roles = {norm_name(x, classes) for x in ([actor] + list(roles or [])) if x}
    cat = (category or "").lower()
    boosted = []
    for i, r in enumerate(index.reqs):
        boosts = []
        if want_roles and norm_name(r.get("actor"), classes) in want_roles:
            boosts.append("role")
        rc = (r.get("category") or "").lower()
        if cat and rc == cat:
            boosts.append("category")
        boosted.append((min(1.0, score[i] * (1 + 0.1 * len(boosts))), boosts))

    order = sorted([i for i in range(n) if score[i] > 0], key=lambda i: (-boosted[i][0], -score[i], index.reqs[i].get("req_id")))
    best = max(score) if score else 0.0
    widened = best < threshold
    k = widen_top_k if widened else top_k
    cands = []
    for rank, i in enumerate(order[:k], 1):
        cands.append(cand(index.reqs[i], "retrieval", rank=rank, score=score[i], rank_score=boosted[i][0], boosts=boosted[i][1],
                          similarity=sim[i], term_coverage=cov[i], ranks=ranks[i]))
    return {"queries": qinfo, "threshold": threshold, "best_score": round(best, 4), "widened": widened, "top_k": k}, cands


def cand(r, via, **kw):
    c = {"req_id": r.get("req_id"), "via": via}
    for key in ("rank", "score", "rank_score", "similarity", "term_coverage"):
        if kw.get(key) is not None:
            c[key] = round(kw[key], 4) if isinstance(kw[key], float) else kw[key]
    if kw.get("boosts"):
        c["boosts"] = kw["boosts"]
    if kw.get("ranks"):
        c["ranks"] = kw["ranks"]
    if kw.get("sibling_of"):
        c["sibling_of"] = kw["sibling_of"]
    for key in ("client_id", "derived_from", "derivation", "type", "category", "actor", "statement", "source_text", "values", "ambiguities"):
        if r.get(key) not in (None, [], ""):
            c[key] = r.get(key)
    return c


def add_siblings(index, cands):
    have = {c["req_id"] for c in cands}
    out = []
    for c in list(cands):
        r = index.by_id.get(c["req_id"]) or {}
        for o in index.reqs:
            oid = o.get("req_id")
            if oid in have:
                continue
            same_client = r.get("client_id") and o.get("client_id") == r.get("client_id")
            child = o.get("derived_from") and o.get("derived_from") == r.get("req_id")
            parent = r.get("derived_from") and oid == r.get("derived_from")
            same_parent = r.get("derived_from") and o.get("derived_from") == r.get("derived_from")
            if same_client or child or parent or same_parent:
                have.add(oid)
                out.append(cand(o, "sibling", sibling_of=c["req_id"]))
    return out


# ------------------------------------------------------------------------------------------ main
def main(argv=None):
    ap = argparse.ArgumentParser(description="Hybrid retrieval (embeddings + BM25) of baseline requirements for the Auditor.")
    ap.add_argument("--dr", help="dr_id in the findings file")
    ap.add_argument("--query", help="free-text query instead of a finding")
    ap.add_argument("--actor")
    ap.add_argument("--category")
    ap.add_argument("--top-k", type=int)
    ap.add_argument("--run", help="run folder (default: GAP_RUN or the project root): run_config, output/ and nfr/ come from it; baseline/ stays shared")
    ap.add_argument("--findings")
    ap.add_argument("--verification")
    ap.add_argument("--baseline", default=os.path.join(ROOT, "baseline", "baseline.json"))
    ap.add_argument("--embeddings", default=os.path.join(ROOT, "baseline", "embeddings.json"))
    ap.add_argument("--glossary", default=os.path.join(ROOT, "baseline", "glossary.json"))
    ap.add_argument("--nfr-results")
    ap.add_argument("--config")
    ap.add_argument("--check-embeddings", action="store_true")
    ap.add_argument("--self-test", action="store_true")
    a = ap.parse_args(argv)
    if a.self_test:
        return self_test()
    run_dir = os.path.join(ROOT, a.run or os.environ.get("GAP_RUN") or "")
    a.findings = a.findings or os.path.join(run_dir, "output", "discovered_requirements.json")
    a.verification = a.verification or os.path.join(run_dir, "output", "verification.json")
    a.nfr_results = a.nfr_results or os.path.join(run_dir, "nfr", "results.json")
    a.config = a.config or os.path.join(run_dir, "run_config.json")

    cfg = load_json(a.config, {}) or {}
    base_path = a.baseline if os.path.exists(a.baseline) else os.path.join(ROOT, "baseline", "baseline_draft.json")
    data = load_json(base_path, [])
    reqs = data if isinstance(data, list) else data.get("requirements", [])
    if not reqs:
        print(json.dumps({"ok": False, "error": "no requirements in %s" % base_path}))
        return 2
    emb = load_json(a.embeddings, {}) or {}

    if a.check_embeddings:
        if emb.get("provider") != "local":
            print(json.dumps({"ok": False, "error": "check needs local-hash-v1 embeddings (provider %r)" % emb.get("provider")}))
            return 2
        by = {r.get("req_id"): r for r in reqs}
        worst, maxdiff, checked, skipped = 1.0, 0.0, 0, []
        for it in emb.get("items", []):
            r = by.get(it["req_id"])
            if not r or text_sha(embed_input(r)) != it.get("text_sha"):
                skipped.append(it["req_id"])
                continue
            mine = local_embed(embed_input(r))
            worst = min(worst, cosine(unit_vec(mine), unit_vec(it["vector"])))
            maxdiff = max(maxdiff, max(abs(x - y) for x, y in zip(mine, it["vector"])))
            checked += 1
        ok = checked > 0 and worst > 0.9999 and maxdiff <= 2e-5
        print(json.dumps({"ok": ok, "checked": checked, "min_cosine": round(worst, 6), "max_abs_diff": maxdiff,
                          "skipped_text_changed": skipped, "baseline": os.path.relpath(base_path, ROOT)}, indent=2))
        return 0 if ok else 1

    ret = cfg.get("retrieval") or {}
    top_k = a.top_k or ret.get("top_k", 8)
    widen = max(ret.get("widen_top_k", 15), top_k)
    threshold = ret.get("threshold", 0.35)
    classes = glossary_classes(load_json(a.glossary, []))
    index = Index(reqs, emb, cfg.get("embedding"))
    notes = list(index.notes)
    if base_path != a.baseline:
        notes.append("baseline.json not found; searched baseline_draft.json (not QA-approved)")

    if a.query:
        meta, cands = retrieve(index, [("query", a.query)], classes, actor=a.actor, category=a.category,
                               top_k=top_k, widen_top_k=widen, threshold=threshold)
        cands += add_siblings(index, cands)
        print(json.dumps({"ok": True, **meta, "candidates": cands, "notes": notes}, indent=2, ensure_ascii=False))
        return 0

    if not a.dr:
        ap.error("give --dr, --query, --check-embeddings or --self-test")
    f = next((x for x in load_json(a.findings, []) or [] if x.get("dr_id") == a.dr), None)
    if f is None:
        print(json.dumps({"ok": False, "error": "%s not in %s" % (a.dr, a.findings)}))
        return 2
    v = next((x for x in load_json(a.verification, []) or [] if x.get("dr_id") == a.dr), None)
    if v and v.get("revised_statement"):
        f = dict(f, statement=v["revised_statement"])
        notes.append("using the Verifier's revised_statement")
    nfr_records = load_json(a.nfr_results, []) or []
    queries = build_queries(f, nfr_records)
    meta, cands = retrieve(index, queries, classes, actor=f.get("actor"), roles=f.get("roles_observed"),
                           category=f.get("category"), top_k=top_k, widen_top_k=widen, threshold=threshold)
    have = {c["req_id"] for c in cands}
    extra = add_siblings(index, cands)
    have |= {c["req_id"] for c in extra}
    if is_nfr(f):
        rt = f.get("related_threshold")
        for rid in [x.strip() for x in str(rt or "").split(",") if x.strip()]:
            if rid in index.by_id and rid not in have:
                extra.append(cand(index.by_id[rid], "related_threshold"))
                have.add(rid)
            elif rid not in index.by_id:
                notes.append("related_threshold %s is not in the baseline" % rid)
        for r in reqs:
            if r.get("type") == "non_functional" and r.get("req_id") not in have:
                extra.append(cand(r, "nfr_all"))
                have.add(r.get("req_id"))
    print(json.dumps({"ok": True, "dr_id": a.dr, **meta, "candidates": cands + extra, "notes": notes,
                      "reminder": "Candidate order means nothing for the label; judge each on its own text."},
                     indent=2, ensure_ascii=False))
    return 0


# ------------------------------------------------------------------------------------ self-test
def self_test():
    cases = []

    def case(name, cond, detail=None):
        cases.append((name, bool(cond), detail))

    # Reference values produced by scripts/embed.cjs (Node) for the same inputs.
    case("fnv1a matches embed.cjs", [fnv1a("w:hello"), fnv1a("c:#zo"), fnv1a("b:up to")] == [2623896756, 2443761738, 2957330193],
         [fnv1a("w:hello"), fnv1a("c:#zo"), fnv1a("b:up to")])
    refs = [("Users can order up to 100 units per item.", 48,
             [[13, -0.26422], [28, -0.26422], [231, 0.26422], [252, 0.26422], [283, -0.26422], [779, 0.26422]]),
            ("Zoë’s café: 1,5 kg, 2.50 EUR; ÉCOLE 😀 𝒜bc", 44,
             [[44, -0.26509], [132, 0.26509], [137, -0.26509], [160, -0.26509], [204, 0.26509], [334, -0.26509]])]
    for text, nonzero, top in refs:
        v = local_embed(text)
        nz = sorted([[i, x] for i, x in enumerate(v) if x != 0], key=lambda p: (-abs(p[1]), p[0]))
        ok = len(nz) == nonzero and all(a[0] == b[0] and abs(a[1] - b[1]) <= 1e-5 for a, b in zip(nz[:6], top))
        case("local_embed matches embed.cjs: %r" % text[:24], ok, {"nonzero": len(nz), "top": nz[:6]})

    reqs = [
        {"req_id": "US-07", "client_id": "US-07", "type": "functional", "category": "validation", "actor": "Customer",
         "statement": "The system shall limit order quantity to 100 units per item.", "source_text": "Users can order up to 100 units per item."},
        {"req_id": "US-07.1", "client_id": "US-07", "derived_from": "US-07", "type": "functional", "category": "error_handling", "actor": "Customer",
         "statement": "Orders over the limit are rejected with a message.", "source_text": "Orders above this limit are rejected with a message."},
        {"req_id": "US-09", "client_id": "US-09", "type": "functional", "category": "business_rule", "actor": "Admin",
         "statement": "Admins can export reports as CSV.", "source_text": "Admins can export reports as CSV."},
        {"req_id": "NFR-1", "type": "non_functional", "category": "nfr_performance", "actor": None,
         "statement": "Pages should load within 2 seconds.", "source_text": "Each page shall load within 2 seconds."},
        {"req_id": "B-1", "type": "functional", "category": "business_rule", "actor": "Customer",
         "statement": "The basket is saved for 30 days.", "source_text": "The basket is saved for 30 days."},
    ]
    classes = glossary_classes([{"term": "basket", "synonyms": ["cart", "shopping cart"]}, {"term": "Customer", "synonyms": ["Applicant"]}])
    idx = Index(reqs, {}, {"provider": "local", "model": "local-hash-v1"})
    f = {"dr_id": "DR-1", "statement": "The system shall reject order quantities above 50 with the message 'Quantity must be between 1 and 50'.",
         "category": "validation", "actor": "Applicant", "entity": "Order", "field": "quantity", "rule": {"type": "range", "min": 1, "max": 50}}
    meta, cands = retrieve(idx, build_queries(f, []), classes, actor=f["actor"], category=f["category"], top_k=3, widen_top_k=5)
    case("quantity finding retrieves US-07 first", cands and cands[0]["req_id"] == "US-07", [c["req_id"] for c in cands])
    case("role boost via glossary (Applicant = Customer)", cands and "role" in cands[0].get("boosts", []), cands[:1])
    sib = add_siblings(idx, cands[:1])
    case("sibling US-07.1 added", any(s["req_id"] == "US-07.1" and s["via"] == "sibling" for s in sib), sib)
    meta, cands = retrieve(idx, [("q", "cart expiry")], classes, top_k=3)
    case("glossary expansion: 'cart' finds the basket requirement", cands and cands[0]["req_id"] == "B-1", [c["req_id"] for c in cands])
    meta, cands = retrieve(idx, [("q", "zebra telescope harmonica")], classes, top_k=3, widen_top_k=5, threshold=0.35)
    case("unrelated query -> below threshold, widened", meta["widened"] is True and meta["best_score"] < 0.35, meta)
    nf = {"dr_id": "DR-2", "statement": "Observed in the test environment: load for /apply had a median of 1315 ms.",
          "category": "nfr_performance", "observed_baseline": {"check": "load"}, "claims": [{"nfr_ids": ["NFR-0001"]}]}
    q = dict(build_queries(nf, [{"nfr_id": "NFR-0001", "check": "load"}]))
    case("NFR finding gets an nfr query", "nfr" in q and "load time" in q["nfr"], q)
    case("expand() records hits", expand("add to cart", classes)[1][0]["added"] == ["basket", "shopping cart"], expand("add to cart", classes))

    failed = [c for c in cases if not c[1]]
    for name, ok, detail in cases:
        print(("PASS " if ok else "FAIL ") + name + ("" if ok else "  " + json.dumps(detail, default=str, ensure_ascii=False)))
    print("%d/%d passed" % (len(cases) - len(failed), len(cases)))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
