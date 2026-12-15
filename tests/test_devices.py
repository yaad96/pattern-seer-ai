"""Policy 2 exact-machine locking tests: DeviceBook, /api/plugin/login, anti-bypass, Partner/Admin controls, races."""

from __future__ import annotations

import hashlib
import io
import json
import threading
from pathlib import Path

from fastapi.testclient import TestClient
from PIL import Image

from app.devices import DeviceBook
from app.main import create_app
from app.security import SESSION_COOKIE
from tests.conftest import make_settings

DEV_X = hashlib.sha256(b"machine-x").hexdigest()[:32]
DEV_P = hashlib.sha256(b"machine-p").hexdigest()[:32]
DEV_Z = hashlib.sha256(b"machine-z").hexdigest()[:32]
DEV_Y = hashlib.sha256(b"machine-y").hexdigest()[:32]


def _png_bytes(color: tuple[int, int, int] = (20, 90, 200)) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (64, 64), color).save(buf, format="PNG")
    return buf.getvalue()


def _make_client_assets(base: Path) -> Path:
    assets = base / "client_assets"
    assets.mkdir(parents=True, exist_ok=True)
    (assets / "acme.png").write_bytes(_png_bytes((220, 40, 40)))
    (assets / "clients.json").write_text(
        json.dumps(
            {
                "clients": [
                    {
                        "slug": "acme",
                        "name": "Acme FC",
                        "logo": "acme.png",
                        "phone": "01711000001",
                        "login": {"username": "acme", "password": "acme-pw-1"},
                        "colors": {"primary": "#1F4FD8", "secondary": "#10B981", "tertiary": "#F59E0B"},
                    }
                ]
            }
        ),
        encoding="utf-8",
    )
    (assets / "tokens.json").write_text(
        json.dumps({"prices": {"front": 40, "back_picture": 30, "back_same": 0, "sleeve": 30, "design": 75}}),
        encoding="utf-8",
    )
    return assets


def _make_app(tmp_path: Path, assets: Path, *, naam_nambar: bool = True):
    settings = make_settings(
        tmp_path,
        app_username="studio",
        app_password="head-pw-1",
        demo_username="demo",
        demo_password="demo-pw-1",
        partner_username="partner",
        partner_password="part-pw-1",
        client_assets_dir=assets,
        welcome_tokens=500,
        naam_nambar=naam_nambar,
        naam_nambar_clients=naam_nambar,
    )
    return create_app(settings)


def _plugin_login(
    client: TestClient,
    username: str,
    password: str,
    device_id: str,
    label: str,
    *,
    confirm: bool = False,
):
    return client.post(
        "/api/plugin/login",
        json={
            "username": username,
            "password": password,
            "device_id": device_id,
            "device_label": label,
            "confirm_register": confirm,
        },
    )


