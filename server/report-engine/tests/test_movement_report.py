"""The four movement PDFs render from a running total and never name a church."""
import json
import subprocess
import sys
import tempfile
from pathlib import Path

from pypdf import PdfReader

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE), str(HERE.parent)]
import test_movement_total as T  # noqa: E402

NAMES = ["Zebulon Chapel", "Quillfeather Church", "Xanthe Fellowship"]
total = T.running([(name, T.church(i, n)) for i, (name, n) in enumerate(zip(NAMES, (61, 35, 90)))])
with tempfile.TemporaryDirectory() as d:
    outs = {f"{k}_out": f"{d}/{k}.pdf" for k in ("report", "review", "facilitator", "themes")}
    run = subprocess.run([sys.executable, "movement_total.py"], cwd=HERE.parent, capture_output=True, text=True, input=json.dumps(dict(
        action="report", total=total, movement_name="Riverside Movement", report_date="12/29/2026", survey_period="1/1/2026 - 12/31/2026", **outs)))
    assert run.returncode == 0, run.stderr[-2000:]
    for kind, path in outs.items():
        text = " ".join(page.extract_text() for page in PdfReader(path).pages)
        assert "Riverside Movement" in text, kind
        assert not any(name in text for name in NAMES), f"{kind} names a church"
print("movement report rendering: ok")
