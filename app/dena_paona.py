"""Monthly Dena Paona (partner payables/receivables) ledger in USD, persisted in outputs/dena_paona.json.

Tracks monthly Fixed Cost, Variable Cost, Paid by Dhrubo, and Remarks in USD ($) starting from December 2026.
All calculations run in exact integer cents to prevent floating-point drift.
`unpaid_prev_month` and `total_to_pay` are derived dynamically across the chronological month chain:
  - Month 0 (December 2026): unpaid_prev_month = 0.0
  - Month i: total_to_pay = fixed_cost + variable_cost + unpaid_prev_month
  - Month i + 1: unpaid_prev_month = total_to_pay(i) - paid_by_dhrubo(i)
    (negative values represent an overpayment credit reducing the next month's total to pay).
"""

from __future__ import annotations

import json
import logging
import math
import os
import re
import tempfile
import threading
from datetime import datetime, timezone
from decimal import Decimal, InvalidOperation, ROUND_HALF_UP
from pathlib import Path
from typing import Any

log = logging.getLogger("jersey.dena_paona")

CURRENCY = "USD"
START_MONTH = "2026-12"
MONTH_RE = re.compile(r"^(\d{4})-(0[1-9]|1[0-2])$")
MONTH_NAMES = (
    "",
    "January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December",
)
MAX_AMOUNT = 10_000_000
MAX_CENTS = MAX_AMOUNT * 100
MAX_REMARKS = 300
MAX_MONTHS = 240
_TWO_PLACES = Decimal("0.01")


def _utcnow_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def month_label(ym: str) -> str:
    """Turn 'YYYY-MM' into 'Month YYYY' (e.g. '2026-12' -> 'December 2026')."""
    m = MONTH_RE.fullmatch(ym)
    if not m:
        return ym
    year, month = int(m.group(1)), int(m.group(2))
    return f"{MONTH_NAMES[month]} {year}"


def next_month_key(ym: str) -> str:
    """Return the consecutive next 'YYYY-MM' after `ym`."""
    m = MONTH_RE.fullmatch(ym)
    if not m:
        raise DenaPaonaError(f"Invalid month key: {ym}", status=422)
    year, month = int(m.group(1)), int(m.group(2))
    if month == 12:
        return f"{year + 1:04d}-01"
    return f"{year:04d}-{month + 1:02d}"


def _to_cents(value: Any, name: str) -> int:
    if isinstance(value, bool) or not isinstance(value, (int, float, Decimal)):
        raise DenaPaonaError(f"{name} must be a valid USD amount.", status=422)
    if isinstance(value, float) and not math.isfinite(value):
        raise DenaPaonaError(f"{name} must be a finite USD amount.", status=422)
    try:
        dec = value if isinstance(value, Decimal) else Decimal(str(value))
    except InvalidOperation as exc:
        raise DenaPaonaError(f"{name} must be a valid USD amount.", status=422) from exc
    if not dec.is_finite():
        raise DenaPaonaError(f"{name} must be a finite USD amount.", status=422)
    if dec < 0 or dec > MAX_AMOUNT:
        raise DenaPaonaError(f"{name} must be between $0 and ${MAX_AMOUNT:,}.", status=422)
    if dec != dec.quantize(_TWO_PLACES, rounding=ROUND_HALF_UP):
        raise DenaPaonaError(f"{name} can have at most 2 decimal places.", status=422)
    return int((dec * 100).to_integral_exact())


def _from_cents(cents: int) -> float:
    return round(cents / 100.0, 2)


def _clean_remarks(value: Any) -> str:
    if value is None:
        return ""
    if not isinstance(value, str):
        raise DenaPaonaError("Remarks must be text.", status=422)
    text = value.strip()
    if len(text) > MAX_REMARKS:
        raise DenaPaonaError(f"Remarks must be at most {MAX_REMARKS} characters.", status=422)
    return text


def _seed_row(month: str = START_MONTH, fixed_cost: float = 0.0) -> dict[str, Any]:
    return {
        "month": month,
        "fixed_cost": fixed_cost,
        "variable_cost": 0.0,
        "paid_by_dhrubo": 0.0,
        "remarks": "",
        "updated_at": None,
        "updated_by": None,
    }


class DenaPaonaError(ValueError):
    """Domain error with an HTTP status code."""

    def __init__(self, message: str, status: int = 422) -> None:
        super().__init__(message)
        self.status = status