def test_policy2_machine_x_p_z_y_lifecycle(tmp_path: Path):
    assets = _make_client_assets(tmp_path)
    app = _make_app(tmp_path, assets)

    with TestClient(app) as head:
        mac_x = TestClient(app)
        mac_p = TestClient(app)
        mac_z = TestClient(app)
        mac_y = TestClient(app)

        # Give acme tokens so recreate jobs succeed
        assert head.post("/login", data={"username": "studio", "password": "head-pw-1", "next": "/"}).status_code == 200
        assert head.post("/api/tokens/clients/acme/topup", json={"tokens": 500, "note": "seed"}).status_code == 200

        # 1. Machine X first login without confirm -> asks for slot 1/2, issues NO cookie
        ask_x = _plugin_login(mac_x, "acme", "acme-pw-1", DEV_X, "MACHINE-X (Windows)", confirm=False)
        assert ask_x.status_code == 200
        body = ask_x.json()
        assert body["ok"] is False and body["status"] == "confirm_device"
        assert body["slot"] == 1 and body["max_devices"] == 2
        assert SESSION_COOKIE not in mac_x.cookies

        # 2. Machine X confirms -> locked as slot 1, device-bound cookie + client brand payload issued
        ok_x = _plugin_login(mac_x, "acme", "acme-pw-1", DEV_X, "MACHINE-X (Windows)", confirm=True)
        assert ok_x.status_code == 200
        b_ok = ok_x.json()
        assert b_ok["ok"] is True and b_ok["role"] == "client" and b_ok["client"] == "acme"
        assert b_ok["device"]["slot"] == 1 and b_ok["device"]["newly_registered"] is True
        assert SESSION_COOKIE in mac_x.cookies
        brand = b_ok["brand"]
        assert brand["slug"] == "acme" and brand["name"] == "Acme FC"
        assert brand["mark"].startswith("data:image/png;base64,")
        assert brand["mark_height"] == 22 and brand["mark_width"] >= 1
        assert brand["wordmark"] == [["Acme FC", "text"]]
        for mode in ("light", "dark"):
            pal = brand[mode]
            for key in ("--accent", "--link", "--band-1", "--band-2", "--tab-bg", "--tab-text", "--tab-on-bg", "--tab-on-text"):
                assert key in pal and pal[key]
        from app.clients import contrast, PANEL_DARK_BG, PANEL_DARK_CARD, PANEL_LIGHT_BG, PANEL_LIGHT_CARD
        assert contrast(brand["dark"]["--link"], PANEL_DARK_BG) >= 4.5
        assert contrast(brand["dark"]["--link"], PANEL_DARK_CARD) >= 4.5
        assert contrast(brand["light"]["--link"], PANEL_LIGHT_BG) >= 4.5
        assert contrast(brand["light"]["--link"], PANEL_LIGHT_CARD) >= 4.5
        assert contrast(brand["dark"]["--tab-text"], brand["dark"]["--tab-bg"]) >= 5.5
        assert contrast(brand["light"]["--tab-text"], brand["light"]["--tab-bg"]) >= 5.5
        assert contrast(brand["dark"]["--tab-on-text"], brand["dark"]["--tab-on-bg"]) >= 6.5

        # Demo login does not carry any client brand payload
        demo_c = TestClient(app)
        demo_ok = _plugin_login(demo_c, "demo", "demo-pw-1", DEV_X, "MACHINE-X (Windows)")
        assert demo_ok.status_code == 200 and demo_ok.json().get("brand") is None

        # Machine X can use plug-in creation and NNT routes with matching X-PS-Device header
        r_rec = mac_x.post(
            "/api/recreate",
            headers={"X-PS-Device": DEV_X},
            data={"options": json.dumps({"mode": "panels", "panels": ["front"]})},
            files={"image": ("jersey.png", _png_bytes(), "image/png")},
        )
        assert r_rec.status_code == 202
        r_cfg = mac_x.get("/api/naam/config?page=client:acme", headers={"X-PS-Device": DEV_X})
        assert r_cfg.status_code == 200

        # 3. Machine X logs out and signs back in -> no confirm prompt needed!
        mac_x.cookies.clear()
        re_x = _plugin_login(mac_x, "acme", "acme-pw-1", DEV_X, "MACHINE-X (Windows)", confirm=False)
        assert re_x.status_code == 200
        assert re_x.json()["ok"] is True and re_x.json()["device"]["newly_registered"] is False

        # 4. Machine P first login -> confirm slot 2/2, then confirm -> locked as slot 2
        ask_p = _plugin_login(mac_p, "acme", "acme-pw-1", DEV_P, "MACHINE-P (Windows)", confirm=False)
        assert ask_p.status_code == 200 and ask_p.json()["status"] == "confirm_device" and ask_p.json()["slot"] == 2
        assert SESSION_COOKIE not in mac_p.cookies
        ok_p = _plugin_login(mac_p, "acme", "acme-pw-1", DEV_P, "MACHINE-P (Windows)", confirm=True)
        assert ok_p.status_code == 200 and ok_p.json()["ok"] is True and ok_p.json()["device"]["slot"] == 2

        # 5. Machine X logs out! Policy 2: slots are STILL locked to X and P!
        mac_x.cookies.clear()

        # 6. Machine Z and Machine Y are blocked (even if passing confirm_register=True)
        for blocked_client, dev_id, label in ((mac_z, DEV_Z, "MACHINE-Z (Windows)"), (mac_y, DEV_Y, "MACHINE-Y (Mac)")):
            for confirm_flag in (False, True):
                res = _plugin_login(blocked_client, "acme", "acme-pw-1", dev_id, label, confirm=confirm_flag)
                assert res.status_code == 403
                err = res.json()
                assert err["code"] == "device_limit" and err["max_devices"] == 2
                labels = [d["label"] for d in err["devices"]]
                assert labels == ["MACHINE-X (Windows)", "MACHINE-P (Windows)"]
                assert SESSION_COOKIE not in blocked_client.cookies

        # 7. Machine X logs back in after logging out -> still allowed!
        back_x = _plugin_login(mac_x, "acme", "acme-pw-1", DEV_X, "MACHINE-X (Windows)", confirm=False)
        assert back_x.status_code == 200 and back_x.json()["ok"] is True


