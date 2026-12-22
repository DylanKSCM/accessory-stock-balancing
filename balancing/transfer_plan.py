#!/usr/bin/env python3
"""Accessory stock balancing: ETL and transfer engine.

Reads an on-hand snapshot, a sales history and a store list, aggregates them to
store x SKU, classifies every pair, and proposes donor -> needer transfers with
quantities. Writes one JSON file that the dashboard embeds.

Inputs, column names and every business rule come from
config/balancing_config.json. Nothing is hard-coded here.

PRIVACY: a sales export usually carries customer, employee and device
identifiers. Only the columns named in the config are used, and only aggregates
leave this script.
"""
from __future__ import annotations
import json, math, datetime, re, sys
from collections import defaultdict, Counter
from pathlib import Path

import openpyxl

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from config.loader import SETTINGS, brand_for, category_for, input_path, output_path

INV_IN, SALES_IN, STORE_IN = (SETTINGS["inputs"][k] for k in ("inventory", "sales", "stores"))
OUT_JSON = output_path("data_json")

# single source of truth for the balancing math + guardrails
CFG = dict(SETTINGS["rules"], as_of_date=datetime.date.fromisoformat(SETTINGS["as_of_date"]))
HIST = CFG["history_days"]

def norm_cat(sub: str) -> str:
    """Raw sub-categories are inconsistent; map them to clean buckets. The raw
    variants are remembered so the Data Quality tab can flag the naming."""
    return category_for(sub, "subcategory_rules")

def extract_device(name: str):
    """Parse the handset an accessory is made for out of the product name.
    'Slim Case for Nova N10 - Blossom' -> ('Nova N10', 'Nova').
    Returns (model, brand). Universal accessories (chargers, power banks, speakers,
    cables) carry no 'for <device>' and map to ('', 'Universal')."""
    s = (name or "").strip()
    m = re.search(r"\bfor\s+(.+)$", s, re.I)
    if not m:
        return "", "Universal"
    dev = m.group(1)
    dev = re.split(r"\s[-–]\s", dev)[0].strip()      # drop trailing " - Color"
    dev = re.sub(r"\s*\(.*?\)\s*", " ", dev).strip()       # drop "(2025/2026)"
    dev = re.sub(r"\s*/\s*.*$", "", dev).strip()           # keep first of "A/B" model lists
    return dev[:34], brand_for(dev)

def store_id_from(loc: str) -> str:
    """'003: Store 003' -> '3'."""
    if loc is None: return ""
    return str(loc).split(":")[0].strip().lstrip("0") or "0"

def to_float(x):
    try: return float(str(x).replace(",", "").strip())
    except Exception: return None

def to_int(x):
    f = to_float(x)
    return int(round(f)) if f is not None else 0

def parse_date(s):
    if not s: return None
    if isinstance(s, datetime.datetime): return s.date()
    if isinstance(s, datetime.date): return s
    t = str(s)[:10]
    for fmt in ("%m/%d/%Y", "%Y-%m-%d"):
        try: return datetime.datetime.strptime(t, fmt).date()
        except Exception: pass
    return None

# ============================================================================
# 1) STORE LIST  -> store_id -> {region, market, district, tier, name}
# ============================================================================
print("[1/5] Loading store list ...")
STORES = {}
wb = openpyxl.load_workbook(input_path("stores"), read_only=True)
ws = wb[STORE_IN["sheet"]]
rows = ws.iter_rows(min_row=STORE_IN["header_row"], values_only=True)
hdr = list(next(rows))
H = {k: hdr.index(h) for k, h in STORE_IN["columns"].items()}
for r in rows:
    sid_raw = r[H["store_id"]]
    if sid_raw is None: continue
    sid = str(sid_raw).strip().lstrip("0") or "0"
    STORES[sid] = dict(
        store_id   = sid,
        name       = (r[H["name"]] or f"Store {sid}").strip(),
        region     = (r[H["region"]]   or "Unassigned").strip(),
        market     = (r[H["market"]]   or "Unassigned").strip(),
        district   = (r[H["district"]] or "Unassigned").strip(),
        tier       = str(r[H["tier"]]).strip() if r[H["tier"]] is not None else "—",
    )
wb.close()
print(f"      {len(STORES)} stores in list")

# ============================================================================
# 2) INVENTORY  -> on-hand per (store, sku)  +  SKU master (name/cat/cost)
#    Only ACCESSORY rows; only count AVAILABLE units as sellable on-hand.
# ============================================================================
print("[2/5] Streaming inventory snapshot ...")
onhand   = defaultdict(int)          # (sid, sku) -> available units
sku_meta = {}                        # sku -> {name, raw_sub, cat, unit_cost, eol}
raw_sub_variants = defaultdict(set)  # clean_cat -> {raw subs}  (for naming-quality flag)
neg_inv  = 0                         # impossible/negative inventory rows
inv_rows = 0

wb = openpyxl.load_workbook(input_path("inventory"), read_only=True)
ws = wb[INV_IN["sheet"]]
it = ws.iter_rows(min_row=INV_IN["header_row"], values_only=True)
hdr = list(next(it))
I = {k: hdr.index(h) for k, h in INV_IN["columns"].items()}
for r in it:
    if r[I["category"]] != INV_IN["accessory_value"]:
        continue
    inv_rows += 1
    sku = r[I["sku"]]
    if not sku: continue
    sku = str(sku).strip()
    sid = store_id_from(r[I["location"]])
    qty = to_int(r[I["quantity"]])
    status = r[I["status"]]
    if qty < 0:
        neg_inv += 1
    if status == INV_IN["available_value"] and qty > 0:
        onhand[(sid, sku)] += qty
    # SKU master (first non-empty wins; capture unit cost as avg later)
    raw_sub = r[I["sub_category"]]
    cat = norm_cat(raw_sub)
    raw_sub_variants[cat].add((raw_sub or "(blank)").strip())
    m = sku_meta.get(sku)
    ucost = to_float(r[I["unit_cost"]])
    if m is None:
        dev_model, dev_brand = extract_device(r[I["name"]])
        sku_meta[sku] = dict(
            name    = (r[I["name"]] or sku).strip()[:60],
            raw_sub = (raw_sub or "").strip(),
            cat     = cat,
            dev_brand = dev_brand, dev_model = dev_model,
            cost_sum= ucost or 0.0, cost_n = 1 if ucost else 0,
            eol     = str(r[I["discontinued"]]).strip().lower() in ("yes", "y", "true", "1") if r[I["discontinued"]] is not None else False,
        )
    else:
        if ucost: m["cost_sum"] += ucost; m["cost_n"] += 1
