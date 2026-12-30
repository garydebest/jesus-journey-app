"""A movement's running total must report exactly what its churches' combined answers would have."""
import json
import random
import sys
import unittest
from pathlib import Path

ENGINE = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ENGINE), str(ENGINE / "survey_review"), str(Path(__file__).resolve().parent)]
import engine as B  # noqa: E402
import movement_total as M  # noqa: E402
import synth_data as S  # noqa: E402
from church_profile_report import change_profile, demographics_profile, maturity_profile  # noqa: E402
from church_report import aggregate_church, score_respondent  # noqa: E402
from comments_wordcloud import OTHER, analyse_comments, analyse_totals  # noqa: E402
from generate_report import normalize_row  # noqa: E402

SHORT = json.loads((ENGINE.parents[1] / "shared/shortFormConfig.json").read_text())["retained"]
COMMENTS = ["I want to learn to pray.", "Our small group has carried me through a hard year.", "More teaching on the Bible, please.",
            "I am lonely and would love a mentor.", "Grateful for the prayer support here.", "Email me at someone@example.com"]


def church(seed, n):
    random.seed(seed)
    out = []
    for i in range(n):
        r = S.make_row(i)
        r["children_in_household"] = r["children_in_household"].split("|")
        r["race_ethnicity"] = random.choice([[r["race_ethnicity"]], [], ["Asian descent", "White/Caucasian"]])
        r["comment_text"] = random.choice(COMMENTS + [""] * 6)
        for k in ("gender", "tenure", "age_group", "attendance_frequency"):
            if random.random() < .04: r[k] = random.choice([None, "Prefer not to say"])
        if random.random() < .05: r["spiritual_change"] = None
        if r["journey_pre"] in (1, 2):
            for c in S.ITEM_CODES:
                if c not in SHORT: r.pop(c)
        out.append(r)
    return out


def running(churches):
    total = None
    for name, rows in churches:
        # Stored as JSON between churches, exactly as the database does.
        total = json.loads(json.dumps(M.add(total, M.church_total(name, rows))))
    return total


class MovementTotal(unittest.TestCase):
    maxDiff = 2000

    def setUp(self):
        self.churches = [(f"Church {i}", church(i, n)) for i, n in enumerate((61, 140, 35, 12))]
        self.rows = [r for _, rows in self.churches for r in rows]
        self.total = running(self.churches)

    def test_survey_review_matches_combined_answers(self):
        people = B.from_report_rows(self.rows)
        direct, summed = B.select(people), B.select(self.total["review"])
        self.assertEqual(direct, summed)
        self.assertGreater(direct["n_full"], 100)
        self.assertEqual(B.render("M", people, direct), B.render("M", self.total["review"], summed))
        self.assertEqual(B.render_facilitator("M", people, direct), B.render_facilitator("M", self.total["review"], summed))

    def test_full_report_matches_combined_answers(self):
        for rows, total in ((self.rows, self.total), (self.churches[3][1], running(self.churches[3:])), (self.churches[2][1], running(self.churches[2:3]))):
            norm = [normalize_row(r) for r in rows]
            direct = (aggregate_church([score_respondent(r, "church") for r in norm]), demographics_profile(norm), maturity_profile(norm), change_profile(norm))
            for name, a, b in zip(("statements", "demographics", "maturity", "change"), direct, M.full_report_inputs(total["full"])):
                with self.subTest(section=name, people=len(rows)): self.assertEqual(json.loads(json.dumps(a)), json.loads(json.dumps(b)))

    def test_order_of_churches_does_not_matter(self):
        self.assertEqual(self.total, running(self.churches[::-1]))

    def test_comment_themes_match_and_no_words_are_kept(self):
        usable = [r["comment_text"] for r in self.rows if r["comment_text"] and "@" not in r["comment_text"]]
        direct = analyse_comments(usable)
        summed = analyse_totals(self.total["comments"]["themes"], self.total["comments"]["n"])
        key = lambda a: sorted((t["label"], t["category"], t["count"]) for t in a["terms"] if t["category"] != OTHER)
        self.assertEqual(key(direct), key(summed)); self.assertTrue(summed["terms"])
        self.assertEqual(analyse_totals({"Learning to pray": 4}, 4)["terms"], [])
        kept = json.dumps(self.total)
        for words in ("Church 1", "someone@example.com", "carried me", "lonely"): self.assertNotIn(words, kept)

    def test_versions_are_never_mixed(self):
        with self.assertRaises(ValueError): M.add({**self.total, "version": 0}, self.total)


if __name__ == "__main__":
    unittest.main()
