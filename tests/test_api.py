"""End-to-end API tests against the offline mock image provider."""

import base64
import io
import json
import time

import pytest
from fastapi.testclient import TestClient
from PIL import Image

import app.pipeline as pipeline_mod
from app.main import create_app
from app.schemas import Job, JobKind, JobStatus
from app.storage import JobStore, new_job_id, utcnow_iso
from tests.conftest import jersey_png, make_settings

TERMINAL = {"succeeded", "partial", "failed"}


@pytest.fixture(autouse=True)
def fast_retries(monkeypatch):
    monkeypatch.setattr(pipeline_mod, "RETRY_DELAYS_S", (0.01,))


@pytest.fixture
def client(tmp_path):
    with TestClient(create_app(make_settings(tmp_path))) as c:
        yield c


def wait_for(client: TestClient, job_id: str, timeout: float = 90) -> dict:
    deadline = time.monotonic() + timeout
    job: dict = {}
    while time.monotonic() < deadline:
        job = client.get(f"/api/jobs/{job_id}").json()
        if job["status"] in TERMINAL:
            return job
        time.sleep(0.1)
    raise AssertionError(f"job {job_id} did not finish: {job}")


def recreate(client: TestClient, options: dict | None = None, png: bytes | None = None):
    return client.post(
        "/api/recreate",
        files={"image": ("reference.png", png or jersey_png(), "image/png")},
        data={"options": json.dumps(options or {})},
    )


def design(client: TestClient, message: str, options: dict | None = None, **form):
    data = {"message": message, "options": json.dumps(options or {})}
    data.update({k: str(v) for k, v in form.items() if v is not None})
    return client.post("/api/design", data=data)


def test_config_in_demo_mode(client):
    cfg = client.get("/api/config").json()
    assert [p["name"] for p in cfg["providers"]] == ["mock"]
    assert cfg["default_provider"] == "mock"
    assert cfg["brief_writer_enabled"] is False and cfg["brief_writers"] == []
    for key in ("sports", "collars", "sleeves", "recreate_modes", "render_styles", "views", "vector_presets"):
        assert cfg["catalog"][key]
    assert cfg["defaults"]["recreate"]["mode"] == "pattern"
    assert cfg["defaults"]["design"]["view"] == "front_back"


def test_recreate_end_to_end_with_png_and_eps_exports(client):
    r = recreate(client, {"variants": 1, "resolution": "2K"})
    assert r.status_code == 202, r.text
    job = wait_for(client, r.json()["job_id"])
    assert job["status"] == "succeeded", job
    assert job["kind"] == "recreate" and job["inputs"] == ["input_1.png"]
    assert job["prompt"]["system"] and job["prompt"]["user"]
    v = job["variants"][0]
    assert v["status"] == "succeeded" and v["png"] and v["preview"] and v["raw"]
    assert v["palette"] and all(p["hex"].startswith("#") for p in v["palette"])

    png = client.get(f"/files/{job['id']}/{v['png']}")
    assert png.status_code == 200 and png.headers["content-type"] == "image/png"
    with Image.open(io.BytesIO(png.content)) as im:
        assert im.size == (v["width"], v["height"])
        assert round(im.info["dpi"][0]) == 300
    dl = client.get(f"/files/{job['id']}/{v['png']}", params={"download": 1})
    assert "attachment" in dl.headers["content-disposition"]
    assert client.get(f"/files/{job['id']}/{v['preview']}").headers["content-type"] == "image/webp"

    vec = client.post(f"/api/jobs/{job['id']}/variants/1/vectorize", json={"preset": "standard"})
    assert vec.status_code == 200, vec.text
    asset = vec.json()
    eps = client.get(f"/files/{job['id']}/{asset['eps']}")
    assert eps.headers["content-type"] == "application/postscript"
    assert eps.content.startswith(b"%!PS-Adobe-3.0 EPSF-3.0")
    assert eps.content.rstrip().endswith(b"%%EOF")
    svg = client.get(f"/files/{job['id']}/{asset['svg']}")
    assert svg.headers["content-type"].startswith("image/svg+xml") and b"viewBox" in svg.content
    assert "content-security-policy" in svg.headers
    assert svg.content.count(b'inkscape:groupmode="layer"') == asset["layers"] == asset["colors"] >= 1
    assert asset["anchors"] > 0
    pdf = client.get(f"/files/{job['id']}/{asset['pdf']}", params={"download": 1})
    assert pdf.status_code == 200 and pdf.headers["content-type"] == "application/pdf"
    assert "attachment" in pdf.headers["content-disposition"]
    assert pdf.content.startswith(b"%PDF-1.5") and pdf.content.rstrip().endswith(b"%%EOF")
    assert len(pdf.content) == asset["pdf_bytes"]
    again = client.post(f"/api/jobs/{job['id']}/variants/1/vectorize", json={"preset": "standard"}).json()
    assert again["eps"] == asset["eps"]  # cached

    raster = client.post(f"/api/jobs/{job['id']}/variants/1/vectorize", json={"preset": "raster"}).json()
    assert raster["svg"] is None and raster["pdf"] is None
    body = client.get(f"/files/{job['id']}/{raster['eps']}").content
    assert body.startswith(b"%!PS-Adobe-3.0 EPSF-3.0") and b"/FlateDecode" in body

    hybrid = client.post(f"/api/jobs/{job['id']}/variants/1/vectorize", json={"preset": "hybrid"}).json()
    assert hybrid["svg"] is None and hybrid["pdf"] is None
    hbody = client.get(f"/files/{job['id']}/{hybrid['eps']}").content
    assert hbody.startswith(b"%!PS-Adobe-3.0 EPSF-3.0") and b"/FlateDecode" in hbody
    assert client.post(f"/api/jobs/{job['id']}/variants/1/vectorize", json={"preset": "hybrid"}).json()["eps"] == hybrid["eps"]

    stored = client.get(f"/api/jobs/{job['id']}").json()
    assert set(stored["variants"][0]["vectors"]) == {"standard", "raster", "hybrid"}


def test_print_upscale_keeps_raw_and_enlarges_final(client):
    job = wait_for(client, recreate(client, {"resolution": "1K", "print_long_edge": 3000}).json()["job_id"])
    v = job["variants"][0]
    assert max(v["width"], v["height"]) == 3000
    assert max(v["raw_width"], v["raw_height"]) < 3000


def test_variants_seed_determinism(client):
    opts = {"variants": 2, "seed": 7, "resolution": "1K"}
    a = wait_for(client, recreate(client, opts).json()["job_id"])
    b = wait_for(client, recreate(client, opts).json()["job_id"])
    assert a["status"] == b["status"] == "succeeded"
    raw = lambda job, i: client.get(f"/files/{job['id']}/{job['variants'][i]['raw']}").content  # noqa: E731
    assert raw(a, 0) == raw(b, 0)  # same prompt + seed -> same image
    assert raw(a, 0) != raw(a, 1)  # variant 2 uses seed + 1


def test_failure_and_retry_hooks(client):
    failed = wait_for(client, recreate(client, {"notes": "[[mock:fail]]"}).json()["job_id"])
    assert failed["status"] == "failed" and failed["error"]
    assert failed["variants"][0]["status"] == "failed"
    retried = wait_for(client, recreate(client, {"notes": "[[mock:retry-once]]"}).json()["job_id"])
    assert retried["status"] == "succeeded"


def test_design_chat_new_then_refine(client):
    first = design(client, "Cricket jersey in maroon and gold with tiger stripes on the sleeves", {"resolution": "1K"})
    assert first.status_code == 202, first.text
    session_id = first.json()["session_id"]
    job1 = wait_for(client, first.json()["job_id"])
    assert job1["status"] == "succeeded"
    assert job1["session_id"] == session_id and job1["message"].startswith("Cricket jersey")
    assert any("AI designer" in w for w in job1["warnings"])  # no text model configured in tests

    second = design(
        client,
        "Make the collar gold",
        {"resolution": "1K"},
        session_id=session_id,
        parent_job_id=job1["id"],
        parent_variant=1,
    )
    assert second.status_code == 202, second.text
    job2 = wait_for(client, second.json()["job_id"])
    assert job2["status"] == "succeeded"
    assert job2["parent"] == {"job_id": job1["id"], "variant": 1}
    assert job2["session_id"] == session_id
    assert job2["aspect_ratio"] == job1["aspect_ratio"]  # canvas kept stable while refining

    listed = client.get("/api/jobs", params={"session_id": session_id}).json()
    assert [j["id"] for j in listed] == [job2["id"], job1["id"]]


def test_design_with_attachment(client):
    r = client.post(
        "/api/design",
        data={"message": "Use this crest colour scheme", "options": json.dumps({"resolution": "1K"})},
        files=[("attachments", ("crest.png", jersey_png((120, 120)), "image/png"))],
    )
    assert r.status_code == 202, r.text
    job = wait_for(client, r.json()["job_id"])
    assert job["inputs"] == ["attach_1.png"]
    assert client.get(f"/files/{job['id']}/attach_1.png").status_code == 200


