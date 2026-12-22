#!/usr/bin/env python3
"""Transfer before order: how much of the next purchase order could be covered by
stock the company already owns?

Reads the newest order-forecast workbook (one row per store x model x type x
color, with 30-day sales, stock, open POs and an order quantity), works out the
transferable surplus on the same rows, and compares the two.

Run after balancing/transfer_plan.py: this step ADDS an `ordering` block to the
JSON file that step wrote.
"""
from __future__ import annotations
import json, math, re, datetime, sys
from pathlib import Path
from collections import defaultdict, Counter

import openpyxl

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from config.loader import SETTINGS, brand_for, category_for, output_path, workspace

ORDER_IN = SETTINGS["inputs"]["order_forecast"]
FORECAST_DIR = workspace(ORDER_IN["folder"])
DASH_JSON = output_path("data_json")

COVER_DAYS = SETTINGS["rules"]["order_cover_days"]      # demand a donor keeps back
DISPLAY_MIN = SETTINGS["rules"]["order_display_min"]    # smallest stock a donor keeps
PICKLIST_CAP = SETTINGS["rules"]["order_picklist_cap"]  # order lines embedded in the page

# ---- locate the most-recent MAIN order-forecast workbook (no suffix after the date) ----
def find_latest_workbook():
    pat = re.compile(re.escape(ORDER_IN["file_prefix"]) + r" (\d{2})-(\d{2})-(\d{2})\.xlsx$", re.I)
    best, best_d = None, None
    for p in FORECAST_DIR.rglob(ORDER_IN["file_prefix"] + " *.xlsx"):
        m = pat.search(p.name)
        if not m:           # skip suffixed copies, e.g. "... Vendor B.xlsx"
            continue
        mm, dd, yy = map(int, m.groups())
        d = datetime.date(2000 + yy, mm, dd)
        if best_d is None or d > best_d:
            best, best_d = p, d
    return best, best_d

WB, WB_DATE = find_latest_workbook()
if WB is None:
    raise SystemExit(f"No '{ORDER_IN['file_prefix']} MM-DD-YY.xlsx' workbook found in {FORECAST_DIR}")
print(f"[order] workbook: {WB.name}  (dated {WB_DATE})")

def fnum(v):
    try: return float(v)
    except Exception: return 0.0

def sid_from(loc):
    if loc is None: return ""
    return str(loc).split(":")[0].strip().lstrip("0") or "0"

def brand_of(model):
    s = (model or "").strip().lower()
    if not s or s == "none" or s == "universal": return "Universal"
    return brand_for(s)

# map the workbook's type names to the dashboard's clean category buckets
def type_to_cat(t):
    return category_for(t, "order_type_rules")

# ============================================================================
#  Stream the order forecast
# ============================================================================
vendor_tot   = defaultdict(lambda: [0.0, 0, 0])          # vendor -> [order_$, units, lines]
dev_agg      = defaultdict(lambda: dict(order_u=0, order_v=0.0, s30=0, instock=0, pos=0,
                                        surplus_u=0, lines=0, vendors=Counter(), cost_sum=0.0, cost_n=0))
type_agg     = defaultdict(lambda: [0.0, 0])             # type -> [order_$, units]
cat_agg      = defaultdict(lambda: [0.0, 0])             # clean cat -> [order_$, units]
store_agg    = defaultdict(lambda: dict(order_v=0.0, order_u=0, lines=0))
# reconciliation accumulators: keyed by (model,type) network and (district,model,type)
mt_order_u   = defaultdict(int)      # (model,type) -> order units
mt_order_v   = defaultdict(float)    # (model,type) -> order $
mt_cost      = defaultdict(lambda: [0.0, 0])   # (model,type) -> avg order unit cost
mt_surplus_u = defaultdict(int)      # (model,type) -> donor surplus units
dmt_order_u  = defaultdict(int)      # (district,model,type) -> order units
dmt_surplus_u= defaultdict(int)      # (district,model,type) -> surplus units
picklist     = []