wb.close()
for sku, m in sku_meta.items():
    m["unit_cost"] = round(m["cost_sum"] / m["cost_n"], 2) if m["cost_n"] else 0.0
print(f"      {inv_rows} accessory inv rows | {len(sku_meta)} SKUs | "
      f"{len(set(k[0] for k in onhand))} stores with on-hand | neg-qty rows: {neg_inv}")

# ============================================================================
# 3) SALES  -> velocity windows per (store, sku)  +  SKU unit economics
#    Accessories identified by SKU in the inventory accessory SKU master.
#    Refunds excluded. PII columns are never used.
# ============================================================================
print("[3/5] Streaming sales (PII columns ignored) ...")
ACC = set(sku_meta.keys())
AS_OF = CFG["as_of_date"]
W7  = AS_OF - datetime.timedelta(days=7)
W14 = AS_OF - datetime.timedelta(days=14)
W_HIST = AS_OF - datetime.timedelta(days=HIST)

vel = defaultdict(lambda: [0, 0, 0])           # (sid, sku) -> [u7, u14, u_hist]
econ = defaultdict(lambda: [0.0, 0.0, 0])      # sku -> [net_sales_sum, net_profit_sum, qty]
refund_units = 0
sales_rows = 0
dmin = dmax = None

wb = openpyxl.load_workbook(input_path("sales"), read_only=True)
ws = wb[SALES_IN["sheet"]]
it = ws.iter_rows(min_row=SALES_IN["header_row"], values_only=True)
hdr = list(next(it))
S = {k: hdr.index(h) if h in hdr else None for k, h in SALES_IN["columns"].items()}
c_loc, c_date, c_sku = S["location"], S["date"], S["sku"]
c_ref, c_qty = S["refund"], S["quantity"]
c_ns, c_np = S["net_sales"], S["net_profit"]
for r in it:
    sku = r[c_sku]
    if not sku: continue
    sku = str(sku).strip()
    if sku not in ACC:            # not an accessory we stock -> skip
        continue
    sales_rows += 1
    qty = to_int(r[c_qty])
    if str(r[c_ref]).strip().lower() in ("yes", "y", "true"):
        refund_units += qty
        continue
    d = parse_date(r[c_date])
    if d:
        if dmin is None or d < dmin: dmin = d
        if dmax is None or d > dmax: dmax = d
    sid = store_id_from(r[c_loc])
    key = (sid, sku)
    if d and d >= W_HIST:
        vel[key][2] += qty
        if d >= W14: vel[key][1] += qty
        if d >= W7:  vel[key][0] += qty
    # unit economics (aggregate per SKU only - no store/PII granularity)
    ns = to_float(r[c_ns]) if c_ns is not None else None
    npf = to_float(r[c_np]) if c_np is not None else None
    e = econ[sku]
    if ns is not None: e[0] += ns
    if npf is not None: e[1] += npf
    e[2] += qty
wb.close()
print(f"      {sales_rows} accessory sales rows | {len(vel)} store-sku w/ sales | "
      f"refund units excluded: {refund_units} | sales dates {dmin}..{dmax}")

# unit economics per sku
unit_econ = {}
for sku, (nss, nps, q) in econ.items():
    if q > 0:
        unit_econ[sku] = dict(unit_rev=round(nss / q, 2), unit_margin=round(nps / q, 2), sold=q)


# ============================================================================
# 4) ANALYTICS  - classify every (store, sku), then build transfers & rollups
# ============================================================================
print("[4/5] Classifying store x SKU and building transfer plan ...")

TD, SD = CFG["target_days"], CFG["safety_days"]
COVER = TD + SD

# Per-store floor hook (business rule). Keyed by clean category. Default 0 =
# strictly data-driven, no invented minimums. Populate to force a floor.
FLOORS = CFG["category_floors"]   # e.g. {"Screen Protection": 1}

def velocity_tier(ads14):
    if ads14 >= CFG["tier_high"]: return "High"
    if ads14 >= CFG["tier_med"]:  return "Medium"
    if ads14 >  0:                return "Low"
    return "Stagnant"

def classify(on_hand, demand_ads, dos, target, excess, net_dead):
    # demand-side shortages
    if demand_ads > 0 and on_hand <= 0:                       return "Critical Shortage", "red"
    if demand_ads > 0 and dos < CFG["critical_dos"]:          return "Critical Shortage", "red"
    if demand_ads > 0 and on_hand < target and dos < CFG["understock_dos"]: return "Understocked", "rose"
    # DEAD STOCK = SKU sold ZERO across the entire store network in the
    # window, yet this door holds units above the display floor. This is
    # the only label we call "dead" - it is genuinely stuck capital, not just a
    # slow local mover. (A non-seller that moves elsewhere is "Overstock".)
    if net_dead and excess > 0:                              return "Dead Stock", "slate"
    if demand_ads == 0 and on_hand > target:                return "Overstock", "amber"
    if dos > CFG["overstock_dos"]:                           return "Overstock", "amber"
    return "Balanced", "green"

def demand_trend(ads7, ads14):
    if ads14 == 0 and ads7 == 0: return "No Demand"
    if ads7 > ads14 * CFG["trend_up"]:      return "Increasing"
    if ads7 < ads14 * CFG["trend_down"]:      return "Declining"
    return "Stable"

