"""Application settings.

API keys are read ONLY from two plain-text files in the project folder:

    .openai_api_key      (image generation; optional AI designer)
    .anthropic_api_key   (optional AI designer: Claude)

Paste the bare key into a file to enable that provider; leave it empty to
disable it. Environment variables and .env entries are never used for keys.
Restart the server after changing a key file.

Non-secret settings may be overridden with JERSEY_-prefixed environment
variables or .env entries, e.g. JERSEY_OPENAI_IMAGE_MODEL=... (the prefix keeps
unrelated variables such as CLAUDE_EFFORT from leaking in).
"""

from __future__ import annotations

import re
from functools import lru_cache
from pathlib import Path
from typing import Any, Literal

from pydantic import Field, PrivateAttr
from pydantic_settings import BaseSettings, SettingsConfigDict

BASE_DIR = Path(__file__).resolve().parent.parent

# provider -> key file name (inside the key directory, normally the project folder)
KEY_FILES: dict[str, str] = {
    "openai": ".openai_api_key",
    "anthropic": ".anthropic_api_key",
}

# The Google Sheet log (app/sheets.py): the Apps Script web app's link and the shared secret, in a key file like the
# API keys (lines url=… and secret=…), never from the environment.
SHEET_KEY_FILE = ".google_sheet"

_ENV_ASSIGNMENT = re.compile(r"^(?:export\s+)?[A-Z][A-Z0-9_]*\s*=\s*(.*)$")


def read_key_file(path: Path) -> str:
    """The key stored in `path`, or "" if the file is missing/empty.

    Tolerates a trailing newline, surrounding quotes, '#' comment lines and an
    accidental 'NAME=value' / 'export NAME=value' paste.
    """
    try:
        text = path.read_text(encoding="utf-8-sig")
    except (OSError, UnicodeDecodeError):
        return ""
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        match = _ENV_ASSIGNMENT.match(line)
        if match:
            line = match.group(1).strip()
        return line.strip("'\"").strip()
    return ""


