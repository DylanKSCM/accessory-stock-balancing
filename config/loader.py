"""Loads balancing_config.json and resolves the paths and word lists in it."""
import json
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
SETTINGS = json.loads((REPO / "config" / "balancing_config.json").read_text(encoding="utf-8"))


def workspace(name: str = "") -> Path:
    """A path inside base_dir. A relative base_dir is taken relative to this repo."""
    return REPO / SETTINGS["base_dir"] / name


def input_path(key: str) -> Path:
    return workspace(SETTINGS["inputs"][key]["file"])


def output_path(key: str) -> Path:
    p = REPO / SETTINGS["outputs"][key]
    p.parent.mkdir(parents=True, exist_ok=True)
    return p


def brand_for(device: str) -> str:
    """First configured brand whose words all appear in the device name."""
    low = (device or "").lower()
    if not low or "universal" in low:
        return "Universal"
    for rule in SETTINGS["device_brands"]:
        if any(all(word in low for word in words) for words in rule["match"]):
            return rule["brand"]
    return "Other OEM"


def category_for(raw: str, rules_key: str) -> str:
    """First configured category whose words match the raw label."""
    s = (raw or "").strip().lower()
    for rule in SETTINGS[rules_key]:
        if s in rule.get("equals", []) or any(word in s for word in rule["contains"]):
            return rule["category"]
    return "Other Accessories"
