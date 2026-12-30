"""Renders a movement's reports from its running total (see movement_total.py).

The church report's own pages are reused. Their fixed wording is reworded for a movement as each file
loads, before any line is measured or wrapped, so layout stays correct and the church wording stays in one place.
"""
import ast
import json
import re
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
# Wording about someone's own church, or churches in general, stays as it is.
KEEP = re.compile(r"church community|church gatherings|church participation|church groups|in church and|church life|outside the church|"
                  r"church programs|time involved in th|activities of the church|for every church|such as church", re.I)
SWAPS = [
    ("As the church sees it in its Survey Review. These", "As the movement sees it in its Survey Review. These"),
    ("Profile of My Church", "Profile of Our Movement"),
    ("Engagement in Our Church", "Engagement in Our Churches"),
    ("part of this church for", "part of our church for"),
    ("all church respondents", "all respondents"),
    ("In our church, X%", "In our movement, X%"),
    (" Read the Comments Report for their own words.", ""),
    (" Read the Comments Report directly.", ""),
    ("It is created automatically from the comments in your Comments Report, after the same privacy safeguards: comments with obvious identifying details are withheld, "
     "and no cloud is made from fewer than five comments.",
     "It adds together the theme counts from each church's written comments. Comments with obvious identifying details were left out, and nobody's own words were kept."),
    ("some nuance is always lost; the full Comments Report remains the authoritative record of what people said.",
     "some nuance is always lost. Movement reports never include quotations."),
]


def reword(text):
    for a, b in SWAPS: text = text.replace(a, b)
    if KEEP.search(text) or "Our Churches" in text or "our church for" in text: return text
    text = re.sub(r"\bCHURCH\b", "MOVEMENT", re.sub(r"\bChurch\b", "Movement", text))
    return re.sub(r"\bchurch\b(?! contact)", "movement", text) if "each church's written" not in text else text


class _Wording(ast.NodeTransformer):
    def visit_Constant(self, node):
        if isinstance(node.value, str): node.value = reword(node.value)
        return node


def _load(name, folder=HERE):
    path = folder / f"{name}.py"
    module = type(sys)(name)
    module.__file__ = str(path)
    sys.modules[name] = module
    exec(compile(_Wording().visit(ast.parse(path.read_text())), str(path), "exec"), module.__dict__)
    return module


def build(p):
    review = HERE / "survey_review"
    L, B = _load("phrase_library", review), _load("engine", review)
    RP = _load("render_pdf", review)
    builder, full, cloud = _load("report_builder"), _load("build_full_report"), _load("comments_wordcloud")
    from movement_total import VERSION, full_report_inputs
    total, name, date = p["total"], p["movement_name"], p["report_date"]
    if total.get("version") != VERSION: raise ValueError("This total was made by a different report version")
    agg, demo, mat, chg = full_report_inputs(total["full"])
    full.set_report_data(builder.build_from_aggregates(church_name=name, report_date=date, survey_period=p["survey_period"],
                                                       aggregate=agg, demographics=demo, maturity=mat, change=chg))
    full.OUT_PATH = p["report_out"]
    full.main()
    sel = B.select(total["review"])
    RP.church_pdf(Path(p["review_out"]), name, sel, B, L)
    RP.facilitator_pdf(Path(p["facilitator_out"]), name, total["review"], sel, B, L)
    cloud.build_wordcloud_pdf(p["themes_out"], name, date, [], cloud.analyse_totals(total["comments"]["themes"], total["comments"]["n"]))
    return json.loads(json.dumps(sel, default=str))
