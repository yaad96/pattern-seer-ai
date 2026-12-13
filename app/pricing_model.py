"""Persistent editable pricing & profit model for the head admin's private simulator and Bangla customer sheet."""

from __future__ import annotations

import copy
import json
import logging
import math
import os
import threading
from pathlib import Path
from typing import Any

from app.storage import utcnow_iso

log = logging.getLogger("jersey.pricing_model")

PRICING_MODEL_FILE = "pricing_model.json"
MAX_FIXED_EXPENSES = 50

DEFAULT_FIXED_EXPENSES: list[dict[str, Any]] = [
    {"id": "prod_server", "name": "Production Server", "hint": "OVHcloud VPS-2 SG/Mumbai (8 GB RAM, free daily backups)", "usd": 9.5},
    {"id": "domain", "name": "Domain & SSL/R2", "hint": ".com domain + free Cloudflare SSL & R2 backup", "usd": 1.0},
    {"id": "rd", "name": "R&D Cost", "hint": "Monthly research, testing & AI dev budget", "usd": 50.0},
    {"id": "reservoir", "name": "Reservoir Server Cost", "hint": "Reserve / staging / scale-up server allocation", "usd": 25.0},
    {"id": "illustrator", "name": "Illustrator Monthly", "hint": "Adobe Illustrator subscription", "usd": 30.0},
    {"id": "other", "name": "Other Fixed Cost", "hint": "Optional misc monthly overhead", "usd": 0.0},
]

_LEGACY_EXPENSE_MAP: tuple[tuple[str, str, str, str], ...] = (
    ("fixed_prod_server_usd", "prod_server", "Production Server", "OVHcloud VPS-2 SG/Mumbai (8 GB RAM, free daily backups)"),
    ("fixed_domain_usd", "domain", "Domain & SSL/R2", ".com domain + free Cloudflare SSL & R2 backup"),
    ("fixed_rd_usd", "rd", "R&D Cost", "Monthly research, testing & AI dev budget"),
    ("fixed_reservoir_usd", "reservoir", "Reservoir Server Cost", "Reserve / staging / scale-up server allocation"),
    ("fixed_illustrator_usd", "illustrator", "Illustrator Monthly", "Adobe Illustrator subscription"),
    ("fixed_other_usd", "other", "Other Fixed Cost", "Optional misc monthly overhead"),
)

DEFAULT_PRICING_MODEL: dict[str, Any] = {
    # Monthly customer-facing plans (BDT)
    "combo_price": 5000,
    "combo_tokens": 3500,
    "combo_rollover": 500,
    "combo_extra_per_100": 105,
    "ai_price": 3800,
    "ai_tokens": 3500,
    "ai_extra_per_100": 110,
    "nnt_price": 2500,
    "nnt_fair_reads": 500,
    # Trial offer (new customers, one-time)
    "trial_price": 500,
    "trial_tokens": 300,
    "trial_days": 5,
    "trial_upgrade_credit": True,
    # Per-job multi-panel discount pricing (tokens)
    "job_1_panel": 40,
    "job_2_panels": 70,
    "job_3_panels": 100,
    "job_design_msg": 60,
    # Pay-as-you-go / extra token packs
    "payg_starter_tokens": 300,
    "payg_starter_price": 390,
    "payg_growth_tokens": 1250,
    "payg_growth_price": 1500,
    "payg_factory_tokens": 3500,
    "payg_factory_price": 3850,
    # Dynamic fixed monthly expenses (USD, editable, addable & deletable in real time)
    "fixed_expenses": DEFAULT_FIXED_EXPENSES,
    # Unit-economics & P&L assumptions
    "panels_per_cust": 100,
    "fx_real": 128.0,
    "fx_stress": 150.0,
    "ai_cost_panel_real": 0.082,
    "ai_cost_panel_stress": 0.10,
    "nnt_cost_real_bdt": 15.0,
    "nnt_cost_stress_bdt": 30.0,
    "fee_pct_real": 1.0,
    "fee_pct_stress": 1.85,
    "mix_combo_pct": 60,
    "mix_ai_pct": 20,
    "mix_nnt_pct": 20,
    "partner_split_pct": 50,
    "custom_customers": 20,
    "contact_phone": "",
}