def test_panels_with_a_turned_crop_and_a_full_sleeve(client):
    """A crop box turned for a jersey that lies at an angle, and the sleeve as a full sleeve (2026-12-06): the
    reference is cut upright from under the turned box, and the sleeve is made and written 24 x 28 in."""
    options = {"mode": "panels", "resolution": "1K", "front_crop": [0.25, 0.1, 0.75, 0.9], "front_crop_angle": 12.5,
               "sleeve_length": "full"}
    r = recreate(client, options, jersey_png((400, 500)))
    assert r.status_code == 202, r.text
    job = wait_for(client, r.json()["job_id"])
    assert job["status"] == "succeeded", job
    assert (job["options"]["front_crop_angle"], job["options"]["sleeve_length"]) == (12.5, "full")
    panels = {v["panel"]: v for v in job["variants"]}
    assert panels["sleeve"]["aspect_ratio"] == "6:7" and panels["front"]["aspect_ratio"] == "25:34"
    assert (panels["sleeve"]["width"], panels["sleeve"]["height"]) == (24 * 300, 28 * 300)
    assert (panels["front"]["width"], panels["front"]["height"]) == (25 * 300, 34 * 300)
    used = Image.open(io.BytesIO(client.get(f"/files/{job['id']}/input_1.png").content))
    assert used.size == (200, 400)  # the box's own size, upright: half the picture's width, four fifths of its height
    assert client.get(f"/files/{job['id']}/input_full.png").status_code == 200  # the upload it was cut from is kept
    assert "Image 2" not in panels["sleeve"]["prompt"]["user"]  # all full sleeves omit Image 2 to prevent front bleed

    # Both cropped and uncropped full sleeves (6:7 portrait) omit Image 2 so the front body never bleeds onto the
    # sleeve; half sleeves (12:7 landscape, cropped or uncropped) still keep Image 2 for colour/scale matching.
    r_own_full = client.post(
        "/api/recreate",
        files={
            "image": ("reference.png", jersey_png((400, 500)), "image/png"),
            "sleeve_image": ("sleeve.png", jersey_png((140, 420)), "image/png"),
        },
        data={"options": json.dumps({"mode": "panels", "resolution": "1K", "sleeve_length": "full"})},
    )
    assert r_own_full.status_code == 202, r_own_full.text
    own_full = wait_for(client, r_own_full.json()["job_id"])
    assert own_full["status"] == "succeeded" and "input_3.png" in own_full["inputs"]
    own_full_sleeve = next(v for v in own_full["variants"] if v["panel"] == "sleeve")
    assert (own_full_sleeve["aspect_ratio"], own_full_sleeve["width"], own_full_sleeve["height"]) == ("6:7", 24 * 300, 28 * 300)
    assert "Image 2" not in own_full_sleeve["prompt"]["user"]

    # Standard own-sleeve half sleeves omit front_raw.png (no torso bleed, parallel generation). Uncropped own
    # sleeves send only Image 1; cropped own sleeves also pass input_full_3.png as Image 2 context (and retry matches).
    r_own_half = client.post(
        "/api/recreate",
        files={
            "image": ("reference.png", jersey_png((400, 500)), "image/png"),
            "sleeve_image": ("sleeve.png", jersey_png((200, 240)), "image/png"),
        },
        data={"options": json.dumps({"mode": "panels", "resolution": "1K", "sleeve_length": "half"})},
    )
    assert r_own_half.status_code == 202, r_own_half.text
    own_half = wait_for(client, r_own_half.json()["job_id"])
    own_half_sleeve = next(v for v in own_half["variants"] if v["panel"] == "sleeve")
    assert (own_half_sleeve["aspect_ratio"], own_half_sleeve["width"], own_half_sleeve["height"]) == ("12:7", 24 * 300, 14 * 300)
    assert "Image 2" not in own_half_sleeve["prompt"]["user"]

    r_own_cropped = client.post(
        "/api/recreate",
        files={
            "image": ("reference.png", jersey_png((400, 500)), "image/png"),
            "sleeve_image": ("sleeve.png", jersey_png((400, 500)), "image/png"),
        },
        data={"options": json.dumps({
            "mode": "panels", "resolution": "1K", "sleeve_length": "half",
            "sleeve_crop": [0.6, 0.15, 0.95, 0.55], "sleeve_crop_angle": -65.0,
        })},
    )
    assert r_own_cropped.status_code == 202, r_own_cropped.text
    own_cropped = wait_for(client, r_own_cropped.json()["job_id"])
    assert own_cropped["status"] == "succeeded" and own_cropped["options"]["sleeve_crop_angle"] == -65.0
    assert client.get(f"/files/{own_cropped['id']}/input_full_3.png").status_code == 200
    own_cropped_sleeve = next(v for v in own_cropped["variants"] if v["panel"] == "sleeve")
    assert "Image 2" in own_cropped_sleeve["prompt"]["user"] and "Image 3" not in own_cropped_sleeve["prompt"]["user"]
    assert "already produced" not in own_cropped_sleeve["prompt"]["user"] and "finished front panel" not in own_cropped_sleeve["prompt"]["user"]

    # _retry_inputs on a cropped own-sleeve keeps the exact same inputs (input_3.png + input_full_3.png) and prompt.
    import asyncio
    from app.schemas import RecreateOptions

    mgr = client.app.state.manager
    saved_own = mgr.get(own_cropped["id"])
    retry_imgs, retry_prompt = asyncio.run(
        mgr._retry_inputs(saved_own, saved_own.variants[own_cropped_sleeve["index"] - 1], RecreateOptions.model_validate(saved_own.options))
    )
    assert [img.source for img in retry_imgs] == ["input_3.png", "input_full_3.png"]
    assert retry_prompt.user == own_cropped_sleeve["prompt"]["user"]

    # gradient_base cropped own half-sleeve keeps front_raw.png as Image 2 AND passes input_full_3.png as Image 3.
    r_grad_cropped = client.post(
        "/api/recreate",
        files={
            "image": ("reference.png", jersey_png((400, 500)), "image/png"),
            "sleeve_image": ("sleeve.png", jersey_png((400, 500)), "image/png"),
        },
        data={"options": json.dumps({
            "mode": "panels", "resolution": "1K", "sleeve_length": "half", "panel_style": "gradient_base",
            "sleeve_crop": [0.6, 0.15, 0.95, 0.55], "sleeve_crop_angle": 75.0,
        })},
    )
    assert r_grad_cropped.status_code == 202, r_grad_cropped.text
    grad_cropped = wait_for(client, r_grad_cropped.json()["job_id"])
    grad_sleeve = next(v for v in grad_cropped["variants"] if v["panel"] == "sleeve")
    assert "Image 2" in grad_sleeve["prompt"]["user"] and "Image 3" in grad_sleeve["prompt"]["user"]
    saved_grad = mgr.get(grad_cropped["id"])
    grad_retry_imgs, grad_retry_prompt = asyncio.run(
        mgr._retry_inputs(saved_grad, saved_grad.variants[grad_sleeve["index"] - 1], RecreateOptions.model_validate(saved_grad.options))
    )
    assert [img.source for img in grad_retry_imgs] == ["input_3.png", "front_raw.png", "input_full_3.png"]
    assert grad_retry_prompt.user == grad_sleeve["prompt"]["user"]

    # Sleeve-alone cropped job sends input_full.png as Image 2 context.
    r_sleeve_only = recreate(client, {
        "mode": "panels", "panels": ["sleeve"], "resolution": "1K",
        "front_crop": [0.6, 0.15, 0.95, 0.55], "front_crop_angle": 85.0,
    }, jersey_png((400, 500)))
    assert r_sleeve_only.status_code == 202, r_sleeve_only.text
    sleeve_only = wait_for(client, r_sleeve_only.json()["job_id"])
    assert sleeve_only["status"] == "succeeded" and "Image 2" in sleeve_only["variants"][0]["prompt"]["user"]
    saved_only = mgr.get(sleeve_only["id"])
    only_retry_imgs, only_retry_prompt = asyncio.run(
        mgr._retry_inputs(saved_only, saved_only.variants[0], RecreateOptions.model_validate(saved_only.options))
    )
    assert [img.source for img in only_retry_imgs] == ["input_1.png", "input_full.png"]
    assert only_retry_prompt.user == sleeve_only["variants"][0]["prompt"]["user"]

    # Uncropped whole-jersey half sleeves (no separate sleeve_image) still keep front_raw.png as Image 2.
    half = wait_for(client, recreate(client, {"mode": "panels", "resolution": "1K"}).json()["job_id"])
    sleeve = next(v for v in half["variants"] if v["panel"] == "sleeve")
    assert (sleeve["aspect_ratio"], sleeve["width"], sleeve["height"]) == ("12:7", 24 * 300, 14 * 300)  # as it always was
    assert "Image 2" in sleeve["prompt"]["user"]


@pytest.mark.parametrize(
    ("options", "status"),
    [("not json", 400), ("[1, 2]", 400), (json.dumps({"bogus": 1}), 422), (json.dumps({"mode": "nope"}), 422),
     (json.dumps({"front_crop_angle": 100}), 422), (json.dumps({"sleeve_crop_angle": -95}), 422),
     (json.dumps({"sleeve_length": "long"}), 422)],
)
def test_recreate_option_validation(client, options, status):
    r = client.post(
        "/api/recreate", files={"image": ("r.png", jersey_png(), "image/png")}, data={"options": options}
    )
    assert r.status_code == status


def test_upload_validation(client, tmp_path):
    r = client.post("/api/recreate", files={"image": ("r.png", b"definitely not an image", "image/png")})
    assert r.status_code == 400
    small = TestClient(create_app(make_settings(tmp_path / "small", max_upload_mb=1)))
    big = b"\x89PNG" + b"0" * (2 * 1024 * 1024)
    assert small.post("/api/recreate", files={"image": ("big.png", big, "image/png")}).status_code == 413