rows = 0
wb = openpyxl.load_workbook(WB, read_only=True)
it = wb[ORDER_IN["sheet"]].iter_rows(min_row=ORDER_IN["header_row"], values_only=True)
hdr = list(next(it))
C = {k: hdr.index(h) for k, h in ORDER_IN["columns"].items()}
for v in it:
    model = (v[C["model"]] or "").strip() if v[C["model"]] else ""
    typ   = (v[C["type"]] or "").strip() if v[C["type"]] else ""
    if not model and not typ:
        continue
    if not model or model.lower() == "none":
        model = "Universal"          # chargers / cables / audio / power banks
    rows += 1
    sid   = sid_from(v[C["location"]])
    dist  = (v[C["district"]] or "").strip()
    s30   = fnum(v[C["sales_30d"]])
    instk = fnum(v[C["in_stock"]])
    pos   = fnum(v[C["on_order"]])
    order = fnum(v[C["order_qty"]])
    ucost = fnum(v[C["unit_cost"]])
    tcost = fnum(v[C["total_cost"]])
    brand = brand_of(model)
    ccat  = "Wearables" if (v[C["class"]] or "").strip().lower() == "wearable" else type_to_cat(typ)
    mt = (model, typ)

    # donor surplus (transferable internal overstock) - same idea as
    # the balancing engine: keep COVER_DAYS of demand, never less than DISPLAY_MIN
    need = max(DISPLAY_MIN, math.ceil(s30 / 30.0 * COVER_DAYS))
    surplus = int(max(0, instk - need))
    if surplus > 0:
        mt_surplus_u[mt] += surplus
        dmt_surplus_u[(dist, model, typ)] += surplus

    # device-line rollup (always, ordered or not)
    d = dev_agg[model]
    d["s30"] += int(s30); d["instock"] += int(instk); d["pos"] += int(pos)
    d["surplus_u"] += surplus
    d["brand"] = brand

    if order > 0:
        vend = v[C["vendor"]] or "Unassigned"
        vendor_tot[vend][0] += tcost; vendor_tot[vend][1] += int(order); vendor_tot[vend][2] += 1
        d["order_u"] += int(order); d["order_v"] += tcost; d["lines"] += 1
        d["vendors"][vend] += int(order)
        if ucost: d["cost_sum"] += ucost; d["cost_n"] += 1
        type_agg[typ][0] += tcost; type_agg[typ][1] += int(order)
        cat_agg[ccat][0] += tcost; cat_agg[ccat][1] += int(order)
        s = store_agg[sid]; s["order_v"] += tcost; s["order_u"] += int(order); s["lines"] += 1
        mt_order_u[mt] += int(order); mt_order_v[mt] += tcost
        if ucost: mt_cost[mt][0] += ucost; mt_cost[mt][1] += 1
        dmt_order_u[(dist, model, typ)] += int(order)
        # slim row (market/district/store-name resolved from sid in the UI)
        picklist.append(dict(sid=sid, brand=brand, model=model, type=typ,
                             color=(v[C["color"]] or "").strip(), cat=ccat, order=int(order),
                             vendor=vend, ucost=round(ucost, 2), tcost=round(tcost, 2),
                             vsku=str(v[C["vendor_sku"]] or ""), pname=str(v[C["product_name"]] or "")[:52],
                             s30=int(s30)))
wb.close()
print(f"[order] forecast rows scanned: {rows:,} | order lines: {len(picklist):,}")

# ============================================================================
#  Reconciliation: how much of the order is coverable by internal transfer?
# ============================================================================
order_total_v = round(sum(t[0] for t in vendor_tot.values()), 0)
order_total_u = sum(t[1] for t in vendor_tot.values())

network_cover_v = 0.0
district_cover_v = 0.0
# network ceiling: per (model,type) min(order, surplus) x avg order unit cost
for mt, ou in mt_order_u.items():
    if ou <= 0: continue
    avg_cost = (mt_cost[mt][0] / mt_cost[mt][1]) if mt_cost[mt][1] else 0.0
    cover_u = min(ou, mt_surplus_u.get(mt, 0))
    network_cover_v += cover_u * avg_cost
# realistic: same-district coverage only
for (dist, model, typ), ou in dmt_order_u.items():
    if ou <= 0: continue
    mt = (model, typ)
    avg_cost = (mt_cost[mt][0] / mt_cost[mt][1]) if mt_cost[mt][1] else 0.0
    cover_u = min(ou, dmt_surplus_u.get((dist, model, typ), 0))
    district_cover_v += cover_u * avg_cost