def confidence(u7, u14, u_hist, on_hand, demand_ads):
    """0-100 confidence in the record. Capped because the sales history is short."""
    c = CFG["conf_base"]
    for min_units, points in CFG["conf_sample_points"]:    # biggest sample first
        if u_hist >= min_units:
            c += points
            break
    windows_hit = (1 if u7 else 0) + (1 if u14 else 0) + (1 if u_hist else 0)
    if windows_hit == 3:   c += CFG["conf_three_windows"]
    elif windows_hit == 2: c += CFG["conf_two_windows"]
    elif windows_hit == 1 and u_hist < CFG["thin_sample_units"]: c -= CFG["conf_one_window_penalty"]
    if demand_ads == 0 and on_hand > 0: c = max(c, CFG["conf_no_demand"])   # dead-stock = high-confidence fact
    return max(5, min(CFG["conf_cap"], c))   # a short window can't prove trend/seasonality -> ceiling

# network-wide units sold per SKU (used to separate truly-dead from slow-local)
sku_net_u_hist = defaultdict(int)
for (sid, sku), (u7, u14, u_hist) in vel.items():
    sku_net_u_hist[sku] += u_hist

records = []
by_sku = defaultdict(list)
for key in set(list(onhand.keys()) + list(vel.keys())):
    sid, sku = key
    meta = sku_meta.get(sku)
    if meta is None: continue
    oh = onhand.get(key, 0)
    u7, u14, u_hist = vel.get(key, [0, 0, 0])
    if oh == 0 and u_hist == 0:
        continue
    ads7, ads14, ads_hist = u7 / 7.0, u14 / 14.0, u_hist / HIST
    w7, w14, w_hist = CFG["demand_weights"]
    demand_ads = round(w7 * ads7 + w14 * ads14 + w_hist * ads_hist, 4)
    # target carries the assortment floor so the display stock of a non-seller is
    # never flagged as excess; business-rule FLOORS can raise it per category.
    floor = max(FLOORS.get(meta["cat"], 0), CFG["assortment_floor"])
    target = max(int(math.ceil(demand_ads * COVER)), floor) if demand_ads > 0 else floor
    dos = round(oh / demand_ads, 1) if demand_ads > 0 else (9999.0 if oh > 0 else 0.0)
    excess = max(0, oh - target)
    shortage = max(0, target - oh)
    net_dead = (sku_net_u_hist.get(sku, 0) == 0 and oh > 0)
    status, color = classify(oh, demand_ads, dos, target, excess, net_dead)
    ucost = meta["unit_cost"]
    ue = unit_econ.get(sku, {})
    unit_rev = ue.get("unit_rev", round(ucost * CFG["fallback_markup"], 2) if ucost else 0.0)
    unit_margin = ue.get("unit_margin", round(unit_rev - ucost, 2))
    sell_through = round(u14 / (u14 + oh), 3) if (u14 + oh) > 0 else 0.0
    conf = confidence(u7, u14, u_hist, oh, demand_ads)
    rec = dict(
        sid=sid, sku=sku, name=meta["name"], cat=meta["cat"],
        dev=meta["dev_brand"], dev_model=meta["dev_model"],
        oh=oh, u7=u7, u14=u14, u_hist=u_hist,
        ads14=round(ads14, 3), demand=demand_ads, dos=(dos if dos < 9999 else None),
        target=target, excess=excess, shortage=shortage,
        exc_val=round(excess * ucost, 2), short_val=round(shortage * unit_rev, 2),
        ucost=ucost, unit_rev=unit_rev, unit_margin=unit_margin,
        tier=velocity_tier(ads14), trend=demand_trend(ads7, ads14),
        sell_through=sell_through, status=status, color=color, conf=conf,
        eol=meta["eol"], net_dead=net_dead,
    )
    records.append(rec)
    by_sku[sku].append(rec)

print(f"      {len(records)} active store-SKU records across {len(by_sku)} SKUs")

def geo_score(a, b):
    sa, sb = STORES.get(a), STORES.get(b)
    g = CFG["geo_scores"]
    if not sa or not sb: return g["cross_region"], "Cross-region"
    if sa["district"] == sb["district"]: return g["same_district"], "Same district"
    if sa["market"]   == sb["market"]:   return g["same_market"], "Same market"
    if sa["region"]   == sb["region"]:   return g["same_region"], "Same region"
    return g["cross_region"], "Cross-region"

def sname(sid):
    return STORES.get(sid, {}).get("name", f"Store {sid}")