def test_design_validation(client):
    assert design(client, "   ").status_code == 400
    assert design(client, "hi", session_id="not-a-session").status_code == 400
    assert design(client, "hi", parent_job_id="../../etc").status_code == 400
    assert design(client, "hi", parent_job_id=new_job_id(), parent_variant=1).status_code == 404
    too_many = [("attachments", (f"a{i}.png", jersey_png((64, 64)), "image/png")) for i in range(4)]
    r = client.post("/api/design", data={"message": "hi", "options": "{}"}, files=too_many)
    assert r.status_code == 400


def test_lookup_errors(client):
    assert client.get("/api/jobs/20260101-000000-abcdef").status_code == 404
    assert client.get("/api/jobs/nope").status_code == 404
    assert client.get("/files/20260101-000000-abcdef/..%2Fjob.json").status_code == 404
    job = wait_for(client, recreate(client, {"resolution": "1K"}).json()["job_id"])
    assert client.get(f"/files/{job['id']}/job.json").status_code == 404  # metadata is not a downloadable file
    assert client.post(f"/api/jobs/{job['id']}/variants/9/vectorize", json={}).status_code == 404
    assert client.post(f"/api/jobs/{job['id']}/variants/1/vectorize", json={"preset": "x"}).status_code == 422


def test_prompt_preview(client):
    r = client.post("/api/prompt-preview", json={"kind": "recreate", "options": {}, "input_ratio": 0.8})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["system"] and body["user"] and body["aspect_ratio"] == "4:5"
    d = client.post("/api/prompt-preview", json={"kind": "design", "options": {}, "message": "Blue hoops"}).json()
    assert d["aspect_ratio"] == "16:9" and "Blue hoops" in d["user"]
    b = client.post("/api/prompt-preview", json={"kind": "brief", "options": {}, "message": "Blue hoops"}).json()
    assert b["system"] and "Blue hoops" in b["user"]
    bad = client.post("/api/prompt-preview", json={"kind": "design", "options": {"view": "sideways"}})
    assert bad.status_code == 422


def test_list_delete_and_index(client):
    job = wait_for(client, recreate(client, {"resolution": "1K"}).json()["job_id"])
    listed = client.get("/api/jobs", params={"kind": "recreate"}).json()
    assert listed[0]["id"] == job["id"] and listed[0]["preview"]
    assert client.delete(f"/api/jobs/{job['id']}").status_code == 204
    assert client.get(f"/api/jobs/{job['id']}").status_code == 404
    assert client.delete(f"/api/jobs/{job['id']}").status_code == 404
    index = client.get("/")
    assert index.status_code == 200 and "text/html" in index.headers["content-type"]


def test_rate_limit(tmp_path):
    with TestClient(create_app(make_settings(tmp_path, rate_limit_per_hour=1))) as c:
        assert recreate(c, {"resolution": "1K"}).status_code == 202
        limited = recreate(c, {"resolution": "1K"})
        assert limited.status_code == 429 and int(limited.headers["retry-after"]) > 0


def test_login_page_protects_app(tmp_path):
    with TestClient(create_app(make_settings(tmp_path, app_password="pw"))) as c:
        assert c.get("/api/config").status_code == 401
        assert c.get("/", follow_redirects=False).headers["location"] == "/login?next=%2F"
        assert c.post("/login", data={"username": "studio", "password": "nope", "next": "/"}).status_code == 401
        ok = c.post("/login", data={"username": "studio", "password": "pw", "next": "//evil.example"}, follow_redirects=False)
        assert ok.status_code == 303 and ok.headers["location"] == "/"  # no open redirect
        assert c.get("/api/config").json()["login_enabled"] is True
        assert c.get("/api/health").status_code == 200


def test_interrupted_jobs_marked_failed_on_startup(tmp_path):
    settings = make_settings(tmp_path)
    store = JobStore(settings.output_dir)
    now = utcnow_iso()
    stuck = Job(id=new_job_id(), kind=JobKind.RECREATE, status=JobStatus.RUNNING, created_at=now, updated_at=now, options={})
    store.save(stuck)
    with TestClient(create_app(settings)) as c:
        job = c.get(f"/api/jobs/{stuck.id}").json()
    assert job["status"] == "failed" and "restarted" in job["error"]


def test_plugin_update_routes(tmp_path):
    import hashlib
    import json

    settings = make_settings(tmp_path, app_password="pw", demo_password="demo", partner_password="part")
    pdir = settings.output_dir / "plugin"
    with TestClient(create_app(settings)) as c:
        assert c.post("/login", data={"username": "demo", "password": "demo", "next": "/customerep"}).status_code == 200
        assert c.get("/api/plugin/latest").json() == {"available": False}
        assert c.get("/api/plugin/update").status_code == 404
        assert c.get("/api/plugin/download").status_code == 404

        pdir.mkdir(parents=True, exist_ok=True)
        upd_bytes = b"\x1f\x8b\x08\x00test-update"
        zip_bytes = b"PK\x03\x04test-zip"
        (pdir / "update.json.gz").write_bytes(upd_bytes)
        (pdir / "PatternSeer-0.9.0.beta2.zip").write_bytes(zip_bytes)
        meta = {
            "version": "0.9.0.beta2",
            "zip_name": "PatternSeer-0.9.0.beta2.zip",
            "zip_sha256": hashlib.sha256(zip_bytes).hexdigest(),
            "zip_bytes": len(zip_bytes),
            "update_sha256": hashlib.sha256(upd_bytes).hexdigest(),
            "update_bytes": len(upd_bytes),
        }
        (pdir / "latest.json").write_text(json.dumps(meta), encoding="utf-8")

        got = c.get("/api/plugin/latest")
        assert got.status_code == 200 and got.json()["available"] is True and got.json()["version"] == "0.9.0.beta2"
        assert c.get("/api/plugin/update").content == upd_bytes
        dl = c.get("/api/plugin/download")
        assert dl.status_code == 200 and dl.content == zip_bytes

        bad = dict(meta, zip_name="../escape.zip")
        (pdir / "latest.json").write_text(json.dumps(bad), encoding="utf-8")
        assert c.get("/api/plugin/latest").json() == {"available": False}

    # Auth enforcement: anonymous 401, partner 403
    with TestClient(create_app(settings)) as anon:
        assert anon.get("/api/plugin/latest").status_code == 401
    with TestClient(create_app(settings)) as part:
        part.post("/login", data={"username": "partner", "password": "part", "next": "/partner-dashboard"}, follow_redirects=False)
        assert part.get("/api/plugin/latest").status_code == 403


def test_naam_sheet_rows_and_custom_row_id(tmp_path):
    import json
    from app import sheets

    cols = set(sheets.COLUMNS)
    web_order = {
        "id": "20261212-100000-aaaaaa",
        "scope": "client-acme",
        "created_at": "2026-12-12T10:00:00+00:00",
        "status": "done",
        "title": "Demo FC",
        "design": {"job_id": "20261212-090000-bbbbbb", "panels": ["front", "back"]},
        "spec": {
            "pieces": ["front", "back"],
            "front_number": True,
            "pdf": True,
            "eps": False,
            "dpi": 150,
            "pattern_set": "jersey",
            "layout": {"mode": "face", "sheet_width": 64},
        },
        "summary": {"players": 12, "by_size": [{"size": "M", "count": 6}, {"size": "L", "count": 6}], "pages": 3},
        "pdf_file": "naam-nambar-pdf.zip",
        "eps_file": None,
        "problems": [{"level": "warning", "text": "Long name on player 2"}],
        "error": None,
    }
    web_row = sheets.naam_order_row(web_order, customer="Acme Sports")
    assert set(web_row) <= cols
    assert web_row["Event"] == "Naam-Nambar order done"
    assert web_row["Login"] == "Client (acme)"
    assert web_row["Customer"] == "Acme Sports"
    assert web_row["Client ID"] == "acme"
    assert web_row["Type"] == "Naam-Nambar Tool"
    assert web_row["Status"] == "Done"
    assert web_row["Tokens charged"] == 0 and web_row["Real cost (USD)"] == 0 and web_row["API calls"] == 0
    assert web_row["Resolution"] == "150 DPI"
    assert web_row["Output files"] == "naam-nambar-pdf.zip"
    assert web_row["Warnings"] == "Long name on player 2"

    ill_failed = {
        "id": "20261212-100500-cccccc",
        "scope": "demo",
        "created_at": "2026-12-12T10:05:00+00:00",
        "status": "failed",
        "made_in": "illustrator",
        "title": "City FC",
        "design": {"job_id": "", "panels": ["back", "front"]},
        "spec": {"pieces": ["front", "back"], "layout": {"mode": "face", "sheet_width": 64}, "pattern_set": "jersey"},
        "summary": {"players": 1},
        "formats": ["AI"],
        "files": 1,
        "problems": [],
        "error": "Illustrator could not save",
    }
    ill_row = sheets.naam_order_row(ill_failed)
    assert set(ill_row) <= cols
    assert ill_row["Event"] == "Naam-Nambar Illustrator failed"
    assert ill_row["Login"] == "Demo" and ill_row["Client ID"] == ""
    assert ill_row["Type"] == "Naam-Nambar Tool (Illustrator)"
    assert ill_row["Resolution"] == "Vector (Illustrator)"
    assert ill_row["Status"] == "Failed" and ill_row["Errors"] == "Illustrator could not save"
    assert ill_row["Tokens charged"] == "" and ill_row["Took (s)"] == ""

    read_ok = {
        "id": "20261212-101000-dddddd",
        "at": "2026-12-12T10:10:00+00:00",
        "finished_at": "2026-12-12T10:10:02+00:00",
        "scope": "client-acme",
        "model": "gpt-6-luna",
        "ok": True,
        "seconds": 2.34,
        "lines": 5,
        "players": 4,
        "cost_usd": 0.00048,
    }
    read_ok_row = sheets.naam_reading_row(read_ok, customer="Acme Sports", notes=["Note 1"])
    assert set(read_ok_row) <= cols
    assert read_ok_row["Event"] == "Naam-Nambar list read"
    assert read_ok_row["Status"] == "Done" and read_ok_row["Took (s)"] == 2.3
    assert read_ok_row["Real cost (USD)"] == 0.00048 and read_ok_row["AI designer cost (USD)"] == 0.00048
    assert read_ok_row["API calls"] == 1 and read_ok_row["Calls of unknown cost"] == 0
    assert read_ok_row["What was asked"] == "4 players from 5 lines"
    assert read_ok_row["Warnings"] == "Note 1"
    assert not ({"Client's message", "Design brief"} & set(read_ok_row))

    read_bad = {
        "id": "20261212-101100-eeeeee",
        "at": "2026-12-12T10:11:00+00:00",
        "finished_at": "2026-12-12T10:11:01+00:00",
        "scope": "studio",
        "model": "gpt-6-luna",
        "ok": False,
        "seconds": 1.0,
        "lines": 1,
        "players": 0,
        "cost_usd": None,
        "error": "Model refused",
    }
    read_bad_row = sheets.naam_reading_row(read_bad)
    assert set(read_bad_row) <= cols
    assert read_bad_row["Event"] == "Naam-Nambar list failed" and read_bad_row["Login"] == "Head admin"
    assert read_bad_row["Real cost (USD)"] == "" and read_bad_row["Calls of unknown cost"] == 1
    assert read_bad_row["Errors"] == "Model refused"

    slog = sheets.SheetLog(tmp_path, "", "", "mac")
    slog.enqueue(web_row, row_id=f"mac-naam-order-{web_order['id']}")
    stored = json.loads((tmp_path / sheets.OUTBOX).read_text(encoding="utf-8").splitlines()[0])
    assert stored["Row ID"] == f"mac-naam-order-{web_order['id']}" and stored["Machine"] == "mac"

    script = sheets.script_text("test-secret")
    assert f"const VERSION = {sheets.SCRIPT_VERSION};" in script
    assert "const TOKEN_TAB = 'Tokens';" in script and "function syncTokens(" in script
    assert '"test-secret"' in script and "__SECRET__" not in script


