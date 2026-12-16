"""Auto-Hybrid separation for gradient jerseys: smooth raster gradient base + crisp editable vector layers on top.

Only invoked when the caller selects the `hybrid` preset (when the user ticks "Does the jersey have a gradient?").
Non-gradient presets (`flat`, `standard`, `detailed`) never enter this module.

Algorithm (pure numpy + Pillow + existing `layer_trace`, zero extra dependencies):
  1. Work on a downscaled copy (long edge <= 1280 px) quantized to 24 colours and merge near-duplicate palette shades
     (<= 26 RGB) so solid bars/stripes stay unified instead of fragmenting into two nearly-identical shades.
  2. Test each connected colour component against the original unquantized image:
       - genuine flat shapes (stripes, chevrons, raglan arcs, trims, bold logos) have a sharp real boundary jump
         (median >= 60 RGB, >= 65% of boundary >= 50 RGB) AND flat interior error (median <= 9.5, p90 <= 24);
       - smooth gradient slices and soft tonal watermarks have small boundary jumps and are left in the smooth base.
  3. Trace only the extracted flat shapes into stacked compound vector paths (`VectorArt`) at 2048 px.
  4. Inpaint the smooth gradient canvas underneath the extracted vector mask via multi-scale pull-push diffusion so
     recolouring, nudging, or hiding a vector layer in Illustrator leaves a clean continuous gradient underneath.
  5. Guard extreme anchor counts (> 55,000) so noisy images never hang Illustrator; fall back safely to pure smooth base.
"""

from __future__ import annotations

import logging
import time
from dataclasses import dataclass

import numpy as np
from PIL import Image, ImageFilter

from app.imaging.io import flatten_onto_white, scaled_size
from app.imaging.layer_trace import LayerParams, trace_layers
from app.imaging.layers import VectorArt
from app.imaging.upscale import ASPECT_TOLERANCE
from app.imaging.vectorize import PRESETS, prepare_trace_image

log = logging.getLogger("jersey.imaging.hybrid")

HYBRID_BASE_DPI = 120  # smooth gradients have no high-frequency edges; 120 dpi saves ~40% RAM/EPS size vs 150 dpi
WORK_LONG_EDGE = 1280
TRACE_LONG_EDGE = 2048
MERGE_COLOR_TOL = 26.0
EDGE_JUMP_MEDIAN = 60.0
EDGE_JUMP_SHARP = 50.0
EDGE_SHARP_FRAC = 0.65
INTERIOR_ERR_MEDIAN = 9.5
INTERIOR_ERR_P90 = 24.0
MAX_CANVAS_SHARE = 0.38
MAX_BG_ACCENT_SHARE = 0.12  # disconnected interior accents of a dominant (>38%) canvas colour
MIN_COMP_SHARE = 0.00025
MAX_HYBRID_ANCHORS = 55_000


@dataclass
class HybridResult:
    base: Image.Image  # smooth RGB gradient canvas (inpainted under extracted vectors)
    art: VectorArt | None  # crisp editable colour layers to stack above `base`, or None for pure smooth base
    vector_share: float  # fraction of pixels extracted into vector layers (0.0 .. 1.0)


def _connected_components(mask: np.ndarray) -> tuple[np.ndarray, int]:
    """Fast 4-connected component labeling via row-run union-find (pure numpy/Python)."""
    h, w = mask.shape
    labels = np.zeros((h, w), dtype=np.int32)
    parent: list[int] = [0]
    next_id = 1
    prev_runs: list[tuple[int, int, int]] = []
    for y in range(h):
        row = mask[y]
        if not row.any():
            prev_runs = []
            continue
        padded = np.empty(w + 2, dtype=np.uint8)
        padded[0] = 0
        padded[1:-1] = row
        padded[-1] = 0
        diff = np.diff(padded.astype(np.int8))
        starts = np.flatnonzero(diff == 1)
        ends = np.flatnonzero(diff == -1)
        cur_runs: list[tuple[int, int, int]] = []
        pi = 0
        plen = len(prev_runs)
        for s, e in zip(starts.tolist(), ends.tolist()):
            while pi < plen and prev_runs[pi][1] <= s:
                pi += 1
            j = pi
            matched: list[int] = []
            while j < plen and prev_runs[j][0] < e:
                matched.append(prev_runs[j][2])
                j += 1
            if not matched:
                cid = next_id
                next_id += 1
                parent.append(cid)
            else:
                roots = []
                for m in matched:
                    r = m
                    while parent[r] != r:
                        parent[r] = parent[parent[r]]
                        r = parent[r]
                    roots.append(r)
                cid = min(roots)
                for r in roots:
                    parent[r] = cid
            labels[y, s:e] = cid
            cur_runs.append((s, e, cid))
        prev_runs = cur_runs
    lut = np.zeros(next_id, dtype=np.int32)
    remap: dict[int, int] = {}
    count = 0
    for i in range(1, next_id):
        r = i
        while parent[r] != r:
            r = parent[r]
        if r not in remap:
            count += 1
            remap[r] = count
        lut[i] = remap[r]
    return lut[labels], count


