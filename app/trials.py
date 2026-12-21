"""Prospective client trial registry: tracks NNT trial windows in outputs/client_trials.json.

A prospective client starts with allocated PatternSeer tokens, a fixed number of NNT trial days
(countdown starts on their first successful Illustrator plug-in sign-in), and 1 locked computer.
When the NNT trial expires, only NNT is blocked; remaining PatternSeer tokens and History stay
usable. Both Head Admin and Partner can extend a trial or convert a prospect into a Paid Client.
"""

from __future__ import annotations

import json
import logging
import math
import os
import tempfile
import threading
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

log = logging.getLogger("jersey.trials")

MIN_TRIAL_DAYS = 0
MAX_TRIAL_DAYS = 365
MAX_TOTAL_TRIAL_DAYS = MAX_TRIAL_DAYS * 10
DEFAULT_TRIAL_DAYS = 5
PROSPECTIVE_MAX_DEVICES = 1
MAX_START_TOKENS = 100_000


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


def _iso(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).isoformat(timespec="seconds")


def _parse_iso(raw: str | None) -> datetime | None:
    if not raw or not isinstance(raw, str):
        return None
    try:
        dt = datetime.fromisoformat(raw.replace("Z", "+00:00"))
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc)


class TrialError(ValueError):
    """Invalid trial operation (e.g. extending or converting a non-prospective client)."""


