"""A movement's running total: made when a church closes, added together, and reported at the cycle's end.

What is kept: counts, sums and sums of squares, and how many comments mention each theme on a fixed list.
What is never kept: anyone's answers, anything anyone wrote, or which church a number came from.
The total stays on the server, is never shown, and is deleted once the movement's report has been saved.

stdin JSON, one of:
  {"action": "add", "total": {...} | null, "church_name": str, "rows": [report-engine rows]}
  {"action": "report", "total": {...}, "movement_name": str, "report_date": str, "survey_period": str,
   "report_out": path, "review_out": path, "facilitator_out": path, "themes_out": path}
stdout (last line) JSON: {"ok": true, "total": {...}} | {"ok": true, "summary": {...}} | {"ok": false, "error": str}
"""
import json
import sys
import traceback
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE / "survey_review")]
VERSION = 1  # raise this whenever the layout or meaning of a total changes
SINGLE = ["gender", "age_group", "relationship_status", "attendance_frequency", "tenure", "small_group_frequency", "volunteer_frequency"]
STAGED = ["gender", "age_group", "tenure", "attendance_frequency", "small_group_frequency", "volunteer_frequency"]
CHANGE = ["gender", "age_3band", "tenure", "journey_post", "attends_weekly"]
# One answer standing in for each combined group, so the report's own code can be reused on counts.
AGE_FOR_BAND = {"16-29": "20-29", "30-49": "30-39", "50+": "50-59"}


def _count(d, *keys):
    k = json.dumps(keys)  # answers can contain any punctuation, so keys are stored as JSON lists
    d[k] = d.get(k, 0) + 1


def _whole(v):
    try:
        return int(v) if int(v) in (1, 2, 3, 4, 5) else None
    except (TypeError, ValueError):
        return None


def full_report_counts(rows):
    from church_profile_report import AGE_3BAND_MAP, _clean, _parse_multiselect
    from church_report import score_respondent
    from demographic_privacy import parse_multi
    from generate_report import normalize_row
    t = dict(n=len(rows), stage={}, items={}, single={k: {} for k in SINGLE}, children={}, ethnicity={}, pairs={},
             by_stage={k: {} for k in STAGED}, kids_stage={}, change={}, by_change={k: {} for k in CHANGE})
    for raw in rows:
        r = normalize_row(raw)
        scored = score_respondent(r, "church")
        stage, change = _whole(r.get("journey_post")), _whole(r.get("spiritual_change"))
        _count(t["stage"], scored.journey if scored.journey in (1, 2, 3, 4, 5) else None)
        for code, v in scored.item_values.items():
            _count(t["items"], scored.journey if scored.journey in (1, 2, 3, 4, 5) else None, code, v >= 4)
        for k in SINGLE:
            v = _clean(r.get(k))
            if v is None: continue
            _count(t["single"][k], v)
            if k in STAGED and stage: _count(t["by_stage"][k], v, stage)
        kids = _parse_multiselect(r.get("children_in_household"))
        for v in kids: _count(t["children"], v)
        for v in parse_multi(r.get("race_ethnicity")): _count(t["ethnicity"], v)
        if stage and kids and kids != ["None"]: _count(t["kids_stage"], stage)
        if _whole(r.get("journey_pre")) and stage: _count(t["pairs"], _whole(r["journey_pre"]), stage)
        if change:
            _count(t["change"], change)
            weekly = _clean(r.get("attendance_frequency"))
            groups = dict(gender=_clean(r.get("gender")), age_3band=AGE_3BAND_MAP.get(_clean(r.get("age_group"))), tenure=_clean(r.get("tenure")),
                          journey_post=stage, attends_weekly=None if weekly is None else weekly == "Every week")
            for k, v in groups.items():
                if v is not None: _count(t["by_change"][k], v, change)
    return t


def _rows(counts, fields, n):
    """n plain rows holding just these fields, matching the counts exactly."""
    out = [dict(zip(fields, json.loads(k))) for k, c in sorted(counts.items()) for _ in range(c)]
    return out + [{} for _ in range(n - len(out))]


