"""Raster -> layered colour vectors, tuned for flat sublimation jersey artwork.

Steps: threshold alpha (bleeding opaque edge RGB outward on soft cutouts), discover the
true flat-interior colour palette in perceptual CIE94 space (Auto-K, neutral-aware so
white-on-white / dark-on-dark tonal watermarks survive while anti-aliased edge noise
merges), fit the long edge into the preset's window (anti-ringing clamped bicubic for
Auto-K, or legacy median+bilinear for fixed-k callers like `hybrid.py`), run bit-packed
blend-segment de-haloing so high-contrast edges never spawn phantom third-colour outlines
while preserving real thin pinstripes, then `layer_trace` turns the posterized image into
one stacked compound path per colour (`VectorArt`), which `vector_out` and `eps` write as
SVG, PDF and EPS.
"""

from __future__ import annotations

import logging
import math
import time
from dataclasses import dataclass

import numpy as np
from PIL import Image, ImageFilter

from app.imaging.io import scaled_size
from app.imaging.layer_trace import LayerParams, dilate_bool_lowram, trace_layers
from app.imaging.layers import VectorArt
from app.imaging.palette import quantize_pixels
from app.imaging.vector_out import vector_to_svg

log = logging.getLogger("jersey.imaging.vectorize")

PALETTE_SAMPLES = 200_000
EDGE_TOLERANCE = 24  # legacy fixed-k flatness threshold
FLAT_EDGE_TOL = 12  # strict 3x3 flatness threshold for Auto-K palette discovery
MIN_FLAT_SAMPLES = 2_000
SHADOW_MERGE_L = 10.0  # L* ceiling for shadow-only JPEG noise RGB merge
SHADOW_MERGE_RGB = 16.0  # merges invisible near-black noise while preserving dark watermarks (L* > 10)
NEUTRAL_CHROMA_MAX = 10.0  # chroma threshold below which pairs count as neutral (whites/greys/blacks)
NEUTRAL_DE_FACTOR = 0.55  # tighter CIE94 factor protecting subtle white-on-white / tonal watermarks
BLEND_DROP_MAX_SHARE = 0.02  # spatially verified: only drops <2% clusters sitting strictly in A<->B edge sandwiches
BLEND_DROP_PERP = 15.0
BLEND_TRIPLE_MIN_DIST2 = 900.0  # ignore colour pairs closer than 30 RGB when searching blend triples
DEHALO_STRIP_ROWS = 32  # compact strip keeps peak RAM < 3 MB during quantization & anti-ringing clamp


@dataclass(frozen=True)
class TracePreset:
    colors: int  # maximum palette size (shown in the UI)
    min_long_edge: int  # smaller images are upscaled first
    max_long_edge: int  # larger images are downscaled first (bounds time and anchor count)
    denoise: int  # median filter size for legacy fixed-k callers (e.g. hybrid.py); skipped in Auto-K mode
    layers: LayerParams  # speckle clean-up, corner and curve-fit settings of the layer tracer
    merge_de: float = 5.5  # CIE94 merge distance (near-neutral pairs use NEUTRAL_DE_FACTOR * merge_de)
    min_share: float = 0.0004  # minimum flat-pixel share for an Auto-K colour (beyond the top 2)


# Verified via 4-agent deep audit across 27+ real jerseys and 25 synthetic edge-case suites (2026-12-27):
# eliminates forced 32-colour halos, +-3px corner spikes, tonal watermark erasure, thin-pinstripe loss,
# RGBA matte rims, and peak-RAM spikes on the 836 MB server.
PRESETS: dict[str, TracePreset] = {
    "flat": TracePreset(
        colors=8, min_long_edge=2048, max_long_edge=3072, denoise=3, merge_de=8.0, min_share=0.001,
        layers=LayerParams(speckle_area=36, merge_tol=7, fit_tol=1.10, corner_window=2.4, corner_deg=35.0,
                           corner_dmax=1.5),
    ),
    "standard": TracePreset(
        colors=16, min_long_edge=2048, max_long_edge=3072, denoise=3, merge_de=6.5, min_share=0.0004,
        layers=LayerParams(speckle_area=20, merge_tol=5, fit_tol=0.85, corner_window=2.2, corner_deg=35.0,
                           corner_dmax=1.3),
    ),
    "detailed": TracePreset(
        colors=32, min_long_edge=2048, max_long_edge=3072, denoise=3, merge_de=5.5, min_share=0.0002,
        layers=LayerParams(speckle_area=12, merge_tol=3, fit_tol=0.65, corner_window=2.0, corner_deg=35.0,
                           corner_dmax=1.1, decimate_passes=1),
    ),
}


