"""Access control (login page + signed session cookie), per-client rate limiting and security headers."""

from __future__ import annotations

import hashlib
import hmac
import json
import re
import secrets
import time
from collections import deque
from dataclasses import dataclass, field
from http.cookies import CookieError, SimpleCookie
from urllib.parse import quote

from starlette.types import ASGIApp, Receive, Scope, Send

from app.config import Settings
from app.devices import DEVICE_ID_RE, DeviceBook
from app.site_switch import CLOSED_DETAIL, CLOSED_STATUS, SiteSwitch
from app.sync import PATH as SYNC_PATH
from app.sync import token_ok
from app.trials import TrialBook

SESSION_COOKIE = "jhs_session"
DEVICE_HEADER = b"x-ps-device"
SESSION_DAYS = 30
PUBLIC_PATHS = frozenset({"/api/health", "/login", "/logout", "/api/plugin/login", "/api/feature-names"})
API_PREFIXES = ("/api/", "/files/")
# While the site is closed (the dashboard's switch), these still answer everyone: the login page, so the studio login
# can always get in (a demo sign-in is refused there), signing out, and the health check. (The Mac's report, a POST to
# /api/sync/report with the sync token, needs no session and is taken while closed too: see _sync_report.)
OPEN_WHEN_CLOSED = frozenset({"/api/health", "/login", "/logout", "/api/plugin/login"})

SECURITY_HEADERS = [
    (b"x-content-type-options", b"nosniff"),
    (b"x-frame-options", b"DENY"),
    (b"referrer-policy", b"no-referrer"),
]


CLIENT_ROLE = "client:"  # a client login's role is "client:<slug>"


@dataclass(frozen=True)
class ClientLogin:
    """A client page's own login (2026-11-22, app/clients.py, set in client_assets/clients.json): it may use only its
    page /client_<slug>, the calls that page makes and the jobs it made itself."""
    slug: str
    username: str
    password: str = field(repr=False)  # never in a log or a traceback


def client_of(role: str | None) -> str | None:
    """The client page a role belongs to ("client:<slug>" -> "<slug>"), else None."""
    return role[len(CLIENT_ROLE):] if role and role.startswith(CLIENT_ROLE) else None


def _session_key(settings: Settings, role: str = "full", login: ClientLogin | None = None) -> bytes:
    # Derived from the credentials, so changing a password signs out everyone who used it.
    if login is not None:
        material = f"jersey-hd-studio|client|{login.slug}|{login.username}|{login.password}"
    elif role == "demo":
        material = f"jersey-hd-studio|demo|{settings.demo_username}|{settings.demo_password}"
    elif role == "partner":
        material = f"jersey-hd-studio|partner|{settings.partner_username}|{settings.partner_password}"
    elif role == "full":  # unchanged, so studio sessions made before the demo login stay valid
        material = f"jersey-hd-studio|{settings.app_username}|{settings.app_password}"
    else:  # a client role without its login: refuse, rather than fall back to the studio's key
        raise ValueError(f"no session key for the role {role!r}")
    return hashlib.sha256(material.encode()).digest()


def make_session(settings: Settings, role: str = "full", login: ClientLogin | None = None,
                 device_id: str = "") -> str:
    """A session token for the studio login, the demo login, or (with `login`) a client login.
    When `device_id` is given (Illustrator plug-in), the token is cryptographically bound to that computer."""
    expires = str(int(time.time()) + SESSION_DAYS * 86400)
    if device_id:
        clean_dev = device_id.strip().lower()
        if not DEVICE_ID_RE.fullmatch(clean_dev):
            raise ValueError("invalid device_id for session token")
        payload = f"{expires}.{clean_dev}"
    else:
        payload = expires
    signature = hmac.new(_session_key(settings, role, login), payload.encode(), hashlib.sha256).hexdigest()
    return f"{payload}.{signature}"