class TrialBook:
    """Thread-safe, atomically persisted store of prospective client trials."""

    FILENAME = "client_trials.json"

    def __init__(self, output_dir: Path) -> None:
        self.output_dir = Path(output_dir)
        self.path = self.output_dir / self.FILENAME
        self._lock = threading.RLock()
        self._clients: dict[str, dict[str, Any]] = {}
        self.reload()

    def reload(self) -> None:
        with self._lock:
            self._clients = {}
            if not self.path.exists():
                return
            try:
                raw = json.loads(self.path.read_text(encoding="utf-8"))
            except (OSError, ValueError) as exc:
                log.error("could not read %s (%s); starting with empty trial registry", self.path, exc)
                return
            if not isinstance(raw, dict):
                return
            clients = raw.get("clients")
            if not isinstance(clients, dict):
                return
            for slug, entry in clients.items():
                if not isinstance(slug, str) or not slug or not isinstance(entry, dict):
                    continue
                status = entry.get("status")
                if status not in ("prospective", "converted"):
                    continue
                raw_days = entry.get("nnt_days", 0)
                try:
                    nnt_days = max(MIN_TRIAL_DAYS, min(MAX_TOTAL_TRIAL_DAYS, int(raw_days)))
                except (TypeError, ValueError):
                    nnt_days = 0
                self._clients[slug] = {
                    "status": status,
                    "nnt_days": nnt_days,
                    "started_at": entry.get("started_at") if isinstance(entry.get("started_at"), str) else None,
                    "expires_at": entry.get("expires_at") if isinstance(entry.get("expires_at"), str) else None,
                    "created_at": entry.get("created_at") if isinstance(entry.get("created_at"), str) else None,
                    "created_by": entry.get("created_by") if isinstance(entry.get("created_by"), str) else None,
                    "converted_at": entry.get("converted_at") if isinstance(entry.get("converted_at"), str) else None,
                    "converted_by": entry.get("converted_by") if isinstance(entry.get("converted_by"), str) else None,
                    "updated_at": entry.get("updated_at") if isinstance(entry.get("updated_at"), str) else None,
                }

    def _save_locked(self) -> None:
        self.output_dir.mkdir(parents=True, exist_ok=True)
        payload = json.dumps({"version": 1, "clients": self._clients}, indent=2, ensure_ascii=False) + "\n"
        fd, tmp_name = tempfile.mkstemp(prefix=".trials.", suffix=".tmp", dir=str(self.output_dir))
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

    def is_prospective(self, slug: str) -> bool:
        with self._lock:
            entry = self._clients.get(slug)
            return entry is not None and entry["status"] == "prospective"

    def _view_locked(self, slug: str, now: datetime) -> dict[str, Any]:
        entry = self._clients.get(slug)
        if entry is None:
            return {
                "prospective": False,
                "status": "regular",
                "state": "unlimited",
                "allowed": True,
                "nnt_days": 0,
                "started_at": None,
                "expires_at": None,
                "days_left": None,
                "hours_left": None,
                "created_at": None,
                "created_by": None,
                "converted_at": None,
                "converted_by": None,
            }
        if entry["status"] == "converted":
            return {
                "prospective": False,
                "status": "converted",
                "state": "unlimited",
                "allowed": True,
                "nnt_days": entry["nnt_days"],
                "started_at": entry["started_at"],
                "expires_at": None,
                "days_left": None,
                "hours_left": None,
                "created_at": entry["created_at"],
                "created_by": entry["created_by"],
                "converted_at": entry["converted_at"],
                "converted_by": entry["converted_by"],
            }
        nnt_days = int(entry["nnt_days"])
        started_at = entry["started_at"]
        expires_at = entry["expires_at"]
        if expires_at is None:
            if nnt_days <= 0:
                state = "expired"
                allowed = False
                days_left: int | None = 0
                hours_left: int | None = 0
            else:
                state = "pending"
                allowed = True
                days_left = nnt_days
                hours_left = nnt_days * 24
        else:
            exp_dt = _parse_iso(expires_at)
            if exp_dt is None or now >= exp_dt:
                state = "expired"
                allowed = False
                days_left = 0
                hours_left = 0
            else:
                remaining_s = max(0.0, (exp_dt - now).total_seconds())
                state = "active"
                allowed = True
                days_left = max(1, math.ceil(remaining_s / 86400.0))
                hours_left = max(1, math.ceil(remaining_s / 3600.0))
        return {
            "prospective": True,
            "status": "prospective",
            "state": state,
            "allowed": allowed,
            "nnt_days": nnt_days,
            "started_at": started_at,
            "expires_at": expires_at,
            "days_left": days_left,
            "hours_left": hours_left,
            "created_at": entry["created_at"],
            "created_by": entry["created_by"],
            "converted_at": None,
            "converted_by": None,
        }

    def view(self, slug: str, now: datetime | None = None) -> dict[str, Any]:
        with self._lock:
            return self._view_locked(slug, now or _utcnow())

    def nnt_allowed(self, slug: str, now: datetime | None = None) -> bool:
        with self._lock:
            return bool(self._view_locked(slug, now or _utcnow())["allowed"])

    def create(self, slug: str, nnt_days: int, by: str, now: datetime | None = None) -> dict[str, Any]:
        """Register `slug` as a prospective client; countdown starts on first Illustrator plug-in sign-in."""
        if not isinstance(nnt_days, int) or isinstance(nnt_days, bool) or not (MIN_TRIAL_DAYS <= nnt_days <= MAX_TRIAL_DAYS):
            raise TrialError(f"Trial days must be a whole number between {MIN_TRIAL_DAYS} and {MAX_TRIAL_DAYS}.")
        cur = now or _utcnow()
        ts = _iso(cur)
        with self._lock:
            self._clients[slug] = {
                "status": "prospective",
                "nnt_days": nnt_days,
                "started_at": None,
                "expires_at": None,
                "created_at": ts,
                "created_by": by,
                "converted_at": None,
                "converted_by": None,
                "updated_at": ts,
            }
            self._save_locked()
            log.info("trials: %s created prospective client %s (%d NNT trial day(s))", by, slug, nnt_days)
            return self._view_locked(slug, cur)

    def start_if_pending(self, slug: str, now: datetime | None = None) -> dict[str, Any] | None:
        """Start the NNT trial countdown on the client's first successful Illustrator plug-in sign-in."""
        cur = now or _utcnow()
        with self._lock:
            entry = self._clients.get(slug)
            if entry is None or entry["status"] != "prospective":
                return None
            if entry["started_at"] is not None:
                return self._view_locked(slug, cur)
            ts = _iso(cur)
            entry["started_at"] = ts
            entry["expires_at"] = _iso(cur + timedelta(days=int(entry["nnt_days"])))
            entry["updated_at"] = ts
            self._save_locked()
            log.info("trials: started %d-day NNT trial for %s (expires %s)", entry["nnt_days"], slug, entry["expires_at"])
            return self._view_locked(slug, cur)

    def extend(self, slug: str, days: int, by: str, now: datetime | None = None) -> dict[str, Any]:
        """Add `days` (1..365) to a prospective client's NNT trial. Expired trials restart from now."""
        if not isinstance(days, int) or isinstance(days, bool) or not (1 <= days <= MAX_TRIAL_DAYS):
            raise TrialError(f"Extension days must be a whole number between 1 and {MAX_TRIAL_DAYS}.")
        cur = now or _utcnow()
        with self._lock:
            entry = self._clients.get(slug)
            if entry is None or entry["status"] != "prospective":
                raise TrialError("This client is not a prospective client.")
            entry["nnt_days"] = min(MAX_TOTAL_TRIAL_DAYS, int(entry["nnt_days"]) + days)
            if entry["started_at"] is not None:
                exp_dt = _parse_iso(entry["expires_at"])
                base = exp_dt if (exp_dt is not None and exp_dt > cur) else cur
                entry["expires_at"] = _iso(base + timedelta(days=days))
            entry["updated_at"] = _iso(cur)
            self._save_locked()
            log.info("trials: %s extended %s by +%d day(s) (expires %s)", by, slug, days, entry["expires_at"])
            return self._view_locked(slug, cur)

    def convert(self, slug: str, by: str, now: datetime | None = None) -> dict[str, Any]:
        """Convert a prospective client into a regular Paid Client with unlimited NNT access."""
        cur = now or _utcnow()
        ts = _iso(cur)
        with self._lock:
            entry = self._clients.get(slug)
            if entry is None or entry["status"] != "prospective":
                raise TrialError("This client is not a prospective client.")
            entry["status"] = "converted"
            entry["expires_at"] = None
            entry["converted_at"] = ts
            entry["converted_by"] = by
            entry["updated_at"] = ts
            self._save_locked()
            log.info("trials: %s converted prospective client %s to paid client", by, slug)
            return self._view_locked(slug, cur)