def full_report_inputs(t):
    """(aggregate, demographics, maturity, change) as the full report's own code makes them from rows."""
    from church_profile_report import change_profile, demographics_profile, maturity_profile
    from church_report import RespondentScore, aggregate_church
    n = t["n"]
    # Statements: within each stage, the right number agreeing, not agreeing and not asked.
    people = []
    for key, size in sorted(t["stage"].items()):
        stage = json.loads(key)[0]
        group = [RespondentScore("", stage, {}, {}, {}) for _ in range(size)]
        codes = {json.loads(k)[1] for k in t["items"]}
        for code in codes:
            yes, no = (t["items"].get(json.dumps([stage, code, a]), 0) for a in (True, False))
            for i, person in enumerate(group[:yes + no]): person.item_values[code] = 5 if i < yes else 1
        people += group
    agg = aggregate_church(people)

    demo_rows = [{} for _ in range(n)]
    for k in SINGLE:
        for row, own in zip(demo_rows, _rows(t["single"][k], [k], n)): row.update(own)
    for name, counts in (("children_in_household", t["children"]), ("race_ethnicity", t["ethnicity"])):
        for row in demo_rows: row[name] = []
        for key, c in sorted(counts.items()):
            for row in demo_rows[:c]: row[name].append(json.loads(key)[0])
    demo = demographics_profile(demo_rows)

    mat = maturity_profile(_rows(t["stage"], ["journey_post"], n))
    mat["reflection"] = maturity_profile(_rows(t["pairs"], ["journey_pre", "journey_post"], n))["reflection"]
    for k in STAGED:
        found = maturity_profile(_rows(t["by_stage"][k], [k, "journey_post"], n))["crosstab_by_dimension"]
        if k in found: mat["crosstab_by_dimension"][k] = found[k]
    kids = [{**r, "children_in_household": ["Yes"]} if r else r for r in _rows(t["kids_stage"], ["journey_post"], n)]
    mat["crosstab_by_dimension"].update({k: v for k, v in maturity_profile(kids)["crosstab_by_dimension"].items() if k == "children_in_household"})

    chg = change_profile(_rows(t["change"], ["spiritual_change"], n))
    for k in CHANGE:
        rows = _rows(t["by_change"][k], [k, "spiritual_change"], n)
        for r in rows:
            if k == "age_3band" and k in r: r["age_group"] = AGE_FOR_BAND[r[k]]
            if k == "attends_weekly" and k in r: r["attendance_frequency"] = "Every week" if r[k] else "Monthly"
        found = change_profile(rows)["crosstab_by_dimension_4band"]
        out = {"journey_post": "maturity_4band", "attends_weekly": "attends_every_week"}.get(k, k)
        if out in found: chg["crosstab_by_dimension_4band"][out] = found[out]
    return agg, demo, mat, chg


def church_total(church_name, rows):
    import engine as B
    from cohort_report import redact_comment
    from comments_wordcloud import theme_totals
    valid = B.from_report_rows(rows)
    comments = [c for c in (redact_comment(str(r.get("comment_text") or "").strip()) for r in rows) if c]
    return dict(version=VERSION, review=B.T.tally(valid, B), full=full_report_counts(rows),
                comments=dict(n=len(comments), themes=theme_totals(comments, church_name)))


def _plus(a, b):
    """Add two sets of named counts; a name missing from one side counts as nothing."""
    if isinstance(a, dict): return {k: _plus(a[k], b[k]) if k in a and k in b else a.get(k, b.get(k)) for k in sorted({*a, *b})}
    return a + b


def add(total, new):
    import tally
    if total is None: return new
    if total.get("version") != new["version"]: raise ValueError("These totals were made by different report versions")
    return dict(version=VERSION, review=tally.merge(total["review"], new["review"]), full=_plus(total["full"], new["full"]),
                comments=_plus(total["comments"], new["comments"]))


def main():
    p = json.loads(sys.stdin.read())
    if p["action"] == "add":
        return {"total": add(p.get("total"), church_total(p.get("church_name") or "", p["rows"]))}
    if p["action"] != "report": raise ValueError("Unknown action")
    import movement_report
    return {"summary": movement_report.build(p)}


if __name__ == "__main__":
    try:
        print(json.dumps({"ok": True, **main()}))
    except Exception as exc:  # noqa: BLE001
        traceback.print_exc(file=sys.stderr)
        print(json.dumps({"ok": False, "error": str(exc)}))
        sys.exit(1)
