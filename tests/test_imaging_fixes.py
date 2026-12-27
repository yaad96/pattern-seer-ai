"""Targeted unit tests for EPS/PDF compound-path splitting, ASCII85, RGBA strip upscaling and upload closing."""

from __future__ import annotations

import io
import math
import re
import zipfile

import numpy as np
import pytest
from fastapi.testclient import TestClient
from PIL import Image

import app.imaging.eps as eps_mod
from app.imaging.eps import (
    A85_LINE_WIDTH,
    MAX_COMPOUND_ANCHORS,
    _VECTOR_LINE,
    _ascii85_bytes,
    _ascii85_lines,
    _layer_batches,
    _layer_ops,
    combine_eps,
    combine_eps_files,
    eps_file_size,
    hybrid_eps,
    is_current_eps,
    raster_eps,
    vector_to_eps,
)
from app.imaging.hybrid import build_hybrid
from app.imaging.io import ImageInputError, load_upload
from app.imaging.layers import ColorLayer, Subpath, VectorArt
from app.imaging.upscale import STRIP_ROWS, upscale_to_size
from app.imaging.vector_out import vector_to_pdf, vector_to_svg
from app.main import create_app
from app.schemas import Job, JobKind, JobStatus
from app.storage import JobStore, new_job_id, utcnow_iso
from tests.conftest import jersey_png, make_settings


def _polygon(cx: float, cy: float, radius: float, sides: int) -> Subpath:
    pts = [
        (cx + radius * math.cos(2 * math.pi * i / sides), cy + radius * math.sin(2 * math.pi * i / sides))
        for i in range(sides)
    ]
    return Subpath(start=pts[0], segments=[("L", pt) for pt in pts[1:]])


def _ref_ascii85_lines(data: bytes) -> list[str]:
    """Original reference implementation (Adobe ASCII85 without '<~' or 'z', space before leading '%')."""
    if not data:
        return []
    pad = -len(data) % 4
    words = np.frombuffer(data + b"\0" * pad, dtype=">u4").astype(np.int64)
    digits = np.empty((words.size, 5), dtype=np.uint8)
    for i in range(4, -1, -1):
        words, digits[:, i] = np.divmod(words, 85)
    text = (digits + 33).tobytes()[: digits.size - pad].decode("ascii")
    lines = [text[i : i + A85_LINE_WIDTH] for i in range(0, len(text), A85_LINE_WIDTH)]
    return [" " + line if line.startswith("%") else line for line in lines]


def _strip_creation_date(eps_bytes: bytes) -> bytes:
    return re.sub(rb"%%CreationDate: [^\n]+\n", b"%%CreationDate: FIXED\n", eps_bytes)


