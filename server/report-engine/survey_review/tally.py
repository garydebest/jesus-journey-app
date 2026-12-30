"""Counts and sums behind the Survey Review (December 2026).

`tally(rows)` reduces respondent rows to whole-number counts and sums; the engine reads only those. The
same tallies can be added together, so a movement's churches share one running total and get exactly the
report their combined rows would have produced. Nothing here can be matched back to a person's answer sheet.

Scores are kept as whole numbers on fixed scales so adding churches in any order gives the same total.
"""
import math
from fractions import Fraction

from stats import NOT_CLEAR, t_ppf

PW_SCALE = 60  # a pathway averages 3 to 5 statements, so 60 x the average is always a whole number

ABOUT_COUNTS = {
    "weekly": lambda r: r["attendance"] == "Every week",
    "infrequent": lambda r: r["attendance"] in ("Monthly", "Every few months", "Infrequently or never"),
    "new": lambda r: r["tenure"] in ("Less than 1 year", "1-2 years"),
    "long": lambda r: r["tenure"] == "11 or more years",
    "young": lambda r: r["age"] in ("16-19", "20-29"),
    "older": lambda r: r["age"] == "60 and older",
    "kids": lambda r: r["children"] == "Yes",
    "single": lambda r: r["relationship"] in ("Independent single", "Single in relationship"),
    "separated": lambda r: r["relationship"] in ("Divorced", "Married but separated"),
    "minority": lambda r: r["ethnicity"] == "Other",
    "no_small_group": lambda r: r["smallgroup"] in ("Every few months", "Infrequently or never"),
    "volunteer": lambda r: r["volunteer"] in ("Every week", "A few times/month"),
}
GROUP_VALUES = [("age", ["16-19", "20-29", "30-39", "40-49", "50-59", "60 and older"]), ("gender", ["Male", "Female"]),
                ("tenure", ["Less than 1 year", "1-2 years", "3-5 years", "6-10 years", "11 or more years"])]
GROUP_LABELS = {"infrequent": "Those of us who seldom attend", "no_small_group": "Those of us not in a small group",
                "minority": "People of non-White backgrounds", "single": "Single people", "kids": "Households with children"}


def groups(L):
    """(key, label shown, test) for every group screened for unusual results, in report order."""
    out = [(f"{f}:{v}", L.GROUP_LABELS[f][v], lambda r, f=f, v=v: r[f] == v) for f, vals in GROUP_VALUES for v in vals]
    return out + [(k, label, ABOUT_COUNTS[k]) for k, label in GROUP_LABELS.items()]


def is_full(r):
    return r["stage"] >= 3 and r.get("full_form", True)


class Scales:
    """Whole-number versions of the per-person comparisons the engine makes."""

    def __init__(self, E):
        bel, pra = [c for c in E.CODES if E.BEL(c)], [c for c in E.CODES if not E.BEL(c)]
        self.same = {c: bel if E.BEL(c) else pra for c in E.CODES}
        self.bel, self.pra = bel, pra
        self.gap = [p for p in E.PATHWAYS if any(E.BEL(c) for c in p["items"]) and any(not E.BEL(c) for c in p["items"])]
        self.goal = {g: [c for p in E.PATHWAYS if p["goal"] == g for c in p["items"] if not E.BEL(c)] for g in E.L.GOALS}


def _pw(r, codes):
    return PW_SCALE // len(codes) * sum(r[c] for c in codes) if codes else 0


def _add(pair, v):
    pair[0] += v; pair[1] += v * v