network_cover_v = round(min(network_cover_v, order_total_v), 0)
district_cover_v = round(min(district_cover_v, order_total_v), 0)

# ---- device-line output (with per-line reconciliation) ----
def weeks_on_hand(instock, pos, s30):
    wk = s30 / 30.0 * 7.0
    return round((instock + pos) / wk, 1) if wk > 0 else None
by_device = []
for model, d in dev_agg.items():
    if d["order_v"] == 0 and d["order_u"] == 0 and d["surplus_u"] == 0:
        continue
    # net of network-coverable for this model
    cover_u = 0; cover_v = 0.0
    for (mm, typ), ou in mt_order_u.items():
        if mm != model: continue
        avg_cost = (mt_cost[(mm,typ)][0]/mt_cost[(mm,typ)][1]) if mt_cost[(mm,typ)][1] else 0.0
        cu = min(ou, mt_surplus_u.get((mm,typ),0)); cover_u += cu; cover_v += cu*avg_cost
    by_device.append(dict(model=model, brand=d["brand"], order_units=d["order_u"],
                          order_value=round(d["order_v"], 0), sales30=d["s30"],
                          instock=d["instock"], pos=d["pos"], surplus_units=d["surplus_u"],
                          weeks_on_hand=weeks_on_hand(d["instock"], d["pos"], d["s30"]),
                          cover_units=cover_u, cover_value=round(cover_v, 0),
                          net_value=round(max(0, d["order_v"] - cover_v), 0),
                          vendors=dict(d["vendors"])))
by_device.sort(key=lambda x: x["order_value"], reverse=True)

by_vendor = [dict(vendor=k, order_value=round(v[0], 0), units=v[1], lines=v[2])
             for k, v in sorted(vendor_tot.items(), key=lambda kv: -kv[1][0])]
by_type = [dict(type=k, order_value=round(v[0], 0), units=v[1])
           for k, v in sorted(type_agg.items(), key=lambda kv: -kv[1][0])]
by_cat = [dict(cat=k, order_value=round(v[0], 0), units=v[1])
          for k, v in sorted(cat_agg.items(), key=lambda kv: -kv[1][0])]
by_store = [dict(sid=k, order_value=round(v["order_v"], 0), units=v["order_u"], lines=v["lines"])
            for k, v in store_agg.items()]
by_store.sort(key=lambda x: x["order_value"], reverse=True)

picklist.sort(key=lambda r: r["tcost"], reverse=True)
picklist_out = picklist[:PICKLIST_CAP]

ordering = dict(
    workbook=WB.name,
    cover_days=COVER_DAYS, display_min=DISPLAY_MIN,
    as_of=str(WB_DATE),
    order_total_value=order_total_v,
    order_total_units=order_total_u,
    order_lines=len(picklist),
    district_cover_value=district_cover_v,        # realistic (same-district transfers)
    network_cover_value=network_cover_v,          # ceiling (any-store transfers)
    net_after_district=round(order_total_v - district_cover_v, 0),
    net_after_network=round(order_total_v - network_cover_v, 0),
    by_vendor=by_vendor,
    by_device=by_device,
    by_type=by_type,
    by_cat=by_cat,
    by_store=by_store,
    picklist=picklist_out,
    picklist_shown=len(picklist_out),
    n_stores=len(store_agg),
)

# ---- merge into dash_data.json ----
data = json.loads(DASH_JSON.read_text(encoding="utf-8"))
data["ordering"] = ordering
DASH_JSON.write_text(json.dumps(data, separators=(",", ":"), ensure_ascii=False), encoding="utf-8")
kb = DASH_JSON.stat().st_size / 1024
print(f"[order] order ${order_total_v:,.0f} | district-coverable ${district_cover_v:,.0f} "
      f"| network-coverable ${network_cover_v:,.0f} | net (district) ${order_total_v-district_cover_v:,.0f}")
print(f"[order] vendors: " + " ".join(f"{v['vendor']}=${v['order_value']:,.0f}" for v in by_vendor))
print(f"[order] merged into {DASH_JSON.name} ({kb:,.0f} KB)")