# ----------------------------------------------------------------------------
#  TRANSFER ENGINE  (donor/needer greedy; same-district preferred; evidence-led)
# ----------------------------------------------------------------------------
transfers = []
for sku, recs in by_sku.items():
    meta = sku_meta[sku]
    if meta["eol"]:
        continue   # sunset SKU: suppress balancing (clear via sell-down)
    donors, needers = [], []
    for r in recs:
        spare = r["oh"] - r["target"]
        if spare >= CFG["donor_min_spare"] and (r["demand"] == 0 or (r["dos"] or 9999) >= CFG["donor_min_dos"]):
            donors.append(dict(r, spare=spare, spare_left=spare))
        if (r["shortage"] > 0 and r["demand"] >= CFG["needer_min_vel"]
                and (r["dos"] if r["dos"] is not None else 0) < CFG["needer_min_dos"]):
            needers.append(dict(r, need_left=r["shortage"]))
    if not donors or not needers:
        continue
    needers.sort(key=lambda x: ((x["dos"] if x["dos"] is not None else 9999), -x["shortage"]))
    for nd in needers:
        if nd["need_left"] <= 0: continue
        cands = [d for d in donors if d["spare_left"] >= 1 and d["sid"] != nd["sid"] and d["demand"] <= nd["demand"]]
        if not cands: continue
        cands.sort(key=lambda d: (-geo_score(d["sid"], nd["sid"])[0], d["demand"], -d["spare_left"]))
        dn = cands[0]
        g, glabel = geo_score(dn["sid"], nd["sid"])
        max_to_dest = max(0, int(math.ceil(nd["demand"] * CFG["move_cap_days"])) - nd["oh"])
        qty = int(min(nd["need_left"], dn["spare_left"], max_to_dest if max_to_dest > 0 else nd["need_left"]))
        if qty < 1: continue
        dn["spare_left"] -= qty
        nd["need_left"]  -= qty
        margin_pri = 1.0 + max(0.0, min(1.0, nd["unit_margin"] / CFG["margin_priority_full_at"]))
        shortage_sev = min(CFG["max_shortage_severity"], (nd["target"] / max(1, nd["oh"] + 1)))
        demand_conf = min(dn["conf"], nd["conf"]) / 100.0
        opp_value = round(qty * nd["unit_rev"], 2)
        opp_profit = round(qty * nd["unit_margin"], 2)
        conf = max(5, min(CFG["transfer_conf_cap"], int(round(min(dn["conf"], nd["conf"]) * (1 - CFG["geo_conf_weight"] + CFG["geo_conf_weight"] * g)))))
        ndos = nd["dos"] if nd["dos"] is not None else 0
        if nd["oh"] == 0 or ndos < CFG["critical_dos"]: urgency = "Immediate"
        elif ndos < CFG["understock_dos"]:               urgency = "This Week"
        else:                                            urgency = "Monitor"
        if conf < CFG["min_conf_to_show"] or nd["u_hist"] < CFG["thin_sample_units"]: risk = "High"
        elif conf < CFG["high_conf"]:                                     risk = "Medium"
        else:                                               risk = "Low"
        # reason/benefit text is reconstructed in the front-end from these fields
        # (keeps the embedded payload lean across the full transfer set)
        evidence = dict(
            src_on_hand=dn["oh"], src_target=dn["target"], src_excess=dn["spare"],
            src_velocity=dn["demand"], src_dos=dn["dos"],
            dst_on_hand=nd["oh"], dst_target=nd["target"], dst_shortage=nd["shortage"],
            dst_velocity=nd["demand"], dst_dos=nd["dos"], dst_stockout=("Yes" if nd["oh"] == 0 else "At risk"),
            dst_demand_score=nd["conf"], confidence=conf,
        )
        transfers.append(dict(
            sku=sku, name=meta["name"], cat=meta["cat"],
            dev=meta["dev_brand"], dev_model=meta["dev_model"],
            src=dn["sid"], src_name=sname(dn["sid"]),
            src_district=STORES.get(dn["sid"], {}).get("district", "—"),
            dst=nd["sid"], dst_name=sname(nd["sid"]),
            dst_district=STORES.get(nd["sid"], {}).get("district", "—"),
            qty=qty, src_excess_after=dn["oh"] - qty - dn["target"],
            dst_gap_after=nd["shortage"] - qty,
            opp_value=opp_value, opp_profit=opp_profit, conf=conf, risk=risk,
            urgency=urgency, geo=glabel, evidence=evidence,
            score=round(qty * shortage_sev * demand_conf * g * margin_pri, 2),
            low_conf=conf < CFG["min_conf_to_show"],
        ))

transfers.sort(key=lambda t: t["score"], reverse=True)
print(f"      {len(transfers)} defensible transfer recommendations generated")


# ============================================================================
# 5) ROLLUPS, FOCUS CARDS, DATA-QUALITY, and JSON OUTPUT
# ============================================================================
print("[5/5] Rolling up, scoring focus areas, writing JSON ...")

OVERKILL_VAL_FLAG = CFG["overstock_store_value"]     # store excess $ to count as an "overstock location"

# transfer lookup maps (for table action/source columns)
xfer_out = {}   # (sid,sku) -> True  (this store is a donor in a rec)
xfer_in  = {}   # (sid,sku) -> src store name (this store is a destination)
for t in transfers:
    xfer_out[(t["src"], t["sku"])] = True
    xfer_in[(t["dst"], t["sku"])] = t["src_name"]

# ---- store + store/category rollups ----
store_roll = {}
cat_cell   = defaultdict(lambda: dict(u=0, exv=0.0, sh=0, miss=0.0, ns=0, ncrit=0, ndead=0, nrec=0, samp=0))
# full cube: store x device-brand x category  (the "by device by store by category" grain)
cube_cell  = defaultdict(lambda: dict(u=0, iv=0.0, exv=0.0, dead=0.0, sh=0, miss=0.0, ns=0, ncrit=0, samp=0))
for r in records:
    sid = r["sid"]
    st = store_roll.get(sid)
    if st is None:
        meta = STORES.get(sid, dict(name=f"Store {sid}", market="Unassigned", district="Unassigned", region="Unassigned", tier="—"))
        st = store_roll[sid] = dict(
            sid=sid, name=meta["name"], market=meta["market"], district=meta["district"],
            region=meta["region"], tier=meta["tier"],
            inv_units=0, inv_value=0.0, excess_units=0, excess_value=0.0,
            shortage_units=0, missed_value=0.0, dead_value=0.0,
            n_crit=0, n_under=0, n_bal=0, n_over=0, n_dead=0, n_sku=0,
            sold_7=0, sold_14=0, sold_hist=0,
        )
    st["inv_units"]   += r["oh"]
    st["inv_value"]   += r["oh"] * r["ucost"]
    st["excess_units"]+= r["excess"]
    st["excess_value"]+= r["exc_val"]
    st["shortage_units"] += r["shortage"]
    st["sold_7"]  += r["u7"]; st["sold_14"] += r["u14"]; st["sold_hist"] += r["u_hist"]
    st["n_sku"]   += 1
    if r["status"] == "Critical Shortage": st["n_crit"]  += 1; st["missed_value"] += r["short_val"]
    elif r["status"] == "Understocked":    st["n_under"] += 1; st["missed_value"] += r["short_val"]
    elif r["status"] == "Balanced":        st["n_bal"]   += 1
    elif r["status"] == "Overstock":       st["n_over"]  += 1
    elif r["status"] == "Dead Stock":      st["n_dead"]  += 1; st["dead_value"] += r["exc_val"]
    # store x category cell
    cc = cat_cell[(sid, r["cat"])]
    cc["u"] += r["oh"]; cc["exv"] += r["exc_val"]; cc["sh"] += r["shortage"]
    cc["miss"] += r["short_val"]; cc["ns"] += r["u14"]; cc["nrec"] += 1; cc["samp"] += r["u_hist"]
    if r["status"] == "Critical Shortage": cc["ncrit"] += 1
    if r["status"] == "Dead Stock":        cc["ndead"] += 1
    # store x device x category cube cell
    qc = cube_cell[(sid, r["dev"], r["cat"])]
    qc["u"] += r["oh"]; qc["iv"] += r["oh"] * r["ucost"]; qc["exv"] += r["exc_val"]
    qc["sh"] += r["shortage"]; qc["miss"] += r["short_val"]; qc["ns"] += r["u14"]; qc["samp"] += r["u_hist"]
    if r["status"] == "Critical Shortage": qc["ncrit"] += 1
    if r["status"] == "Dead Stock":        qc["dead"] += r["exc_val"]