def test_token_prices_editable_and_persisted(tmp_path):
    import json
    from app import tokens

    # Without client_assets/tokens.json, tokens are off and editing returns 409.
    off_settings = make_settings(tmp_path / "off", app_password="pw")
    with TestClient(create_app(off_settings)) as c:
        assert c.post("/login", data={"username": "studio", "password": "pw", "next": "/"}).status_code == 200
        r = c.post("/api/tokens/prices", json={"front": 50, "back_picture": 35, "back_same": 0, "sleeve": 25})
        assert r.status_code == 409

    # With client_assets/tokens.json, head admin can edit prices, partner/demo/anon cannot.
    assets = tmp_path / "client_assets"
    assets.mkdir(parents=True, exist_ok=True)
    (assets / "tokens.json").write_text(json.dumps({
        "prices": {"front": 40, "back_picture": 30, "back_same": 0, "sleeve": 30, "design": 75},
    }), encoding="utf-8")
    settings = make_settings(tmp_path, client_assets_dir=assets, app_password="pw", demo_password="demo", partner_password="part")

    with TestClient(create_app(settings)) as anon:
        assert anon.post("/api/tokens/prices", json={"front": 50, "back_picture": 35, "back_same": 0, "sleeve": 25}).status_code == 401

    with TestClient(create_app(settings)) as part:
        assert part.post("/login", data={"username": "partner", "password": "part", "next": "/partner-dashboard"}).status_code == 200
        assert part.post("/api/tokens/prices", json={"front": 50, "back_picture": 35, "back_same": 0, "sleeve": 25}).status_code == 403

    with TestClient(create_app(settings)) as demo:
        assert demo.post("/login", data={"username": "demo", "password": "demo", "next": "/customerep"}).status_code == 200
        assert demo.post("/api/tokens/prices", json={"front": 50, "back_picture": 35, "back_same": 0, "sleeve": 25}).status_code == 403

    with TestClient(create_app(settings)) as admin:
        assert admin.post("/login", data={"username": "studio", "password": "pw", "next": "/supreme-dashboard"}).status_code == 200
        # Invalid values rejected (negative, bool, float).
        assert admin.post("/api/tokens/prices", json={"front": -1, "back_picture": 30, "back_same": 0, "sleeve": 30}).status_code == 422
        assert admin.post("/api/tokens/prices", json={"front": True, "back_picture": 30, "back_same": 0, "sleeve": 30}).status_code == 422
        assert admin.post("/api/tokens/prices", json={"front": 12.5, "back_picture": 30, "back_same": 0, "sleeve": 30}).status_code == 422

        # Save count-based multi-panel bundle prices (keeping design untouched and syncing legacy per-panel fields).
        saved = admin.post(
            "/api/tokens/prices",
            json={"job_1_panel": 45, "job_2_panels": 80, "job_3_panels": 110, "back_same": 5},
        )
        assert saved.status_code == 200, saved.text
        body = saved.json()
        assert body["enabled"] is True and body["updated_at"]
        assert body["prices"] == {
            "front": 45, "back_picture": 35, "back_same": 5, "sleeve": 30, "design": 75,
            "job_1_panel": 45, "job_2_panels": 80, "job_3_panels": 110,
        }

        # Immediate reflection in admin usage and partner/supreme client overview.
        usage = admin.get("/api/admin/usage").json()
        assert usage["tokens"]["prices"] == body["prices"]
        assert usage["tokens"]["prices_updated_at"] == body["updated_at"]
        clients_overview = admin.get("/api/tokens/clients").json()
        assert clients_overview["prices"] == body["prices"]

        # Saving legacy panel prices also derives coherent bundle tiers (40 / 70 / 100).
        saved2 = admin.post("/api/tokens/prices", json={"front": 40, "back_picture": 30, "back_same": 0, "sleeve": 30, "design": 80})
        assert saved2.status_code == 200
        assert saved2.json()["prices"] == {
            "front": 40, "back_picture": 30, "back_same": 0, "sleeve": 30, "design": 80,
            "job_1_panel": 40, "job_2_panels": 70, "job_3_panels": 100,
        }

    # Persists in <output_dir>/token_prices.json across restarts and governs count-based bundle charges.
    override_file = settings.output_dir / tokens.PRICES_OVERRIDE
    assert override_file.is_file()
    with TestClient(create_app(settings)) as restarted:
        assert restarted.post("/login", data={"username": "studio", "password": "pw", "next": "/supreme-dashboard"}).status_code == 200
        assert restarted.get("/api/tokens/clients").json()["prices"] == {
            "front": 40, "back_picture": 30, "back_same": 0, "sleeve": 30, "design": 80,
            "job_1_panel": 40, "job_2_panels": 70, "job_3_panels": 100,
        }

    from types import SimpleNamespace
    book = tokens.TokenBook(settings.output_dir, tokens.load_prices(assets))
    book.add("acme", 400, "opening", "studio")

    # 1 AI panel (Back own picture alone) = 40 (not 30)
    assert book.prices.cost_of(["back_picture"]) == 40
    back_only = SimpleNamespace(
        id="20261215-000001-aaaaaa",
        kind="recreate",
        client="acme",
        charge_variants=[1],
        options={"panels": ["back"], "back": "image"},
        variants=[SimpleNamespace(index=1, panel="back", source="image", status="succeeded")],
    )
    assert [c["tokens"] for c in book.settle(back_only)] == [-40]
    assert book.balance("acme") == 360

    # 2 AI panels + free Back copy (Front + Back copy + Sleeve) = 70 (40 + 0 + 30)
    assert book.prices.cost_of(["front", "back_same", "sleeve"]) == 70
    two_plus_copy = SimpleNamespace(
        id="20261215-000002-bbbbbb",
        kind="recreate",
        client="acme",
        charge_variants=[1, 2, 3],
        options={"panels": ["front", "back", "sleeve"], "back": "mirror"},
        variants=[
            SimpleNamespace(index=1, panel="front", source=None, status="succeeded"),
            SimpleNamespace(index=2, panel="back", source="mirror", status="succeeded"),
            SimpleNamespace(index=3, panel="sleeve", source=None, status="succeeded"),
        ],
    )
    assert [c["tokens"] for c in book.settle(two_plus_copy)] == [-40, 0, -30]
    assert book.balance("acme") == 290

    # 3 AI panels: partial failure (2 succeeded = 70), then retry of 3rd panel charges marginal 30 -> total 100
    assert book.prices.cost_of(["front", "back_picture", "sleeve"]) == 100
    full_job = SimpleNamespace(
        id="20261215-000003-cccccc",
        kind="recreate",
        client="acme",
        charge_variants=[1, 2, 3],
        options={"panels": ["front", "back", "sleeve"], "back": "image"},
        variants=[
            SimpleNamespace(index=1, panel="front", source=None, status="succeeded"),
            SimpleNamespace(index=2, panel="back", source="image", status="succeeded"),
            SimpleNamespace(index=3, panel="sleeve", source=None, status="failed"),
        ],
    )
    assert [c["tokens"] for c in book.settle(full_job)] == [-40, -30]
    assert book.charged_ai_panels(full_job.id) == 2
    assert book.prices.cost_of(["sleeve"], prior_ai_panels=2) == 30
    full_job.variants[2].status = "succeeded"
    assert [c["tokens"] for c in book.settle(full_job)] == [-30]
    assert book.balance("acme") == 190

    # Corrupted override file safely falls back to client_assets/tokens.json without crashing.
    override_file.write_text("{bad json", encoding="utf-8")
    fallback = tokens.TokenBook(settings.output_dir, tokens.load_prices(assets))
    assert fallback.prices.as_dict() == {
        "front": 40, "back_picture": 30, "back_same": 0, "sleeve": 30, "design": 75,
        "job_1_panel": 40, "job_2_panels": 70, "job_3_panels": 100,
    }