def test_anti_bypass_web_portal_vs_plugin_and_cookie_theft(tmp_path: Path):
    assets = _make_client_assets(tmp_path)
    app = _make_app(tmp_path, assets)

    with TestClient(app) as mac_x:
        thief = TestClient(app)
        browser = TestClient(app)

        # Register Machine X
        ok_x = _plugin_login(mac_x, "acme", "acme-pw-1", DEV_X, "MACHINE-X (Windows)", confirm=True)
        assert ok_x.status_code == 200
        stolen_cookie = mac_x.cookies.get(SESSION_COOKIE)
        assert stolen_cookie

        # Cookie theft: Machine Z replays Machine X's cookie with Z's header -> 401 device_mismatch
        thief.cookies.set(SESSION_COOKIE, stolen_cookie)
        r_mismatch = thief.get("/api/tokens/mine", headers={"X-PS-Device": DEV_Z})
        assert r_mismatch.status_code == 401 and r_mismatch.json()["code"] == "device_mismatch"

        # Cookie theft: replaying Machine X's cookie on a locked route with NO header -> 401 device_mismatch
        r_no_hdr = thief.get("/api/naam/config?page=client:acme")
        assert r_no_hdr.status_code == 401 and r_no_hdr.json()["code"] == "device_mismatch"

        # Tampered cookie (altered device_id) -> 401
        parts = stolen_cookie.split(".")
        assert len(parts) == 3
        thief.cookies.set(SESSION_COOKIE, f"{parts[0]}.{DEV_Z}.{parts[2]}")
        assert thief.get("/api/tokens/mine", headers={"X-PS-Device": DEV_Z}).status_code == 401

        # Wrong password never leaks registered devices
        bad = _plugin_login(thief, "acme", "wrong-pw", DEV_Z, "MACHINE-Z (Windows)", confirm=False)
        assert bad.status_code == 401
        assert "devices" not in bad.json()

        # Invalid device_id rejected cleanly with 422
        bad_id = _plugin_login(thief, "acme", "acme-pw-1", "not-hex!", "Bad", confirm=True)
        assert bad_id.status_code == 422

        # Web browser / old beta19 login (POST /login without device binding):
        # Portal routes + self-update MUST stay open!
        login_res = browser.post(
            "/login",
            data={"username": "acme", "password": "acme-pw-1", "next": "/client_acme"},
            follow_redirects=False,
        )
        assert login_res.status_code == 303
        assert browser.get("/client_acme").status_code == 200
        assert browser.get("/api/config").status_code == 200
        assert browser.get("/api/tokens/balance").status_code == 200
        assert browser.get("/api/tokens/mine").status_code == 200
        assert browser.get("/api/jobs").status_code == 200
        assert browser.get("/api/naam/history").status_code == 200
        assert browser.get("/api/plugin/latest").status_code == 200

        # Plug-in workspace/creation routes MUST be blocked (403 device_required) from browser / old beta19!
        r_web_rec = browser.post(
            "/api/recreate",
            data={"options": json.dumps({"mode": "panels", "panels": ["front"]})},
            files={"image": ("jersey.png", _png_bytes(), "image/png")},
        )
        assert r_web_rec.status_code == 403 and r_web_rec.json()["code"] == "device_required"

        r_web_des = browser.post(
            "/api/design",
            data={"message": "red football jersey", "options": "{}"},
        )
        assert r_web_des.status_code == 403 and r_web_des.json()["code"] == "device_required"

        for method, path in (
            ("GET", "/api/naam/config?page=client:acme"),
            ("GET", "/api/naam/jobs?page=client:acme"),
            ("GET", "/api/naam/orders?page=client:acme"),
            ("POST", "/api/naam/players"),
            ("POST", "/api/naam/plan"),
            ("POST", "/api/naam/orders/made"),
            ("POST", "/api/naam/patterns"),
        ):
            resp = browser.request(method, path)
            assert resp.status_code == 403, f"expected 403 for browser {method} {path}, got {resp.status_code}"
            assert resp.json()["code"] == "device_required"


