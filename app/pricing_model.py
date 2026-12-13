"""Persistent editable pricing & profit model for the head admin's private simulator and Bangla customer sheet."""

from __future__ import annotations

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
    # Fixed monthly expenses (USD, editable in real time)
    "fixed_prod_server_usd": 9.5,
    "fixed_domain_usd": 1.0,
    "fixed_rd_usd": 50.0,
    "fixed_reservoir_usd": 25.0,
    "fixed_illustrator_usd": 30.0,
    "fixed_other_usd": 0.0,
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
    "fixed_prod_server_usd": (0.0, 100_000.0),
    "fixed_domain_usd": (0.0, 100_000.0),
    "fixed_rd_usd": (0.0, 100_000.0),
    "fixed_reservoir_usd": (0.0, 100_000.0),
    "fixed_illustrator_usd": (0.0, 100_000.0),
    "fixed_other_usd": (0.0, 100_000.0),
    "fx_real": (1.0, 10_000.0),
    "fx_stress": (1.0, 10_000.0),
    "ai_cost_panel_real": (0.0, 100.0),
    "ai_cost_panel_stress": (0.0, 100.0),
    "nnt_cost_real_bdt": (0.0, 100_000.0),
    "nnt_cost_stress_bdt": (0.0, 100_000.0),
    "fee_pct_real": (0.0, 50.0),
    "fee_pct_stress": (0.0, 50.0),
}


def validate_patch(patch: dict[str, Any]) -> dict[str, Any]:
    """Coerce and validate editable pricing model fields; raise ValueError on invalid input."""
    cleaned: dict[str, Any] = {}
    for key, raw in patch.items():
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
    return cleaned


class PricingModelStore:
    """Thread-safe JSON persistence for the head admin's pricing simulator & customer pricing sheet."""

    def __init__(self, output_dir: Path) -> None:
        self._path = output_dir / PRICING_MODEL_FILE
        self._lock = threading.Lock()
        self._data: dict[str, Any] = dict(DEFAULT_PRICING_MODEL)
        self._updated_at: str | None = None
        self.reload()

    def reload(self) -> None:
        """Read saved values from disk if present, merging cleanly onto defaults."""
        with self._lock:
            merged = dict(DEFAULT_PRICING_MODEL)
            updated_at: str | None = None
            if self._path.exists():
                try:
                    raw = json.loads(self._path.read_text(encoding="utf-8"))
                    if isinstance(raw, dict):
                        values = raw.get("values") if isinstance(raw.get("values"), dict) else raw
                        merged.update(validate_patch(values))
                        if isinstance(raw.get("updated_at"), str):
                            updated_at = raw["updated_at"]
                except Exception:
                    log.warning("Could not read %s; using defaults", self._path, exc_info=True)
            self._data = merged
            self._updated_at = updated_at

    def get(self) -> dict[str, Any]:
        """Return the current pricing model dict along with updated_at."""
        with self._lock:
            return {**self._data, "updated_at": self._updated_at}

    def save(self, patch: dict[str, Any]) -> dict[str, Any]:
        """Validate and persist a partial or full update atomically."""
        cleaned = validate_patch(patch)
        with self._lock:
            next_data = {**self._data, **cleaned}
            updated_at = utcnow_iso()
            self._write_locked(next_data, updated_at)
            self._data = next_data
            self._updated_at = updated_at
            return {**self._data, "updated_at": self._updated_at}

    def reset(self) -> dict[str, Any]:
        """Reset all values to DEFAULT_PRICING_MODEL and persist."""
        with self._lock:
            next_data = dict(DEFAULT_PRICING_MODEL)
            updated_at = utcnow_iso()
            self._write_locked(next_data, updated_at)
            self._data = next_data
            self._updated_at = updated_at
            return {**self._data, "updated_at": self._updated_at}

    def _write_locked(self, data: dict[str, Any], updated_at: str) -> None:
        self._path.parent.mkdir(parents=True, exist_ok=True)
        payload = json.dumps({"values": data, "updated_at": updated_at}, indent=2, sort_keys=True) + "\n"
        tmp = self._path.with_suffix(".json.tmp")
        with tmp.open("w", encoding="utf-8") as fh:
            fh.write(payload)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, self._path)