def test_pricing_pages_and_model_studio_only(tmp_path):
    """Both /pricing-partner and /pricing-customer (and /api/admin/pricing-model) require the studio login only,
    persist edits across restarts, validate bad values, and are never exposed via /static/."""
    from app.pricing_model import DEFAULT_PRICING_MODEL, PRICING_MODEL_FILE

    from PIL import Image

    assets = tmp_path / "assets"
    assets.mkdir()
    Image.new("RGB", (8, 8), (29, 78, 216)).save(assets / "logo.png")
    (assets / "clients.json").write_text(
        json.dumps({
            "clients": [{
                "slug": "acme",
                "name": "Acme",
                "colors": {"primary": "#1d4ed8", "secondary": "#0ea5e9", "tertiary": "#047857"},
                "logo": "logo.png",
                "login": {"username": "acme", "password": "cpw"},
            }]
        }),
        encoding="utf-8",
    )
    settings = make_settings(
        tmp_path,
        app_username="studio",
        app_password="pw",
        partner_username="partner",
        partner_password="ppw",
        demo_username="demo",
        demo_password="dpw",
        client_assets_dir=assets,
    )

    with TestClient(create_app(settings)) as anon:
        for page in ("/pricing-partner", "/pricing-customer"):
            r = anon.get(page, follow_redirects=False)
            assert r.status_code == 303 and r.headers["location"].startswith("/login?next=")
        assert anon.get("/api/admin/pricing-model").status_code == 401
        assert anon.put("/api/admin/pricing-model", json={"combo_price": 5200}).status_code == 401
        assert anon.post("/api/admin/pricing-model/reset").status_code == 401

    for uname, upw, expected_redirect in (
        ("partner", "ppw", "/partner-dashboard"),
        ("demo", "dpw", "/customerep"),
        ("acme", "cpw", "/client_acme"),
    ):
        with TestClient(create_app(settings)) as other:
            assert other.post("/login", data={"username": uname, "password": upw, "next": "/"}).status_code == 200
            for page in ("/pricing-partner", "/pricing-customer"):
                r = other.get(page, follow_redirects=False)
                assert r.status_code == 303 and r.headers["location"] == expected_redirect
            assert other.get("/api/admin/pricing-model").status_code == 403
            assert other.put("/api/admin/pricing-model", json={"combo_price": 5200}).status_code == 403
            assert other.post("/api/admin/pricing-model/reset").status_code == 403
            # Private HTML files are NOT inside /static/.
            assert other.get("/static/pricing-partner.html").status_code == 404
            assert other.get("/static/pricing-customer.html").status_code == 404

    with TestClient(create_app(settings)) as admin:
        assert admin.post("/login", data={"username": "studio", "password": "pw", "next": "/supreme-dashboard"}).status_code == 200
        p1 = admin.get("/pricing-partner")
        p2 = admin.get("/pricing-customer")
        assert p1.status_code == 200 and "Partner Pricing" in p1.text and "/pricing-customer" in p1.text
        assert p2.status_code == 200 and "কাস্টমার প্রাইসিং" in p2.text

        initial = admin.get("/api/admin/pricing-model")
        assert initial.status_code == 200
        d = initial.json()
        assert d["nnt_price"] == 3500 and d["combo_price"] == 6500 and d["combo_tokens"] == 3000
        assert d["base_devices"] == 2 and d["extra_device_price"] == 1000
        assert d["extra_device_pack_qty"] == 3 and d["extra_device_pack_price"] == 2500
        assert d["free_device_swap_months"] == 3 and d["trial_price"] == 500 and d["trial_devices"] == 1
        assert d["mix_combo_pct"] == 60 and d["mix_nnt_pct"] == 40
        assert d["trial_upgrade_credit"] is True
        by_id = {row["id"]: row for row in d["fixed_expenses"]}
        assert by_id["rd"]["usd"] == 50.0 and by_id["reservoir"]["usd"] == 25.0 and by_id["illustrator"]["usd"] == 30.0
        assert round(sum(row["usd"] for row in d["fixed_expenses"]), 2) == 115.5

        # Reject invalid values cleanly
        assert admin.put("/api/admin/pricing-model", json={"combo_price": -100}).status_code == 422
        assert admin.put("/api/admin/pricing-model", json={"base_devices": 0}).status_code == 422
        assert admin.put("/api/admin/pricing-model", json={"trial_upgrade_credit": "yes"}).status_code == 422
        assert admin.put("/api/admin/pricing-model", json={"fixed_expenses": "bad"}).status_code == 422
        assert admin.put("/api/admin/pricing-model", json={"fixed_expenses": [{"name": "Ads", "usd": -5}]}).status_code == 422

        # Save edits including extra device seat pricing, deleting a fixed expense, and adding a custom one
        custom_expenses = [row for row in d["fixed_expenses"] if row["id"] != "reservoir"]
        custom_expenses.append({"id": "ads", "name": "Facebook Ads", "hint": "Monthly promo", "usd": 40.0})
        saved = admin.put(
            "/api/admin/pricing-model",
            json={
                "combo_price": 6800,
                "nnt_price": 3700,
                "extra_device_price": 1200,
                "fixed_expenses": custom_expenses,
                "trial_upgrade_credit": False,
            },
        )
        assert saved.status_code == 200
        sb = saved.json()
        assert sb["combo_price"] == 6800 and sb["nnt_price"] == 3700 and sb["extra_device_price"] == 1200
        assert sb["trial_upgrade_credit"] is False and sb["updated_at"]
        assert [r["id"] for r in sb["fixed_expenses"]] == ["prod_server", "domain", "rd", "illustrator", "other", "ads"]
        assert round(sum(r["usd"] for r in sb["fixed_expenses"]), 2) == 130.5

    # Persists across app restarts in outputs/pricing_model.json
    model_file = settings.output_dir / PRICING_MODEL_FILE
    assert model_file.is_file()
    with TestClient(create_app(settings)) as restarted:
        assert restarted.post("/login", data={"username": "studio", "password": "pw", "next": "/supreme-dashboard"}).status_code == 200
        reloaded = restarted.get("/api/admin/pricing-model").json()
        assert reloaded["combo_price"] == 6800 and reloaded["extra_device_price"] == 1200 and reloaded["trial_upgrade_credit"] is False
        assert [r["id"] for r in reloaded["fixed_expenses"]] == ["prod_server", "domain", "rd", "illustrator", "other", "ads"]

        reset = restarted.post("/api/admin/pricing-model/reset")
        assert reset.status_code == 200
        rb = reset.json()
        assert rb["combo_price"] == DEFAULT_PRICING_MODEL["combo_price"]
        assert rb["nnt_price"] == DEFAULT_PRICING_MODEL["nnt_price"]
        assert len(rb["fixed_expenses"]) == 6 and rb["trial_upgrade_credit"] is True

    # v1 saved pricing_model.json migrates cleanly to v2 defaults while keeping custom fixed_expenses & contact_phone.
    from app.pricing_model import PricingModelStore
    model_file.write_text(json.dumps({
        "values": {
            "nnt_price": 2500,
            "combo_price": 4500,
            "ai_price": 3500,
            "contact_phone": "01700000000",
            "fixed_expenses": [{"id": "rd", "name": "R&D", "hint": "", "usd": 121.0}],
        },
        "updated_at": "2026-12-14T00:00:00Z",
    }), encoding="utf-8")
    migrated = PricingModelStore(settings.output_dir).get()
    assert migrated["nnt_price"] == 3500 and migrated["combo_price"] == 6500 and migrated["combo_tokens"] == 3000
    assert migrated["extra_device_price"] == 1000 and migrated["contact_phone"] == "01700000000"
    assert migrated["fixed_expenses"] == [{"id": "rd", "name": "R&D", "hint": "", "usd": 121.0}]



def test_panel_style_gradient_modes_and_prompt_selection(tmp_path):
    from app.prompts import build_panel_prompt
    from app.schemas import RecreateOptions

    std = build_panel_prompt(
        RecreateOptions(mode="panels", panels=["front"], panel_style="standard"),
        panel="front", aspect_ratio="25:34", has_front_reference=False,
    )
    gfull = build_panel_prompt(
        RecreateOptions(mode="panels", panels=["front"], panel_style="gradient_full"),
        panel="front", aspect_ratio="25:34", has_front_reference=False,
    )
    gbase = build_panel_prompt(
        RecreateOptions(mode="panels", panels=["front"], panel_style="gradient_base"),
        panel="front", aspect_ratio="25:34", has_front_reference=False,
    )
    assert std == gfull  # standard and gradient_full share the exact untouched standard prompt
    assert gbase != std
    assert "gradient" in gbase.user.lower() and "tonal" in gbase.user.lower()

    settings = make_settings(tmp_path, prepare_downloads=True)
    with TestClient(create_app(settings)) as c:
        for style in ("gradient_full", "gradient_base"):
            r = c.post(
                "/api/recreate",
                files={"image": ("ref.png", jersey_png((200, 260)), "image/png")},
                data={"options": json.dumps({"mode": "panels", "panels": ["front", "back"], "panel_style": style, "resolution": "1K"})},
            )
            assert r.status_code == 202, r.text
            job_id = r.json()["job_id"]
            job = wait_for(c, job_id)
            assert job["status"] == "succeeded", job
            assert job["options"]["panel_style"] == style

        bad = c.post(
            "/api/recreate",
            files={"image": ("ref.png", jersey_png((200, 260)), "image/png")},
            data={"options": json.dumps({"mode": "panels", "panel_style": "unknown"})},
        )
        assert bad.status_code in (400, 422)


