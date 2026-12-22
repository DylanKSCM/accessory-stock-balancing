"""Seeded synthetic data: 10 fake stores, made-up phones, SKUs, vendors and prices.

    python sample_data/generate_sample_data.py     # rewrites the four CSVs, same output every time

Planted cases the demo checks for: a SKU nobody sells (dead stock), a discontinued
SKU with an obvious imbalance (must not be transferred), one negative on-hand row,
units that are in stock but not sellable, returned sales, two spellings of the same
subgroup, and a "Customer Ref" column that must never reach the output.
"""
import csv
import math
import random
from datetime import date, timedelta
from pathlib import Path

HERE = Path(__file__).resolve().parent
AS_OF = date(2026, 2, 28)          # keep equal to as_of_date in config/balancing_config.json
DAYS = 28
rnd = random.Random(20)

DISTRICTS = [("North", "East", "DM-North"), ("North", "East", "DM-Central"),
             ("South", "West", "DM-South"), ("South", "West", "DM-West")]
STORES = [(f"{i:03d}", *DISTRICTS[(i - 1) // 3 if i < 10 else 3], rnd.choice("ABC")) for i in range(1, 11)]

# description, subgroup, order type, fits model, unit cost, price, base units/day, vendor
ITEMS = []
for model in ("Nova N10", "Orbit X5", "Pulse P3"):
    for color in ("Black", "Blue"):
        ITEMS.append((f"Slim Case for {model} - {color}", "Phone Case", "Slim Case", model, 6.0, 24.0, 0.45, "Vendor A"))
    ITEMS.append((f"Rugged Case for {model} - Black", "Rugged Cases", "Rugged Case", model, 8.0, 32.0, 0.30, "Vendor A"))
    ITEMS.append((f"Tempered Glass for {model}", "Screen Protector", "Glass", model, 3.0, 20.0, 0.60, "Vendor B"))
ITEMS += [
    ("Band for Nova Watch 2 - Grey", "Watch Band", "Watch Band", "Nova Watch 2", 5.0, 19.0, 0.20, "Vendor B"),
    ("USB-C Wall Charger 20W", "Wall Charger", "Wall Charger", "", 5.5, 22.0, 0.55, "Vendor C"),
    ("USB-C Cable 6 ft", "Cable", "USB Cable", "", 2.5, 14.0, 0.50, "Vendor C"),
    ("Power Bank 10000", "Power Bank", "Power Bank", "", 11.0, 38.0, 0.25, "Vendor C"),
    ("Wireless Earbuds", "Earbuds", "Earbuds", "", 9.0, 34.0, 0.25, "Vendor B"),
    ("Slim Case for Pulse P1 - Red", "Phone Case", "Slim Case", "Pulse P1", 6.0, 24.0, 0.0, "Vendor A"),       # dead stock
    ("Tempered Glass for Orbit X3", "Screen Protector", "Glass", "Orbit X3", 3.0, 20.0, 0.40, "Vendor B"),      # discontinued
]
DEAD, DISCONTINUED = len(ITEMS) - 2, len(ITEMS) - 1


def write(name, header, rows):
    with open(HERE / name, "w", newline="", encoding="utf-8") as fh:
        w = csv.writer(fh, lineterminator="\n")
        w.writerow(header)
        w.writerows(rows)
    print(f"{name}: {len(rows)} rows")


inventory, sales, forecast = [], [], []
for n, (desc, sub, otype, model, cost, price, rate, vendor) in enumerate(ITEMS):
    sku = f"SKU-{n + 1:03d}"
    for s, (sid, region, market, district, tier) in enumerate(STORES):
        site = f"{sid}: Store {sid}"
        # each store x SKU is planted as short, heavy or roughly right
        shape = rnd.choices(("short", "heavy", "ok"), (30, 30, 40))[0]
        if n == DISCONTINUED:
            shape = "heavy" if s % 2 else "short"
        daily = rate * {"short": 1.5, "heavy": 0.12, "ok": 0.8}[shape]
        sold = sold30 = 0
        for back in range(DAYS):
            qty = sum(rnd.random() < daily / 2 for _ in range(2))
            if qty:
                returned = rnd.random() < 0.05
                sold += 0 if returned else qty
                sales.append([site, (AS_OF - timedelta(days=back)).isoformat(), sku, "Yes" if returned else "No", qty,
                              round(qty * price, 2), round(qty * (price - cost), 2), "PRIVATE-CUSTOMER-REF"])
        stock = {"short": rnd.choice((0, 0, 1, 2)), "heavy": rnd.randint(12, 30), "ok": max(2, round(daily * 14))}[shape]
        if n == DEAD:
            stock = rnd.randint(4, 9)
        raw_sub = "phone cases" if sub == "Phone Case" and s % 2 else sub
        base = [site, "Accessories", raw_sub, sku, desc]
        gone = "Yes" if n == DISCONTINUED else "No"
        if stock:
            inventory.append([*base, stock, "Sellable", cost, gone])
        if rnd.random() < 0.05:
            inventory.append([*base, rnd.randint(1, 3), "Damaged", cost, gone])
        if n != DISCONTINUED:
            sold30 = round(sold * 30 / DAYS)
            on_order = rnd.choice((0, 0, 0, 2)) if shape == "short" else 0
            order = max(0, math.ceil(sold30 * 0.7) - stock - on_order)
            color = desc.split(" - ")[1] if " - " in desc else ""
            forecast.append([site, district, model, otype, color, "Wearable" if "Watch" in model else "Standard", sold30, stock, on_order,
                             order, f"V-{n + 1:03d}", vendor, cost, round(order * cost, 2), desc])
inventory.append(["004: Store 004", "Accessories", "Cable", "SKU-015", "USB-C Cable 6 ft", -2, "Sellable", 2.5, "No"])
inventory.append(["001: Store 001", "Phones", "Handset", "DEV-001", "Nova N10", 5, "Sellable", 200.0, "No"])

write("stores.csv", ["Site", "Site Label", "Region", "Market", "District", "Tier"],
      [[sid, f"Store {sid}", r, m, d, t] for sid, r, m, d, t in STORES])
write("on_hand.csv", ["Site", "Item Group", "Item Subgroup", "Item Code", "Item Description", "Units", "Stock State", "Unit Cost", "Discontinued"], inventory)
write("sales.csv", ["Site", "Sale Date", "Item Code", "Returned", "Units", "Revenue", "Margin", "Customer Ref"], sales)
write("order_forecast.csv", ["Site", "District", "Fits Model", "Item Type", "Color", "Item Class", "Units Sold 30d", "Units In Stock",
                             "Units On Order", "Suggested Order", "Vendor Item", "Vendor", "Unit Cost", "Line Cost", "Item Description"], forecast)