def _signed_device(settings: Settings, token: str, role: str, login: ClientLogin | None = None) -> tuple[bool, str]:
    parts = token.split(".")
    if len(parts) == 2:
        expires, signature = parts
        device_id = ""
        payload = expires
    elif len(parts) == 3:
        expires, device_id, signature = parts
        if not DEVICE_ID_RE.fullmatch(device_id):
            return False, ""
        payload = f"{expires}.{device_id}"
    else:
        return False, ""
    if not expires.isdigit() or int(expires) < time.time():
        return False, ""
    expected = hmac.new(_session_key(settings, role, login), payload.encode(), hashlib.sha256).hexdigest()
    if not hmac.compare_digest(signature, expected):
        return False, ""
    return True, device_id


def _signed(settings: Settings, token: str, role: str, login: ClientLogin | None = None) -> bool:
    return _signed_device(settings, token, role, login)[0]


def valid_session(settings: Settings, token: str) -> bool:
    return _signed(settings, token, "full")


def session_info(settings: Settings, token: str, logins: tuple[ClientLogin, ...] = ()) -> tuple[str | None, str]:
    """Return `(role, device_id)` for a session cookie. `device_id` is empty for browser/web sessions."""
    ok, device_id = _signed_device(settings, token, "full")
    if ok:
        return "full", device_id
    if settings.demo_password:
        ok, device_id = _signed_device(settings, token, "demo")
        if ok:
            return "demo", device_id
    if settings.partner_password:
        ok, device_id = _signed_device(settings, token, "partner")
        if ok:
            return "partner", device_id
    for login in logins:
        ok, device_id = _signed_device(settings, token, "client", login)
        if ok:
            return CLIENT_ROLE + login.slug, device_id
    return None, ""


def session_role(settings: Settings, token: str, logins: tuple[ClientLogin, ...] = ()) -> str | None:
    """'full' (the studio login), 'demo' (the demo login: /customerep only), 'partner' (the Partner dashboard only),
    'client:<slug>' (a client login: its own page only) or None (not signed in)."""
    return session_info(settings, token, logins)[0]


def check_credentials(settings: Settings, username: str, password: str) -> bool:
    user_ok = secrets.compare_digest(username.encode(), settings.app_username.encode())
    pwd_ok = secrets.compare_digest(password.encode(), settings.app_password.encode())
    return user_ok and pwd_ok


def _same(given: str, expected: str) -> bool:
    return secrets.compare_digest(given.encode(), expected.encode())


def credentials_role(settings: Settings, username: str, password: str,
                     logins: tuple[ClientLogin, ...] = ()) -> str | None:
    """Which login these are: 'full', 'demo' / 'partner' (when their passwords are set), 'client:<slug>' or None."""
    full = check_credentials(settings, username, password)
    demo = _same(username, settings.demo_username) and _same(password, settings.demo_password)
    partner = _same(username, settings.partner_username) and _same(password, settings.partner_password)
    if full:
        return "full"
    if demo and settings.demo_password:
        return "demo"
    if partner and settings.partner_password:
        return "partner"
    for login in logins:
        if _same(username, login.username) and _same(password, login.password):
            return CLIENT_ROLE + login.slug
    return None


# What the demo page and the client pages call besides the page itself: its files and its API calls. The routes also
# check that a job was made with the same login (Job.demo, Job.client; main.login_scope), so other jobs and their
# files answer 404.
PAGE_ROUTES = (
    ("GET", re.compile(r"/static/.+")),
    ("GET", re.compile(r"/api/config")),
    ("GET", re.compile(r"/api/plugin/(latest|update|download)")),  # Illustrator plug-in self-update
    ("GET", re.compile(r"/manuals/(tool1|tool2)(?:\.pdf)?")),  # Bangla HTML & PDF user manuals on Customer dashboard
    ("GET", re.compile(r"/api/tokens/balance")),  # a client page's purse (the demo login just gets "no purse")
    ("GET", re.compile(r"/api/tokens/mine")),  # a client page's "Customer dashboard" tab (likewise)
    ("POST", re.compile(r"/api/pay/requests")),  # "Buy tokens" there: a bKash payment to be checked (client logins)
    ("POST", re.compile(r"/api/recreate")),
    ("POST", re.compile(r"/api/design")),
    ("GET", re.compile(r"/api/jobs/[^/]+")),
    ("POST", re.compile(r"/api/jobs/[^/]+/variants/\d+/(vectorize|retry)")),
    ("GET", re.compile(r"/api/jobs/[^/]+/panels-(eps|png)\.zip")),
    ("POST", re.compile(r"/api/jobs/[^/]+/downloads")),  # the downloads box: make a download's files, and how far
    ("GET", re.compile(r"/api/jobs/[^/]+/downloads")),
    ("GET", re.compile(r"/files/[^/]+/[^/]+")),
    # the Naam-Nambar Tool (app/naamnumbertool/routes.py; there only when the setting naam_nambar is on): its routes keep
    # every login to its own orders, size charts and fonts, and to the panel jobs made on its own page
    ("GET", re.compile(r"/api/naam/.+")),
    ("POST", re.compile(r"/api/naam/.+")),
    ("DELETE", re.compile(r"/api/naam/.+")),
)
# What the demo login may reach: the demo page /customerep and what it calls (not the client pages). Since 2026-11-26
# also the list of its own jobs, for its page's History tab, as a client login has (the route gives it no one else's).
DEMO_ROUTES = (("GET", re.compile(r"/customerep/?")), ("GET", re.compile(r"/api/jobs")), *PAGE_ROUTES)