def test_feature_names_live_sync_and_auth(tmp_path) -> None:
    """Head admin edits feature names -> reflected in /api/feature-names (CORS) & /api/config; partner/demo cannot edit."""
    settings = make_settings(
        tmp_path,
        app_password="studio-secret",
        demo_password="demo-secret",
        partner_password="partner-secret",
    )
    with TestClient(create_app(settings)) as c:
        # Public read with CORS header & no-store (offline HTML manuals sync without login)
        pub = c.get("/api/feature-names")
        assert pub.status_code == 200
        assert pub.headers.get("access-control-allow-origin") == "*"
        assert pub.headers.get("cache-control") == "no-store"
        assert pub.json()["tool1_en"] == "Image → HD Panel"
        assert pub.json()["tool2_en"] == "Panel → Full Team Print"

        # Unauthenticated PUT rejected
        assert c.put("/api/admin/feature-names", json={"tool1_en": "X"}).status_code == 401

        # Partner cannot edit
        assert c.post("/login", data={"username": "partner", "password": "partner-secret"}, follow_redirects=False).status_code == 303
        assert c.put("/api/admin/feature-names", json={"tool1_en": "X", "tool1_bn": "X", "tool2_en": "Y", "tool2_bn": "Y"}).status_code == 403

        # Studio head admin saves custom names -> reflected in /api/feature-names & /api/config
        assert c.post("/login", data={"username": "studio", "password": "studio-secret"}, follow_redirects=False).status_code == 303
        saved = c.put(
            "/api/admin/feature-names",
            json={"tool1_en": "HDify", "tool1_bn": "এইচডি-ফাই", "tool2_en": "Rollify", "tool2_bn": "রোলিফাই"},
        )
        assert saved.status_code == 200, saved.text
        assert saved.json()["tool1_en"] == "HDify"
        assert saved.json()["updated_at"]

        cfg = c.get("/api/config")
        assert cfg.status_code == 200
        assert cfg.json()["feature_names"] == {
            "tool1_en": "HDify",
            "tool1_bn": "এইচডি-ফাই",
            "tool2_en": "Rollify",
            "tool2_bn": "রোলিফাই",
        }

        # Partial PUT preserves existing saved names for omitted keys
        partial = c.put("/api/admin/feature-names", json={"tool1_en": "HDify Pro"})
        assert partial.status_code == 200
        assert partial.json()["tool1_en"] == "HDify Pro"
        assert partial.json()["tool1_bn"] == "এইচডি-ফাই"
        assert partial.json()["tool2_en"] == "Rollify"
        assert partial.json()["tool2_bn"] == "রোলিফাই"

        # Control-char-only values on disk do not overwrite defaults on reload
        from app.feature_names import FeatureNamesStore
        (settings.output_dir / "feature_names.json").write_text(
            json.dumps({"tool1_en": "\x00\x07  ", "tool2_en": "  Custom   Name  "}), encoding="utf-8"
        )
        reloaded = FeatureNamesStore(settings.output_dir).public()
        assert reloaded["tool1_en"] == "Image → HD Panel"
        assert reloaded["tool2_en"] == "Custom Name"

        # Validation rejects empty name
        assert c.put("/api/admin/feature-names", json={"tool1_en": "  ", "tool1_bn": "a", "tool2_en": "b", "tool2_bn": "c"}).status_code == 422

        # Reset restores defaults
        rst = c.post("/api/admin/feature-names/reset")
        assert rst.status_code == 200
        assert rst.json()["tool1_en"] == "Image → HD Panel"
        assert c.get("/api/config").json()["feature_names"]["tool2_bn"] == "প্যানেল → ফুল টিম প্রিন্ট"


def test_documents_manuals_routes_auth(tmp_path, monkeypatch) -> None:
    """Bangla HTML & PDF manuals are accessible to signed-in clients, demo, partner, and Head Admin; never logged-out or closed."""
    import app.main as main_mod

    manuals_dir = tmp_path / "manuals"
    manuals_dir.mkdir()
    (manuals_dir / "image_to_hd_panel_manual_bn.html").write_text(
        "<!doctype html><html><body data-manual-key=\"tool1_bn\">Tool1 Manual</body></html>", encoding="utf-8"
    )
    (manuals_dir / "panel_to_full_team_print_manual_bn.html").write_text(
        "<!doctype html><html><body data-manual-key=\"tool2_bn\">Tool2 Manual</body></html>", encoding="utf-8"
    )
    (manuals_dir / "image_to_hd_panel_manual_bn.pdf").write_bytes(b"%PDF-1.4\nTool1 PDF\n%%EOF\n")
    (manuals_dir / "panel_to_full_team_print_manual_bn.pdf").write_bytes(b"%PDF-1.4\nTool2 PDF\n%%EOF\n")
    monkeypatch.setattr(main_mod, "MANUALS_DIR", manuals_dir)

    settings = make_settings(
        tmp_path,
        app_password="studio-secret",
        demo_password="demo-secret",
        partner_password="partner-secret",
    )
    with TestClient(create_app(settings)) as c:
        # Unauthenticated redirects to login for both HTML and PDF manuals
        r = c.get("/manuals/tool1", follow_redirects=False)
        assert r.status_code == 303
        assert r.headers["location"] == "/login?next=%2Fmanuals%2Ftool1"
        r_pdf = c.get("/manuals/tool1.pdf", follow_redirects=False)
        assert r_pdf.status_code == 303
        assert r_pdf.headers["location"] == "/login?next=%2Fmanuals%2Ftool1.pdf"

        # Client login routes allow both HTML and PDF manuals (and block unknown keys)
        from app.security import _allows, client_routes
        assert _allows(client_routes("amfg"), "GET", "/manuals/tool1")
        assert _allows(client_routes("amfg"), "GET", "/manuals/tool2")
        assert _allows(client_routes("amfg"), "GET", "/manuals/tool1.pdf")
        assert _allows(client_routes("amfg"), "GET", "/manuals/tool2.pdf")
        assert not _allows(client_routes("amfg"), "GET", "/manuals/other")
        assert not _allows(client_routes("amfg"), "GET", "/manuals/other.pdf")

        # Demo login can open HTML and download PDF manuals, and unknown keys redirect to /customerep
        assert c.post("/login", data={"username": "demo", "password": "demo-secret"}, follow_redirects=False).status_code == 303
        d1 = c.get("/manuals/tool1")
        assert d1.status_code == 200
        assert "Tool1 Manual" in d1.text
        d2_pdf = c.get("/manuals/tool2.pdf?download=1")
        assert d2_pdf.status_code == 200
        assert d2_pdf.headers["content-type"] == "application/pdf"
        assert "attachment" in d2_pdf.headers.get("content-disposition", "")
        assert "panel_to_full_team_print_manual_bn.pdf" in d2_pdf.headers.get("content-disposition", "")
        assert d2_pdf.content.startswith(b"%PDF-1.4")
        d_bad = c.get("/manuals/other", follow_redirects=False)
        assert d_bad.status_code == 303
        assert d_bad.headers["location"] == "/customerep"

        # Real customer login can open both HTML and PDF manuals on Customer Dashboard
        assert c.post("/login", data={"username": "studio", "password": "studio-secret"}, follow_redirects=False).status_code == 303
        mk = c.post(
            "/api/clients",
            data={"name": "Manual Shop", "phone": "01711001100", "slug": "manualshop"},
            files={"logo": ("logo.png", jersey_png((200, 200)), "image/png")},
        )
        assert mk.status_code == 201, mk.text
        cred = mk.json()["client"]
        c.cookies.clear()
        cl_next = c.post(
            "/login",
            data={"username": cred["username"], "password": cred["password"], "next": "/manuals/tool1.pdf"},
            follow_redirects=False,
        )
        assert cl_next.status_code == 303
        assert cl_next.headers["location"] == "/manuals/tool1.pdf"
        assert c.get("/manuals/tool1").status_code == 200
        cl_pdf = c.get("/manuals/tool1.pdf")
        assert cl_pdf.status_code == 200
        assert cl_pdf.headers["content-type"] == "application/pdf"
        assert "attachment" not in cl_pdf.headers.get("content-disposition", "")
        assert c.get("/manuals/other.pdf", follow_redirects=False).status_code == 303

        # Partner login preserves direct manual bookmark (?next=/manuals/tool1) and rejects non-page redirects
        c.cookies.clear()
        p_next = c.post(
            "/login",
            data={"username": "partner", "password": "partner-secret", "next": "/manuals/tool1"},
            follow_redirects=False,
        )
        assert p_next.status_code == 303
        assert p_next.headers["location"] == "/manuals/tool1"
        p_sup = c.post(
            "/login",
            data={"username": "partner", "password": "partner-secret", "next": "/supreme-dashboard"},
            follow_redirects=False,
        )
        assert p_sup.status_code == 303
        assert p_sup.headers["location"] == "/partner-dashboard"
        p_api = c.post(
            "/login",
            data={"username": "partner", "password": "partner-secret", "next": "/api/tokens/clients"},
            follow_redirects=False,
        )
        assert p_api.status_code == 303
        assert p_api.headers["location"] == "/partner-dashboard"

        # Partner login can open both manuals inline and download HTML or PDF, but not unknown keys
        p1 = c.get("/manuals/tool1")
        assert p1.status_code == 200
        assert "text/html" in p1.headers["content-type"]
        assert "Tool1 Manual" in p1.text
        assert "attachment" not in p1.headers.get("content-disposition", "")

        p2_dl = c.get("/manuals/tool2?download=1")
        assert p2_dl.status_code == 200
        assert "attachment" in p2_dl.headers.get("content-disposition", "")
        assert "panel_to_full_team_print_manual_bn.html" in p2_dl.headers.get("content-disposition", "")
        assert "Tool2 Manual" in p2_dl.text

        p1_pdf = c.get("/manuals/tool1.pdf?download=1")
        assert p1_pdf.status_code == 200
        assert p1_pdf.headers["content-type"] == "application/pdf"
        assert "image_to_hd_panel_manual_bn.pdf" in p1_pdf.headers.get("content-disposition", "")

        p_bad = c.get("/manuals/other", follow_redirects=False)
        assert p_bad.status_code == 303
        assert p_bad.headers["location"] == "/partner-dashboard"

        # Head Admin (studio) can open both HTML & PDF manuals, gets 404 on unknown key
        assert c.post("/login", data={"username": "studio", "password": "studio-secret"}, follow_redirects=False).status_code == 303
        assert c.get("/manuals/tool1").status_code == 200
        assert c.get("/manuals/tool2").status_code == 200
        assert c.get("/manuals/tool1.pdf").status_code == 200
        assert c.get("/manuals/tool2.pdf").status_code == 200
        assert c.get("/manuals/other").status_code == 404
        assert c.get("/manuals/other.pdf").status_code == 404

        # Close site: studio still gets 200, partner & client both get 404
        assert c.post("/api/admin/site", json={"closed": True}).status_code == 200
        assert c.get("/manuals/tool1").status_code == 200
        assert c.get("/manuals/tool1.pdf").status_code == 200
        assert c.post("/login", data={"username": "partner", "password": "partner-secret"}, follow_redirects=False).status_code == 404
        from app.security import SESSION_COOKIE, make_session
        c.cookies.clear()
        c.cookies.set(SESSION_COOKIE, make_session(settings, "partner"))
        assert c.get("/manuals/tool1").status_code == 404
        assert c.get("/manuals/tool1.pdf").status_code == 404

        # Reopen site and verify missing manual file yields 404 cleanly
        c.cookies.clear()
        assert c.post("/login", data={"username": "studio", "password": "studio-secret"}, follow_redirects=False).status_code == 303
        assert c.post("/api/admin/site", json={"closed": False}).status_code == 200
        (manuals_dir / "image_to_hd_panel_manual_bn.html").unlink()
        (manuals_dir / "image_to_hd_panel_manual_bn.pdf").unlink()
        assert c.get("/manuals/tool1").status_code == 404
        assert c.get("/manuals/tool1.pdf").status_code == 404


