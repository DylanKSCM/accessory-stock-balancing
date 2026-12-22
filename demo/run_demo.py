"""Run the whole project on synthetic data: no company systems, no network.

    python demo/run_demo.py

1. builds a throwaway workspace/ of Excel files from sample_data/*.csv
2. runs the three real steps in order: balancing, ordering, dashboard
3. checks the transfer plan against the rules it is supposed to follow
4. prints the top transfers; the dashboard is in output/
"""
import csv
import json
import shutil
import subprocess
import sys
from collections import defaultdict
from datetime import date
from pathlib import Path

import openpyxl

REPO = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO))
from config.loader import SETTINGS, input_path, output_path, workspace  # noqa: E402

RULES, INPUTS = SETTINGS["rules"], SETTINGS["inputs"]
MARKER = ".demo_workspace"
STEPS = ("balancing/transfer_plan.py", "ordering/transfer_before_order.py", "dashboard/build_dashboard.py")


def number(text):
    try:
        return float(text) if "." in text else int(text)
    except ValueError:
        return text or None


def to_excel(csv_name, target, spec, text_columns=("Site",)):
    """One sample CSV -> an .xlsx laid out the way the config says to expect it."""
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = spec["sheet"]
    for _ in range(spec["header_row"] - 1):
        ws.append(["Synthetic sample export"])
    with open(REPO / "sample_data" / csv_name, newline="", encoding="utf-8") as fh:
        rows = csv.reader(fh)
        header = next(rows)
        ws.append(header)
        for r in rows:
            ws.append([v if h in text_columns else number(v) for h, v in zip(header, r)])
    target.parent.mkdir(parents=True, exist_ok=True)
    wb.save(target)


def build_workspace():
    root = workspace()
    if SETTINGS["base_dir"] != "workspace":
        sys.exit('The demo only runs with base_dir set to "workspace" in config/balancing_config.json.')
    if root.exists():
        if not (root / MARKER).exists():
            sys.exit(f"{root} was not created by the demo - refusing to touch it.")
        shutil.rmtree(root)
    root.mkdir()
    (root / MARKER).write_text("created by demo/run_demo.py\n", encoding="utf-8")
    to_excel("stores.csv", input_path("stores"), INPUTS["stores"])
    to_excel("on_hand.csv", input_path("inventory"), INPUTS["inventory"])
    to_excel("sales.csv", input_path("sales"), INPUTS["sales"])
    fc = INPUTS["order_forecast"]
    as_of = date.fromisoformat(SETTINGS["as_of_date"])
    to_excel("order_forecast.csv", workspace(fc["folder"]) / f"{fc['file_prefix']} {as_of:%m-%d-%y}.xlsx", fc)


def check_plan(data, html):
    moves = data["transfers"]
    sent, received, facts = defaultdict(int), defaultdict(int), {}
    for t in moves:
        e = t["evidence"]
        sent[t["src"], t["sku"]] += t["qty"]
        received[t["dst"], t["sku"]] += t["qty"]
        facts["src", t["src"], t["sku"]] = (e["src_on_hand"], e["src_target"])
        facts["dst", t["dst"], t["sku"]] = (e["dst_on_hand"], e["dst_target"])
    with open(REPO / "sample_data" / "on_hand.csv", newline="", encoding="utf-8") as fh:
        discontinued = {r["Item Code"] for r in csv.DictReader(fh) if r["Discontinued"] == "Yes"}
    order = data["ordering"]
    return [
        ("the plan is not empty", len(moves) > 0),
        ("no donor drops below its own target", all(facts["src", s, k][0] - q >= facts["src", s, k][1] for (s, k), q in sent.items())),
        ("no needer is filled past its target", all(facts["dst", s, k][0] + q <= facts["dst", s, k][1] for (s, k), q in received.items())),
        ("no store both sends and receives a SKU", not set(sent) & set(received)),
        ("donors sell no faster than the store they supply", all(t["evidence"]["src_velocity"] <= t["evidence"]["dst_velocity"] for t in moves)),
        ("needers meet the minimum daily demand", all(t["evidence"]["dst_velocity"] >= RULES["needer_min_vel"] for t in moves)),
        ("discontinued SKUs are never moved", bool(discontinued) and not discontinued & {t["sku"] for t in moves}),
        ("dead stock was found", data["exec_summary"]["total_dead_value"] > 0),
        ("the negative on-hand row was flagged", data["data_quality"]["negative_inventory"] == 1),
        ("order coverage: district <= network <= total order",
         0 < order["district_cover_value"] <= order["network_cover_value"] <= order["order_total_value"]),
        ("the customer column never reached the output", "PRIVATE-CUSTOMER-REF" not in html),
    ]


def main():
    print("Building workspace/ from sample_data/ ...")
    build_workspace()
    for step in STEPS:
        print(f"\n=== {step}", flush=True)
        subprocess.run([sys.executable, str(REPO / step)], check=True)

    data = json.loads(output_path("data_json").read_text(encoding="utf-8"))
    html = output_path("dashboard_html").read_text(encoding="utf-8")

    print("\n=== Top transfers")
    print(f"{'From':<10} {'To':<10} {'Qty':>3}  {'Item':<34} {'Route':<14} {'Urgency':<10} Conf")
    for t in data["transfers"][:10]:
        print(f"{t['src_name']:<10} {t['dst_name']:<10} {t['qty']:>3}  {t['name']:<34} {t['geo']:<14} {t['urgency']:<10} {t['conf']}")

    print("\n=== Checks")
    results = check_plan(data, html)
    for label, ok in results:
        print(f"  {'PASS' if ok else 'FAIL'}  {label}")
    print(f"\nDashboard: {output_path('dashboard_html')}")
    sys.exit(0 if all(ok for _, ok in results) else 1)


if __name__ == "__main__":
    main()