def tally(rows, E):
    sc = Scales(E); names = [str(p["num"]) for p in E.PATHWAYS]
    block = lambda: dict(n=0, pw={k: [0, 0] for k in names})
    grp = groups(E.L)
    t = dict(n=0, stage={str(s): 0 for s in range(1, 6)}, change={str(c): 0 for c in range(1, 6)},
             stage_growing={str(s): 0 for s in range(1, 6)}, about={k: 0 for k in ABOUT_COUNTS},
             full=dict(n=0, stages={str(s): dict(block(), sum={c: 0 for c in E.CODES}, agree={c: 0 for c in E.CODES}) for s in (3, 4, 5)},
                       rel={c: [0, 0] for c in E.CODES}, gap={str(p["num"]): [0, 0] for p in sc.gap},
                       gap_rel={str(p["num"]): [0, 0] for p in sc.gap}, goal={g: [0, 0] for g in E.L.GOALS}),
             groups={k: dict(n=0, growing=0, full={str(s): block() for s in (3, 4, 5)}) for k, _, _ in grp})
    for r in rows:
        s = str(r["stage"]); growing = r["change"] in (1, 2)
        t["n"] += 1; t["stage"][s] += 1; t["stage_growing"][s] += growing
        if r["change"]: t["change"][str(r["change"])] += 1
        for k, f in ABOUT_COUNTS.items(): t["about"][k] += bool(f(r))
        mine = [t["groups"][k] for k, _, f in grp if f(r)]
        for g in mine: g["n"] += 1; g["growing"] += growing
        if not is_full(r): continue
        F = t["full"]; S = F["stages"][s]; F["n"] += 1
        blocks = [S] + [g["full"][s] for g in mine]
        for b in blocks: b["n"] += 1
        for p in E.PATHWAYS:
            v = _pw(r, p["items"])
            for b in blocks: _add(b["pw"][str(p["num"])], v)
        kind = {id(sc.bel): sum(r[c] for c in sc.bel), id(sc.pra): sum(r[c] for c in sc.pra)}
        for c in E.CODES:
            S["sum"][c] += r[c]; S["agree"][c] += r[c] >= 4
            same = sc.same[c]; _add(F["rel"][c], len(same) * r[c] - kind[id(same)])
        gaps = [_pw(r, [c for c in p["items"] if E.BEL(c)]) - _pw(r, [c for c in p["items"] if not E.BEL(c)]) for p in sc.gap]
        for p, v in zip(sc.gap, gaps):
            _add(F["gap"][str(p["num"])], v); _add(F["gap_rel"][str(p["num"])], len(gaps) * v - sum(gaps))
        for g, codes in sc.goal.items():
            _add(F["goal"][g], len(sc.pra) * sum(r[c] for c in codes) - len(codes) * kind[id(sc.pra)])
    return t


def merge(a, b):
    """Add two tallies with the same layout. Raises if the layouts differ, so versions are never mixed."""
    if isinstance(a, dict) and isinstance(b, dict):
        if a.keys() != b.keys(): raise ValueError("These totals were made by different report versions")
        return {k: merge(a[k], b[k]) for k in a}
    if isinstance(a, list) and isinstance(b, list) and len(a) == len(b): return [merge(x, y) for x, y in zip(a, b)]
    if isinstance(a, int) and isinstance(b, int): return a + b
    raise ValueError("These totals were made by different report versions")


# ------------------------------------------------------------------ results from sums
def moments(n, pair, scale):
    """(n, mean, sample variance) of a value whose sum and sum of squares are held at `scale`."""
    s, q = pair
    if not n: return 0, float("nan"), 0.0
    return n, float(Fraction(s) / (n * scale)), float(Fraction(n * q - s * s) / (n * (n - 1) * scale * scale)) if n > 1 else 0.0


def one_sample(m, conf):
    n, mean, var = m
    if n < 2: return dict(NOT_CLEAR)
    se = math.sqrt(var / n) or 1e-9
    t = t_ppf(1 - (1 - conf) / 2, max(n - 1, 1))
    return dict(diff=mean, lo=mean - t * se, hi=mean + t * se)


def two_sample(a, b, conf):
    """Welch difference a-b with t-based interval; the same method as stats.mean_diff."""
    (na, ma, xa), (nb, mb, xb) = a, b
    if na < 2 or nb < 2: return dict(NOT_CLEAR)
    d = ma - mb; va, vb = xa / na, xb / nb
    se = math.sqrt(va + vb) or 1e-9
    df = (va + vb) ** 2 / (va ** 2 / (na - 1) + vb ** 2 / (nb - 1) or 1e-9)
    t = t_ppf(1 - (1 - conf) / 2, max(df, 1))
    return dict(diff=d, lo=d - t * se, hi=d + t * se)


def stage_matched(blocks, stages, k):
    """Moments of (pathway score - average for that person's stage) over people in several stages."""
    n = 0; tot = Fraction(0); sq = Fraction(0)
    for s, b in blocks.items():
        if not b["n"]: continue
        m = Fraction(stages[s]["pw"][k][0], stages[s]["n"]); p, q = b["pw"][k]
        n += b["n"]; tot += p - b["n"] * m; sq += q - 2 * m * p + b["n"] * m * m
    return moments(n, (tot, sq), PW_SCALE)


def rest_of(stages, blocks):
    """Everyone in the full-survey stages who is not in this group."""
    return {s: dict(n=stages[s]["n"] - b["n"], pw={k: [stages[s]["pw"][k][i] - b["pw"][k][i] for i in (0, 1)] for k in b["pw"]})
            for s, b in blocks.items()}