def test_prospective_clients_lifecycle_and_enforcement(tmp_path) -> None:
    """Prospective Clients: partner/admin create with custom tokens + NNT trial days, 1 locked PC, countdown starts on
    first plug-in sign-in, expiry locks NNT only (PS tokens & History stay usable), extend restarts expired trial,
    and convert unlocks unlimited NNT + upgrades 1-PC cap to default 2 PCs."""
    from datetime import datetime, timedelta, timezone

    # Put tokens.json in a temp client_assets dir so token allocation & charging are active
    assets = tmp_path / "client_assets"
    assets.mkdir()
    (assets / "tokens.json").write_text(
        json.dumps({"prices": {"front": 40, "back_picture": 30, "back_same": 0, "sleeve": 30, "design": 75,
                               "job_1_panel": 40, "job_2_panels": 70, "job_3_panels": 100}}),
        encoding="utf-8",
    )
    settings = make_settings(
        tmp_path,
        client_assets_dir=assets,
        app_password="studio-secret",
        demo_password="demo-secret",
        partner_password="partner-secret",
        naam_nambar=True,
        naam_nambar_clients=True,
    )
    app = create_app(settings)
    dev1 = "a1" * 16
    dev2 = "b2" * 16
    logo_bytes = jersey_png((200, 200))

    with TestClient(app) as c:
        # Partner creates a prospective client with 150 tokens and 5 NNT trial days
        assert c.post("/login", data={"username": "partner", "password": "partner-secret"}, follow_redirects=False).status_code == 303
        created = c.post(
            "/api/clients",
            data={
                "name": "Trial Shop BD",
                "phone": "01711223344",
                "slug": "trialshop",
                "prospective": "1",
                "start_tokens": "150",
                "nnt_days": "5",
            },
            files={"logo": ("logo.png", logo_bytes, "image/png")},
        )
        assert created.status_code == 201, created.text
        cj = created.json()
        assert cj["prospective"] is True
        assert cj["tokens"] == 150
        assert cj["balance"] == 150
        assert cj["max_devices"] == 1
        assert cj["trial"]["state"] == "pending"
        assert cj["trial"]["nnt_days"] == 5
        assert cj["trial"]["started_at"] is None
        password = cj["client"]["password"]

        # Dashboard overview exposes prospective flag, trial status, and 1-PC limit
        ov = c.get("/api/tokens/clients").json()
        row = next(r for r in ov["clients"] if r["slug"] == "trialshop")
        assert row["prospective"] is True
        assert row["trial"]["state"] == "pending"
        assert row["devices"]["max_devices"] == 1

        # Web login does NOT start the NNT trial countdown
        c.cookies.clear()
        assert c.post("/login", data={"username": "trialshop", "password": password}, follow_redirects=False).status_code == 303
        assert app.state.trials.view("trialshop")["state"] == "pending"
        # Client cannot extend or convert their own trial
        assert c.post("/api/clients/trialshop/trial/extend", json={"days": 5}).status_code == 403
        assert c.post("/api/clients/trialshop/trial/convert").status_code == 403

        # Plug-in first login step 1 (confirm_device): still pending, does NOT start clock
        c.cookies.clear()
        r_conf = c.post("/api/plugin/login", json={
            "username": "trialshop", "password": password, "device_id": dev1, "device_label": "Shop PC 1", "confirm_register": False,
        })
        assert r_conf.status_code == 200
        assert r_conf.json()["status"] == "confirm_device"
        assert r_conf.json()["max_devices"] == 1
        assert app.state.trials.view("trialshop")["state"] == "pending"

        # Plug-in first login step 2 (confirmed): starts 5-day NNT trial & locks PC 1
        r_ok = c.post("/api/plugin/login", json={
            "username": "trialshop", "password": password, "device_id": dev1, "device_label": "Shop PC 1", "confirm_register": True,
        })
        assert r_ok.status_code == 200, r_ok.text
        assert r_ok.json()["ok"] is True
        assert r_ok.json()["trial"]["state"] == "active"
        assert r_ok.json()["trial"]["days_left"] == 5
        dev1_cookie = c.cookies.get("jhs_session")
        assert dev1_cookie

        # PC 2 is blocked by the 1-PC prospective limit
        c.cookies.clear()
        r_pc2 = c.post("/api/plugin/login", json={
            "username": "trialshop", "password": password, "device_id": dev2, "device_label": "Shop PC 2", "confirm_register": True,
        })
        assert r_pc2.status_code == 403
        assert r_pc2.json()["code"] == "device_limit"

        # Active trial: /api/config reports active nnt_trial with Cache-Control: no-store and NNT config works
        c.cookies.clear()
        c.cookies.set("jhs_session", dev1_cookie)
        hdrs = {"X-PS-Device": dev1}
        cfg_res = c.get("/api/config", headers=hdrs)
        assert cfg_res.headers.get("cache-control") == "no-store"
        cfg = cfg_res.json()
        assert cfg["nnt_trial"]["state"] == "active"
        assert cfg["nnt_trial"]["allowed"] is True
        assert c.get("/api/naam/config?page=client:trialshop", headers=hdrs).status_code == 200

        # Expire the trial: NNT routes return 403 trial_expired, while PS recreate & History still work!
        past = (datetime.now(timezone.utc) - timedelta(hours=2)).isoformat(timespec="seconds")
        app.state.trials._clients["trialshop"]["expires_at"] = past
        cfg_exp = c.get("/api/config", headers=hdrs).json()
        assert cfg_exp["nnt_trial"]["state"] == "expired"
        assert cfg_exp["nnt_trial"]["allowed"] is False

        nnt_blocked = c.get("/api/naam/config?page=client:trialshop", headers=hdrs)
        assert nnt_blocked.status_code == 403
        assert nnt_blocked.json()["code"] == "trial_expired"

        # Leftover PS tokens and History still work after NNT expiry!
        assert c.get("/api/tokens/mine", headers=hdrs).status_code == 200
        assert c.get("/api/jobs", headers=hdrs).status_code == 200
        assert c.get("/api/naam/history", headers=hdrs).status_code == 200
        ps_job = c.post(
            "/api/recreate",
            headers=hdrs,
            files={"image": ("ref.png", jersey_png((200, 260)), "image/png")},
            data={"options": json.dumps({"mode": "panels", "panels": ["front"], "resolution": "1K"})},
        )
        assert ps_job.status_code == 202, ps_job.text
        wait_for(c, ps_job.json()["job_id"])

        # Partner extends expired trial by +7 days -> restarts fresh from now & unlocks NNT immediately
        c.cookies.clear()
        assert c.post("/login", data={"username": "partner", "password": "partner-secret"}, follow_redirects=False).status_code == 303
        ext = c.post("/api/clients/trialshop/trial/extend", json={"days": 7})
        assert ext.status_code == 200, ext.text
        assert ext.json()["trial"]["state"] == "active"
        assert ext.json()["trial"]["days_left"] == 7

        c.cookies.clear()
        c.cookies.set("jhs_session", dev1_cookie)
        assert c.get("/api/naam/config?page=client:trialshop", headers=hdrs).status_code == 200

        # Partner converts prospective client to Paid Client -> unlimited NNT + 2-PC default limit!
        c.cookies.clear()
        assert c.post("/login", data={"username": "partner", "password": "partner-secret"}, follow_redirects=False).status_code == 303
        conv = c.post("/api/clients/trialshop/trial/convert")
        assert conv.status_code == 200, conv.text
        assert conv.json()["trial"]["prospective"] is False
        assert conv.json()["trial"]["status"] == "converted"
        assert conv.json()["trial"]["state"] == "unlimited"
        assert conv.json()["devices"]["max_devices"] == 2
        # Extending/converting a regular/converted client returns 409
        assert c.post("/api/clients/trialshop/trial/extend", json={"days": 3}).status_code == 409
        assert c.post("/api/clients/trialshop/trial/convert").status_code == 409

        # Zero-token, zero-day prospective client edge case
        zero_res = c.post(
            "/api/clients",
            data={"name": "Zero Trial", "phone": "01811223344", "slug": "zerotrial",
                  "prospective": "1", "start_tokens": "0", "nnt_days": "0"},
            files={"logo": ("logo.png", logo_bytes, "image/png")},
        )
        assert zero_res.status_code == 201, zero_res.text
        assert zero_res.json()["tokens"] == 0
        assert zero_res.json()["trial"]["state"] == "expired"
        assert zero_res.json()["trial"]["allowed"] is False

        # After conversion, PC 2 can now prompt for slot 2 of 2!
        c.cookies.clear()
        r_pc2_ok = c.post("/api/plugin/login", json={
            "username": "trialshop", "password": password, "device_id": dev2, "device_label": "Shop PC 2", "confirm_register": False,
        })
        assert r_pc2_ok.status_code == 200
        assert r_pc2_ok.json()["status"] == "confirm_device"
        assert r_pc2_ok.json()["slot"] == 2
        assert r_pc2_ok.json()["max_devices"] == 2