def client_routes(slug: str) -> tuple:
    """What a client login may reach: its own page /client_<slug> and what it calls; no other page of the app. Since
    2026-11-24 also the list of its own jobs, for its page's History tab (the route gives it no one else's)."""
    return (("GET", re.compile(rf"/client_{re.escape(slug)}/?")), ("GET", re.compile(r"/api/jobs")), *PAGE_ROUTES)


def _allows(routes: tuple, method: str, path: str) -> bool:
    method = "GET" if method == "HEAD" else method
    return any(method == m and pattern.fullmatch(path) for m, pattern in routes)


# Workspace/creation routes that require a registered, device-bound Illustrator plug-in session for client:<slug>
# logins (Policy 2). Customer web portal routes (/client_<slug>, /api/tokens/*, /api/pay/requests, /api/plugin/*,
# History reads/downloads) stay unlocked so customers can buy tokens and download files or plug-in updates anywhere.
DEVICE_LOCKED_CLIENT_ROUTES = (
    ("POST", re.compile(r"/api/recreate")),
    ("POST", re.compile(r"/api/design")),
    ("POST", re.compile(r"/api/jobs/[^/]+/variants/\d+/retry")),
    ("GET", re.compile(r"/api/naam/config")),
    ("GET", re.compile(r"/api/naam/jobs")),
    ("GET", re.compile(r"/api/naam/orders")),
    ("GET", re.compile(r"/api/naam/orders/[^/]+")),
    ("GET", re.compile(r"/api/naam/uploads/.+")),
    ("POST", re.compile(r"/api/naam/.+")),
    ("DELETE", re.compile(r"/api/naam/.+")),
)


def client_requires_device(method: str, path: str) -> bool:
    """Whether a client:<slug> call to `method` `path` requires a registered plug-in device session."""
    return _allows(DEVICE_LOCKED_CLIENT_ROUTES, method, path)


# Active NNT (Tool 2) routes gated by a prospective client's trial window. History reads (/api/naam/history) and
# past print-file downloads (/api/naam/orders/{id}/files/{name}) stay accessible, and PatternSeer (/api/recreate)
# stays usable until leftover PS tokens run out.
TRIAL_LOCKED_NNT_ROUTES = (
    ("GET", re.compile(r"/api/naam/config")),
    ("GET", re.compile(r"/api/naam/jobs")),
    ("GET", re.compile(r"/api/naam/orders")),
    ("GET", re.compile(r"/api/naam/orders/[^/]+")),
    ("GET", re.compile(r"/api/naam/uploads/.+")),
    ("POST", re.compile(r"/api/naam/.+")),
    ("DELETE", re.compile(r"/api/naam/.+")),
)


def client_requires_nnt_trial(method: str, path: str) -> bool:
    """Whether a client:<slug> call to `method` `path` requires an active (non-expired) NNT trial."""
    return _allows(TRIAL_LOCKED_NNT_ROUTES, method, path)


def demo_allows(method: str, path: str) -> bool:
    return _allows(DEMO_ROUTES, method, path)


