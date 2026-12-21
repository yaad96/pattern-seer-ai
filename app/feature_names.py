"""Persistent live-editable display names for the two core studio features.

Stored in ``<output_dir>/feature_names.json`` so edits from the Supreme Dashboard
Settings tab persist across restarts and deploys and sync live to the Illustrator
plug-in, customer/partner pricing pages, web portal, and standalone HTML manuals.
"""

from __future__ import annotations

import json
import logging
import os
import re
import threading
from pathlib import Path
from typing import Any

from app.storage import utcnow_iso

log = logging.getLogger("jersey.feature_names")

FEATURE_NAMES_FILE = "feature_names.json"
MAX_NAME_LEN = 60

DEFAULT_FEATURE_NAMES: dict[str, str] = {
    "tool1_en": "Image → HD Panel",
    "tool1_bn": "ছবি → HD প্যানেল",
    "tool2_en": "Panel → Full Team Print",
    "tool2_bn": "প্যানেল → ফুল টিম প্রিন্ট",
}

_KEYS: tuple[str, ...] = ("tool1_en", "tool1_bn", "tool2_en", "tool2_bn")
_CTRL_RE = re.compile(r"[\x00-\x1f\x7f]")


def _clean_name(value: Any, key: str) -> str:
    if not isinstance(value, str):
        raise ValueError(f"{key} must be text.")
    cleaned = _CTRL_RE.sub("", value).strip()
    cleaned = re.sub(r"\s+", " ", cleaned)
    if not cleaned:
        raise ValueError(f"{key} cannot be empty.")
    if len(cleaned) > MAX_NAME_LEN:
        raise ValueError(f"{key} must be at most {MAX_NAME_LEN} characters.")
    return cleaned


class FeatureNamesStore:
    """Thread-safe JSON store for editable tool names in ``outputs/feature_names.json``."""

    def __init__(self, output_dir: Path) -> None:
        self._path = output_dir / FEATURE_NAMES_FILE
        self._lock = threading.Lock()
        self._data: dict[str, str] = dict(DEFAULT_FEATURE_NAMES)
        self._updated_at: str = ""
        self.reload()

    def reload(self) -> None:
        with self._lock:
            self._data = dict(DEFAULT_FEATURE_NAMES)
            self._updated_at = ""
            if not self._path.is_file():
                return
            try:
                raw = json.loads(self._path.read_text(encoding="utf-8"))
            except (OSError, ValueError) as exc:
                log.warning("feature_names: could not read %s: %s", self._path, exc)
                return
            if not isinstance(raw, dict):
                return
            for k in _KEYS:
                val = raw.get(k)
                if isinstance(val, str):
                    cleaned = re.sub(r"\s+", " ", _CTRL_RE.sub("", val).strip())[:MAX_NAME_LEN]
                    if cleaned:
                        self._data[k] = cleaned
            if isinstance(raw.get("updated_at"), str):
                self._updated_at = raw["updated_at"]

    def public(self) -> dict[str, str]:
        """The four display strings alone (embedded in /api/config)."""
        with self._lock:
            return dict(self._data)

    def get(self) -> dict[str, Any]:
        """Full payload returned by /api/feature-names and admin endpoints."""
        with self._lock:
            return {
                **self._data,
                "defaults": dict(DEFAULT_FEATURE_NAMES),
                "updated_at": self._updated_at,
            }

    def save(self, payload: Any) -> dict[str, Any]:
        if not isinstance(payload, dict):
            raise ValueError("Payload must be a JSON object.")
        with self._lock:
            next_data: dict[str, str] = {}
            for k in _KEYS:
                raw = payload[k] if k in payload else self._data[k]
                next_data[k] = _clean_name(raw, k)
            ts = utcnow_iso()
            self._data = next_data
            self._updated_at = ts
            self._write_locked()
            return {
                **self._data,
                "defaults": dict(DEFAULT_FEATURE_NAMES),
                "updated_at": self._updated_at,
            }

    def reset(self) -> dict[str, Any]:
        ts = utcnow_iso()
        with self._lock:
            self._data = dict(DEFAULT_FEATURE_NAMES)
            self._updated_at = ts
            self._write_locked()
            return {
                **self._data,
                "defaults": dict(DEFAULT_FEATURE_NAMES),
                "updated_at": self._updated_at,
            }

    def _write_locked(self) -> None:
        self._path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self._path.with_suffix(".json.tmp")
        body = json.dumps({**self._data, "updated_at": self._updated_at}, ensure_ascii=False, indent=2) + "\n"
        tmp.write_text(body, encoding="utf-8")
        os.replace(tmp, self._path)
