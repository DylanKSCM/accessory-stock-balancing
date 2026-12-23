#!/usr/bin/env python3
"""Refresh docs/live-demo/index.html, the page served as the online demo.

Run demo/run_demo.py first. This copies the dashboard it built and adds a banner
saying that the data is made up."""
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "output" / "Stock Balancing Dashboard.html"
OUT = ROOT / "docs" / "live-demo" / "index.html"
BANNER = (
    '<p style="margin:0;padding:8px 22px;background:#1f3b57;color:#fff;font:14px/1.5 \'Segoe UI\',system-ui,sans-serif">'
    "Demo with made-up stores, products and sales. "
    '<a style="color:#fff" href="https://github.com/DylanKSCM/accessory-stock-balancing">See the code</a></p>'
)

html = SRC.read_text(encoding="utf-8")
start = html.index(">", html.index("<body")) + 1
OUT.parent.mkdir(parents=True, exist_ok=True)
OUT.write_text(html[:start] + "\n" + BANNER + html[start:], encoding="utf-8", newline="\n")
print(f"WROTE {OUT.relative_to(ROOT)}")