def read_sheet_file(path: Path) -> tuple[str, str]:
    """The sheet's web-app link and shared secret from its key file; ("", "") when missing or incomplete."""
    url = secret = ""
    try:
        text = path.read_text(encoding="utf-8-sig")
    except (OSError, UnicodeDecodeError):
        return url, secret
    for raw in text.splitlines():
        line = raw.strip()
        if line.startswith("#") or "=" not in line:
            continue
        name, _, value = line.partition("=")
        value = value.strip().strip("'\"").strip()
        if name.strip().lower() == "url":
            url = value
        elif name.strip().lower() == "secret":
            secret = value
    local = url.startswith(("http://127.0.0.1:", "http://localhost:"))  # a test server on this computer only
    return (url, secret) if (url.startswith("https://") or local) and secret else ("", "")


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_prefix="JERSEY_", env_file=BASE_DIR / ".env", env_file_encoding="utf-8", extra="ignore"
    )

    # --- Image generation ---
    default_image_provider: Literal["auto", "openai", "mock"] = "auto"
    openai_image_model: str = "gpt-image-2.5-sunburst"
    # The offline mock provider is always offered when no real provider is configured;
    # set this to also offer it alongside OpenAI (useful for demos/tests).
    enable_mock_provider: bool = False

    # --- 'AI designer' brief writer (text LLM that expands the client's words) ---
    brief_writer: Literal["auto", "claude", "openai", "off"] = "auto"
    claude_model: str = "claude-opus-5-5"
    claude_effort: Literal["low", "medium", "high", "xhigh", "max"] = "medium"
    openai_text_model: str = "gpt-6.1-sol"

    # --- Server / safety limits ---
    output_dir: Path = BASE_DIR / "outputs"
    app_username: str = "studio"
    app_password: str = ""  # set to require HTTP Basic auth for the whole app
    # a second login that opens only the client demo page /customerep (and only the jobs made with it); off when empty
    demo_username: str = "demo"
    demo_password: str = ""
    trust_proxy_headers: bool = False  # use X-Forwarded-For for rate limiting behind a proxy
    cookie_secure: bool = False  # mark the login cookie Secure (HTTPS only); true on the online server
    cpu_jobs: int = 2  # heavy image tasks at once (print-size PNGs, tracing); 1 on a 1 GB server
    # make each finished panel job's print PNGs and detailed EPS in the background, so the downloads and ZIPs are
    # ready (or nearly) when asked for; on for the online server, where tracing is slow
    prepare_downloads: bool = False
    # the clean-up of such ready-made downloads (JobManager.clean_downloads; the owner, 2026-11-24): every 10 minutes,
    # the print-size panel PNGs and the EPS/SVG/PDF exports made more than cleanup_days ago are deleted (0 = never),
    # and while less than cleanup_min_free_gb GB is free on the outputs disk, the oldest of them whatever their age
    # (0 = off). Each is made again from the job's AI image on its next download. The online server: 7 and 2
    cleanup_days: int = 0
    cleanup_min_free_gb: float = 0.0
    # /panels, the studio's production-panel page (studio login), which the studio page links to; on here and on the
    # online server (the owner, 2026-11-07). JERSEY_PANELS_PAGE=false turns it and the link off
    panels_page: bool = True
    # the Naam-Nambar Tool (app/naamnumbertool/): a team's player list turned into a print-ready roll layout, as a tab of the
    # client pages and the demo page. Off unless JERSEY_NAAM_NAMBAR=true: it is new, and a deploy of other work must
    # never switch it on by itself
    naam_nambar: bool = False
    # ...and then it is on the demo page only (the demo login, and the head admin there). JERSEY_NAAM_NAMBAR_CLIENTS=true
    # puts it on every client's page as well (the owner, 2026-12-02: "for now only be in demo, in no other client,
    # even in local")
    naam_nambar_clients: bool = False
    # ...and the model that the tool's own code (app/naamnumbertool/) may use, when its maker's key is there: an
    # OpenAI model, or a Claude one (its name says which). JERSEY_NAAM_LIST_MODEL= (empty): none
    naam_list_model: str = "gpt-6-luna"
    # the Dashboard counts nothing from before this date or time (ISO, e.g. 2026-11-08 = midnight on this machine's
    # clock); empty = everything. The owner's Mac's .env sets 2026-11-08; the online server shows everything
    dashboard_since: str = ""
    # the client pages /client_<name> (app/clients.py): their logos and clients.json, git-ignored (client material);
    # also tokens.json, the token prices (app/tokens.py)
    client_assets_dir: Path = BASE_DIR / "client_assets"
    # the tokens a customer made with the dashboards' builder starts with (app/customers.py); 0 = none
    welcome_tokens: int = Field(100, ge=0, le=100000)
    # a login that opens only the client dashboard /client-dashboard (tokens per client, no costs); off when empty
    partner_username: str = "partner"
    partner_password: str = ""
    # the Mac's Dashboard on the online server (app/sync.py). The Mac sets sync_url (the server's address) and
    # sync_token; the server sets the same sync_token to accept it. machine_name labels this machine's jobs.
    sync_url: str = ""
    sync_token: str = ""
    sync_minutes: int = 10
    machine_name: str = "server"
    max_upload_mb: int = 20
    max_attachments: int = 3
    max_message_chars: int = 4000
    max_concurrent_generations: int = 4
    rate_limit_per_hour: int = 120  # generation requests per client IP per hour (0 = unlimited)
    provider_timeout_s: float = 300.0
    print_dpi: int = 300  # DPI written into PNGs and used for EPS physical size
    model_input_long_edge: int = 2048  # input images are downscaled to this before upload

    # Keys live in private attributes, so no settings source (env, .env, init) can set them.
    _api_keys: dict[str, str] = PrivateAttr(default_factory=dict)
    _sheet: tuple[str, str] = PrivateAttr(default=("", ""))
    _key_dir: Path = PrivateAttr(default=BASE_DIR)

    def __init__(self, *, key_file_dir: Path | None = None, **values: Any) -> None:
        super().__init__(**values)
        self._key_dir = Path(key_file_dir) if key_file_dir is not None else BASE_DIR
        self._api_keys = {
            provider: read_key_file(self._key_dir / filename) for provider, filename in KEY_FILES.items()
        }
        self._sheet = read_sheet_file(self._key_dir / SHEET_KEY_FILE)

    @property
    def openai_api_key(self) -> str:
        return self._api_keys.get("openai", "")

    @property
    def anthropic_api_key(self) -> str:
        return self._api_keys.get("anthropic", "")

    @property
    def sheet_url(self) -> str:
        return self._sheet[0]

    @property
    def sheet_secret(self) -> str:
        return self._sheet[1]

    @property
    def key_status(self) -> dict[str, str]:
        """For logs/UI: which key files hold a key. Never contains the keys themselves."""
        return {
            provider: (f"loaded from {filename}" if self._api_keys.get(provider) else f"{filename} is empty")
            for provider, filename in KEY_FILES.items()
        }


@lru_cache
def get_settings() -> Settings:
    return Settings()