def test_demo_and_admin_stay_unlocked_and_site_closed_respected(tmp_path: Path):
    assets = _make_client_assets(tmp_path)
    app = _make_app(tmp_path, assets)

    with TestClient(app) as head:
        # Demo login works on 5 different computers with zero confirm prompts and zero limit
        for i in range(5):
            dev = hashlib.sha256(f"demo-pc-{i}".encode()).hexdigest()[:32]
            d = TestClient(app)
            r = _plugin_login(d, "demo", "demo-pw-1", dev, f"DEMO-PC-{i} (Windows)", confirm=False)
            assert r.status_code == 200
            data = r.json()
            assert data["ok"] is True and data["role"] == "demo"
            assert d.get("/api/naam/config?page=demo", headers={"X-PS-Device": dev}).status_code == 200

        # Partner rejected cleanly on plug-in login
        r_part = _plugin_login(TestClient(app), "partner", "part-pw-1", DEV_X, "PARTNER-PC", confirm=True)
        assert r_part.status_code == 403

        # Head admin unlocked on multiple computers
        for i in range(3):
            dev = hashlib.sha256(f"admin-pc-{i}".encode()).hexdigest()[:32]
            a = TestClient(app)
            r = _plugin_login(a, "studio", "head-pw-1", dev, f"ADMIN-{i} (Mac)", confirm=False)
            assert r.status_code == 200 and r.json()["role"] == "admin"

        # Site closed: demo & client get 404, studio still gets 200
        assert head.post("/login", data={"username": "studio", "password": "head-pw-1", "next": "/"}).status_code == 200
        assert head.post("/api/admin/site", json={"closed": True}).status_code == 200
        c_closed = TestClient(app)
        assert _plugin_login(c_closed, "demo", "demo-pw-1", DEV_X, "X").status_code == 404
        assert _plugin_login(c_closed, "acme", "acme-pw-1", DEV_X, "X", confirm=True).status_code == 404
        assert _plugin_login(c_closed, "studio", "head-pw-1", DEV_X, "X").status_code == 200


