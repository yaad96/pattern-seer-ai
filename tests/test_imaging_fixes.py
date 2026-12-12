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
    raster_eps,
    vector_to_eps,
)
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