# finalize store rollups (health score + roles)
stores_out = []
for sid, st in store_roll.items():
    tot = max(1, st["n_sku"])
    bal_ratio = st["n_bal"] / tot
    pct_exc = st["excess_value"] / st["inv_value"] if st["inv_value"] else 0
    sell_through = st["sold_14"] / (st["sold_14"] + st["inv_units"]) if (st["sold_14"] + st["inv_units"]) else 0
    hb, he, hs = CFG["health_weights"]     # balanced lines, low excess, sell-through
    health = round(100 * (hb * bal_ratio + he * (1 - min(1, pct_exc)) + hs * min(1, sell_through * CFG["health_sell_through_scale"])))
    st["health"]       = max(0, min(100, health))
    st["sell_through"] = round(sell_through, 3)
    st["pct_excess"]   = round(pct_exc, 3)
    st["inv_value"]    = round(st["inv_value"], 0)
    st["excess_value"] = round(st["excess_value"], 0)
    st["missed_value"] = round(st["missed_value"], 0)
    st["dead_value"]   = round(st["dead_value"], 0)
    st["chronic_overstock"] = st["excess_value"] >= OVERKILL_VAL_FLAG and st["n_dead"] >= CFG["chronic_dead_lines"]
    st["recurring_shortfall"] = st["n_crit"] >= CFG["short_location_lines"]
    stores_out.append(st)

# ---- store x category cells (heatmap) ----
store_cat = []
for (sid, cat), cc in cat_cell.items():
    low = cc["samp"] < CFG["suppress_min_units"]
    if cc["ncrit"] > 0:            color = "red"
    elif cc["sh"] > 0:             color = "rose"
    elif cc["ndead"] > 0:          color = "slate"
    elif cc["exv"] >= CFG["heat_excess_value"]:         color = "amber"
    else:                          color = "green"
    store_cat.append(dict(s=sid, c=cat, u=cc["u"], exv=round(cc["exv"], 0),
                          sh=cc["sh"], miss=round(cc["miss"], 0), ns=cc["ns"],
                          col=color, low=low))

# ---- store x device x category CUBE (the full-picture grain) ----
cube = []
for (sid, dev, cat), qc in cube_cell.items():
    cube.append(dict(s=sid, d=dev, c=cat, u=qc["u"], iv=round(qc["iv"], 0),
                     exv=round(qc["exv"], 0), dead=round(qc["dead"], 0), sh=qc["sh"],
                     miss=round(qc["miss"], 0), ns=qc["ns"], ncrit=qc["ncrit"],
                     low=qc["samp"] < CFG["suppress_min_units"]))

# ---- device-brand company rollup ----
DEVICE_ORDER = [b["brand"] for b in SETTINGS["device_brands"]] + ["Other OEM", "Universal"]
dev_roll = {}
for r in records:
    d = dev_roll.get(r["dev"])
    if d is None:
        d = dev_roll[r["dev"]] = dict(dev=r["dev"], inv_units=0, inv_value=0.0, excess_value=0.0,
                                      dead_value=0.0, shortage_units=0, missed_value=0.0,
                                      n_sku=set(), stores=set(), sold_14=0, xfer_opp=0.0, xfer_n=0,
                                      n_crit=0, top_models={})
    d["inv_units"] += r["oh"]; d["inv_value"] += r["oh"] * r["ucost"]; d["excess_value"] += r["exc_val"]
    d["shortage_units"] += r["shortage"]; d["sold_14"] += r["u14"]; d["n_sku"].add(r["sku"]); d["stores"].add(r["sid"])
    if r["status"] == "Dead Stock": d["dead_value"] += r["exc_val"]
    if r["status"] == "Critical Shortage": d["n_crit"] += 1
    if r["status"] in ("Critical Shortage", "Understocked"): d["missed_value"] += r["short_val"]
    if r["dev_model"]:
        tm = d["top_models"]; tm[r["dev_model"]] = tm.get(r["dev_model"], 0) + r["oh"]
for t in transfers:
    d = dev_roll.get(t["dev"])
    if d: d["xfer_opp"] += t["opp_value"]; d["xfer_n"] += 1
devices = []
for dev, d in dev_roll.items():
    top_models = sorted(d["top_models"].items(), key=lambda x: x[1], reverse=True)[:4]
    devices.append(dict(dev=dev, inv_units=d["inv_units"], inv_value=round(d["inv_value"], 0),
                        excess_value=round(d["excess_value"], 0), dead_value=round(d["dead_value"], 0),
                        shortage_units=d["shortage_units"], missed_value=round(d["missed_value"], 0),
                        n_sku=len(d["n_sku"]), n_stores=len(d["stores"]), sold_14=d["sold_14"],
                        xfer_opp=round(d["xfer_opp"], 0), xfer_n=d["xfer_n"], n_crit=d["n_crit"],
                        top_models=[m[0] for m in top_models]))
devices.sort(key=lambda x: (DEVICE_ORDER.index(x["dev"]) if x["dev"] in DEVICE_ORDER else 99))