def test_layer_ops_splits_compound_paths_and_keeps_holes_together():
    # Fast path: <= MAX_COMPOUND_ANCHORS stays one single compound path.
    small = ColorLayer(rgb=(10, 20, 30), subpaths=[_polygon(50, 50, 20, 10), _polygon(150, 50, 20, 10)])
    small_ops = _layer_ops(small, "ef")
    assert small_ops.count("ef") == 1
    assert sum(1 for op in small_ops if op.endswith(" rg")) == 1

    # Split path: > 8000 anchors with an outer contour + nested hole plus many disjoint islands.
    outer = _polygon(100, 100, 40, 200)
    hole = _polygon(100, 100, 15, 200)  # completely inside `outer` -> overlapping bboxes
    islands = [_polygon(300 + (i % 20) * 60, 100 + (i // 20) * 60, 10, 200) for i in range(60)]
    # Place hole far apart in the subpath list to ensure Union-Find reunites it with `outer`.
    subpaths = [outer, *islands[:30], hole, *islands[30:]]
    layer = ColorLayer(rgb=(200, 16, 46), subpaths=subpaths)
    assert layer.anchor_count > MAX_COMPOUND_ANCHORS

    batches = _layer_batches(layer.subpaths)
    assert len(batches) >= 2
    assert all(sum(sp.anchor_count for sp in batch) <= MAX_COMPOUND_ANCHORS for batch in batches)
    # Outer contour and its nested hole MUST land in the exact same compound batch.
    outer_batch = next(i for i, b in enumerate(batches) if outer in b)
    hole_batch = next(i for i, b in enumerate(batches) if hole in b)
    assert outer_batch == hole_batch
    assert sum(len(b) for b in batches) == len(subpaths)

    ops = _layer_ops(layer, "ef")
    assert sum(1 for op in ops if op.endswith(" rg")) == 1
    assert ops.count("ef") == len(batches)
    assert all(_VECTOR_LINE.fullmatch(line) for line in ops)

    art = VectorArt(width=2000, height=2000, layers=[layer])
    eps = vector_to_eps(art, width_pt=200, height_pt=200)
    pdf = vector_to_pdf(art, width_pt=200, height_pt=200)
    svg = vector_to_svg(art)
    assert eps.startswith(b"%!PS-Adobe-3.0 EPSF-3.0") and eps.rstrip().endswith(b"%%EOF")
    assert pdf.startswith(b"%PDF-1.5") and pdf.rstrip().endswith(b"%%EOF")
    assert svg.count("<path ") == len(batches)
    assert svg.count('inkscape:groupmode="layer"') == 1

    # Single indivisible connected cluster > MAX_COMPOUND_ANCHORS stays intact.
    giant_outer = _polygon(500, 500, 300, 5000)
    giant_hole = _polygon(500, 500, 100, 5000)
    giant_batches = _layer_batches([giant_outer, giant_hole])
    assert len(giant_batches) == 1 and len(giant_batches[0]) == 2


def test_ascii85_exact_adobe_parity(monkeypatch):
    # First 4 bytes whose ASCII85 representation begins with '%' (37 = 33 + 4 -> value in [4*85^4, 5*85^4)).
    pct_word = (4 * (85**4)).to_bytes(4, "big")
    samples = [
        b"",
        b"\x00",
        b"\x00\x00",
        b"\x00\x00\x00",
        b"\x00\x00\x00\x00",
        b"\xff\xff\xff\xff" * 4,
        pct_word,
        pct_word * 50,
        bytes(range(256)) * 5,
        b"A" * 121,  # 121 bytes -> 152 ASCII85 chars = exact 2 * 76 lines
        b"B" * 60 + pct_word + b"C" * 57,
    ]
    for sample in samples:
        expected = _ref_ascii85_lines(sample)
        got = _ascii85_lines(sample)
        assert got == expected
        assert _ascii85_bytes(sample) == ("\n".join(expected)).encode("ascii")
        assert all(not line.startswith("%") for line in got)

    # Exercise multi-chunk boundary with a '%' at line 0 of chunk 2.
    monkeypatch.setattr(eps_mod, "_A85_CHUNK_BYTES", 4 * A85_LINE_WIDTH)  # 304 bytes = 5 lines per chunk
    multi = (b"\x11\x22\x33\x44" * 76) + pct_word + (b"\xaa\xbb\xcc\xdd" * 80) + b"\x99"
    expected_multi = _ref_ascii85_lines(multi)
    assert _ascii85_lines(multi) == expected_multi
    assert _ascii85_bytes(multi) == ("\n".join(expected_multi)).encode("ascii")
    # Ensure '%' escape actually ran on a line boundary.
    assert any(line.startswith(" %") for line in expected_multi)


def test_combine_eps_files_matches_combine_eps(tmp_path):
    art = VectorArt(width=100, height=100, layers=[ColorLayer(rgb=(12, 34, 56), subpaths=[_polygon(50, 50, 20, 8)])])
    vec_bytes = vector_to_eps(art, width_pt=100, height_pt=120)
    img = Image.new("RGB", (40, 30), (200, 80, 40))
    ras_bytes = raster_eps(img, width_pt=80, height_pt=60)

    vec_path = tmp_path / "vec.eps"
    ras_path = tmp_path / "ras.eps"
    vec_path.write_bytes(vec_bytes)
    ras_path.write_bytes(ras_bytes)

    assert eps_file_size(vec_path) == (100.0, 120.0)
    assert eps_file_size(ras_path) == (80.0, 60.0)

    expected = combine_eps([(vec_bytes, 0, 0), (ras_bytes, 110, 10)], width_pt=200, height_pt=140, title="sheet")
    dest = tmp_path / "combined.eps"
    combine_eps_files([(vec_path, 0, 0), (ras_path, 110, 10)], dest, width_pt=200, height_pt=140, title="sheet")
    assert _strip_creation_date(dest.read_bytes()) == _strip_creation_date(expected)

    bad = tmp_path / "bad.eps"
    bad.write_bytes(b"not an eps file\n")
    with pytest.raises(ValueError):
        combine_eps_files([(bad, 0, 0)], tmp_path / "out.eps", width_pt=200, height_pt=200)


def test_rgba_strip_upscale_and_load_upload_closes(monkeypatch):
    # RGBA taller than STRIP_ROWS exercises multi-strip RGBA path and preserves transparency.
    src = Image.new("RGBA", (64, 160), (0, 0, 0, 0))
    for y in range(40, 120):
        for x in range(16, 48):
            src.putpixel((x, y), (220, 30, 50, 255))
    target_h = STRIP_ROWS + 128
    out = upscale_to_size(src, (256, target_h))
    assert out.mode == "RGBA" and out.size == (256, target_h)
    assert out.getpixel((5, 5))[3] == 0
    assert out.getpixel((128, target_h // 2))[3] == 255

    # Track PIL Image.close() calls when load_upload rejects an image.
    closed: list[bool] = []
    orig_close = Image.Image.close

    def tracked_close(self):
        closed.append(True)
        return orig_close(self)

    monkeypatch.setattr(Image.Image, "close", tracked_close)

    tiny_buf = io.BytesIO()
    Image.new("RGB", (4, 4), "blue").save(tiny_buf, "PNG")
    with pytest.raises(ImageInputError, match="too small"):
        load_upload(tiny_buf.getvalue(), max_bytes=1_000_000)
    assert len(closed) >= 1

    valid = load_upload(jersey_png((64, 64)), max_bytes=1_000_000)
    assert valid.size == (64, 64) and valid.getpixel((0, 0)) is not None


def test_panel_eps_zip_streams_from_disk_and_token_jobs_single_scan(tmp_path, monkeypatch):
    import json
    import time

    settings = make_settings(tmp_path)
    assets_dir = settings.client_assets_dir
    assets_dir.mkdir(parents=True, exist_ok=True)
    (assets_dir / "logo.png").write_bytes(jersey_png((32, 32)))
    (assets_dir / "clients.json").write_text(
        json.dumps({"clients": [
            {
                "slug": "alpha",
                "name": "Alpha FC",
                "logo": "logo.png",
                "colors": {"primary": "#112233", "secondary": "#445566", "tertiary": "#778899"},
            },
            {
                "slug": "beta",
                "name": "Beta FC",
                "logo": "logo.png",
                "colors": {"primary": "#223344", "secondary": "#556677", "tertiary": "#8899aa"},
            },
        ]}),
        encoding="utf-8",
    )
    with TestClient(create_app(settings)) as c:
        r = c.post(
            "/api/recreate",
            files={"image": ("ref.png", jersey_png((200, 250)), "image/png")},
            data={"options": json.dumps({"mode": "panels", "resolution": "1K"})},
        )
        assert r.status_code == 202
        job_id = r.json()["job_id"]
        deadline = time.monotonic() + 60
        job: dict = {}
        while time.monotonic() < deadline:
            job = c.get(f"/api/jobs/{job_id}").json()
            if job["status"] in ("succeeded", "partial", "failed"):
                break
            time.sleep(0.1)
        assert job["status"] == "succeeded", job

        resp = c.get(f"/api/jobs/{job_id}/panels-eps.zip", params={"preset": "flat"})
        assert resp.status_code == 200
        assert resp.headers["content-type"] == "application/zip"
        with zipfile.ZipFile(io.BytesIO(resp.content)) as zf:
            names = set(zf.namelist())
            assert f"jersey-{job_id}-front_flat.eps" in names
            assert f"jersey-{job_id}-back_flat.eps" in names
            assert f"jersey-{job_id}-sleeve_flat.eps" in names
            assert f"jersey-{job_id}-combined_panels_flat.eps" in names

        hresp = c.get(f"/api/jobs/{job_id}/panels-eps.zip", params={"preset": "hybrid"})
        assert hresp.status_code == 200
        with zipfile.ZipFile(io.BytesIO(hresp.content)) as hzf:
            hnames = set(hzf.namelist())
            assert f"jersey-{job_id}-front_hybrid.eps" in hnames
            assert f"jersey-{job_id}-back_hybrid.eps" in hnames
            assert f"jersey-{job_id}-sleeve_hybrid.eps" in hnames
            assert f"jersey-{job_id}-combined_panels_hybrid.eps" in hnames

        # Verify /api/tokens/jobs scans store.list_ids() only ONCE across multiple clients + demo.
        store = JobStore(settings.output_dir)
        now = utcnow_iso()
        alpha_job = Job(
            id=new_job_id(), kind=JobKind.RECREATE, status=JobStatus.SUCCEEDED,
            created_at=now, updated_at=now, options={}, client="alpha",
        )
        beta_job = Job(
            id=new_job_id(), kind=JobKind.RECREATE, status=JobStatus.SUCCEEDED,
            created_at=now, updated_at=now, options={}, client="beta",
        )
        demo_job = Job(
            id=new_job_id(), kind=JobKind.RECREATE, status=JobStatus.SUCCEEDED,
            created_at=now, updated_at=now, options={}, demo=True,
        )
        for j in (alpha_job, beta_job, demo_job):
            store.save(j)

        scan_calls = 0
        orig_list_ids = JobStore.list_ids

        def counted_list_ids(self):
            nonlocal scan_calls
            scan_calls += 1
            return orig_list_ids(self)

        monkeypatch.setattr(JobStore, "list_ids", counted_list_ids)
        tj = c.get("/api/tokens/jobs", params={"days": 30})
        assert tj.status_code == 200
        assert scan_calls == 1
        ids = {row["id"] for row in tj.json()["jobs"]}
        assert {alpha_job.id, beta_job.id, demo_job.id} <= ids


def test_hybrid_gradient_separation_edge_cases_and_combine(tmp_path):
    # 1. Smooth gradient + crisp dark/crimson stripes -> extracts crisp stripes as vectors, keeps gradient smooth
    h, w = 320, 240
    gx = np.linspace(0.0, 1.0, w, dtype=np.float32)[None, :]
    gy = np.linspace(0.0, 1.0, h, dtype=np.float32)[:, None]
    arr = np.zeros((h, w, 3), dtype=np.uint8)
    arr[..., 0] = np.clip((30 + 220 * gx), 0, 255).astype(np.uint8)
    arr[..., 1] = np.clip((210 - 110 * gy), 0, 255).astype(np.uint8)
    arr[..., 2] = np.clip((220 - 190 * gx), 0, 255).astype(np.uint8)
    arr[40:95, 25:215] = (12, 14, 16)       # crisp jet-black horizontal bar
    arr[140:260, 150:200] = (225, 20, 48)   # crisp crimson vertical stripe
    grad_stripes = Image.fromarray(arr, mode="RGB")

    res = build_hybrid(grad_stripes, base_size=(240, 320))
    assert res.art is not None and len(res.art.layers) >= 2
    assert 0.05 < res.vector_share < 0.60
    # Inpainted smooth base under the black bar should have been filled with bright gradient (not black!)
    assert int(np.asarray(res.base)[68, 120].mean()) > 80

    hyb_bytes = hybrid_eps(res.base, res.art, width_pt=120.0, height_pt=160.0, title="hyb-test")
    assert is_current_eps(hyb_bytes[:4096])
    assert b"/FlateDecode" in hyb_bytes and b"\ngrestore\n0 " in hyb_bytes and hyb_bytes.endswith(b"%%EOF\n")

    # 2. Pure smooth gradient (zero sharp shapes) -> falls back cleanly to pure lossless raster EPS
    pure_arr = np.zeros((h, w, 3), dtype=np.uint8)
    pure_arr[..., 0] = np.clip(40 + 180 * gx, 0, 255).astype(np.uint8)
    pure_arr[..., 1] = np.clip(60 + 150 * gy, 0, 255).astype(np.uint8)
    pure_arr[..., 2] = 180
    pure_res = build_hybrid(Image.fromarray(pure_arr, mode="RGB"))
    assert pure_res.art is None and pure_res.vector_share == 0.0
    pure_eps = hybrid_eps(pure_res.base, pure_res.art, width_pt=120.0, height_pt=160.0)
    assert is_current_eps(pure_eps[:4096]) and pure_eps.endswith(b"%%EOF\n")

    # 3. Edge cases: tiny image, single-color solid image, and RGBA with transparency never crash
    for edge_im in (
        Image.new("RGB", (16, 16), (20, 80, 200)),
        Image.new("RGB", (128, 128), (180, 40, 60)),
        Image.new("RGBA", (128, 128), (0, 120, 220, 128)),
    ):
        er = build_hybrid(edge_im)
        eb = hybrid_eps(er.base, er.art, width_pt=100.0, height_pt=100.0)
        assert is_current_eps(eb[:4096]) and eb.endswith(b"%%EOF\n")

    # 3b. Disconnected crisp logo sharing >40% background colour + aspect-ratio centre-crop
    wb = np.full((300, 200, 3), 255, dtype=np.uint8)
    yg = np.linspace(20, 110, 150, dtype=np.uint8)[:, None]
    wb[150:, :, 0] = yg
    wb[150:, :, 1] = 20
    wb[150:, :, 2] = 180 - yg
    wb[195:245, 55:145] = (255, 255, 255)  # crisp white badge inside dark gradient
    wb_res = build_hybrid(Image.fromarray(wb, mode="RGB"), base_size=(250, 340))
    assert wb_res.base.size == (250, 340)
    assert wb_res.art is not None and len(wb_res.art.layers) >= 1
    assert 0.02 < wb_res.vector_share < 0.25
    assert abs((wb_res.art.width / wb_res.art.height) - (250 / 340)) < 0.02

    # 4. combine_eps and streaming combine_eps_files accept Hybrid EPS alongside Vector & Raster EPS
    vec_bytes = vector_to_eps(
        VectorArt(width=100, height=100, layers=[ColorLayer(rgb=(10, 20, 30), subpaths=[_polygon(50, 50, 20, 8)])]),
        width_pt=100.0, height_pt=160.0,
    )
    hyb_path = tmp_path / "hyb.eps"
    vec_path = tmp_path / "vec.eps"
    hyb_path.write_bytes(hyb_bytes)
    vec_path.write_bytes(vec_bytes)
    assert eps_file_size(hyb_path) == (120.0, 160.0)

    expected = combine_eps([(hyb_bytes, 0, 0), (vec_bytes, 130, 0)], width_pt=240.0, height_pt=170.0, title="mix")
    dest = tmp_path / "mix.eps"
    combine_eps_files([(hyb_path, 0, 0), (vec_path, 130, 0)], dest, width_pt=240.0, height_pt=170.0, title="mix")
    assert _strip_creation_date(dest.read_bytes()) == _strip_creation_date(expected)

    # Security: stray PostScript operator injected inside a hybrid EPS body is rejected
    tampered = hyb_bytes.replace(b"\ngrestore\n0 ", b"\ngrestore\nshowpage\n0 ", 1)
    tampered_path = tmp_path / "tampered.eps"
    tampered_path.write_bytes(tampered)
    with pytest.raises(ValueError):
        combine_eps([(tampered, 0, 0)], width_pt=140.0, height_pt=170.0)
    with pytest.raises(ValueError):
        combine_eps_files([(tampered_path, 0, 0)], tmp_path / "bad.eps", width_pt=140.0, height_pt=170.0)


def test_auto_k_dehalo_vectorize_invariants():
    from PIL import ImageDraw, ImageFilter, ImageOps

    from app.imaging.vectorize import PRESETS, prepare_trace_image, trace_to_vector

    # 1. Anti-aliased 2-colour geometric art stays strictly 2 layers even under `detailed` (32-colour cap).
    im2 = Image.new("RGB", (320, 320), (10, 12, 10))
    d2 = ImageDraw.Draw(im2)
    d2.polygon([(160, 28), (292, 160), (160, 292), (28, 160)], outline=(156, 232, 76), width=18)
    im2_aa = im2.filter(ImageFilter.GaussianBlur(radius=1.1))
    art2 = trace_to_vector(im2_aa, preset="detailed")
    assert len(art2.layers) == 2

    # 2. High-contrast edge (Navy <-> Cream) does NOT spawn phantom Laurel-Blue halo, while a real thin
    #    Cream pinstripe sandwiched between Navy and Mid-Blue is preserved cleanly.
    im4 = Image.new("RGB", (320, 320), (236, 227, 211))  # Cream background
    d4 = ImageDraw.Draw(im4)
    d4.polygon([(0, 110), (320, 170), (320, 225), (0, 165)], fill=(4, 43, 86))     # Dark Navy stripe
    d4.polygon([(0, 169), (320, 229), (320, 290), (0, 230)], fill=(126, 181, 215)) # Mid-Blue stripe (4px Cream gap!)
    d4.ellipse([210, 25, 295, 95], fill=(155, 183, 205))                           # Real Laurel-Blue shape
    im4_aa = im4.filter(ImageFilter.GaussianBlur(radius=0.8))
    poster4 = prepare_trace_image(im4_aa, PRESETS["detailed"], 32, auto_palette=True)
    arr4 = np.asarray(poster4)
    uniq4 = np.unique(arr4.reshape(-1, 3), axis=0)
    assert len(uniq4) == 4
    # Along the Navy/Cream top diagonal (left half, far from the Laurel-Blue ellipse), ZERO Laurel-Blue pixels!
    laurel_rgb = min(uniq4.tolist(), key=lambda c: sum((a - b) ** 2 for a, b in zip(c, (155, 183, 205))))
    left_band = arr4[int(arr4.shape[0] * 0.25) : int(arr4.shape[0] * 0.60), : int(arr4.shape[1] * 0.45)]
    phantom_px = int(np.all(left_band == np.array(laurel_rgb, dtype=np.uint8), axis=2).sum())
    assert phantom_px == 0
    # Thin Cream pinstripe between Navy and Mid-Blue survives across the middle column.
    cream_rgb = min(uniq4.tolist(), key=lambda c: sum((a - b) ** 2 for a, b in zip(c, (236, 227, 211))))
    mid_col = arr4[int(arr4.shape[0] * 0.50) : int(arr4.shape[0] * 0.72), arr4.shape[1] // 2]
    assert int(np.all(mid_col == np.array(cream_rgb, dtype=np.uint8), axis=1).sum()) >= 4

    # 3. Mirror symmetry: Front and mirrored Back get identical palette hexes.
    art_f = trace_to_vector(im4_aa, preset="detailed")
    art_b = trace_to_vector(ImageOps.mirror(im4_aa), preset="detailed")
    assert sorted(layer.hex for layer in art_f.layers) == sorted(layer.hex for layer in art_b.layers)

    # 4. Transparent RGBA + single-colour solid image + legacy auto_palette=False (hybrid.py path) all succeed.
    rgba = Image.new("RGBA", (128, 128), (0, 0, 0, 0))
    ImageDraw.Draw(rgba).rectangle([24, 24, 104, 104], fill=(200, 30, 50, 255))
    art_rgba = trace_to_vector(rgba, preset="standard")
    assert len(art_rgba.layers) == 1
    art_solid = trace_to_vector(Image.new("RGB", (64, 64), (20, 40, 80)), preset="flat")
    assert len(art_solid.layers) == 1
    legacy_poster = prepare_trace_image(im4_aa, PRESETS["standard"], 24, auto_palette=False)
    assert legacy_poster.mode == "RGB"

    # 5. Subtle white-on-white & dark-on-dark tonal watermarks survive (CIE94 neutral-aware merge).
    w_wm = Image.new("RGB", (320, 320), (253, 253, 253))
    ImageDraw.Draw(w_wm).rectangle([80, 40, 240, 280], fill=(240, 241, 242))
    assert len(trace_to_vector(w_wm, preset="detailed").layers) == 2
    assert len(trace_to_vector(w_wm, preset="standard").layers) == 2
    d_wm = Image.new("RGB", (320, 320), (14, 14, 16))
    ImageDraw.Draw(d_wm).rectangle([80, 40, 240, 280], fill=(28, 29, 32))
    assert len(trace_to_vector(d_wm, preset="detailed").layers) == 2

    # 6. <2% mid-tone badge & 2px intermediate-colour pinstripe survive (spatially-verified BLEND_DROP + tight r_core).
    mid_im = Image.new("RGB", (400, 400), (255, 255, 255))
    dm = ImageDraw.Draw(mid_im)
    dm.rectangle([0, 0, 200, 400], fill=(10, 10, 10))
    dm.rectangle([200, 0, 202, 400], fill=(128, 128, 128))  # 2px Grey pinstripe on Black/White seam
    dm.rectangle([280, 160, 328, 208], fill=(128, 128, 128))  # ~1.4% Grey badge inside White
    post_mid = np.asarray(prepare_trace_image(mid_im, PRESETS["detailed"], 32, auto_palette=True))
    assert len(np.unique(post_mid.reshape(-1, 3), axis=0)) == 3
    grey_col = min(np.unique(post_mid.reshape(-1, 3), axis=0).tolist(), key=lambda c: abs(c[0] - 128))
    # Both the 2px stripe at x=center AND the badge survive
    assert int(np.all(post_mid[:, post_mid.shape[1] // 2 - 4 : post_mid.shape[1] // 2 + 12] == grey_col, axis=2).sum()) > 100

    # 7. Enclosed-only `_fill_under_mask`: Red bordering Yellow on White leaves ZERO Red pixels hidden under Yellow/White edge.
    import pypdfium2 as pdfium

    bleed_im = Image.new("RGB", (300, 300), (255, 255, 255))
    db = ImageDraw.Draw(bleed_im)
    db.rectangle([0, 0, 110, 300], fill=(210, 20, 30))      # Red (2nd largest)
    db.rectangle([110, 90, 220, 210], fill=(250, 235, 110)) # Pastel Yellow (smallest, touches both Red & White)
    bleed_art = trace_to_vector(bleed_im, preset="detailed")
    doc = pdfium.PdfDocument(vector_to_pdf(bleed_art, width_pt=300.0, height_pt=300.0))
    ren = np.asarray(doc[0].render(scale=2.0).to_pil().convert("RGB"))
    doc.close()
    # Along the right vertical Yellow<->White edge (x around 440 @2x, y=220..380), zero salmon-red bleed!
    seam = ren[220:380, 434:446]
    red_bleed = ((seam[..., 0].astype(int) - seam[..., 1].astype(int)) > 40).sum()
    assert int(red_bleed) == 0

    # 8. Soft black-matted RGBA white cutout with black interior -> zero dark rim around the white outer border.
    cut_a = Image.new("L", (240, 240), 0)
    ImageDraw.Draw(cut_a).ellipse([30, 30, 210, 210], fill=255)
    cut_a = cut_a.filter(ImageFilter.GaussianBlur(radius=3.0))
    cut_rgb = Image.new("RGB", (240, 240), (255, 255, 255))
    ImageDraw.Draw(cut_rgb).rectangle([95, 95, 145, 145], fill=(10, 10, 10))
    a_f = np.asarray(cut_a, dtype=np.float32)[..., None] / 255.0
    premul = np.clip(np.round(np.asarray(cut_rgb, dtype=np.float32) * a_f), 0, 255).astype(np.uint8)
    cut_rgba = Image.fromarray(np.dstack([premul, np.asarray(cut_a)]), mode="RGBA")
    post_cut = np.asarray(prepare_trace_image(cut_rgba, PRESETS["detailed"], 32, auto_palette=True))
    # Outer ring of opaque circle (radius ~68..90px scaled -> top edge at y~16..24%, x=50%) must stay white, not black!
    top_rim = post_cut[int(post_cut.shape[0] * 0.12) : int(post_cut.shape[0] * 0.25), post_cut.shape[1] // 2]
    opaque_rim = top_rim[top_rim[:, 3] >= 128]
    assert len(opaque_rim) > 0 and int((opaque_rim[:, :3].mean(axis=1) < 80).sum()) == 0

    # 9. Explicit `colors=0` raises ValueError; explicit `colors=2` preserves subtle 2-tone palette.
    with pytest.raises(ValueError):
        trace_to_vector(w_wm, preset="detailed", colors=0)
    assert len(trace_to_vector(w_wm, preset="flat", colors=2).layers) == 2

    # 10. `Subpath.group` O(n) batching keeps outer+hole paired without merging overlapping-bbox disjoint clusters.
    big_outer = Subpath(start=(0.0, 0.0), segments=[("L", (float(i), 0.0)) for i in range(1, 5000)], group=0)
    big_hole = Subpath(start=(10.0, 10.0), segments=[("L", (10.0 + float(i), 10.0)) for i in range(1, 200)], group=0)
    inner_disjoint = Subpath(start=(50.0, 50.0), segments=[("L", (50.0 + float(i), 50.0)) for i in range(1, 5000)], group=1)
    grouped_batches = _layer_batches([big_outer, inner_disjoint, big_hole], max_anchors=8000)
    assert len(grouped_batches) == 2
    g0 = next(b for b in grouped_batches if big_outer in b)
    assert big_hole in g0 and inner_disjoint not in g0