def test_dena_paona_monthly_ledger_and_permissions(tmp_path) -> None:
    """Dena Paona ledger: Head Admin edits, Partner views read-only, Demo blocked, automatic monthly carry-forward."""
    from app.dena_paona import DenaPaonaBook

    settings = make_settings(
        tmp_path,
        app_password="studio-secret",
        demo_password="demo-secret",
        partner_password="partner-secret",
    )
    app = create_app(settings)
    with TestClient(app) as c:
        # Demo login is blocked from reading or writing Dena Paona
        assert c.post("/login", data={"username": "demo", "password": "demo-secret"}, follow_redirects=False).status_code == 303
        assert c.get("/api/dena-paona").status_code == 403
        assert c.post("/api/dena-paona/months/next").status_code == 403

        # Partner login can read (can_edit=False) but cannot edit, add, or delete
        c.cookies.clear()
        assert c.post("/login", data={"username": "partner", "password": "partner-secret"}, follow_redirects=False).status_code == 303
        r_partner = c.get("/api/dena-paona")
        assert r_partner.status_code == 200
        assert "no-store" in r_partner.headers.get("cache-control", "")
        pdata = r_partner.json()
        assert pdata["currency"] == "USD"
        assert pdata["can_edit"] is False
        assert len(pdata["months"]) == 1
        assert pdata["months"][0]["month"] == "2026-12"
        assert pdata["months"][0]["label"] == "December 2026"
        assert pdata["months"][0]["unpaid_prev_month"] == 0.0
        assert pdata["months"][0]["total_to_pay"] == 0.0
        assert c.put("/api/dena-paona/months/2026-12", json={
            "fixed_cost": 50, "variable_cost": 10.5, "paid_by_dhrubo": 20, "remarks": "nope",
        }).status_code == 403
        assert c.post("/api/dena-paona/months/next").status_code == 403
        assert c.delete("/api/dena-paona/months/2026-12").status_code == 403

        # Head Admin signs in and updates December 2026 with USD cents (underpayment -> carries forward exactly)
        c.cookies.clear()
        assert c.post("/login", data={"username": "studio", "password": "studio-secret"}, follow_redirects=False).status_code == 303
        r_studio = c.get("/api/dena-paona")
        assert r_studio.status_code == 200
        assert r_studio.json()["can_edit"] is True

        upd_dec = c.put("/api/dena-paona/months/2026-12", json={
            "fixed_cost": 100.1, "variable_cost": 25.2, "paid_by_dhrubo": 80.05, "remarks": "Partial wire",
        })
        assert upd_dec.status_code == 200, upd_dec.text
        d1 = upd_dec.json()
        assert d1["months"][0]["total_to_pay"] == 125.3
        assert d1["months"][0]["closing_balance"] == 45.25
        assert d1["summary"]["current_due"] == 45.25

        # Add January 2027 -> Fixed Cost carried over ($100.10), Unpaid Prev = $45.25, Total = $145.35
        add_jan = c.post("/api/dena-paona/months/next")
        assert add_jan.status_code == 201, add_jan.text
        j1 = add_jan.json()
        assert j1["added_month"] == "2027-01"
        jan = j1["months"][1]
        assert jan["label"] == "January 2027"
        assert jan["fixed_cost"] == 100.1
        assert jan["variable_cost"] == 0.0
        assert jan["unpaid_prev_month"] == 45.25
        assert jan["total_to_pay"] == 145.35

        # Overpayment in January 2027 (paid $180.00 against $160.35 total -> -$19.65 credit)
        upd_jan = c.put("/api/dena-paona/months/2027-01", json={
            "fixed_cost": 100.1, "variable_cost": 15, "paid_by_dhrubo": 180, "remarks": "Advance transfer",
        })
        assert upd_jan.status_code == 200
        assert upd_jan.json()["months"][1]["total_to_pay"] == 160.35
        assert upd_jan.json()["months"][1]["closing_balance"] == -19.65

        # Add February 2027 -> credit reduces Feb total to pay ($100.10 + $0 - $19.65 = $80.45)
        add_feb = c.post("/api/dena-paona/months/next")
        assert add_feb.status_code == 201
        feb = add_feb.json()["months"][2]
        assert feb["month"] == "2027-02"
        assert feb["unpaid_prev_month"] == -19.65
        assert feb["total_to_pay"] == 80.45
        assert add_feb.json()["summary"]["current_due"] == 80.45

        # Retroactive edit to December 2026 recalculates January & February automatically
        retro = c.put("/api/dena-paona/months/2026-12", json={
            "fixed_cost": 100.1, "variable_cost": 25.2, "paid_by_dhrubo": 125.3, "remarks": "Settled in full",
        })
        assert retro.status_code == 200
        rm = retro.json()["months"]
        assert rm[0]["closing_balance"] == 0.0
        assert rm[1]["unpaid_prev_month"] == 0.0
        assert rm[1]["total_to_pay"] == 115.1
        assert rm[1]["closing_balance"] == -64.9
        assert rm[2]["unpaid_prev_month"] == -64.9
        assert rm[2]["total_to_pay"] == 35.2
        assert retro.json()["summary"]["current_due"] == 35.2

        # Cannot remove starting or middle month; can remove latest month (2027-02)
        assert c.delete("/api/dena-paona/months/2026-12").status_code == 409
        assert c.delete("/api/dena-paona/months/2027-01").status_code == 409
        del_feb = c.delete("/api/dena-paona/months/2027-02")
        assert del_feb.status_code == 200
        assert len(del_feb.json()["months"]) == 2
        assert del_feb.json()["summary"]["next_month"] == "2027-02"

        # Validation rejects negative amounts, >2 decimal places, and unknown months
        assert c.put("/api/dena-paona/months/2026-12", json={
            "fixed_cost": -10, "variable_cost": 0, "paid_by_dhrubo": 0, "remarks": "",
        }).status_code == 422
        assert c.put("/api/dena-paona/months/2026-12", json={
            "fixed_cost": 12.345, "variable_cost": 0, "paid_by_dhrubo": 0, "remarks": "",
        }).status_code == 422
        assert c.put("/api/dena-paona/months/2029-05", json={
            "fixed_cost": 0, "variable_cost": 0, "paid_by_dhrubo": 0, "remarks": "",
        }).status_code == 404

        # Persistence check: fresh reload from outputs/dena_paona.json preserves exact USD cents
        reloaded = DenaPaonaBook(settings.output_dir).view(can_edit=False)
        assert reloaded["currency"] == "USD"
        assert len(reloaded["months"]) == 2
        assert reloaded["months"][0]["remarks"] == "Settled in full"
        assert reloaded["months"][1]["total_to_pay"] == 115.1
        assert reloaded["summary"]["current_due"] == -64.9

        # Removing Jan leaves Dec only; attempting to remove Dec fails with 409
        assert c.delete("/api/dena-paona/months/2027-01").status_code == 200
        assert c.delete("/api/dena-paona/months/2026-12").status_code == 409