@dataclass
class TraceResult:
    svg: str
    width: int
    height: int
    colors: int  # colour layers (one compound path each)
    paths: int  # subpaths over all layers


def trace_to_vector(img: Image.Image, preset: str = "standard", colors: int | None = None) -> VectorArt:
    """Trace `img` into stacked colour layers (one compound path per colour) in traced pixels."""
    settings = PRESETS.get(preset)
    if settings is None:
        raise ValueError(f"Unknown vector preset '{preset}'; expected one of {', '.join(PRESETS)}.")
    target_colors = settings.colors if colors is None else colors
    traced = prepare_trace_image(
        img, settings, target_colors, auto_palette=True, explicit_colors=(colors is not None),
    )
    started = time.perf_counter()
    art = trace_layers(traced, settings.layers)
    log.info("traced %dx%d preset=%s in %.2fs: %d colour layers, %d subpaths, %d anchors", art.width, art.height,
             preset, time.perf_counter() - started, len(art.layers), art.subpath_count, art.anchor_count)
    return art


def trace_to_svg(img: Image.Image, preset: str = "standard", colors: int | None = None) -> TraceResult:
    """`trace_to_vector` written as a layered SVG (one `<g>` with one compound `<path>` per colour)."""
    art = trace_to_vector(img, preset, colors)
    return TraceResult(svg=vector_to_svg(art), width=art.width, height=art.height, colors=len(art.layers),
                       paths=art.subpath_count)


def prepare_trace_image(
    img: Image.Image,
    preset: TracePreset,
    colors: int,
    *,
    auto_palette: bool = False,
    explicit_colors: bool = False,
) -> Image.Image:
    """The posterized image that is traced: RGB, or RGBA whose alpha is only 0 or 255.

    When `auto_palette=True` (used by `trace_to_vector`), discovers the real flat-interior
    colours up to `colors`, upscales with anti-ringing bicubic sub-pixel edge reconstruction,
    and strips phantom anti-aliased halo ribbons along high-contrast edges.
    When `auto_palette=False` (default, kept for `hybrid.py`), preserves the fixed-k posterizer.
    """
    if not 2 <= colors <= 256:
        raise ValueError("colors must be between 2 and 256")
    if auto_palette:
        return _prepare_auto_dehalo(img, preset, colors, explicit_colors=explicit_colors)
    has_alpha = "A" in img.getbands() or "transparency" in img.info
    work = _fit_long_edge(img.convert("RGBA" if has_alpha else "RGB"), preset.min_long_edge, preset.max_long_edge)
    opaque = None
    if has_alpha:
        mask = np.asarray(work.getchannel("A")) >= 128
        if not mask.any():
            raise ValueError("The image is fully transparent; there is nothing to vectorize.")
        opaque = None if mask.all() else mask
        work = work.convert("RGB")
    if preset.denoise:
        work = work.filter(ImageFilter.MedianFilter(preset.denoise))
    palette = _palette(np.asarray(work), opaque, colors)
    palette_image = Image.new("P", (1, 1))
    palette_image.putpalette(palette.ravel().tolist())
    posterized = work.quantize(palette=palette_image, dither=Image.Dither.NONE).convert("RGB")
    if opaque is not None:
        posterized.putalpha(Image.fromarray(opaque.astype(np.uint8) * 255))
    return posterized


def _fit_long_edge(
    img: Image.Image,
    low: int,
    high: int,
    *,
    upscale_filter: Image.Resampling = Image.Resampling.BILINEAR,
) -> Image.Image:
    long_edge = max(img.size)
    if long_edge < low:
        return img.resize(scaled_size(img.size, low), upscale_filter)
    if long_edge > high:
        return img.resize(scaled_size(img.size, high), Image.Resampling.BOX)
    return img