def _merge_near_colors(p_arr: np.ndarray, tol: float = MERGE_COLOR_TOL) -> tuple[np.ndarray, np.ndarray]:
    """Merge near-duplicate palette shades (largest clusters first) so solid stripes stay single vector layers."""
    h, w, _ = p_arr.shape
    flat = p_arr.reshape(-1, 3)
    colors, inv, counts = np.unique(flat, axis=0, return_inverse=True, return_counts=True)
    order = np.argsort(-counts)
    rep_colors: list[np.ndarray] = []
    remap = np.zeros(len(colors), dtype=np.int32)
    for idx in order:
        c = colors[idx].astype(np.float32)
        assigned = -1
        best_d = tol
        for ri, rc in enumerate(rep_colors):
            d = float(np.linalg.norm(c - rc))
            if d <= best_d:
                best_d = d
                assigned = ri
        if assigned < 0:
            assigned = len(rep_colors)
            rep_colors.append(c)
        remap[idx] = assigned
    merged_idx = remap[inv].reshape(h, w)
    palette = np.round(np.stack(rep_colors, axis=0)).astype(np.uint8)
    return merged_idx, palette


def _shift_max_diff(arr: np.ndarray, mask: np.ndarray, radius: int = 4) -> np.ndarray:
    """For pixels inside `mask` near its boundary, measure max RGB jump across `radius` px in the original image."""
    h, w, _ = arr.shape
    f = arr.astype(np.float32)
    best = np.zeros((h, w), dtype=np.float32)
    for dy, dx in (
        (-radius, 0), (radius, 0), (0, -radius), (0, radius),
        (-radius, -radius), (-radius, radius), (radius, -radius), (radius, radius),
    ):
        y0 = max(0, -dy)
        y1 = min(h, h - dy)
        x0 = max(0, -dx)
        x1 = min(w, w - dx)
        if y1 <= y0 or x1 <= x0:
            continue
        inside = mask[y0:y1, x0:x1]
        outside = ~mask[y0 + dy:y1 + dy, x0 + dx:x1 + dx]
        cross = inside & outside
        if not cross.any():
            continue
        diff = np.linalg.norm(f[y0:y1, x0:x1] - f[y0 + dy:y1 + dy, x0 + dx:x1 + dx], axis=2)
        cur = best[y0:y1, x0:x1]
        cur[cross] = np.maximum(cur[cross], diff[cross])
    return best


def _erode_mask(mask: np.ndarray, r: int = 2) -> np.ndarray:
    return np.asarray(Image.fromarray(mask.astype(np.uint8) * 255).filter(ImageFilter.MinFilter(2 * r + 1))) > 127


def _dilate_mask(mask: np.ndarray, r: int = 3) -> np.ndarray:
    return np.asarray(Image.fromarray(mask.astype(np.uint8) * 255).filter(ImageFilter.MaxFilter(2 * r + 1))) > 127