_INT_BOUNDS: dict[str, tuple[int, int]] = {
    "combo_price": (0, 1_000_000),
    "combo_tokens": (0, 1_000_000),
    "combo_rollover": (0, 1_000_000),
    "combo_extra_per_100": (0, 100_000),
    "ai_price": (0, 1_000_000),
    "ai_tokens": (0, 1_000_000),
    "ai_extra_per_100": (0, 100_000),
    "nnt_price": (0, 1_000_000),
    "nnt_fair_reads": (0, 100_000),
    "trial_price": (0, 100_000),
    "trial_tokens": (0, 100_000),
    "trial_days": (1, 365),
    "job_1_panel": (0, 10_000),
    "job_2_panels": (0, 10_000),
    "job_3_panels": (0, 10_000),
    "job_design_msg": (0, 10_000),
    "payg_starter_tokens": (1, 1_000_000),
    "payg_starter_price": (0, 1_000_000),
    "payg_growth_tokens": (1, 1_000_000),
    "payg_growth_price": (0, 1_000_000),
    "payg_factory_tokens": (1, 1_000_000),
    "payg_factory_price": (0, 1_000_000),
    "panels_per_cust": (1, 10_000),
    "mix_combo_pct": (0, 100),
    "mix_ai_pct": (0, 100),
    "mix_nnt_pct": (0, 100),
    "partner_split_pct": (0, 100),
    "custom_customers": (1, 5000),
}

_FLOAT_BOUNDS: dict[str, tuple[float, float]] = {
    "fx_real": (1.0, 10_000.0),
    "fx_stress": (1.0, 10_000.0),
    "ai_cost_panel_real": (0.0, 100.0),
    "ai_cost_panel_stress": (0.0, 100.0),
    "nnt_cost_real_bdt": (0.0, 100_000.0),
    "nnt_cost_stress_bdt": (0.0, 100_000.0),
    "fee_pct_real": (0.0, 50.0),
    "fee_pct_stress": (0.0, 50.0),
}


def _default_copy() -> dict[str, Any]:
    return copy.deepcopy(DEFAULT_PRICING_MODEL)


def _validate_expense_list(raw_list: Any) -> list[dict[str, Any]]:
    """Validate an editable list of monthly fixed expense rows."""
    if not isinstance(raw_list, list):
        raise ValueError("fixed_expenses must be a list.")
    if len(raw_list) > MAX_FIXED_EXPENSES:
        raise ValueError(f"fixed_expenses can have at most {MAX_FIXED_EXPENSES} rows.")
    out: list[dict[str, Any]] = []
    for idx, item in enumerate(raw_list):
        if not isinstance(item, dict):
            raise ValueError(f"fixed_expenses[{idx}] must be an object.")
        raw_id = item.get("id")
        row_id = str(raw_id).strip()[:40] if raw_id is not None and str(raw_id).strip() else f"exp_{idx + 1}"
        name = "" if item.get("name") is None else str(item.get("name")).strip()
        if len(name) > 80:
            raise ValueError(f"fixed_expenses[{idx}].name must be at most 80 characters.")
        hint = "" if item.get("hint") is None else str(item.get("hint")).strip()
        if len(hint) > 140:
            raise ValueError(f"fixed_expenses[{idx}].hint must be at most 140 characters.")
        raw_usd = item.get("usd", 0.0)
        if isinstance(raw_usd, bool) or not isinstance(raw_usd, (int, float)):
            raise ValueError(f"fixed_expenses[{idx}].usd must be a number.")
        usd = float(raw_usd)
        if not math.isfinite(usd) or usd < 0.0 or usd > 100_000.0:
            raise ValueError(f"fixed_expenses[{idx}].usd must be between 0 and 100000.")
        out.append({"id": row_id, "name": name, "hint": hint, "usd": round(usd, 4)})
    return out


def _apply_legacy_expenses(patch: dict[str, Any], base_rows: list[dict[str, Any]]) -> list[dict[str, Any]] | None:
    """Support older saved files or callers sending flat fixed_*_usd keys instead of fixed_expenses."""
    if not any(k in patch for k, _, _, _ in _LEGACY_EXPENSE_MAP):
        return None
    rows = copy.deepcopy(base_rows)
    by_id = {r["id"]: r for r in rows}
    for legacy_key, row_id, name, hint in _LEGACY_EXPENSE_MAP:
        if legacy_key not in patch:
            continue
        raw = patch[legacy_key]
        if isinstance(raw, bool) or not isinstance(raw, (int, float)):
            raise ValueError(f"{legacy_key} must be a number.")
        val = float(raw)
        if not math.isfinite(val) or val < 0.0 or val > 100_000.0:
            raise ValueError(f"{legacy_key} must be between 0 and 100000.")
        val = round(val, 4)
        if row_id in by_id:
            by_id[row_id]["usd"] = val
        elif val > 0.0 or row_id != "other":
            row = {"id": row_id, "name": name, "hint": hint, "usd": val}
            rows.append(row)
            by_id[row_id] = row
    return rows


