#!/usr/bin/env python3
"""Splice the data and app.js into template.html -> one self-contained HTML file
with no external dependencies. Run after the balancing and ordering steps."""
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
from config.loader import output_path

TEMPLATE = HERE / "template.html"
APP_JS   = HERE / "app.js"
DATA     = output_path("data_json")
OUT      = output_path("dashboard_html")

html = TEMPLATE.read_text(encoding="utf-8")
app  = APP_JS.read_text(encoding="utf-8")
data = DATA.read_text(encoding="utf-8")

# make the JSON safe to sit inside a <script> element (only real breakout is </)
data_safe = data.replace("</", "<\\/")

# splice (str.replace, NOT regex — data contains backslashes)
html = html.replace("__DASH_DATA__", data_safe, 1)
html = html.replace("/* __APP_JS__ */", app, 1)

# sanity: no unreplaced placeholders, no accidental </script> inside data block
assert "__DASH_DATA__" not in html and "__APP_JS__" not in html, "placeholder left unreplaced"

OUT.write_text(html, encoding="utf-8")
kb = OUT.stat().st_size / 1024
print(f"WROTE {OUT.name}  ({kb:,.0f} KB)")
print(f"  template {len(html):,} chars | app.js {len(app):,} | data {len(data):,}")