# What the partner login may reach: the Partner dashboard (2026-11-23; /client-dashboard is its old address), its data,
# and the preview pictures of client jobs (main.py's files route allows only previews of jobs made with a client
# login). Since 2026-11-24 it also checks bKash payments and adds tokens (it can't take tokens back: the route says so).
PARTNER_PAGE = "/partner-dashboard"
PARTNER_ROUTES = (
    ("GET", re.compile(r"/(partner|client)-dashboard/?")),
    ("GET", re.compile(r"/static/.+")),
    ("GET", re.compile(r"/api/tokens/clients")),
    ("GET", re.compile(r"/api/tokens/clients/[a-z0-9]+")),
    ("POST", re.compile(r"/api/tokens/clients/[a-z0-9]+/topup")),
    ("GET", re.compile(r"/api/tokens/jobs")),
    ("GET", re.compile(r"/api/tokens/topups")),
    ("GET", re.compile(r"/api/pay/requests")),
    ("POST", re.compile(r"/api/pay/requests/[a-z0-9]+/(approve|reject)")),
    ("POST", re.compile(r"/api/clients(/preview)?")),  # the Customer EntryPoint Builder (app/customers.py)
    ("POST", re.compile(r"/api/clients/[a-z0-9]+")),  # … and a client's name, phone and password changed afterwards
    ("POST", re.compile(r"/api/clients/[a-z0-9]+/trial/(extend|convert)")),  # Prospective Clients: extend or convert
    # its History tab (2026-11-24): the clients' jobs with their files, downloads and exports; the routes keep it to
    # jobs made with a client login and send it no API cost, prompt or call log. No deleting, no generating again.
    ("GET", re.compile(r"/api/config")),
    ("GET", re.compile(r"/api/jobs")),
    ("GET", re.compile(r"/api/jobs/[^/]+")),
    ("POST", re.compile(r"/api/jobs/[^/]+/variants/\d+/vectorize")),
    ("GET", re.compile(r"/api/jobs/[^/]+/panels-(eps|png)\.zip")),
    ("POST", re.compile(r"/api/jobs/[^/]+/downloads")),
    ("GET", re.compile(r"/api/jobs/[^/]+/downloads")),
    ("GET", re.compile(r"/files/[^/]+/[^/]+")),
    # the Naam-Nambar Tool's jobs in its History tab (2026-12-07): the cards, one read list at a time (its text and
    # rows; the route strips the call's tokens, cost and prompts) and a print file's downloads. Not the list of
    # all readings, not an order itself, no deleting.
    ("GET", re.compile(r"/api/naam/history")),
    ("GET", re.compile(r"/api/naam/readings/[^/]+")),
    ("GET", re.compile(r"/api/naam/orders/[^/]+/files/[^/]+")),
    # Policy 2 device management: partner can remove individual devices or reset all devices for a client
    # (changing a client's max device limit stays head-admin only).
    ("DELETE", re.compile(r"/api/devices/[a-z0-9_-]+/[0-9a-f]{16,64}")),
    ("POST", re.compile(r"/api/devices/[a-z0-9_-]+/reset")),
    # Documents tab: live-syncing Bangla HTML & PDF user manuals.
    ("GET", re.compile(r"/manuals/(tool1|tool2)(?:\.pdf)?")),
    # Dena Paona tab: read-only monthly ledger for partner (edits stay head-admin only).
    ("GET", re.compile(r"/api/dena-paona")),
)


def partner_allows(method: str, path: str) -> bool:
    return _allows(PARTNER_ROUTES, method, path)


def _session_cookie(scope: Scope) -> str:
    for name, value in scope.get("headers", []):
        if name == b"cookie":
            try:
                morsel = SimpleCookie(value.decode("latin-1")).get(SESSION_COOKIE)
            except CookieError:
                return ""
            return morsel.value if morsel else ""
    return ""


def _header(scope: Scope, target: bytes) -> str:
    for name, value in scope.get("headers", []):
        if name == target:
            return value.decode("latin-1").strip()
    return ""