def validate_patch(patch: dict[str, Any], current_expenses: list[dict[str, Any]] | None = None) -> dict[str, Any]:
    """Coerce and validate editable pricing model fields; raise ValueError on invalid input."""
    cleaned: dict[str, Any] = {}
    for key, raw in patch.items():
        if key == "fixed_expenses":
            cleaned["fixed_expenses"] = _validate_expense_list(raw)
            continue
        if key not in DEFAULT_PRICING_MODEL:
            continue
        if key == "trial_upgrade_credit":
            if not isinstance(raw, bool):
                raise ValueError("trial_upgrade_credit must be a boolean.")
            cleaned[key] = raw
        elif key == "contact_phone":
            text = "" if raw is None else str(raw).strip()
            if len(text) > 80:
                raise ValueError("contact_phone must be at most 80 characters.")
            cleaned[key] = text
        elif key in _INT_BOUNDS:
            if isinstance(raw, bool) or not isinstance(raw, (int, float)):
                raise ValueError(f"{key} must be a number.")
            if not math.isfinite(float(raw)):
                raise ValueError(f"{key} must be finite.")
            val = int(round(float(raw)))
            lo, hi = _INT_BOUNDS[key]
            if val < lo or val > hi:
                raise ValueError(f"{key} must be between {lo} and {hi}.")
            cleaned[key] = val
        elif key in _FLOAT_BOUNDS:
            if isinstance(raw, bool) or not isinstance(raw, (int, float)):
                raise ValueError(f"{key} must be a number.")
            val_f = float(raw)
            if not math.isfinite(val_f):
                raise ValueError(f"{key} must be finite.")
            lo_f, hi_f = _FLOAT_BOUNDS[key]
            if val_f < lo_f or val_f > hi_f:
                raise ValueError(f"{key} must be between {lo_f:g} and {hi_f:g}.")
            cleaned[key] = round(val_f, 4)
    if "fixed_expenses" not in cleaned:
        migrated = _apply_legacy_expenses(patch, current_expenses if current_expenses is not None else DEFAULT_FIXED_EXPENSES)
        if migrated is not None:
            cleaned["fixed_expenses"] = migrated
    return cleaned


class PricingModelStore:
    """Thread-safe JSON persistence for the head admin's pricing simulator & customer pricing sheet."""

    def __init__(self, output_dir: Path) -> None:
        self._path = output_dir / PRICING_MODEL_FILE
        self._lock = threading.Lock()
        self._data: dict[str, Any] = _default_copy()
        self._updated_at: str | None = None
        self.reload()

    def reload(self) -> None:
        """Read saved values from disk if present, merging cleanly onto defaults."""
        with self._lock:
            merged = _default_copy()
            updated_at: str | None = None
            if self._path.exists():
                try:
                    raw = json.loads(self._path.read_text(encoding="utf-8"))
                    if isinstance(raw, dict):
                        values = raw.get("values") if isinstance(raw.get("values"), dict) else raw
                        merged.update(validate_patch(values, merged["fixed_expenses"]))
                        if isinstance(raw.get("updated_at"), str):
                            updated_at = raw["updated_at"]
                except Exception:
                    log.warning("Could not read %s; using defaults", self._path, exc_info=True)
            self._data = merged
            self._updated_at = updated_at

    def get(self) -> dict[str, Any]:
        """Return the current pricing model dict along with updated_at."""
        with self._lock:
            return {**copy.deepcopy(self._data), "updated_at": self._updated_at}

    def save(self, patch: dict[str, Any]) -> dict[str, Any]:
        """Validate and persist a partial or full update atomically."""
        with self._lock:
            cleaned = validate_patch(patch, self._data.get("fixed_expenses"))
            next_data = {**copy.deepcopy(self._data), **cleaned}
            updated_at = utcnow_iso()
            self._write_locked(next_data, updated_at)
            self._data = next_data
            self._updated_at = updated_at
            return {**copy.deepcopy(self._data), "updated_at": self._updated_at}

    def reset(self) -> dict[str, Any]:
        """Reset all values to DEFAULT_PRICING_MODEL and persist."""
        with self._lock:
            next_data = _default_copy()
            updated_at = utcnow_iso()
            self._write_locked(next_data, updated_at)
            self._data = next_data
            self._updated_at = updated_at
            return {**copy.deepcopy(self._data), "updated_at": self._updated_at}

    def _write_locked(self, data: dict[str, Any], updated_at: str) -> None:
        self._path.parent.mkdir(parents=True, exist_ok=True)
        payload = json.dumps({"values": data, "updated_at": updated_at}, indent=2, sort_keys=True) + "\n"
        tmp = self._path.with_suffix(".json.tmp")
        with tmp.open("w", encoding="utf-8") as fh:
            fh.write(payload)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, self._path)