# ---- device x category matrix (company) ----
dc_cell = defaultdict(lambda: dict(u=0, exv=0.0, sh=0, miss=0.0, ns=0))
for q in cube:
    o = dc_cell[(q["d"], q["c"])]
    o["u"] += q["u"]; o["exv"] += q["exv"]; o["sh"] += q["sh"]; o["miss"] += q["miss"]; o["ns"] += q["ns"]
device_cat = [dict(d=d, c=c, u=o["u"], exv=round(o["exv"], 0), sh=o["sh"], miss=round(o["miss"], 0), ns=o["ns"])
              for (d, c), o in dc_cell.items()]

# ---- category rollup ----
cat_roll = {}
for r in records:
    c = cat_roll.get(r["cat"])
    if c is None:
        c = cat_roll[r["cat"]] = dict(cat=r["cat"], inv_units=0, inv_value=0.0, excess_units=0,
                                      excess_value=0.0, shortage_units=0, missed_value=0.0,
                                      n_sku=set(), sold_14=0, xfer_opp=0.0, xfer_n=0,
                                      stores_over=set(), stores_short=set())
    c["inv_units"] += r["oh"]; c["inv_value"] += r["oh"] * r["ucost"]
    c["excess_units"] += r["excess"]; c["excess_value"] += r["exc_val"]
    c["shortage_units"] += r["shortage"]; c["sold_14"] += r["u14"]
    c["n_sku"].add(r["sku"])
    if r["excess"] > 0: c["stores_over"].add(r["sid"])
    if r["shortage"] > 0 and r["demand"] > 0:
        c["stores_short"].add(r["sid"]); c["missed_value"] += r["short_val"]
for t in transfers:
    c = cat_roll.get(t["cat"])
    if c: c["xfer_opp"] += t["opp_value"]; c["xfer_n"] += 1
cats_out = []
for cat, c in cat_roll.items():
    cats_out.append(dict(cat=cat, inv_units=c["inv_units"], inv_value=round(c["inv_value"], 0),
                         excess_units=c["excess_units"], excess_value=round(c["excess_value"], 0),
                         shortage_units=c["shortage_units"], missed_value=round(c["missed_value"], 0),
                         n_sku=len(c["n_sku"]), sold_14=c["sold_14"],
                         xfer_opp=round(c["xfer_opp"], 0), xfer_n=c["xfer_n"],
                         stores_over=len(c["stores_over"]), stores_short=len(c["stores_short"])))
cats_out.sort(key=lambda x: x["xfer_opp"] + x["missed_value"], reverse=True)

# ---- market & district rollups ----
def territory_roll(level):
    agg = {}
    for st in stores_out:
        k = st[level]
        a = agg.get(k)
        if a is None:
            a = agg[k] = dict(name=k, level=level, n_stores=0, inv_value=0.0,
                              excess_value=0.0, missed_value=0.0, shortage_units=0,
                              n_crit=0, n_dead=0)
        a["n_stores"] += 1
        a["inv_value"] += st["inv_value"]; a["excess_value"] += st["excess_value"]
        a["missed_value"] += st["missed_value"]; a["shortage_units"] += st["shortage_units"]
        a["n_crit"] += st["n_crit"]; a["n_dead"] += st["n_dead"]
    out = []
    for k, a in agg.items():
        a["imbalance"] = round(a["excess_value"] + a["missed_value"], 0)
        a["inv_value"] = round(a["inv_value"], 0)
        a["excess_value"] = round(a["excess_value"], 0)
        a["missed_value"] = round(a["missed_value"], 0)
        out.append(a)
    out.sort(key=lambda x: x["imbalance"], reverse=True)
    return out
markets_out = territory_roll("market")
districts_out = territory_roll("district")

# ---- table A: overstock / overkill ----
def aging_risk(r):
    if r["net_dead"]: return f"High (0 network sales {HIST}d)"
    if r["demand"] == 0 and r["oh"] > 0: return f"Elevated (no local sales {HIST}d)"
    if r["tier"] in ("Low", "Stagnant") and (r["dos"] or 0) > CFG["overstock_dos"]: return "Elevated"
    return "Moderate"
over = [r for r in records if r["excess"] > 0 and r["status"] in ("Overstock", "Dead Stock")]
over.sort(key=lambda r: r["exc_val"], reverse=True)
table_over = []
for r in over[:CFG["top_overstock"]]:
    s = STORES.get(r["sid"], {})
    action = ("Transfer out (rec exists)" if xfer_out.get((r["sid"], r["sku"]))
              else "Sell-down / promo" if (r["eol"] or r["demand"] == 0) else "Hold & monitor")
    table_over.append(dict(sid=r["sid"], store=s.get("name", r["sid"]), market=s.get("market", "—"),
                           district=s.get("district", "—"), sku=r["sku"], name=r["name"], cat=r["cat"],
                           dev=r["dev"], dev_model=r["dev_model"],
                           oh=r["oh"], dos=r["dos"], vel=r["ads14"], target=r["target"], excess=r["excess"],
                           exc_val=r["exc_val"], aging=aging_risk(r), action=action, conf=r["conf"]))

# ---- table B: shortage opportunity ----
def stockout_risk(r):
    if r["oh"] == 0: return "Stocked Out"
    if (r["dos"] or 99) < CFG["critical_dos"]: return "Imminent"
    if (r["dos"] or 99) < CFG["understock_dos"]: return "Elevated"
    return "Watch"