def test_partner_and_admin_device_management_and_instant_revocation(tmp_path: Path):
    assets = _make_client_assets(tmp_path)
    app = _make_app(tmp_path, assets)

    with TestClient(app) as head:
        partner = TestClient(app)
        demo = TestClient(app)
        mac_x = TestClient(app)
        mac_p = TestClient(app)
        mac_z = TestClient(app)

        assert head.post("/login", data={"username": "studio", "password": "head-pw-1", "next": "/"}).status_code == 200
        assert partner.post("/login", data={"username": "partner", "password": "part-pw-1", "next": "/partner-dashboard"}).status_code == 200
        assert demo.post("/login", data={"username": "demo", "password": "demo-pw-1", "next": "/customerep"}).status_code == 200

        # Lock Machine X and Machine P
        assert _plugin_login(mac_x, "acme", "acme-pw-1", DEV_X, "OFFICE-1 (Windows)", confirm=True).status_code == 200
        assert _plugin_login(mac_p, "acme", "acme-pw-1", DEV_P, "PRINT-2 (Windows)", confirm=True).status_code == 200

        # Both Partner and Head Admin see device counts in overview and full list in detail
        for dash in (partner, head):
            ov = dash.get("/api/tokens/clients").json()
            acme_row = next(c for c in ov["clients"] if c["slug"] == "acme")
            assert acme_row["devices"] == {"count": 2, "max_devices": 2}
            det = dash.get("/api/tokens/clients/acme").json()
            assert det["devices"]["count"] == 2 and det["devices"]["max_devices"] == 2
            assert [d["id"] for d in det["devices"]["devices"]] == [DEV_X, DEV_P]

        # Authorization checks: partner cannot change max_devices; client & demo cannot remove/reset/limit
        assert partner.post("/api/devices/acme/limit", json={"max_devices": 5}).status_code == 403
        assert mac_x.delete(f"/api/devices/acme/{DEV_P}", headers={"X-PS-Device": DEV_X}).status_code == 403
        assert mac_x.post("/api/devices/acme/reset", headers={"X-PS-Device": DEV_X}).status_code == 403
        assert mac_x.post("/api/devices/acme/limit", json={"max_devices": 5}, headers={"X-PS-Device": DEV_X}).status_code == 403
        assert demo.post("/api/devices/acme/reset").status_code == 403

        # Partner removes Machine X -> Machine X's EXISTING live cookie is immediately revoked!
        rm = partner.delete(f"/api/devices/acme/{DEV_X}")
        assert rm.status_code == 200 and rm.json()["devices"]["count"] == 1
        revoked = mac_x.get("/api/tokens/mine", headers={"X-PS-Device": DEV_X})
        assert revoked.status_code == 401 and revoked.json()["code"] == "device_revoked"
        revoked2 = mac_x.get("/api/jobs", headers={"X-PS-Device": DEV_X})
        assert revoked2.status_code == 401 and revoked2.json()["code"] == "device_revoked"

        # Machine P still works uninterrupted!
        assert mac_p.get("/api/tokens/mine", headers={"X-PS-Device": DEV_P}).status_code == 200

        # Machine Z can now register into the freed slot!
        ok_z = _plugin_login(mac_z, "acme", "acme-pw-1", DEV_Z, "NEW-PC (Windows)", confirm=True)
        assert ok_z.status_code == 200 and ok_z.json()["device"]["slot"] == 2

        # Partner resets ALL devices -> both P and Z immediately revoked!
        rst = partner.post("/api/devices/acme/reset")
        assert rst.status_code == 200 and rst.json()["removed_count"] == 2 and rst.json()["devices"]["count"] == 0
        assert mac_p.get("/api/tokens/mine", headers={"X-PS-Device": DEV_P}).status_code == 401
        assert mac_z.get("/api/tokens/mine", headers={"X-PS-Device": DEV_Z}).status_code == 401

        # Head Admin changes limit to 3 (invalid limits rejected with 422)
        assert head.post("/api/devices/acme/limit", json={"max_devices": 0}).status_code == 422
        assert head.post("/api/devices/acme/limit", json={"max_devices": 21}).status_code == 422
        assert head.post("/api/devices/acme/limit", json={"max_devices": 3}).status_code == 200
        assert _plugin_login(mac_x, "acme", "acme-pw-1", DEV_X, "PC-1", confirm=True).status_code == 200
        assert _plugin_login(mac_p, "acme", "acme-pw-1", DEV_P, "PC-2", confirm=True).status_code == 200
        assert _plugin_login(mac_z, "acme", "acme-pw-1", DEV_Z, "PC-3", confirm=True).status_code == 200

        # Head Admin lowers limit to 1 while 3 are registered -> existing stay until removed, 4th blocked
        assert head.post("/api/devices/acme/limit", json={"max_devices": 1}).status_code == 200
        mac_y = TestClient(app)
        assert _plugin_login(mac_y, "acme", "acme-pw-1", DEV_Y, "PC-4", confirm=True).status_code == 403