class SecurityMiddleware:
    """Pure-ASGI middleware: login required when APP_PASSWORD is set, Policy 2 device lock, and security headers."""

    def __init__(self, app: ASGIApp, settings: Settings, site: SiteSwitch | None = None,
                 logins: tuple[ClientLogin, ...] | dict[str, ClientLogin] = (),
                 devices: DeviceBook | None = None,
                 trials: TrialBook | None = None) -> None:
        self.app = app
        self.settings = settings
        self.site = site  # the dashboard's open/closed switch (None: always open)
        # The client pages' own logins (app/clients.py): a tuple, or the app's own dict (slug -> login), which is
        # read at every request, so a customer made on a dashboard (app/customers.py) can sign in at once.
        self._logins = logins
        self.devices = devices
        self.trials = trials
        self._routes: dict[str, tuple] = {}

    @property
    def logins(self) -> tuple[ClientLogin, ...]:
        return tuple(self._logins.values()) if isinstance(self._logins, dict) else tuple(self._logins)

    def _client_routes(self, slug: str) -> tuple:
        """What the client login of /client_<slug> may reach (nothing for a slug without a login now)."""
        if not any(login.slug == slug for login in self.logins):
            return ()
        return self._routes.setdefault(slug, client_routes(slug))

    def _sync_report(self, scope: Scope, path: str) -> bool:
        """The Mac's report (app/sync.py): a POST to the sync path with the shared token needs no session. Without
        the token it is like any other path (401 signed out, the closed site's 404), so it doesn't stand out."""
        if path != SYNC_PATH or scope.get("method") != "POST" or not self.settings.sync_token:
            return False
        header = next((v.decode("latin-1") for k, v in scope.get("headers", []) if k == b"authorization"), None)
        return token_ok(self.settings.sync_token, header)

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        path = scope.get("path", "")
        if self._sync_report(scope, path):
            scope["jhs_role"] = None

            async def send_sync(message: dict) -> None:
                if message["type"] == "http.response.start":
                    message["headers"] = list(message.get("headers", [])) + SECURITY_HEADERS
                await send(message)

            await self.app(scope, receive, send_sync)
            return
        if self.settings.app_password:
            role, device_id = session_info(self.settings, _session_cookie(scope), self.logins)
        else:
            role, device_id = "full", ""
        scope["jhs_role"] = role  # the routes limit the demo login and the client logins to their own jobs
        scope["jhs_device"] = device_id
        if self.site is not None and self.site.closed and role != "full" and path not in OPEN_WHEN_CLOSED:
            await self._send_closed(send, path)
            return
        blocked = None
        if self.settings.app_password and path not in PUBLIC_PATHS:
            method = scope.get("method", "GET")
            if role is None:
                blocked = (401, "Login required.", f"/login?next={quote(path, safe='')}", None)
            elif role == "demo" and not demo_allows(method, path):
                blocked = (403, "The demo login can only use the demo page.", "/customerep", None)
            elif role == "partner" and not partner_allows(method, path):
                blocked = (403, "This login can only use the partner dashboard.", PARTNER_PAGE, None)
            elif (client := client_of(role)) is not None:
                if not _allows(self._client_routes(client), method, path):
                    blocked = (403, "This login can only use its own page.", f"/client_{client}", None)
                elif self.devices is not None:
                    req_device = _header(scope, DEVICE_HEADER).lower()
                    if device_id:
                        if not self.devices.is_registered(client, device_id):
                            blocked = (
                                401,
                                "This computer has been removed from your account. Sign in again or contact support.",
                                f"/login?next={quote(path, safe='')}",
                                "device_revoked",
                            )
                        elif (req_device and req_device != device_id) or (
                            client_requires_device(method, path) and req_device != device_id
                        ):
                            blocked = (
                                401,
                                "This session belongs to another computer. Please sign in again.",
                                f"/login?next={quote(path, safe='')}",
                                "device_mismatch",
                            )
                        else:
                            self.devices.touch(client, device_id)
                    elif client_requires_device(method, path):
                        blocked = (
                            403,
                            "This account requires the latest Design Solutions plug-in with device registration. Please update the plug-in and sign in again.",
                            f"/client_{client}",
                            "device_required",
                        )
                if (
                    blocked is None
                    and self.trials is not None
                    and client_requires_nnt_trial(method, path)
                    and not self.trials.nnt_allowed(client)
                ):
                    blocked = (
                        403,
                        "Your trial period for Panel → Full Team Print has ended. Contact support to activate the full plan.",
                        f"/client_{client}",
                        "trial_expired",
                    )
        if blocked:
            code, detail, target, err_code = blocked
            if path.startswith(API_PREFIXES):
                payload_obj: dict[str, str] = {"detail": detail}
                if err_code:
                    payload_obj["code"] = err_code
                status, body = code, json.dumps(payload_obj).encode()
                headers = [(b"content-type", b"application/json")]
            else:
                status, body = 303, b""
                headers = [(b"location", target.encode("latin-1"))]
            await send({"type": "http.response.start", "status": status, "headers": headers + SECURITY_HEADERS})
            await send({"type": "http.response.body", "body": body})
            return

        async def send_with_headers(message: dict) -> None:
            if message["type"] == "http.response.start":
                message["headers"] = list(message.get("headers", [])) + SECURITY_HEADERS
            await send(message)

        await self.app(scope, receive, send_with_headers)

    @staticmethod
    async def _send_closed(send: Send, path: str) -> None:
        """The site is closed: a plain 404 with an empty body for pages (the browser shows its own "can't be found"
        screen), and FastAPI's own 404 JSON for the API and files. no-store, so nothing is remembered once reopened.
        The empty page is typed as HTML (2026-11-29): untyped, with nosniff, iPhone Safari offered to download it
        as a file named after the page ("Do you want to download "login"?"); typed, it shows a blank page, and Chrome
        still shows its own 404 screen for an empty error page."""
        if path.startswith(API_PREFIXES):
            body = json.dumps({"detail": CLOSED_DETAIL}, separators=(",", ":")).encode()  # byte for byte FastAPI's
            headers = [(b"content-type", b"application/json")]
        else:
            body = b""
            headers = [(b"content-type", b"text/html; charset=utf-8")]
        headers += [(b"content-length", str(len(body)).encode()), (b"cache-control", b"no-store")]
        await send({"type": "http.response.start", "status": CLOSED_STATUS, "headers": headers + SECURITY_HEADERS})
        await send({"type": "http.response.body", "body": body})