short = [r for r in records if r["shortage"] > 0 and r["demand"] > 0 and r["status"] in ("Critical Shortage", "Understocked")]
short.sort(key=lambda r: r["short_val"], reverse=True)
table_short = []
for r in short[:CFG["top_shortage"]]:
    s = STORES.get(r["sid"], {})
    pri = "P1 - Critical" if r["status"] == "Critical Shortage" else "P2 - Understocked"
    table_short.append(dict(sid=r["sid"], store=s.get("name", r["sid"]), market=s.get("market", "—"),
                            district=s.get("district", "—"), sku=r["sku"], name=r["name"], cat=r["cat"],
                            dev=r["dev"], dev_model=r["dev_model"],
                            oh=r["oh"], target=r["target"], shortage=r["shortage"], demand_score=r["conf"],
                            stockout=stockout_risk(r), missed=r["short_val"], priority=pri,
                            rec_source=xfer_in.get((r["sid"], r["sku"]), "No qualified donor"),
                            low_conf=(r["conf"] < CFG["min_conf_to_show"] or r["u_hist"] < CFG["thin_sample_units"])))

# ---- executive summary ----
total_excess_value = round(sum(r["exc_val"] for r in records), 0)
total_dead_value   = round(sum(r["exc_val"] for r in records if r["status"] == "Dead Stock"), 0)
total_shortage_value = round(sum(r["short_val"] for r in short), 0)
sales_opportunity  = round(sum(t["opp_value"] for t in transfers), 0)
# "material" thresholds so the KPI counts mean something (not "every door")
n_over_loc  = sum(1 for st in stores_out if st["excess_value"] >= CFG["over_location_value"])
n_short_loc = sum(1 for st in stores_out if st["n_crit"] >= CFG["short_location_lines"])
top_sources = sorted(stores_out, key=lambda s: s["excess_value"], reverse=True)[:5]
top_dests   = sorted([s for s in stores_out if s["missed_value"] > 0], key=lambda s: s["missed_value"], reverse=True)[:5]
top_cats    = cats_out[:4]
next_focus  = (markets_out[0]["name"] if markets_out else "—")

exec_summary = dict(
    total_excess_value=total_excess_value,
    total_dead_value=total_dead_value,
    total_shortage_value=total_shortage_value,
    sales_opportunity=sales_opportunity,
    n_over_locations=n_over_loc,
    n_short_locations=n_short_loc,
    n_transfers=len(transfers),
    transfer_units=sum(t["qty"] for t in transfers),
    top_categories=[dict(cat=c["cat"], opp=round(c["xfer_opp"] + c["missed_value"], 0)) for c in top_cats],
    top_sources=[dict(sid=s["sid"], name=s["name"], market=s["market"], excess_value=s["excess_value"]) for s in top_sources],
    top_dests=[dict(sid=s["sid"], name=s["name"], market=s["market"], missed_value=s["missed_value"]) for s in top_dests],
    next_focus=next_focus,
    next_focus_imbalance=(markets_out[0]["imbalance"] if markets_out else 0),
)

# ---- focus cards ("Where to Focus Next") ----
# strong-demand/low-inventory  &  weak-demand/excess-inventory  store lists
strong_low = sorted([s for s in stores_out if s["sell_through"] >= CFG["strong_sell_through"] and s["n_crit"] + s["n_under"] >= CFG["strong_min_short_lines"]],
                    key=lambda s: s["missed_value"], reverse=True)[:5]
weak_excess = sorted([s for s in stores_out if s["sell_through"] < CFG["weak_sell_through"] and s["excess_value"] >= OVERKILL_VAL_FLAG],
                     key=lambda s: s["excess_value"], reverse=True)[:5]

# plain-English insight cards generated from store x category extremes
insight_cards = []
# (a) "holds N.Nx its needed inventory in <cat>" with nearby shortage
cell_by_cat = defaultdict(list)
cat_target = defaultdict(lambda: defaultdict(int))  # cat -> sid -> target units
for r in records:
    cat_target[r["cat"]][r["sid"]] += r["target"]
for (sid, cat), cc in cat_cell.items():
    tgt = cat_target[cat][sid]
    if cc["u"] >= CFG["insight_min_units"] and cc["exv"] >= CFG["insight_min_value"]:        # material pile-up only
        ratio = cc["u"] / tgt if tgt > 0 else 99
        cell_by_cat[cat].append((cc["exv"], ratio, sid, cc))
for cat, lst in cell_by_cat.items():
    lst.sort(reverse=True)                         # biggest excess $ first
    exv, ratio, sid, cc = lst[0]
    short_stores = sum(1 for (s2, c2), c in cat_cell.items() if c2 == cat and c["sh"] > 0 and s2 != sid)
    if ratio >= CFG["insight_min_ratio"] and short_stores >= 1:
        rtxt = f"{ratio:.1f}x its target" if ratio < 90 else "stock with no measured local demand"
        insight_cards.append(dict(kind="overstock", cat=cat, sid=sid, store=sname(sid), exv=round(cc["exv"], 0),
            text=f"{sname(sid)} is holding {rtxt} in {cat} (${cc['exv']:,.0f} excess) while {short_stores} other door(s) in the network are below target."))
insight_cards.sort(key=lambda c: c.get("exv", 0), reverse=True)
# (b) category with the largest company-wide balancing opportunity this week
if cats_out:
    c0 = cats_out[0]
    insight_cards.insert(0, dict(kind="category", cat=c0["cat"],
        text=f"{c0['cat']} has the largest company-wide balancing opportunity right now: "
             f"${c0['xfer_opp']:,.0f} of revenue is movable across {c0['xfer_n']} transfer(s); "
             f"{c0['stores_over']} doors are over, {c0['stores_short']} are short."))
# (c) most-misaligned market
if markets_out:
    m0 = markets_out[0]
    insight_cards.insert(1, dict(kind="market", cat=None,
        text=f"Market '{m0['name']}' shows the highest imbalance: ${m0['excess_value']:,.0f} excess vs "
             f"${m0['missed_value']:,.0f} unmet demand across {m0['n_stores']} stores."))
# (d) device line carrying the most balancing opportunity
dev_named = [d for d in devices if d["dev"] != "Universal"]
if dev_named:
    d0 = max(dev_named, key=lambda d: d["xfer_opp"] + d["missed_value"])
    models = ", ".join(d0["top_models"][:3]) if d0["top_models"] else "—"
    insight_cards.insert(2, dict(kind="device", cat=None,
        text=f"{d0['dev']} accessories carry the largest device-level balancing opportunity: "
             f"${d0['excess_value']:,.0f} excess and ${d0['missed_value']:,.0f} unmet demand across {d0['n_stores']} doors "
             f"(top models: {models})."))