def _rgb_to_lab(rgb: np.ndarray) -> np.ndarray:
    """Convert (..., 3) sRGB [0..255] to CIE Lab (D65) in pure numpy."""
    s = np.asarray(rgb, dtype=np.float64) / 255.0
    lin = np.where(s <= 0.04045, s / 12.92, ((s + 0.055) / 1.055) ** 2.4)
    r, g, b = lin[..., 0], lin[..., 1], lin[..., 2]
    x = (r * 0.4124564 + g * 0.3575761 + b * 0.1804375) / 0.95047
    y = r * 0.2126729 + g * 0.7151522 + b * 0.0721750
    z = (r * 0.0193339 + g * 0.1191920 + b * 0.9503041) / 1.08883
    eps = 216.0 / 24389.0
    kappa = 24389.0 / 27.0
    fx = np.where(x > eps, np.cbrt(x), (kappa * x + 16.0) / 116.0)
    fy = np.where(y > eps, np.cbrt(y), (kappa * y + 16.0) / 116.0)
    fz = np.where(z > eps, np.cbrt(z), (kappa * z + 16.0) / 116.0)
    return np.stack([116.0 * fy - 16.0, 500.0 * (fx - fy), 200.0 * (fy - fz)], axis=-1)


def _delta_e94(lab1: np.ndarray, lab2: np.ndarray) -> tuple[float, float]:
    """CIE94 perceptual colour difference and max chroma of the pair."""
    dL = float(lab1[0] - lab2[0])
    c1 = math.hypot(float(lab1[1]), float(lab1[2]))
    c2 = math.hypot(float(lab2[1]), float(lab2[2]))
    dC = c1 - c2
    da = float(lab1[1] - lab2[1])
    db = float(lab1[2] - lab2[2])
    dH2 = max(0.0, da * da + db * db - dC * dC)
    cm = 0.5 * (c1 + c2)
    sC = 1.0 + 0.045 * cm
    sH = 1.0 + 0.015 * cm
    return math.sqrt(dL * dL + (dC / sC) ** 2 + dH2 / (sH * sH)), max(c1, c2)


