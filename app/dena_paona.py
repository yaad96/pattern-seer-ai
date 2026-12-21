"""Monthly Dena Paona (partner payables/receivables) ledger persisted in outputs/dena_paona.json.

Tracks monthly Fixed Cost, Variable Cost, Paid by Dhrubo, and Remarks starting from December 2026.
`unpaid_prev_month` and `total_to_pay` are derived dynamically across the chronological month chain:
  - Month 0 (December 2026): unpaid_prev_month = 0
  - Month i: total_to_pay = fixed_cost + variable_cost + unpaid_prev_month
  - Month i + 1: unpaid_prev_month = total_to_pay(i) - paid_by_dhrubo(i)
    (negative values represent an overpayment credit reducing the next month's total to pay).
"""

from __future__ import annotations

import json
import logging
import os
import re
import tempfile
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

log = logging.getLogger("jersey.dena_paona")

START_MONTH = "2026-12"
MONTH_RE = re.compile(r"^(\d{4})-(0[1-9]|1[0-2])$")
MONTH_NAMES = (
    "",
    "January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December",
)
MAX_AMOUNT = 100_000_000
MAX_REMARKS = 300
MAX_MONTHS = 240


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


def _clean_amount(value: Any, name: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        raise DenaPaonaError(f"{name} must be a whole number in taka.", status=422)
    if value < 0 or value > MAX_AMOUNT:
        raise DenaPaonaError(f"{name} must be between 0 and {MAX_AMOUNT:,}.", status=422)
    return value


def _clean_remarks(value: Any) -> str:
    if value is None:
        return ""
    if not isinstance(value, str):
        raise DenaPaonaError("Remarks must be text.", status=422)
    text = value.strip()
    if len(text) > MAX_REMARKS:
        raise DenaPaonaError(f"Remarks must be at most {MAX_REMARKS} characters.", status=422)
    return text


def _seed_row(month: str = START_MONTH, fixed_cost: int = 0) -> dict[str, Any]:
    return {
        "month": month,
        "fixed_cost": fixed_cost,
        "variable_cost": 0,
        "paid_by_dhrubo": 0,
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
    """Thread-safe, atomically persisted monthly Dena Paona ledger."""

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
    def _coerce_amount(value: Any) -> int:
        if isinstance(value, bool):
            return 0
        try:
            n = int(value)
        except (TypeError, ValueError):
            return 0
        return max(0, min(MAX_AMOUNT, n))

    def _save_locked(self) -> None:
        self.output_dir.mkdir(parents=True, exist_ok=True)
        payload = json.dumps(
            {"version": 1, "updated_at": self._updated_at, "months": self._months},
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
        carry = 0
        total_fixed = 0
        total_variable = 0
        total_paid = 0
        for idx, entry in enumerate(self._months):
            fc = entry["fixed_cost"]
            vc = entry["variable_cost"]
            paid = entry["paid_by_dhrubo"]
            unpaid_prev = carry
            total_to_pay = fc + vc + unpaid_prev
            closing = total_to_pay - paid
            carry = closing
            total_fixed += fc
            total_variable += vc
            total_paid += paid
            rows.append({
                "month": entry["month"],
                "label": month_label(entry["month"]),
                "fixed_cost": fc,
                "variable_cost": vc,
                "paid_by_dhrubo": paid,
                "unpaid_prev_month": unpaid_prev,
                "total_to_pay": total_to_pay,
                "closing_balance": closing,
                "remarks": entry["remarks"],
                "updated_at": entry["updated_at"],
                "updated_by": entry["updated_by"],
                "can_delete": bool(can_edit and len(self._months) > 1 and idx == len(self._months) - 1),
            })
        last = self._months[-1]
        nxt = next_month_key(last["month"])
        return {
            "months": rows,
            "summary": {
                "total_fixed": total_fixed,
                "total_variable": total_variable,
                "total_billed": total_fixed + total_variable,
                "total_paid": total_paid,
                "current_due": carry,
                "month_count": len(rows),
                "next_month": nxt,
                "next_month_label": month_label(nxt),
                "default_next_fixed_cost": last["fixed_cost"],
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
        fixed_cost: int,
        variable_cost: int,
        paid_by_dhrubo: int,
        remarks: str = "",
        by: str = "studio",
    ) -> dict[str, Any]:
        if not MONTH_RE.fullmatch(month):
            raise DenaPaonaError("Invalid month format (expected YYYY-MM).", status=422)
        fc = _clean_amount(fixed_cost, "Fixed cost")
        vc = _clean_amount(variable_cost, "Variable cost")
        paid = _clean_amount(paid_by_dhrubo, "Paid by Dhrubo")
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
                "dena_paona: %s updated %s (fc=%d, vc=%d, paid=%d)",
                by, month, fc, vc, paid,
            )
            return self._view_locked(can_edit=True)

    def add_next_month(self, *, fixed_cost: int | None = None, by: str = "studio") -> tuple[str, dict[str, Any]]:
        with self._lock:
            if len(self._months) >= MAX_MONTHS:
                raise DenaPaonaError(f"Maximum of {MAX_MONTHS} months reached.", status=409)
            last = self._months[-1]
            nxt = next_month_key(last["month"])
            fc = last["fixed_cost"] if fixed_cost is None else _clean_amount(fixed_cost, "Fixed cost")
            now = _utcnow_iso()
            row = _seed_row(nxt, fixed_cost=fc)
            row["updated_at"] = now
            row["updated_by"] = by
            self._months.append(row)
            self._updated_at = now
            self._save_locked()
            log.info("dena_paona: %s added month %s (default fc=%d)", by, nxt, fc)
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