focus = dict(
    top_overstock=[dict(sid=s["sid"], name=s["name"], market=s["market"], excess_value=s["excess_value"],
                        dead_value=s["dead_value"], n_dead=s["n_dead"]) for s in top_sources],
    top_shortage=[dict(sid=s["sid"], name=s["name"], market=s["market"], missed_value=s["missed_value"],
                       n_crit=s["n_crit"]) for s in top_dests],
    top_categories=[dict(cat=c["cat"], xfer_opp=c["xfer_opp"], missed_value=c["missed_value"],
                         stores_over=c["stores_over"], stores_short=c["stores_short"]) for c in cats_out[:5]],
    strong_demand_low_inv=[dict(sid=s["sid"], name=s["name"], market=s["market"],
                                sell_through=s["sell_through"], missed_value=s["missed_value"]) for s in strong_low],
    weak_demand_excess_inv=[dict(sid=s["sid"], name=s["name"], market=s["market"],
                                 sell_through=s["sell_through"], excess_value=s["excess_value"]) for s in weak_excess],
    misaligned_markets=[dict(name=m["name"], imbalance=m["imbalance"], excess_value=m["excess_value"],
                             missed_value=m["missed_value"], n_stores=m["n_stores"]) for m in markets_out[:5]],
    misaligned_districts=[dict(name=d["name"], imbalance=d["imbalance"], excess_value=d["excess_value"],
                               missed_value=d["missed_value"], n_stores=d["n_stores"]) for d in districts_out[:5]],
    insight_cards=insight_cards[:10],
)

# ---- data-quality layer ----
stores_with_inv = set(st["sid"] for st in stores_out)
missing_inv_stores = [dict(sid=sid, name=m["name"], market=m["market"])
                      for sid, m in STORES.items() if sid not in stores_with_inv]
# inconsistent naming: clean cats with many raw variants
naming = []
for cat, variants in raw_sub_variants.items():
    vs = sorted(v for v in variants if v and v != "(blank)")
    if len(vs) > 1:
        naming.append(dict(cat=cat, n_variants=len(vs), variants=vs[:8]))
naming.sort(key=lambda x: x["n_variants"], reverse=True)
# outlier sales: spike records (all sales concentrated in last 7d and high)
outliers = sum(1 for r in records if r["u7"] >= CFG["spike_units"] and r["u7"] == r["u_hist"])
# low-volume suppressed slices
suppressed_cells = sum(1 for sc in store_cat if sc["low"])
suppressed_recs  = sum(1 for r in records if r["u_hist"] < CFG["suppress_min_units"] and r["demand"] > 0)
# confidence
hi_conf_xfers = sum(1 for t in transfers if t["conf"] >= CFG["high_conf"])
avg_conf = round(sum(t["conf"] for t in transfers) / len(transfers), 0) if transfers else 0

data_quality = dict(
    snapshot_date=str(AS_OF),
    sales_window=f"{dmin} to {dmax}",
    history_days=HIST,
    history_limitation=(f"Only {CFG['history_days']} days of sales history are available "
                        f"({dmin} to {dmax}). True 30- and 60-day velocity and seasonality cannot be "
                        f"computed; demand is recency-weighted over the available window and all "
                        f"confidence scores are capped accordingly."),
    missing_inventory=len(missing_inv_stores),
    missing_inventory_stores=missing_inv_stores[:25],
    negative_inventory=neg_inv,
    inconsistent_naming=len(naming),
    naming_detail=naming[:12],
    outlier_sales=outliers,
    suppressed_cells=suppressed_cells,
    suppressed_records=suppressed_recs,
    suppress_threshold=CFG["suppress_min_units"],
    avg_transfer_confidence=avg_conf,
    high_confidence_transfers=hi_conf_xfers,
    confidence_level=("Moderate" if avg_conf >= CFG["moderate_conf"] else "Guarded"),
)

# ============================================================================
#  ASSEMBLE + WRITE
# ============================================================================
out = dict(
    meta=dict(
        title="Accessory Stock Balancing Command Center",
        dataDate=AS_OF.strftime("%B %d, %Y"),
        generatedDate=str(AS_OF),
        sales_window=f"{dmin} to {dmax}",
        config=CFG | dict(as_of_date=str(CFG["as_of_date"])),
        n_stores=len(stores_out), n_skus=len(by_sku), n_records=len(records),
        categories=sorted(cat_roll.keys()),
        device_brands=[d["dev"] for d in devices],
    ),
    exec_summary=exec_summary,
    stores=stores_out,
    cube=cube,                 # store x device x category (full-picture grain)
    categories=cats_out,
    devices=devices,           # device-brand company rollup
    device_cat=device_cat,     # device x category matrix
    markets=markets_out,
    districts=districts_out,
    table_overstock=table_over,
    table_shortage=table_short,
    transfers=transfers[:CFG["top_transfers"]],
    focus=focus,
    data_quality=data_quality,
)

OUT_JSON.write_text(json.dumps(out, separators=(",", ":"), ensure_ascii=False), encoding="utf-8")
sz = OUT_JSON.stat().st_size / 1024
print(f"\n  WROTE {OUT_JSON.name}  ({sz:,.0f} KB)")
print(f"  exec: excess ${total_excess_value:,.0f} | dead ${total_dead_value:,.0f} | "
      f"shortage-opp ${total_shortage_value:,.0f} | balance-unlock ${sales_opportunity:,.0f}")
print(f"  {n_over_loc} overstock locations | {n_short_loc} critical-shortage locations | "
      f"{len(transfers)} transfers | {len(stores_out)} stores")
print(f"  data-quality: naming-variants={len(naming)} neg-inv={neg_inv} outliers={outliers} "
      f"suppressed-cells={suppressed_cells} avg-conf={avg_conf}")