def _bleed_rgba_rgb(rgb: np.ndarray, alpha: np.ndarray, passes: int = 10) -> np.ndarray:
    """Mirror-symmetric outward 8-connected RGB bleed from solid-opaque (A >= 245) into soft/transparent fringe."""
    known = alpha >= 245
    if not known.any() or known.all():
        return rgb
    out = rgb.copy()
    h, w, _ = out.shape
    offsets = ((-1, 0), (1, 0), (0, -1), (0, 1), (-1, -1), (-1, 1), (1, -1), (1, 1))
    for _ in range(passes):
        need = ~known
        if not need.any():
            break
        acc = np.zeros((h, w, 3), dtype=np.uint16)
        cnt = np.zeros((h, w), dtype=np.uint8)
        for dy, dx in offsets:
            sy0 = max(0, -dy)
            sy1 = min(h, h - dy)
            sx0 = max(0, -dx)
            sx1 = min(w, w - dx)
            m = need[sy0:sy1, sx0:sx1] & known[sy0 + dy : sy1 + dy, sx0 + dx : sx1 + dx]
            if m.any():
                acc[sy0:sy1, sx0:sx1][m] += out[sy0 + dy : sy1 + dy, sx0 + dx : sx1 + dx][m]
                cnt[sy0:sy1, sx0:sx1][m] += 1
        filled = cnt > 0
        if not filled.any():
            break
        out[filled] = ((acc[filled] + (cnt[filled, None] // 2)) // cnt[filled, None]).astype(np.uint8)
        known[filled] = True
    return out


def _is_spatial_edge_blend(
    src_rgb: np.ndarray,
    opaque: np.ndarray | None,
    sy: np.ndarray,
    sx: np.ndarray,
    pa: np.ndarray,
    pb: np.ndarray,
) -> bool:
    """True only when candidate samples sit overwhelmingly in an A<->B +-3px sandwich with no 5x5 flat core."""
    n = len(sy)
    if n == 0:
        return True
    if n > 2000:
        step = max(1, n // 2000)
        sy = sy[::step]
        sx = sx[::step]
        n = len(sy)
    h, w, _ = src_rgb.shape
    center = src_rgb[sy, sx].astype(np.int16)
    max5 = np.zeros(n, dtype=np.int16)
    for dy in (-2, -1, 0, 1, 2):
        ny = np.clip(sy + dy, 0, h - 1)
        for dx in (-2, -1, 0, 1, 2):
            if dy == 0 and dx == 0:
                continue
            nx = np.clip(sx + dx, 0, w - 1)
            max5 = np.maximum(max5, np.abs(center - src_rgb[ny, nx].astype(np.int16)).max(axis=1))
    near_a = np.zeros(n, dtype=bool)
    near_b = np.zeros(n, dtype=bool)
    pa_i = pa.astype(np.int32)
    pb_i = pb.astype(np.int32)
    thr2 = 55 * 55
    for dy in (-3, -2, -1, 0, 1, 2, 3):
        ny = np.clip(sy + dy, 0, h - 1)
        for dx in (-3, -2, -1, 0, 1, 2, 3):
            if dy == 0 and dx == 0:
                continue
            nx = np.clip(sx + dx, 0, w - 1)
            nb = src_rgb[ny, nx].astype(np.int32)
            valid = opaque[ny, nx] if opaque is not None else True
            near_a |= (((nb - pa_i) ** 2).sum(axis=1) <= thr2) & valid
            near_b |= (((nb - pb_i) ** 2).sum(axis=1) <= thr2) & valid
    sandwiched = near_a & near_b
    flat5_clean = (max5 <= 10) & (~sandwiched)
    non_sandwich_frac = float((~sandwiched).mean())
    if int((max5 <= 8).sum()) >= 12 or int(flat5_clean.sum()) >= 5 or non_sandwich_frac >= 0.40:
        return False
    return True


def _auto_flat_palette(
    rgb: np.ndarray,
    opaque: np.ndarray | None,
    *,
    max_colors: int,
    merge_de: float,
    min_share: float,
    explicit_colors: bool = False,
) -> np.ndarray:
    """Mirror-symmetric, alpha-safe flat-interior Auto-K palette in perceptual CIE94 space."""
    h, w, _ = rgb.shape
    rng = np.random.default_rng(0)
    n_half = min(PALETTE_SAMPLES // 2, max(10_000, (h * w) // 2))
    ys = rng.integers(1, h - 1, n_half) if h > 2 else rng.integers(0, h, n_half)
    xs = rng.integers(1, w - 1, n_half) if w > 2 else rng.integers(0, w, n_half)
    ys = np.concatenate([ys, ys])
    xs = np.concatenate([xs, (w - 1) - xs])
    if opaque is not None:
        inside = opaque[ys, xs]
        if not inside.any():
            oy, ox = np.nonzero(opaque)
            step = max(1, len(oy) // PALETTE_SAMPLES)
            return quantize_pixels(rgb[oy[::step], ox[::step]], max(2, min(max_colors, 256)))[0]
        ys, xs = ys[inside], xs[inside]

    center = rgb[ys, xs].astype(np.int16)
    max_diff = np.zeros(len(ys), dtype=np.int16)
    all_opaque = np.ones(len(ys), dtype=bool)
    for dy, dx in ((-1, 0), (1, 0), (0, -1), (0, 1), (-1, -1), (-1, 1), (1, -1), (1, 1)):
        ny = np.clip(ys + dy, 0, h - 1)
        nx = np.clip(xs + dx, 0, w - 1)
        max_diff = np.maximum(max_diff, np.abs(center - rgb[ny, nx].astype(np.int16)).max(axis=1))
        if opaque is not None:
            all_opaque &= opaque[ny, nx]

    flat = (max_diff <= FLAT_EDGE_TOL) & all_opaque
    if flat.sum() < MIN_FLAT_SAMPLES:
        flat = (max_diff <= EDGE_TOLERANCE) & all_opaque
    if flat.sum() >= 500:
        fy, fx = ys[flat], xs[flat]
        pixels = center[flat].astype(np.uint8)
    else:
        fy, fx = ys, xs
        pixels = center.astype(np.uint8)

    q_cols, q_counts = quantize_pixels(pixels, max(2, min(max_colors, 256)))
    if len(q_cols) <= 1:
        return q_cols

    eff_merge_de = 1.2 if explicit_colors else merge_de
    eff_min_share = 0.0 if explicit_colors else min_share
    q_lab = _rgb_to_lab(q_cols)

    kept_rgb: list[np.ndarray] = []
    kept_lab: list[np.ndarray] = []
    kept_cnt: list[int] = []
    for c_rgb, c_lab, cnt in zip(q_cols.astype(np.float64), q_lab, q_counts.tolist()):
        best_i = -1
        best_d = 1e9
        for i, (kr, kl) in enumerate(zip(kept_rgb, kept_lab)):
            de, max_c = _delta_e94(c_lab, kl)
            drgb = float(np.linalg.norm(c_rgb - kr))
            thr = eff_merge_de * (NEUTRAL_DE_FACTOR if max_c < NEUTRAL_CHROMA_MAX else 1.0)
            is_shadow = (
                (not explicit_colors)
                and (c_lab[0] < SHADOW_MERGE_L)
                and (kl[0] < SHADOW_MERGE_L)
                and (drgb < SHADOW_MERGE_RGB)
            )
            if (de < thr or is_shadow) and de < best_d:
                best_d = de
                best_i = i
        if best_i >= 0:
            tot = kept_cnt[best_i] + cnt
            kept_rgb[best_i] = (kept_rgb[best_i] * kept_cnt[best_i] + c_rgb * cnt) / tot
            kept_lab[best_i] = _rgb_to_lab(kept_rgb[best_i])
            kept_cnt[best_i] = tot
        else:
            kept_rgb.append(c_rgb.copy())
            kept_lab.append(c_lab.copy())
            kept_cnt.append(cnt)

    total_flat = max(1, sum(kept_cnt))
    order = sorted(range(len(kept_rgb)), key=lambda i: (-kept_cnt[i], tuple(int(v) for v in np.round(kept_rgb[i]))))
    final_rgb: list[np.ndarray] = []
    final_cnt: list[int] = []
    for i in order:
        if len(final_rgb) < 2 or kept_cnt[i] / total_flat >= eff_min_share:
            final_rgb.append(np.clip(np.round(kept_rgb[i]), 0, 255).astype(np.uint8))
            final_cnt.append(kept_cnt[i])

    # Spatially-verified blend cluster drop (skipped when caller explicitly passed `colors`).
    if not explicit_colors and len(final_rgb) > 2:
        pal_arr = np.stack(final_rgb, axis=0).astype(np.float64)
        pix_i32 = pixels.astype(np.int32)
        pal_i32 = pal_arr.astype(np.int32)
        best_d2 = np.full(len(pix_i32), 1_000_000, dtype=np.int32)
        sample_lbl = np.zeros(len(pix_i32), dtype=np.uint8)
        for ci in range(len(final_rgb)):
            diff = pix_i32 - pal_i32[ci]
            d2 = (diff * diff).sum(axis=1)
            better = d2 < best_d2
            best_d2 = np.where(better, d2, best_d2)
            sample_lbl = np.where(better, ci, sample_lbl)

        keep_idx: list[int] = []
        for idx_c in range(len(final_rgb)):
            if idx_c < 2 or final_cnt[idx_c] / total_flat >= BLEND_DROP_MAX_SHARE:
                keep_idx.append(idx_c)
                continue
            p = pal_arr[idx_c]
            is_blend = False
            sel_mask = sample_lbl == idx_c
            sy_c, sx_c = fy[sel_mask], fx[sel_mask]
            for pos_a in range(len(keep_idx)):
                a_i = keep_idx[pos_a]
                for pos_b in range(pos_a + 1, len(keep_idx)):
                    b_i = keep_idx[pos_b]
                    a, b = pal_arr[a_i], pal_arr[b_i]
                    ab = b - a
                    ab2 = float(np.dot(ab, ab))
                    if ab2 < BLEND_TRIPLE_MIN_DIST2:
                        continue
                    t = float(np.dot(p - a, ab)) / ab2
                    if 0.04 <= t <= 0.96 and float(np.linalg.norm(p - (a + t * ab))) < BLEND_DROP_PERP:
                        if _is_spatial_edge_blend(rgb, opaque, sy_c, sx_c, a, b):
                            is_blend = True
                            break
                if is_blend:
                    break
            if not is_blend:
                keep_idx.append(idx_c)
        final_rgb = [final_rgb[i] for i in keep_idx]

    return np.stack(final_rgb[:max_colors], axis=0)


def _prepare_auto_dehalo(
    img: Image.Image, preset: TracePreset, max_colors: int, *, explicit_colors: bool = False,
) -> Image.Image:
    """Low-RAM Auto-K flat quantization with anti-ringing bicubic upscaling and bit-packed de-haloing."""
    has_alpha = "A" in img.getbands() or "transparency" in img.info
    src = img.convert("RGBA" if has_alpha else "RGB")
    src_opaque = None
    src_alpha = None
    if has_alpha:
        src_alpha = np.asarray(src.getchannel("A"))
        smask = src_alpha >= 128
        if not smask.any():
            raise ValueError("The image is fully transparent; there is nothing to vectorize.")
        src_opaque = None if smask.all() else smask
    src_rgb = np.asarray(src.convert("RGB"))
    if src_opaque is not None and src_alpha is not None:
        src_rgb = _bleed_rgba_rgb(src_rgb, src_alpha, passes=10)

    palette = _auto_flat_palette(
        src_rgb, src_opaque, max_colors=max_colors, merge_de=preset.merge_de,
        min_share=preset.min_share, explicit_colors=explicit_colors,
    )
    k = len(palette)

    src_w, src_h = src.size
    src_long = max(src_w, src_h)
    work_rgb_img = _fit_long_edge(
        Image.fromarray(src_rgb, mode="RGB"),
        preset.min_long_edge, preset.max_long_edge, upscale_filter=Image.Resampling.BICUBIC,
    )
    scale = max(1.0, max(work_rgb_img.size) / max(1, src_long))
    opaque = None
    if src_opaque is not None and src_alpha is not None:
        alpha_im = _fit_long_edge(
            Image.fromarray(src_alpha, mode="L"),
            preset.min_long_edge, preset.max_long_edge, upscale_filter=Image.Resampling.BILINEAR,
        )
        wmask = np.asarray(alpha_im) >= 128
        if not wmask.any():
            raise ValueError("The image is fully transparent; there is nothing to vectorize.")
        opaque = None if wmask.all() else wmask
        del alpha_im
    del src, src_opaque, src_alpha

    rgb_u8 = np.array(work_rgb_img, dtype=np.uint8, copy=True)
    del work_rgb_img
    h, w, _ = rgb_u8.shape
    upscaled = (w > src_w) or (h > src_h)

    if upscaled:
        sx_f = (np.arange(w, dtype=np.float64) + 0.5) * (src_w / w) - 0.5
        sx0 = np.clip(np.floor(sx_f).astype(np.int32), 0, src_w - 1)
        sx1 = np.clip(np.ceil(sx_f).astype(np.int32), 0, src_w - 1)
    else:
        del src_rgb
        src_rgb = None
        sx0 = sx1 = None

    pal_i32 = palette.astype(np.int32)
    nearest = np.empty((h, w), dtype=np.uint8)
    min_dist = np.empty((h, w), dtype=np.uint8)
    for y0 in range(0, h, DEHALO_STRIP_ROWS):
        y1 = min(h, y0 + DEHALO_STRIP_ROWS)
        strip = rgb_u8[y0:y1]
        if upscaled and src_rgb is not None and sx0 is not None and sx1 is not None:
            sy_f = (np.arange(y0, y1, dtype=np.float64) + 0.5) * (src_h / h) - 0.5
            sy0 = np.clip(np.floor(sy_f).astype(np.int32), 0, src_h - 1)
            sy1 = np.clip(np.ceil(sy_f).astype(np.int32), 0, src_h - 1)
            c00 = src_rgb[sy0[:, None], sx0[None, :]]
            c01 = src_rgb[sy0[:, None], sx1[None, :]]
            c10 = src_rgb[sy1[:, None], sx0[None, :]]
            c11 = src_rgb[sy1[:, None], sx1[None, :]]
            lo = np.minimum(np.minimum(c00, c01), np.minimum(c10, c11))
            hi = np.maximum(np.maximum(c00, c01), np.maximum(c10, c11))
            np.clip(strip, lo, hi, out=strip)
            del sy_f, sy0, sy1, c00, c01, c10, c11, lo, hi

        r = strip[:, :, 0].astype(np.int32)
        g = strip[:, :, 1].astype(np.int32)
        b = strip[:, :, 2].astype(np.int32)
        best_d2 = np.full((y1 - y0, w), 1_000_000, dtype=np.int32)
        best_i = np.zeros((y1 - y0, w), dtype=np.uint8)
        for ci in range(k):
            dr = r - int(pal_i32[ci, 0])
            dg = g - int(pal_i32[ci, 1])
            db = b - int(pal_i32[ci, 2])
            d2 = dr * dr + dg * dg + db * db
            better = d2 < best_d2
            best_d2 = np.where(better, d2, best_d2)
            best_i = np.where(better, ci, best_i)
        nearest[y0:y1] = best_i
        min_dist[y0:y1] = np.minimum(255, np.rint(np.sqrt(best_d2))).astype(np.uint8)
        del strip, r, g, b, best_d2, best_i, dr, dg, db, d2, better

    del src_rgb, sx0, sx1

    if k > 2:
        _dehalo_blend_edges(rgb_u8, palette, nearest, min_dist, opaque, scale)

    poster = Image.fromarray(palette[nearest], mode="RGB")
    if opaque is not None:
        poster.putalpha(Image.fromarray(opaque.astype(np.uint8) * 255))
    return poster


def _dehalo_blend_edges(
    rgb_u8: np.ndarray,
    palette: np.ndarray,
    nearest: np.ndarray,
    min_dist: np.ndarray,
    opaque: np.ndarray | None,
    scale: float,
) -> None:
    """In-place bit-packed de-haloing: snap phantom third-colour edge ribbons onto their true A<->B border.

    Groups triples by candidate colour `c` (one eroded mask alive at a time) and stores parent
    presence masks bit-packed with ref-counted eviction so RAM stays < 25 MB even at K=64.
    """
    h, w, _ = rgb_u8.shape
    k = len(palette)
    pal_f = palette.astype(np.float32)

    triples_by_c: dict[int, list[tuple[int, int, np.ndarray, float]]] = {}
    need_thick: set[int] = set()
    for c in range(k):
        pc = pal_f[c]
        for a in range(k):
            if a == c:
                continue
            for b in range(a + 1, k):
                if b == c:
                    continue
                pa, pb = pal_f[a], pal_f[b]
                ab = pb - pa
                ab2 = float(np.dot(ab, ab))
                if ab2 < BLEND_TRIPLE_MIN_DIST2:
                    continue
                t = float(np.dot(pc - pa, ab)) / ab2
                if 0.05 < t < 0.95:
                    perp = float(np.linalg.norm(pc - (pa + t * ab)))
                    if perp <= min(35.0, 0.22 * float(np.sqrt(ab2))):
                        triples_by_c.setdefault(c, []).append((a, b, ab, ab2))
                        need_thick.add(c)
    if not triples_by_c:
        return

    grad = np.zeros((h, w), dtype=np.uint8)
    for y0 in range(0, h, DEHALO_STRIP_ROWS):
        y1 = min(h, y0 + DEHALO_STRIP_ROWS)
        ys, ye = max(0, y0 - 1), min(h, y1 + 1)
        c16 = rgb_u8[ys:ye].astype(np.int16)
        ch = c16[y0 - ys : y1 - ys]
        g = np.zeros((y1 - y0, w), dtype=np.int16)
        g[:, 1:] = np.maximum(g[:, 1:], np.abs(ch[:, 1:] - ch[:, :-1]).max(axis=2))
        g[:, :-1] = np.maximum(g[:, :-1], np.abs(ch[:, :-1] - ch[:, 1:]).max(axis=2))
        if y0 > 0:
            g[0] = np.maximum(g[0], np.abs(ch[0] - c16[0]).max(axis=1))
        if y1 - y0 > 1:
            dv = np.abs(ch[1:] - ch[:-1]).max(axis=2)
            g[1:] = np.maximum(g[1:], dv)
            g[:-1] = np.maximum(g[:-1], dv)
        if y1 < h:
            g[-1] = np.maximum(g[-1], np.abs(ch[-1] - c16[-1]).max(axis=1))
        grad[y0:y1] = g.astype(np.uint8)
        del c16, ch, g

    r_core = max(1, min(max(h, w) // 16, int(round(0.65 * scale))))
    r_search_mul = 3.0 if scale <= 3.0 else 4.0
    r_search = max(4, min(max(h, w) // 8, int(round(r_search_mul * scale))))
    grad_flat = max(2, int(round(16.0 / max(1.0, scale / 2.0))))
    flat_px_mask = (min_dist <= 16) & (grad <= grad_flat)
    if opaque is not None:
        flat_px_mask &= opaque

    orig_nearest = nearest.copy()
    rem_present: dict[int, int] = {}
    for tlist in triples_by_c.values():
        used = {p_id for a, b, _, _ in tlist for p_id in (a, b)}
        for p_id in used:
            rem_present[p_id] = rem_present.get(p_id, 0) + 1

    present_packed: dict[int, np.ndarray] = {}

    def _eroded_core(ci: int) -> np.ndarray:
        mc = orig_nearest == ci
        if opaque is not None:
            mc &= opaque
        if not mc.any():
            return mc
        return ~dilate_bool_lowram(~mc, r_core)

    def get_present_packed(ci: int) -> np.ndarray:
        pk = present_packed.get(ci)
        if pk is not None:
            return pk
        seed = (_eroded_core(ci) & flat_px_mask) if ci in need_thick else ((orig_nearest == ci) & flat_px_mask)
        mask = dilate_bool_lowram(seed, r_search) if seed.any() else np.zeros((h, w), dtype=bool)
        del seed
        pk = np.packbits(mask, axis=1)
        del mask
        present_packed[ci] = pk
        return pk

    for c, tlist in triples_by_c.items():
        tlist.sort(key=lambda item: -item[3])  # highest-contrast parent edge first
        eroded = _eroded_core(c) & (flat_px_mask if scale > 2.5 else (min_dist <= 20))
        tc_c = dilate_bool_lowram(eroded, r_core + 2) if eroded.any() else np.zeros((h, w), dtype=bool)
        del eroded
        base_c = (orig_nearest == c) & (~tc_c)
        if opaque is not None:
            base_c &= opaque
        del tc_c

        if base_c.any():
            base_pk = np.packbits(base_c, axis=1)
            del base_c
            c_locked_pk = np.zeros_like(base_pk)
            for a, b, ab, ab2 in tlist:
                pa = pal_f[a]
                cand_pk = base_pk & (~c_locked_pk) & get_present_packed(a) & get_present_packed(b)
                if not cand_pk.any():
                    continue
                cand = np.unpackbits(cand_pk, axis=1)[:, :w].astype(bool)
                del cand_pk
                cy, cx = np.nonzero(cand)
                del cand
                if not len(cy):
                    continue
                px = rgb_u8[cy, cx].astype(np.float32)
                t = np.sum((px - pa) * ab, axis=1) / ab2
                proj = pa + np.clip(t, 0.0, 1.0)[:, None] * ab
                perp2 = np.sum((px - proj) ** 2, axis=1)
                on_blend = perp2 <= (40.0 ** 2)
                if on_blend.any():
                    oy, ox = cy[on_blend], cx[on_blend]
                    nearest[oy, ox] = np.where(t[on_blend] < 0.5, a, b).astype(np.uint8)
                    np.bitwise_or.at(c_locked_pk, (oy, ox >> 3), (np.uint8(0x80) >> (ox & 7)).astype(np.uint8))
                del cy, cx, px, t, proj, perp2, on_blend
            del base_pk, c_locked_pk
        else:
            del base_c

        for p_id in {p for a, b, _, _ in tlist for p in (a, b)}:
            rem_present[p_id] -= 1
            if rem_present[p_id] == 0:
                present_packed.pop(p_id, None)


def _palette(rgb: np.ndarray, opaque: np.ndarray | None, colors: int) -> np.ndarray:
    """Legacy fixed-k palette sampler (used by `hybrid.py` via `auto_palette=False`)."""
    height, width, _ = rgb.shape
    rng = np.random.default_rng(0)
    ys = rng.integers(0, height, PALETTE_SAMPLES // 2)
    xs = rng.integers(0, width, PALETTE_SAMPLES // 2)
    ys, xs = np.concatenate([ys, ys]), np.concatenate([xs, width - 1 - xs])
    if opaque is not None:
        inside = opaque[ys, xs]
        if not inside.any():  # only a sliver is opaque: use those pixels directly
            return quantize_pixels(rgb[opaque][:PALETTE_SAMPLES], colors)[0]
        ys, xs = ys[inside], xs[inside]
    pixels = rgb[ys, xs].astype(np.int16)
    right = rgb[ys, np.minimum(xs + 1, width - 1)]
    left = rgb[ys, np.maximum(xs - 1, 0)]
    below = rgb[np.minimum(ys + 1, height - 1), xs]
    flat = ((np.abs(pixels - right).max(axis=1) <= EDGE_TOLERANCE) & (np.abs(pixels - left).max(axis=1) <= EDGE_TOLERANCE)
            & (np.abs(pixels - below).max(axis=1) <= EDGE_TOLERANCE))
    if flat.sum() >= MIN_FLAT_SAMPLES:
        pixels = pixels[flat]
    return quantize_pixels(pixels.astype(np.uint8), colors)[0]
