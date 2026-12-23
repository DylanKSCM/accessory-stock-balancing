# Accessory Stock Balancing

**Finds the stores holding too much of an accessory and the stores about to run out, then proposes the transfers between them, with quantities, before anything new is bought.**

**[Try the live demo](https://dylankscm.github.io/accessory-stock-balancing/docs/live-demo/)** (made-up data, nothing to install)

---

## The problem

A multi-store retailer can be overstocked and out of stock on the same phone case on the same day, just in different stores. Company-wide totals hide this: the inventory looks healthy while one store holds months of cover and another loses sales. With hundreds of accessories across many stores, nobody can compare every pair by hand. The easy answer is to order more, which adds stock without fixing the imbalance. The useful question comes first: what do we already own that is sitting in the wrong place?

## What it does

- **Measures demand** for every store and SKU from recent sales. Recent days count more, and returned items are excluded.
- **Classifies every store and SKU** as Critical Shortage, Understocked, Balanced, Overstock or Dead Stock. "Dead" is reserved for items that sold nowhere in the company; a slow item that sells in another store is treated as movable.
- **Matches donors to needers.** The shortest store is served first, from the closest group of stores that has spare units: same district, then market, then region.
- **Protects both ends of a move.** A donor never drops below its own target, a needer is never filled past its target, and discontinued items are not moved.
- **Explains every recommendation** with stock, demand, days of supply, a confidence score and an urgency level.
- **Checks transfers against the next purchase order**, estimating how much of the order could be covered by stock the company already owns.
- **Delivers one HTML file** with filters, heatmaps, ranked transfers, tables and a data-quality tab. It opens in any browser with nothing to install.

## Architecture

```
On-hand snapshot   Sales history   Store list          Order forecast
        \               |              /                      |
         v              v             v                       |
   balancing/transfer_plan.py                                 |
      demand -> target -> classify -> match donors/needers    |
         |                                                    v
         |                             ordering/transfer_before_order.py
         |                                order lines vs. movable surplus
         v                                                    |
      output/dash_data.json  <--------------------------------+
         |
         v
   dashboard/build_dashboard.py  (template.html + app.js + data)
         |
         v
      output/Stock Balancing Dashboard.html
```

### How a transfer is decided

1. **Demand** is a weighted average of daily sales over 7 days, 14 days and the full history window.
2. **Target stock** is demand times the days of cover plus safety days, with a minimum display quantity.
3. A store is a **donor** if it has enough spare units above target and either many days of supply or no sales.
4. A store is a **needer** if it is below target, low on days of supply and has proven daily demand.
5. Each needer is matched to one donor per SKU. The quantity is limited by what the needer lacks, what the donor can spare and a cap on days of cover.
6. Moves are ranked by quantity, shortage severity, confidence, closeness and margin.

Closeness means shared district, market or region. The engine does not calculate mileage or freight cost.

## Tech stack

- **Python 3** with openpyxl, reading the Excel exports row by row so large files are not loaded whole
- **JSON config** for every threshold, weight, column name and category word
- **HTML, CSS and plain JavaScript** in a single self-contained file, with no external libraries

## Screenshots

All screenshots are generated from the synthetic sample data in this repo.

**Executive summary:** excess, shortages and where to act first.

![Executive summary](docs/screenshots/executive_summary.png)

**A transfer and its evidence:** the numbers behind one recommendation.

![Transfer evidence](docs/screenshots/transfer_evidence.png)

**Transfer before order:** how much of the next order could be covered internally.

![Transfer before order](docs/screenshots/transfer_before_order.png)

## How to run with the sample data

Needs Python 3.10+. No company systems or network access are needed.

```bash
pip install -r requirements.txt
python demo/run_demo.py
```

The demo builds a throwaway `workspace/` of Excel files from `sample_data/*.csv` (10 fake stores, made-up phones, SKUs, vendors and prices) and runs the three real steps in order. It then checks the plan against its own rules, for example that no donor drops below target, and prints the top transfers. Open `output/Stock Balancing Dashboard.html` to explore the result.

To regenerate the sample data: `python sample_data/generate_sample_data.py` (seeded, so the output is identical every time).

To use it on real exports, set `base_dir`, the file names and the column names in `config/balancing_config.json`. The thresholds there are example values and should be set for your own business.

## Results and impact

- **One ranked list of moves** replaces comparing stores by hand, and each move carries the evidence needed to accept or reject it.
- **Buying is checked against stock already owned.** The ordering view separates what a same-district transfer could cover from what still has to be purchased. It matches on phone model and accessory type, not color, so it is an upper estimate to confirm before cutting an order.
- **Limits are visible.** Confidence scores are capped because the sales history is short, thin samples are flagged for review, and data problems such as negative stock are listed rather than hidden.

On the synthetic sample data, the demo proposes 51 transfers across 10 stores.

## Repository layout

```
balancing/transfer_plan.py            demand, classification and the donor/needer engine
ordering/transfer_before_order.py     order forecast vs. internal surplus
dashboard/                            template.html, app.js and the build step
config/                               balancing_config.json (example values) and its loader
demo/run_demo.py                      end-to-end run on synthetic data, with checks
demo/build_live_demo.py               refreshes the online demo page
docs/live-demo/                       the online demo page
sample_data/                          synthetic CSVs and their generator
docs/screenshots/                     images used above
```

The Market, District and Store views narrow what the page shows. They are filters, not access control.

---

*Built by Dylan Krpan in a production retail environment; all data here is synthetic.*