def test_newly_created_dashboard_client_enforces_policy2_immediately(tmp_path: Path):
    assets = _make_client_assets(tmp_path)
    app = _make_app(tmp_path, assets)

    with TestClient(app) as partner:
        c1 = TestClient(app)
        c2 = TestClient(app)
        c3 = TestClient(app)

        assert partner.post("/login", data={"username": "partner", "password": "part-pw-1", "next": "/partner-dashboard"}).status_code == 200
        created = partner.post(
            "/api/clients",
            data={"name": "Bengal Print", "phone": "01812345678", "slug": "bengalprint"},
            files={"logo": ("logo.png", _png_bytes((20, 140, 80)), "image/png")},
        )
        assert created.status_code == 201
        creds = created.json()["client"]
        u, p = creds["username"], creds["password"]

        # New client immediately enforces Policy 2 with max_devices=2
        assert _plugin_login(c1, u, p, DEV_X, "BP-1", confirm=False).json()["status"] == "confirm_device"
        assert _plugin_login(c1, u, p, DEV_X, "BP-1", confirm=True).status_code == 200
        assert _plugin_login(c2, u, p, DEV_P, "BP-2", confirm=True).status_code == 200
        assert _plugin_login(c3, u, p, DEV_Z, "BP-3", confirm=True).status_code == 403


