"""Per-client exact-machine lock registry (Policy 2): persists registered computers in outputs/devices.json."""

from __future__ import annotations

import json
import logging
import os
import re
import tempfile
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

log = logging.getLogger("jersey.devices")

DEFAULT_MAX_DEVICES = 2
MIN_MAX_DEVICES = 1
MAX_MAX_DEVICES = 20
LABEL_MAX_LEN = 80
TOUCH_PERSIST_INTERVAL_S = 300.0
DEVICE_ID_RE = re.compile(r"^[0-9a-f]{16,64}$")


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def normalize_device_id(raw: str) -> str:
    """Validate and normalize a client hardware fingerprint (16-64 lowercase hex chars)."""
    value = str(raw or "").strip().lower()
    if not DEVICE_ID_RE.fullmatch(value):
        raise ValueError("Invalid computer identifier.")
    return value


def clean_device_label(raw: str) -> str:
    """Sanitize a human-readable computer name for dashboard display."""
    text = re.sub(r"[\x00-\x1f\x7f]+", " ", str(raw or ""))
    text = re.sub(r"\s+", " ", text).strip()
    if not text:
        return "Unknown computer"
    return text[:LABEL_MAX_LEN]


class DeviceBook:
    """Thread-safe, atomically persisted registry of locked computers per client slug."""

    FILENAME = "devices.json"

    def __init__(self, output_dir: Path, default_max: int = DEFAULT_MAX_DEVICES) -> None:
        self.output_dir = Path(output_dir)
        self.path = self.output_dir / self.FILENAME
        self.default_max = max(MIN_MAX_DEVICES, min(MAX_MAX_DEVICES, int(default_max)))
        self._lock = threading.RLock()
        self._default_max_devices: int = self.default_max
        self._updated_at: str | None = None
        self._clients: dict[str, dict[str, Any]] = {}
        self._last_touch_saved: dict[tuple[str, str], float] = {}
        self._load()

    def _load(self) -> None:
        with self._lock:
            self._clients = {}
            self._default_max_devices = self.default_max
            self._updated_at = None
            if not self.path.exists():
                return
            try:
                raw = json.loads(self.path.read_text(encoding="utf-8"))
            except (OSError, ValueError) as exc:
                log.error("could not read %s (%s); starting with empty device registry", self.path, exc)
                return
            if not isinstance(raw, dict):
                log.error("invalid format in %s; starting with empty device registry", self.path)
                return
            raw_default = raw.get("default_max_devices")
            if isinstance(raw_default, int) and not isinstance(raw_default, bool):
                self._default_max_devices = max(MIN_MAX_DEVICES, min(MAX_MAX_DEVICES, raw_default))
            if isinstance(raw.get("updated_at"), str) and raw["updated_at"]:
                self._updated_at = raw["updated_at"]
            clients = raw.get("clients")
            if not isinstance(clients, dict):
                return
            for slug, entry in clients.items():
                if not isinstance(slug, str) or not slug or not isinstance(entry, dict):
                    continue
                raw_max = entry.get("max_devices")
                custom_max: int | None
                if raw_max is None:
                    custom_max = None
                else:
                    try:
                        if isinstance(raw_max, bool):
                            raise ValueError("bool")
                        custom_max = max(MIN_MAX_DEVICES, min(MAX_MAX_DEVICES, int(raw_max)))
                    except (TypeError, ValueError):
                        custom_max = None
                devs: list[dict[str, str]] = []
                seen: set[str] = set()
                for item in entry.get("devices") or []:
                    if not isinstance(item, dict):
                        continue
                    try:
                        dev_id = normalize_device_id(item.get("id", ""))
                    except ValueError:
                        continue
                    if dev_id in seen:
                        continue
                    seen.add(dev_id)
                    reg_at = str(item.get("registered_at") or _now_iso())
                    last_seen = str(item.get("last_seen") or reg_at)
                    devs.append({
                        "id": dev_id,
                        "label": clean_device_label(item.get("label", "")),
                        "registered_at": reg_at,
                        "last_seen": last_seen,
                    })
                self._clients[slug] = {"max_devices": custom_max, "devices": devs}

    def _save_locked(self) -> None:
        self.output_dir.mkdir(parents=True, exist_ok=True)
        payload = json.dumps(
            {
                "version": 1,
                "default_max_devices": self._default_max_devices,
                "updated_at": self._updated_at,
                "clients": self._clients,
            },
            indent=2,
            ensure_ascii=False,
        )
        fd, tmp_name = tempfile.mkstemp(prefix=".devices.", suffix=".tmp", dir=str(self.output_dir))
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

    def _entry_locked(self, slug: str) -> dict[str, Any]:
        entry = self._clients.get(slug)
        if entry is None:
            entry = {"max_devices": None, "devices": []}
            self._clients[slug] = entry
        return entry

    def _effective_max_locked(self, entry: dict[str, Any] | None) -> int:
        if entry is not None and entry.get("max_devices") is not None:
            return int(entry["max_devices"])
        return self._default_max_devices

    def settings_view(self) -> dict[str, Any]:
        """Global Policy 2 default device-limit settings (Supreme dashboard Settings tab)."""
        with self._lock:
            return {
                "default_max_devices": self._default_max_devices,
                "min": MIN_MAX_DEVICES,
                "max": MAX_MAX_DEVICES,
                "updated_at": self._updated_at,
            }

    def set_default_limit(self, max_devices: int) -> dict[str, Any]:
        """Set the global default computer limit (1..20) for all clients without a custom override."""
        if not isinstance(max_devices, int) or isinstance(max_devices, bool):
            raise ValueError("default_max_devices must be an integer.")
        if max_devices < MIN_MAX_DEVICES or max_devices > MAX_MAX_DEVICES:
            raise ValueError(f"default_max_devices must be between {MIN_MAX_DEVICES} and {MAX_MAX_DEVICES}.")
        with self._lock:
            self._default_max_devices = max_devices
            self._updated_at = _now_iso()
            self._save_locked()
            return self.settings_view()

    def summary(self, slug: str) -> dict[str, int]:
        """Compact device slot summary for client overview tables."""
        with self._lock:
            entry = self._clients.get(slug)
            count = len(entry["devices"]) if entry is not None else 0
            return {"count": count, "max_devices": self._effective_max_locked(entry)}

    def view(self, slug: str) -> dict[str, Any]:
        """Full device list and seat limit for a client's detail view."""
        with self._lock:
            entry = self._clients.get(slug)
            devices = [dict(d) for d in entry["devices"]] if entry is not None else []
            custom = entry is not None and entry.get("max_devices") is not None
            return {
                "count": len(devices),
                "max_devices": self._effective_max_locked(entry),
                "default_max_devices": self._default_max_devices,
                "custom_limit": custom,
                "devices": devices,
            }

    def is_registered(self, slug: str, device_id: str) -> bool:
        """Return True if `device_id` is currently registered for `slug`."""
        try:
            clean_id = normalize_device_id(device_id)
        except ValueError:
            return False
        with self._lock:
            entry = self._clients.get(slug)
            if entry is None:
                return False
            return any(d["id"] == clean_id for d in entry["devices"])

    def touch(self, slug: str, device_id: str) -> None:
        """Update `last_seen` for an active registered device, persisting at most every 5 minutes."""
        try:
            clean_id = normalize_device_id(device_id)
        except ValueError:
            return
        now_mono = time.monotonic()
        with self._lock:
            entry = self._clients.get(slug)
            if entry is None:
                return
            for dev in entry["devices"]:
                if dev["id"] == clean_id:
                    dev["last_seen"] = _now_iso()
                    key = (slug, clean_id)
                    last_saved = self._last_touch_saved.get(key, 0.0)
                    if now_mono - last_saved >= TOUCH_PERSIST_INTERVAL_S:
                        self._save_locked()
                        self._last_touch_saved[key] = now_mono
                    return

    def authorize(self, slug: str, device_id: str, label: str = "", *, confirm: bool = False) -> dict[str, Any]:
        """Check or register a computer for `slug` under Policy 2.

        Returns a dict with `status` in {"ok", "confirm_device", "limit_reached"}.
        """
        clean_id = normalize_device_id(device_id)
        clean_lbl = clean_device_label(label)
        now = _now_iso()
        now_mono = time.monotonic()
        with self._lock:
            entry = self._entry_locked(slug)
            devices: list[dict[str, str]] = entry["devices"]
            max_d = self._effective_max_locked(entry)
            for idx, dev in enumerate(devices):
                if dev["id"] == clean_id:
                    dev["last_seen"] = now
                    if clean_lbl != "Unknown computer":
                        dev["label"] = clean_lbl
                    self._save_locked()
                    self._last_touch_saved[(slug, clean_id)] = now_mono
                    return {
                        "status": "ok",
                        "registered": True,
                        "newly_registered": False,
                        "slot": idx + 1,
                        "max_devices": max_d,
                        "label": dev["label"],
                    }
            public_devices = [{"label": d["label"], "registered_at": d["registered_at"]} for d in devices]
            if len(devices) >= max_d:
                return {
                    "status": "limit_reached",
                    "max_devices": max_d,
                    "count": len(devices),
                    "devices": public_devices,
                }
            slot = len(devices) + 1
            if not confirm:
                return {
                    "status": "confirm_device",
                    "slot": slot,
                    "max_devices": max_d,
                    "count": len(devices),
                    "label": clean_lbl,
                    "devices": public_devices,
                }
            devices.append({
                "id": clean_id,
                "label": clean_lbl,
                "registered_at": now,
                "last_seen": now,
            })
            self._save_locked()
            self._last_touch_saved[(slug, clean_id)] = now_mono
            log.info("registered device %s (%s) for client %s [slot %d/%d]",
                     clean_id[:8], clean_lbl, slug, slot, max_d)
            return {
                "status": "ok",
                "registered": True,
                "newly_registered": True,
                "slot": slot,
                "max_devices": max_d,
                "label": clean_lbl,
            }

    def remove(self, slug: str, device_id: str) -> tuple[bool, dict[str, Any]]:
        """Remove one registered device from `slug`. Returns (removed, updated_view)."""
        clean_id = normalize_device_id(device_id)
        with self._lock:
            entry = self._clients.get(slug)
            if entry is None:
                return False, self.view(slug)
            before = len(entry["devices"])
            entry["devices"] = [d for d in entry["devices"] if d["id"] != clean_id]
            removed = len(entry["devices"]) < before
            if removed:
                self._last_touch_saved.pop((slug, clean_id), None)
                self._save_locked()
            return removed, self.view(slug)

    def reset(self, slug: str) -> tuple[int, dict[str, Any]]:
        """Clear all registered devices for `slug`, preserving `max_devices`. Returns (removed_count, updated_view)."""
        with self._lock:
            entry = self._clients.get(slug)
            if entry is None:
                return 0, self.view(slug)
            count = len(entry["devices"])
            if count > 0:
                entry["devices"] = []
                for key in [k for k in self._last_touch_saved if k[0] == slug]:
                    self._last_touch_saved.pop(key, None)
                self._save_locked()
            return count, self.view(slug)

    def set_limit(self, slug: str, max_devices: int | None) -> dict[str, Any]:
        """Set a per-client computer limit (1..20), or None to inherit the global default."""
        if max_devices is not None:
            if not isinstance(max_devices, int) or isinstance(max_devices, bool):
                raise ValueError("max_devices must be an integer.")
            if max_devices < MIN_MAX_DEVICES or max_devices > MAX_MAX_DEVICES:
                raise ValueError(f"max_devices must be between {MIN_MAX_DEVICES} and {MAX_MAX_DEVICES}.")
        with self._lock:
            entry = self._entry_locked(slug)
            entry["max_devices"] = max_devices
            self._save_locked()
            return self.view(slug)