def _pyramid_inpaint(rgb: np.ndarray, hole_mask: np.ndarray) -> np.ndarray:
    """Fast multi-scale pull-push inpainting so moving/recolouring vectors reveals a clean smooth canvas."""
    if not hole_mask.any() or hole_mask.all():
        return rgb
    h, w, _ = rgb.shape
    valid = (~hole_mask).astype(np.float32)
    cur_c = rgb.astype(np.float32) * valid[..., None]
    cur_w = valid
    pyr_c = [cur_c]
    pyr_w = [cur_w]
    ch, cw = h, w
    while max(ch, cw) > 24:
        nh, nw = max(1, ch // 2), max(1, cw // 2)
        c_im = [Image.fromarray(pyr_c[-1][:, :, k]).resize((nw, nh), Image.Resampling.BILINEAR) for k in range(3)]
        w_im = Image.fromarray(pyr_w[-1]).resize((nw, nh), Image.Resampling.BILINEAR)
        pyr_c.append(np.stack([np.asarray(im, dtype=np.float32) for im in c_im], axis=2))
        pyr_w.append(np.asarray(w_im, dtype=np.float32))
        ch, cw = nh, nw
    w0, c0 = pyr_w[-1], pyr_c[-1]
    mean_col = c0.sum(axis=(0, 1)) / max(1e-6, float(w0.sum()))
    filled = np.where(w0[..., None] > 1e-4, c0 / np.maximum(w0[..., None], 1e-6), mean_col)
    for lvl in range(len(pyr_c) - 2, -1, -1):
        th, tw = pyr_w[lvl].shape
        up = np.stack(
            [
                np.asarray(Image.fromarray(filled[:, :, k]).resize((tw, th), Image.Resampling.BILINEAR), dtype=np.float32)
                for k in range(3)
            ],
            axis=2,
        )
        wl, cl = pyr_w[lvl], pyr_c[lvl]
        norm_c = cl / np.maximum(wl[..., None], 1e-6)
        alpha = np.clip(wl, 0.0, 1.0)[..., None]
        filled = norm_c * alpha + up * (1.0 - alpha)
    filled_u8 = np.clip(np.round(filled), 0, 255).astype(np.uint8)
    soft = np.asarray(Image.fromarray(filled_u8).filter(ImageFilter.GaussianBlur(radius=4)))
    out = rgb.copy()
    out[hole_mask] = soft[hole_mask]
    return out


def _crop_to_aspect(img: Image.Image, target_size: tuple[int, int]) -> Image.Image:
    """Centre-crop `img` to `target_size`'s aspect ratio when off by more than ASPECT_TOLERANCE (same as upscale_to_size)."""
    ratio = target_size[0] / target_size[1]
    if abs((img.width / img.height) / ratio - 1) <= ASPECT_TOLERANCE:
        return img
    if img.width / img.height > ratio:
        width = max(1, round(img.height * ratio))
        left = (img.width - width) // 2
        return img.crop((left, 0, left + width, img.height))
    height = max(1, round(img.width / ratio))
    top = (img.height - height) // 2
    return img.crop((0, top, img.width, top + height))


def build_hybrid(
    img: Image.Image,
    *,
    base_size: tuple[int, int] | None = None,
) -> HybridResult:
    """Split `img` into a smooth inpainted raster base and crisp editable vector layers on top.

    `base_size`: optional (width, height) in pixels for the smooth raster base (e.g. 120 dpi for print panels).
    """
    started = time.perf_counter()
    rgb = flatten_onto_white(img)
    if base_size and base_size[0] > 0 and base_size[1] > 0:
        rgb = _crop_to_aspect(rgb, base_size)
        target_size = base_size
    else:
        target_size = rgb.size
    fw, fh = rgb.size

    if min(fw, fh) < 32:
        base_img = rgb if rgb.size == target_size else rgb.resize(target_size, Image.Resampling.LANCZOS)
        return HybridResult(base=base_img, art=None, vector_share=0.0)

    # 1. Downscale working copy for fast, low-memory classification
    ww, wh = scaled_size((fw, fh), WORK_LONG_EDGE) if max(fw, fh) > WORK_LONG_EDGE else (fw, fh)
    work = rgb if (ww, wh) == (fw, fh) else rgb.resize((ww, wh), Image.Resampling.LANCZOS)
    work_arr = np.asarray(work)

    # 2. Quantize & merge near-duplicate palette shades
    poster = prepare_trace_image(work, PRESETS["standard"], 24)
    if poster.size != (ww, wh):
        poster = poster.resize((ww, wh), Image.Resampling.NEAREST)
    merged_idx, palette = _merge_near_colors(np.asarray(poster), tol=MERGE_COLOR_TOL)
    del poster
    merged_rgb = palette[merged_idx]

    # 3. Classify components by real boundary contrast & interior colour flatness
    total_px = wh * ww
    min_comp_area = max(120, int(total_px * MIN_COMP_SHARE))
    max_canvas_area = int(total_px * MAX_CANVAS_SHARE)
    max_bg_accent_area = int(total_px * MAX_BG_ACCENT_SHARE)
    keep_mask = np.zeros((wh, ww), dtype=bool)
    margin = min(4, wh // 8, ww // 8)

    if len(palette) > 1:
        for ci in range(len(palette)):
            m = merged_idx == ci
            area = int(m.sum())
            if area < min_comp_area:
                continue
            is_bg_color = area > max_canvas_area
            er = _erode_mask(m, 2)
            boundary = m & (~er)
            if margin > 0:
                boundary[:margin, :] = False
                boundary[-margin:, :] = False
                boundary[:, :margin] = False
                boundary[:, -margin:] = False
            if int(boundary.sum()) < 25:
                continue
            jumps = _shift_max_diff(work_arr, m, radius=4)
            comp_labels, n_comp = _connected_components(m)
            for comp_id in range(1, n_comp + 1):
                cm = comp_labels == comp_id
                c_area = int(cm.sum())
                if c_area < min_comp_area or c_area > max_canvas_area:
                    continue
                if is_bg_color and (
                    c_area > max_bg_accent_area
                    or cm[0, :].any()
                    or cm[-1, :].any()
                    or cm[:, 0].any()
                    or cm[:, -1].any()
                ):
                    continue
                cb = cm & boundary
                if int(cb.sum()) < 20:
                    continue
                cj = jumps[cb]
                c_med_jump = float(np.median(cj))
                c_sharp_frac = float((cj >= EDGE_JUMP_SHARP).mean())
                ci_mask = cm & er
                if int(ci_mask.sum()) < 25:
                    ci_mask = cm
                orig_med = np.median(work_arr[ci_mask].astype(np.float32), axis=0)
                errs = np.linalg.norm(work_arr[ci_mask].astype(np.float32) - orig_med, axis=1)
                c_err = float(np.median(errs))
                c_p90 = float(np.percentile(errs, 90))
                if (
                    c_med_jump >= EDGE_JUMP_MEDIAN
                    and c_sharp_frac >= EDGE_SHARP_FRAC
                    and c_err <= INTERIOR_ERR_MEDIAN
                    and c_p90 <= INTERIOR_ERR_P90
                ):
                    keep_mask |= cm

    del work_arr, merged_idx
    vec_share = float(keep_mask.mean())

    # 4. Trace only the extracted flat shapes (skip if empty or covering almost everything)
    art: VectorArt | None = None
    if keep_mask.any() and vec_share < 0.92:
        trace_w, trace_h = scaled_size((fw, fh), TRACE_LONG_EDGE)
        keep_hi = (
            np.asarray(
                Image.fromarray(keep_mask.astype(np.uint8) * 255).resize((trace_w, trace_h), Image.Resampling.NEAREST)
            )
            > 127
        )
        rgb_hi = np.asarray(Image.fromarray(merged_rgb).resize((trace_w, trace_h), Image.Resampling.NEAREST))
        vec_rgba = np.zeros((trace_h, trace_w, 4), dtype=np.uint8)
        vec_rgba[..., :3] = rgb_hi
        vec_rgba[..., 3] = np.where(keep_hi, 255, 0)
        del keep_hi, rgb_hi
        candidate = trace_layers(
            Image.fromarray(vec_rgba, mode="RGBA"),
            LayerParams(speckle_area=24, merge_tol=8, fit_tol=0.95, corner_window=3.0, corner_deg=35.0, corner_dmax=3.0),
        )
        del vec_rgba
        if candidate.layers and candidate.anchor_count <= MAX_HYBRID_ANCHORS:
            art = candidate
        elif candidate.anchor_count > MAX_HYBRID_ANCHORS:
            log.warning(
                "hybrid: extracted vector complexity too high (%d anchors > %d); falling back to smooth raster base",
                candidate.anchor_count,
                MAX_HYBRID_ANCHORS,
            )
            keep_mask[:] = False
            vec_share = 0.0
    else:
        keep_mask[:] = False
        vec_share = 0.0

    del merged_rgb

    # 5. Build smooth raster base (inpainted under the extracted vectors so layers are cleanly movable/recolourable)
    base_img = rgb if rgb.size == target_size else rgb.resize(target_size, Image.Resampling.LANCZOS)
    if art is not None and keep_mask.any():
        bw, bh = base_img.size
        base_arr = np.asarray(base_img)
        hole_base = _dilate_mask(
            np.asarray(Image.fromarray(keep_mask.astype(np.uint8) * 255).resize((bw, bh), Image.Resampling.NEAREST))
            > 127,
            r=3,
        )
        inpainted = _pyramid_inpaint(base_arr, hole_base)
        del base_arr, hole_base
        base_img = Image.fromarray(inpainted, mode="RGB")
        del inpainted

    log.info(
        "hybrid %dx%d -> base %dx%d in %.2fs: %.1f%% vector (%d layers, %d subpaths, %d anchors)",
        fw,
        fh,
        base_img.size[0],
        base_img.size[1],
        time.perf_counter() - started,
        vec_share * 100.0,
        len(art.layers) if art else 0,
        art.subpath_count if art else 0,
        art.anchor_count if art else 0,
    )
    return HybridResult(base=base_img, art=art, vector_share=vec_share)
