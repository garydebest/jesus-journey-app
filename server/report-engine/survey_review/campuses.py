"""Campus profiles for a multi-site church's overall Facilitator's Report (December 2026).

Describes each campus across the four Goals so leaders can see what is shared and what is distinctive.
Campuses are listed in the church's own order and are never ranked. Only campuses that received their
own report are passed in, so nothing here can expose a small campus.
"""
from reportlab.platypus import Spacer, KeepTogether

import render_pdf as R
from render_pdf import P, E, W, BODY, SMALL, CELL_S, HEAD_S, H2
from stats import mean


def profiles(rows, campuses, B):
    out = []
    for c in campuses:
        own = [r for r in rows if r.get("campus") == c["id"]]
        if len(own) < B.MIN_N:
            continue
        full = [r for r in own if r["stage"] >= 3 and r.get("full_form", True)]
        goals = {}
        for g in B.L.GOALS:
            codes = [i for p in B.PATHWAYS if p["goal"] == g for i in p["items"]]
            goals[g] = round(100 * mean([mean([r[i] >= 4 for i in codes]) for r in full])) if len(full) >= B.MIN_N else None
        out.append(dict(name=c["name"], n=len(own), growing=round(100 * sum(r["change"] in (1, 2) for r in own) / len(own)), goals=goals))
    return out


def flowables(profs, B):
    if not profs:
        return []
    goals = list(B.L.GOALS)
    head = [P(E(h), HEAD_S) for h in ["Campus", "People", "Growing"] + goals]
    data = [head] + [[P(E(p["name"]), CELL_S), P(str(p["n"]), CELL_S), P(f"{p['growing']}%", CELL_S)]
                     + [P("n/a" if p["goals"][g] is None else f"{p['goals'][g]}%", CELL_S) for g in goals] for p in profs]
    widths = [W * .15, W * .10, W * .12] + [W * .63 / len(goals)] * len(goals)
    return [KeepTogether([P("Our campuses", H2),
            P(E("Use this table to ask what the campuses share and what is distinctive about each one. It is not a ranking, and small differences may be chance."), BODY),
            Spacer(1, 6), R.table(data, widths), Spacer(1, 6),
            P(E("Growing: people who say they grew significantly or a little over the past year. Goal figures are the percentage answering Always or Mostly true, "
                "from the believers at each campus who answered all 63 statements. Campuses without their own report are not listed, but they are included in the overall report."), SMALL)])]