def test_concurrent_last_slot_race_only_one_wins(tmp_path: Path):
    assets = _make_client_assets(tmp_path)
    app = _make_app(tmp_path, assets)

    with TestClient(app) as setup_c:
        # Fill slot 1 of 2 so only 1 slot remains
        assert _plugin_login(setup_c, "acme", "acme-pw-1", DEV_X, "SLOT-1", confirm=True).status_code == 200

        n_threads = 12
        barrier = threading.Barrier(n_threads)
        results: list[int] = []
        lock = threading.Lock()

        def worker(idx: int) -> None:
            dev = hashlib.sha256(f"race-machine-{idx}".encode()).hexdigest()[:32]
            c = TestClient(app)
            barrier.wait()
            res = _plugin_login(c, "acme", "acme-pw-1", dev, f"RACE-{idx}", confirm=True)
            with lock:
                results.append(res.status_code)

        threads = [threading.Thread(target=worker, args=(i,)) for i in range(n_threads)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()

        assert results.count(200) == 1, f"expected exactly 1 winner, got {results}"
        assert results.count(403) == n_threads - 1, f"expected {n_threads - 1} rejections, got {results}"

    saved = json.loads((tmp_path / "outputs" / "devices.json").read_text(encoding="utf-8"))
    assert len(saved["clients"]["acme"]["devices"]) == 2


def test_persistence_across_restart_password_change_and_corrupt_file(tmp_path: Path):
    assets = _make_client_assets(tmp_path)
    app1 = _make_app(tmp_path, assets)

    with TestClient(app1) as c1:
        c2 = TestClient(app1)
        assert _plugin_login(c1, "acme", "acme-pw-1", DEV_X, "PC-X", confirm=True).status_code == 200
        assert _plugin_login(c2, "acme", "acme-pw-1", DEV_P, "PC-P", confirm=True).status_code == 200

    # Restart app on same output_dir -> devices persist and still enforce lock!
    app2 = _make_app(tmp_path, assets)
    with TestClient(app2) as head:
        c1 = TestClient(app2)
        c3 = TestClient(app2)
        assert _plugin_login(c3, "acme", "acme-pw-1", DEV_Z, "PC-Z", confirm=True).status_code == 403
        assert _plugin_login(c1, "acme", "acme-pw-1", DEV_X, "PC-X", confirm=False).status_code == 200

        # Partner/Admin changes password -> old cookie invalid, re-login on PC-X needs NO confirm!
        assert head.post("/login", data={"username": "studio", "password": "head-pw-1", "next": "/"}).status_code == 200
        assert head.post("/api/clients/acme", json={"password": "new-pw-2026"}).status_code == 200
        assert c1.get("/api/tokens/mine", headers={"X-PS-Device": DEV_X}).status_code == 401
        re = _plugin_login(c1, "acme", "new-pw-2026", DEV_X, "PC-X", confirm=False)
        assert re.status_code == 200 and re.json()["ok"] is True and re.json()["device"]["newly_registered"] is False

    # Corrupt devices.json does not crash startup
    (tmp_path / "outputs" / "devices.json").write_text("{corrupt json!!!", encoding="utf-8")
    book = DeviceBook(tmp_path / "outputs")
    assert book.view("acme") == {
        "count": 0,
        "max_devices": 2,
        "default_max_devices": 2,
        "custom_limit": False,
        "devices": [],
    }


def test_global_default_device_limit_and_per_client_override(tmp_path: Path):
    assets = _make_client_assets(tmp_path)
    app1 = _make_app(tmp_path, assets)

    with TestClient(app1) as head:
        partner = TestClient(app1)
        demo = TestClient(app1)
        c1 = TestClient(app1)
        c2 = TestClient(app1)
        c3 = TestClient(app1)

        assert head.post("/login", data={"username": "studio", "password": "head-pw-1", "next": "/"}).status_code == 200
        assert partner.post("/login", data={"username": "partner", "password": "part-pw-1", "next": "/partner-dashboard"}).status_code == 200
        assert demo.post("/login", data={"username": "demo", "password": "demo-pw-1", "next": "/customerep"}).status_code == 200

        # Only head admin can view or update global device settings
        assert partner.get("/api/devices/settings").status_code == 403
        assert partner.post("/api/devices/settings", json={"default_max_devices": 3}).status_code == 403
        assert demo.get("/api/devices/settings").status_code == 403
        assert head.get("/api/devices/settings").json()["default_max_devices"] == 2

        # Validation on bad values
        assert head.post("/api/devices/settings", json={"default_max_devices": 0}).status_code == 422
        assert head.post("/api/devices/settings", json={"default_max_devices": 21}).status_code == 422
        assert head.post("/api/devices/settings", json={"default_max_devices": True}).status_code == 422

        # Register 1 computer on acme first (inherits default, no custom override)
        assert _plugin_login(c1, "acme", "acme-pw-1", DEV_X, "PC-1", confirm=True).status_code == 200
        assert _plugin_login(c2, "acme", "acme-pw-1", DEV_P, "PC-2", confirm=True).status_code == 200
        assert _plugin_login(c3, "acme", "acme-pw-1", DEV_Z, "PC-3", confirm=True).status_code == 403

        # Head admin raises global default to 3 -> acme immediately inherits 3 without needing a per-client edit!
        saved = head.post("/api/devices/settings", json={"default_max_devices": 3})
        assert saved.status_code == 200 and saved.json()["default_max_devices"] == 3 and saved.json()["updated_at"]
        det = head.get("/api/tokens/clients/acme").json()["devices"]
        assert det["max_devices"] == 3 and det["default_max_devices"] == 3 and det["custom_limit"] is False
        assert _plugin_login(c3, "acme", "acme-pw-1", DEV_Z, "PC-3", confirm=True).status_code == 200

        # Head admin sets custom per-client override (5) -> survives global default change (to 1)!
        assert head.post("/api/devices/acme/limit", json={"max_devices": 5}).status_code == 200
        assert head.post("/api/devices/settings", json={"default_max_devices": 1}).status_code == 200
        det_override = head.get("/api/tokens/clients/acme").json()["devices"]
        assert det_override["max_devices"] == 5 and det_override["default_max_devices"] == 1 and det_override["custom_limit"] is True

        # Resetting per-client override (max_devices=null) reverts acme back to global default (1)!
        clr = head.post("/api/devices/acme/limit", json={"max_devices": None})
        assert clr.status_code == 200
        assert clr.json()["devices"]["max_devices"] == 1 and clr.json()["devices"]["custom_limit"] is False

    # Global default persists across server restart
    app2 = _make_app(tmp_path, assets)
    with TestClient(app2) as head2:
        assert head2.post("/login", data={"username": "studio", "password": "head-pw-1", "next": "/"}).status_code == 200
        assert head2.get("/api/devices/settings").json()["default_max_devices"] == 1
        assert head2.get("/api/tokens/clients/acme").json()["devices"]["max_devices"] == 1