class DenaPaonaBook:
    """Thread-safe, atomically persisted monthly Dena Paona ledger in USD."""

    FILENAME = "dena_paona.json"

    def __init__(self, output_dir: Path) -> None:
        self.output_dir = Path(output_dir)
        self.path = self.output_dir / self.FILENAME
        self._lock = threading.RLock()
        self._months: list[dict[str, Any]] = [_seed_row()]
        self._updated_at: str | None = None
        self.reload()

    def reload(self) -> None:
        with self._lock:
            self._months = [_seed_row()]
            self._updated_at = None
            if not self.path.exists():
                return
            try:
                raw = json.loads(self.path.read_text(encoding="utf-8"))
            except (OSError, ValueError) as exc:
                log.error("could not read %s (%s); using default starting month", self.path, exc)
                return
            if not isinstance(raw, dict):
                return
            items = raw.get("months")
            if not isinstance(items, list) or not items:
                return
            seen: dict[str, dict[str, Any]] = {}
            for item in items:
                if not isinstance(item, dict):
                    continue
                month = item.get("month")
                if not isinstance(month, str) or not MONTH_RE.fullmatch(month):
                    continue
                seen[month] = {
                    "month": month,
                    "fixed_cost": self._coerce_amount(item.get("fixed_cost", 0)),
                    "variable_cost": self._coerce_amount(item.get("variable_cost", 0)),
                    "paid_by_dhrubo": self._coerce_amount(item.get("paid_by_dhrubo", 0)),
                    "remarks": str(item.get("remarks") or "").strip()[:MAX_REMARKS],
                    "updated_at": item.get("updated_at") if isinstance(item.get("updated_at"), str) else None,
                    "updated_by": item.get("updated_by") if isinstance(item.get("updated_by"), str) else None,
                }
            if seen:
                self._months = [seen[k] for k in sorted(seen.keys())[:MAX_MONTHS]]
                ua = raw.get("updated_at")
                self._updated_at = ua if isinstance(ua, str) else None

    @staticmethod
    def _coerce_amount(value: Any) -> float:
        if isinstance(value, bool):
            return 0.0
        try:
            dec = Decimal(str(value))
        except (InvalidOperation, ValueError):
            return 0.0
        if not dec.is_finite():
            return 0.0
        cents = int((dec.quantize(_TWO_PLACES, rounding=ROUND_HALF_UP) * 100).to_integral_exact())
        return _from_cents(max(0, min(MAX_CENTS, cents)))

    @staticmethod
    def _stored_cents(value: float) -> int:
        return int((Decimal(str(value)).quantize(_TWO_PLACES, rounding=ROUND_HALF_UP) * 100).to_integral_exact())

    def _save_locked(self) -> None:
        self.output_dir.mkdir(parents=True, exist_ok=True)
        payload = json.dumps(
            {"version": 1, "currency": CURRENCY, "updated_at": self._updated_at, "months": self._months},
            indent=2,
            ensure_ascii=False,
        ) + "\n"
        fd, tmp_name = tempfile.mkstemp(prefix=".dena_paona.", suffix=".tmp", dir=str(self.output_dir))
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                fh.write(payload)
                fh.flush()
                os.fsync(fh.fileno())
            os.replace(tmp_name, self.path)
        except Exception:
            try:
                os.unlink(tmp_name)
            except OSError:
                pass
            raise

    def _view_locked(self, *, can_edit: bool) -> dict[str, Any]:
        rows: list[dict[str, Any]] = []
        carry_c = 0
        total_fixed_c = 0
        total_variable_c = 0
        total_paid_c = 0
        for idx, entry in enumerate(self._months):
            fc_c = self._stored_cents(entry["fixed_cost"])
            vc_c = self._stored_cents(entry["variable_cost"])
            paid_c = self._stored_cents(entry["paid_by_dhrubo"])
            unpaid_prev_c = carry_c
            total_to_pay_c = fc_c + vc_c + unpaid_prev_c
            closing_c = total_to_pay_c - paid_c
            carry_c = closing_c
            total_fixed_c += fc_c
            total_variable_c += vc_c
            total_paid_c += paid_c
            rows.append({
                "month": entry["month"],
                "label": month_label(entry["month"]),
                "fixed_cost": _from_cents(fc_c),
                "variable_cost": _from_cents(vc_c),
                "paid_by_dhrubo": _from_cents(paid_c),
                "unpaid_prev_month": _from_cents(unpaid_prev_c),
                "total_to_pay": _from_cents(total_to_pay_c),
                "closing_balance": _from_cents(closing_c),
                "remarks": entry["remarks"],
                "updated_at": entry["updated_at"],
                "updated_by": entry["updated_by"],
                "can_delete": bool(can_edit and len(self._months) > 1 and idx == len(self._months) - 1),
            })
        last = self._months[-1]
        nxt = next_month_key(last["month"])
        return {
            "currency": CURRENCY,
            "months": rows,
            "summary": {
                "total_fixed": _from_cents(total_fixed_c),
                "total_variable": _from_cents(total_variable_c),
                "total_billed": _from_cents(total_fixed_c + total_variable_c),
                "total_paid": _from_cents(total_paid_c),
                "current_due": _from_cents(carry_c),
                "month_count": len(rows),
                "next_month": nxt,
                "next_month_label": month_label(nxt),
                "default_next_fixed_cost": _from_cents(self._stored_cents(last["fixed_cost"])),
                "can_add": bool(can_edit and len(self._months) < MAX_MONTHS),
            },
            "can_edit": bool(can_edit),
            "updated_at": self._updated_at,
        }

    def view(self, *, can_edit: bool = False) -> dict[str, Any]:
        with self._lock:
            return self._view_locked(can_edit=can_edit)

    def update_month(
        self,
        month: str,
        *,
        fixed_cost: int | float,
        variable_cost: int | float,
        paid_by_dhrubo: int | float,
        remarks: str = "",
        by: str = "studio",
    ) -> dict[str, Any]:
        if not MONTH_RE.fullmatch(month):
            raise DenaPaonaError("Invalid month format (expected YYYY-MM).", status=422)
        fc = _from_cents(_to_cents(fixed_cost, "Fixed cost"))
        vc = _from_cents(_to_cents(variable_cost, "Variable cost"))
        paid = _from_cents(_to_cents(paid_by_dhrubo, "Paid by Dhrubo"))
        note = _clean_remarks(remarks)
        with self._lock:
            target = next((m for m in self._months if m["month"] == month), None)
            if target is None:
                raise DenaPaonaError(f"Month {month} does not exist.", status=404)
            now = _utcnow_iso()
            target["fixed_cost"] = fc
            target["variable_cost"] = vc
            target["paid_by_dhrubo"] = paid
            target["remarks"] = note
            target["updated_at"] = now
            target["updated_by"] = by
            self._updated_at = now
            self._save_locked()
            log.info(
                "dena_paona: %s updated %s (fc=$%.2f, vc=$%.2f, paid=$%.2f)",
                by, month, fc, vc, paid,
            )
            return self._view_locked(can_edit=True)

    def add_next_month(self, *, fixed_cost: int | float | None = None, by: str = "studio") -> tuple[str, dict[str, Any]]:
        with self._lock:
            if len(self._months) >= MAX_MONTHS:
                raise DenaPaonaError(f"Maximum of {MAX_MONTHS} months reached.", status=409)
            last = self._months[-1]
            nxt = next_month_key(last["month"])
            fc = (
                _from_cents(self._stored_cents(last["fixed_cost"]))
                if fixed_cost is None
                else _from_cents(_to_cents(fixed_cost, "Fixed cost"))
            )
            now = _utcnow_iso()
            row = _seed_row(nxt, fixed_cost=fc)
            row["updated_at"] = now
            row["updated_by"] = by
            self._months.append(row)
            self._updated_at = now
            self._save_locked()
            log.info("dena_paona: %s added month %s (default fc=$%.2f)", by, nxt, fc)
            return nxt, self._view_locked(can_edit=True)

    def delete_month(self, month: str, *, by: str = "studio") -> dict[str, Any]:
        if not MONTH_RE.fullmatch(month):
            raise DenaPaonaError("Invalid month format (expected YYYY-MM).", status=422)
        with self._lock:
            if len(self._months) <= 1:
                raise DenaPaonaError("Cannot remove the starting month (December 2026).", status=409)
            if self._months[-1]["month"] != month:
                raise DenaPaonaError(
                    "Only the latest month can be removed so the monthly carry-forward chain stays intact.",
                    status=409,
                )
            self._months.pop()
            self._updated_at = _utcnow_iso()
            self._save_locked()
            log.info("dena_paona: %s removed month %s", by, month)
            return self._view_locked(can_edit=True)