class RateLimiter:
    """Sliding one-hour window of request timestamps per client key (in memory)."""

    WINDOW_S = 3600.0
    PRUNE_EVERY_S = 60.0

    def __init__(self, per_hour: int) -> None:
        self.per_hour = per_hour
        self._hits: dict[str, deque[float]] = {}
        self._last_prune: float | None = None

    def _prune_key(self, key: str, now: float) -> deque[float] | None:
        hits = self._hits.get(key)
        if hits is None:
            return None
        while hits and now - hits[0] >= self.WINDOW_S:
            hits.popleft()
        if not hits:
            del self._hits[key]
            return None
        return hits

    def _prune_all(self, now: float) -> None:
        for k in list(self._hits):
            self._prune_key(k, now)
        self._last_prune = now

    def check(self, key: str, cost: int = 1) -> float | None:
        """Record `cost` hits for `key`. Returns None if allowed, else seconds until a slot frees up."""
        if self.per_hour <= 0:
            return None
        now = time.monotonic()
        if self._last_prune is None:
            self._last_prune = now
        elif now - self._last_prune >= self.PRUNE_EVERY_S:
            self._prune_all(now)
        hits = self._prune_key(key, now)
        if (len(hits) if hits else 0) + cost > self.per_hour:
            return max(1.0, self.WINDOW_S - (now - hits[0])) if hits else self.WINDOW_S
        if cost > 0:
            if hits is None:
                hits = deque()
                self._hits[key] = hits
            hits.extend([now] * cost)
        return None


def client_key(scope_client: tuple[str, int] | None, headers: dict[str, str], trust_proxy: bool) -> str:
    if trust_proxy:
        forwarded = headers.get("x-forwarded-for", "")
        if forwarded:
            return forwarded.split(",")[0].strip()
    return scope_client[0] if scope_client else "unknown"
