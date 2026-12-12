/**
 * Recreate tab: upload a low-res reference jersey, choose RecreateOptions, generate,
 * then review results (before/after, palette) and download PNG / EPS / SVG.
 */
import { api, fileSig, getConfig, pressId } from './api.js';
import {
  h, icon, uid, clear, replace, fmtBytes, fmtDims, fmtDateTime, fmtRelative, storage,
  imageFilesFrom, hasFiles, checkImageFile, readImageSize,
} from './dom.js';
import { createProgress, isActive, statusBadge, watchJob } from './jobs.js';
import { createResults, customerError, customerWarnings, jobCostText, withoutModel } from './results.js';
import { createOutputSettings, openPromptPreview, pickKnown } from './settings.js';
import { needHint, onPurse, panelItems, refreshPurse, shortage } from './tokens.js';
import {
  announce, callout, checkboxEl, choiceCards, choiceExample, field, segmented, setBusy, switchEl, toast, toggleGroup,
} from './ui.js';

const PANELS = [['front', 'Front'], ['back', 'Back'], ['sleeve', 'Sleeve']];
const JOB_ID_RE = /^\d{8}-\d{6}-[0-9a-f]{6}$/;
const NOTES_MAX = 2000; // RecreateOptions.notes max_length

const REMOVALS = [
  ['remove_logos', 'Logos & crests'],
  ['remove_sponsors', 'Sponsor marks'],
  ['remove_names', 'Player / team names'],
  ['remove_numbers', 'Numbers'],
  ['remove_other_text', 'Other text'],
];

const FIDELITY_HINTS = {
  exact: 'Keep every shape, colour and position exactly as in the reference.',
  clean: 'Also straighten lines, even out colours and tidy small defects.',
};

/* ---------- reference uploads ---------- */

/**
 * One picture slot: dropzone -> preview with Replace / Remove. state.size: undefined = loading, null = no
 * preview for this format. decorate(img) may wrap the preview image (the front's crop box).
 */
function createUploadSlot({ maxMb, dropTitle, addedText, decorate, onAccept, onChange, paste = true }) {
  const state = { file: null, url: null, size: undefined };
  const input = h('input', { type: 'file', accept: 'image/*', hidden: true });
  const dropzone = h('button', { type: 'button', class: 'dropzone', onClick: () => input.click() },
    h('span', { class: 'dropzone-icon' }, icon('upload')),
    h('span', { class: 'dropzone-title' }, dropTitle),
    h('span', null, paste ? 'or click to browse · paste with Ctrl+V / ⌘V' : 'or click to browse'),
    h('span', { class: 'dropzone-hint' }, `PNG, JPEG, WebP, GIF, BMP or TIFF · up to ${maxMb} MB`));
  const preview = h('div', { class: 'upload-preview', hidden: true });
  const el = h('div', { class: 'upload-slot' }, dropzone, preview, input);
  input.addEventListener('change', () => {
    if (input.files && input.files[0]) accept(input.files[0]);
    input.value = '';
  });

  async function accept(file) {
    const problem = checkImageFile(file, maxMb);
    if (problem) {
      toast(problem, { kind: 'error' });
      return;
    }
    if (state.url) URL.revokeObjectURL(state.url);
    Object.assign(state, { file, url: URL.createObjectURL(file), size: undefined });
    if (onAccept) onAccept();
    render();
    onChange();
    const size = await readImageSize(state.url);
    if (state.file !== file) return;
    state.size = size;
    render();
    onChange();
    announce(`${addedText}${size ? `, ${size.width} by ${size.height} pixels` : ''}.`);
  }

  function remove() {
    if (state.url) URL.revokeObjectURL(state.url);
    Object.assign(state, { file: null, url: null, size: undefined });
    render();
    onChange();
    dropzone.focus();
  }

  function render() {
    const { file, size } = state;
    dropzone.hidden = Boolean(file);
    preview.hidden = !file;
    if (!file) {
      clear(preview);
      return;
    }
    const details = [size ? fmtDims(size.width, size.height) : null, fmtBytes(file.size)].filter(Boolean).join(' · ');
    const img = h('img', { src: state.url, alt: 'Selected reference image' });
    replace(preview,
      h('div', { class: 'upload-frame checker' }, size === null
        ? h('div', { class: 'upload-noimg' }, icon('image'), 'No preview for this format, but it can still be uploaded.')
        : (decorate && size ? decorate(img) : img)),
      h('div', { class: 'upload-row' },
        h('div', { class: 'upload-meta' },
          h('div', { class: 'upload-name', title: file.name || 'Pasted image' }, file.name || 'Pasted image'),
          h('div', { class: 'upload-details' }, details)),
        h('button', { type: 'button', class: 'btn btn-sm', onClick: () => input.click() }, 'Replace'),
        h('button', { type: 'button', class: 'btn btn-sm btn-icon btn-ghost', 'aria-label': 'Remove image', title: 'Remove image', onClick: remove }, icon('trash'))),
      size && Math.max(size.width, size.height) < 512
        ? callout('info', 'Small image: the model has little detail to work from. Use the largest version you have.')
        : null);
  }

  return { el, state, accept, render, focus: () => (state.file ? preview.querySelector('button') : dropzone).focus() };
}

const WHOLE = { l: 0, t: 0, r: 1, b: 1, a: 0 }; // a: how far the box is turned, in degrees clockwise
const MIN_CROP = 0.05; // RecreateOptions: the smallest crop side, as a fraction of the picture
const TURN_MAX = 45; // RecreateOptions: how far a crop box may be turned, either way
const CROP_PRESETS = [
  ['Whole picture', WHOLE],
  ['Left half', { l: 0, t: 0, r: 0.5, b: 1 }],
  ['Right half', { l: 0.5, t: 0, r: 1, b: 1 }],
];
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/**
 * A crop box over a picture: the blue "Front" box (kind 'front') or the orange "Back" box (kind 'back'). Drag it to
 * move, drag a corner to resize; arrow keys move it (Shift+arrows resize). value() is RecreateOptions.front_crop /
 * back_crop: null for the whole picture.
 *
 * The box can be turned about its own middle, for a jersey that lies at an angle in its photo (the owner, 2026-12-06):
 * the round handle at its top edge, or Alt+arrow keys. angle() is RecreateOptions.front_crop_angle and its like: the
 * server turns the picture upright under the box before it cuts. `turns` false (a server that does not know the
 * setting yet): no handle, and the box stays upright.
 */
const CROP_NAMES = { front: 'Front', back: 'Back', sleeve: 'Sleeve' };
const cropAria = (kind, turns) => (turns
  ? `${CROP_NAMES[kind]} crop box: drag to move, drag a corner to resize, drag the round handle to turn; arrow keys move it, Shift+arrow keys resize it, Alt+arrow keys turn it`
  : `${CROP_NAMES[kind]} crop box: drag to move, drag a corner to resize; arrow keys move it, Shift+arrow keys resize it`);

function createCrop(kind, { turns = true } = {}) {
  const box = { ...WHOLE };
  const tag = h('span', { class: 'crop-tag' }, CROP_NAMES[kind]);
  const frame = h('div', { class: ['crop-box', `is-${kind}`], tabindex: '0', role: 'group', 'aria-label': cropAria(kind, turns) },
    tag, ['nw', 'ne', 'sw', 'se'].map((corner) => h('span', { class: `crop-handle is-${corner}`, dataset: { corner } })),
    turns ? h('span', { class: 'crop-turn', title: 'Turn the box', 'aria-hidden': 'true' }) : null);
  // The picture outside the box is dimmed, so the part that will be used stands out (lighter while dragging): one
  // layer over the whole picture with the box, turned or not, cut out of it.
  const shade = h('div', { class: 'crop-shade', 'aria-hidden': 'true' });
  let drag = null;
  let pic = null; // the picture under the box: its proportions make a true rectangle of the box's fractions
  const rad = (deg) => deg * Math.PI / 180;

  /** The picture's width over its height, as shown. */
  function aspect() {
    const stage = frame.parentElement;
    const shown = stage ? stage.getBoundingClientRect() : null;
    if (shown && shown.width > 0 && shown.height > 0) return shown.width / shown.height;
    return pic && pic.naturalWidth && pic.naturalHeight ? pic.naturalWidth / pic.naturalHeight : 1;
  }

  function place() {
    const pct = (v) => `${v * 100}%`;
    Object.assign(frame.style, { left: pct(box.l), top: pct(box.t), width: pct(box.r - box.l), height: pct(box.b - box.t), transform: box.a ? `rotate(${box.a}deg)` : '' });
    // the box's corners as fractions of the picture: it is turned about its middle, on the picture's true proportions
    const k = aspect();
    const [cx, cy, hw, hh] = [(box.l + box.r) / 2 * k, (box.t + box.b) / 2, (box.r - box.l) / 2 * k, (box.b - box.t) / 2];
    const [cos, sin] = [Math.cos(rad(box.a)), Math.sin(rad(box.a))];
    const hole = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([sx, sy]) => `${pct((cx + sx * hw * cos - sy * hh * sin) / k)} ${pct(cy + sx * hw * sin + sy * hh * cos)}`);
    shade.style.clipPath = `polygon(evenodd, 0 0, 100% 0, 100% 100%, 0 100%, 0 0, ${hole.join(', ')}, ${hole[0]})`;
  }

  function move(next, corner) {
    let { l, t, r, b } = next;
    if (!corner) { // keep the size, stay inside the picture
      const w = r - l;
      const ht = b - t;
      l = clamp(l, 0, 1 - w);
      t = clamp(t, 0, 1 - ht);
      Object.assign(box, { l, t, r: l + w, b: t + ht });
    } else {
      const min = MIN_CROP + 0.001; // a hair above the server's limit, so rounding can never fall below it
      if (corner.includes('w')) l = clamp(l, 0, box.r - min);
      if (corner.includes('e')) r = clamp(r, box.l + min, 1);
      if (corner.includes('n')) t = clamp(t, 0, box.b - min);
      if (corner.includes('s')) b = clamp(b, box.t + min, 1);
      Object.assign(box, { l, t, r, b });
    }
    place();
  }

  /** A corner of a turned box pulled by (dx, dy) screen pixels on a picture shown w by h: the opposite corner stays
   * where it is, and the box keeps its turn. A pull that would take the box's upright shape off the picture is
   * not followed. */
  function resizeTurned(corner, start, dx, dy, w, h) {
    const [sx, sy] = [corner.includes('e') ? 1 : -1, corner.includes('s') ? 1 : -1];
    const [cos, sin] = [Math.cos(rad(start.a)), Math.sin(rad(start.a))];
    const [cx, cy, hw, hh] = [(start.l + start.r) / 2 * w, (start.t + start.b) / 2 * h, (start.r - start.l) / 2 * w, (start.b - start.t) / 2 * h];
    const fixed = [cx - sx * hw * cos + sy * hh * sin, cy - sx * hw * sin - sy * hh * cos];
    const pulled = [cx + sx * hw * cos - sy * hh * sin + dx, cy + sx * hw * sin + sy * hh * cos + dy];
    // the pulled corner as seen along the box's own two sides, from the corner that stays
    const along = [(pulled[0] - fixed[0]) * cos + (pulled[1] - fixed[1]) * sin, -(pulled[0] - fixed[0]) * sin + (pulled[1] - fixed[1]) * cos];
    const min = MIN_CROP + 0.001;
    const [nw, nh] = [Math.max(min * w, sx * along[0]), Math.max(min * h, sy * along[1])];
    const middle = [fixed[0] + sx * nw / 2 * cos - sy * nh / 2 * sin, fixed[1] + sx * nw / 2 * sin + sy * nh / 2 * cos];
    const next = { l: (middle[0] - nw / 2) / w, r: (middle[0] + nw / 2) / w, t: (middle[1] - nh / 2) / h, b: (middle[1] + nh / 2) / h };
    if (next.l < 0 || next.t < 0 || next.r > 1 || next.b > 1) return;
    Object.assign(box, next);
    place();
  }

  function turnTo(degrees) {
    const a = clamp(Math.round(degrees * 2) / 2, -TURN_MAX, TURN_MAX);
    box.a = Math.abs(a) < 1.5 ? 0 : a; // close to upright is upright
    place();
  }

  frame.addEventListener('pointerdown', (e) => {
    const stage = frame.parentElement.getBoundingClientRect();
    const turning = turns && e.target.classList.contains('crop-turn');
    drag = {
      corner: turning ? '' : e.target.dataset.corner || '', turning, x: e.clientX, y: e.clientY, start: { ...box }, w: stage.width, h: stage.height,
      cx: stage.left + (box.l + box.r) / 2 * stage.width, cy: stage.top + (box.t + box.b) / 2 * stage.height,
    };
    frame.focus({ preventScroll: true });
    frame.parentElement.classList.add('is-dragging');
    frame.setPointerCapture(e.pointerId);
    e.preventDefault();
  });
  frame.addEventListener('pointermove', (e) => {
    if (!drag) return;
    if (drag.turning) { // the handle stands over the box's middle: straight up from the middle is no turn
      let a = Math.atan2(e.clientY - drag.cy, e.clientX - drag.cx) * 180 / Math.PI + 90;
      if (a > 180) a -= 360;
      turnTo(a);
      return;
    }
    const s = drag.start;
    const c = drag.corner;
    if (c && s.a) {
      resizeTurned(c, s, e.clientX - drag.x, e.clientY - drag.y, drag.w, drag.h);
      return;
    }
    const dx = (e.clientX - drag.x) / drag.w;
    const dy = (e.clientY - drag.y) / drag.h;
    move({
      l: s.l + (!c || c.includes('w') ? dx : 0), r: s.r + (!c || c.includes('e') ? dx : 0),
      t: s.t + (!c || c.includes('n') ? dy : 0), b: s.b + (!c || c.includes('s') ? dy : 0),
    }, c);
  });
  const end = () => {
    drag = null;
    if (frame.parentElement) frame.parentElement.classList.remove('is-dragging');
  };
  frame.addEventListener('pointerup', end);
  frame.addEventListener('pointercancel', end);
  frame.addEventListener('keydown', (e) => {
    const step = 0.01;
    const d = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
    if (!d) return;
    e.preventDefault();
    if (e.altKey) {
      if (turns && d[0]) turnTo(box.a + Math.sign(d[0]) * (Math.abs(box.a) < 1.5 ? 2 : 1)); // a degree at a time, past the catch at upright
    } else if (e.shiftKey) move({ ...box, r: box.r + d[0], b: box.b + d[1] }, 'se');
    else move({ l: box.l + d[0], r: box.r + d[0], t: box.t + d[1], b: box.b + d[1] }, '');
  });

  return {
    wrap(img) {
      pic = img;
      if (!img.complete || !img.naturalWidth) img.addEventListener('load', place, { once: true });
      place();
      return h('div', { class: 'crop-stage' }, img, shade, frame);
    },
    set(next) {
      Object.assign(box, { a: 0 }, next);
      place();
    },
    reset() {
      Object.assign(box, WHOLE);
      place();
    },
    box: () => ({ ...box }),
    /** The box is for the front (blue), the back (orange) or a sleeve asked for alone (green). */
    setKind(next) {
      if (frame.classList.contains(`is-${next}`)) return;
      frame.classList.remove('is-front', 'is-back', 'is-sleeve');
      frame.classList.add(`is-${next}`);
      tag.textContent = CROP_NAMES[next];
      frame.setAttribute('aria-label', cropAria(next, turns));
    },
    value() {
      const whole = box.l <= 0 && box.t <= 0 && box.r >= 1 && box.b >= 1;
      return whole ? null : [box.l, box.t, box.r, box.b].map((v) => Math.round(v * 10000) / 10000);
    },
    /** How far the box is turned, in degrees clockwise; 0 when it is upright. */
    angle: () => Math.round(box.a * 10) / 10,
  };
}

/** The quick picks under a picture (whole / left half / right half) for one crop box, and its hint. */
function createCropTools(crop, kind, hintText, turns = true) {
  const hint = h('p', { class: 'hint' }, hintText);
  const turnHint = turns ? h('p', { class: 'hint' }, 'If the jersey lies at an angle, turn the box with the round handle at its top edge, so that the box stands as the jersey does.') : null;
  const dot = h('span', { class: ['crop-dot', `is-${kind}`], 'aria-hidden': 'true' });
  const name = h('span', null, CROP_NAMES[kind]);
  const el = h('div', { class: 'crop-tools' },
    h('div', { class: 'crop-quick' },
      h('span', { class: 'crop-quick-label' }, dot, name),
      CROP_PRESETS.map(([label, box]) => h('button', { type: 'button', class: 'btn btn-sm', onClick: () => crop.set(box) }, label))),
    hint, turnHint);
  return {
    el,
    hint,
    setKind(next) {
      crop.setKind(next);
      dot.className = `crop-dot is-${next}`;
      if (name.dataset.kind !== next) {
        name.dataset.kind = next;
        name.textContent = CROP_NAMES[next];
      }
    },
  };
}

function stepCard(step, title, children) {
  const id = uid('card-title');
  return h('section', { class: 'card', 'aria-labelledby': id },
    h('div', { class: 'card-header' },
      h('span', { class: 'step', 'aria-hidden': 'true' }, String(step)),
      h('h2', { class: 'card-title', id }, title)),
    h('div', { class: 'card-body' }, children));
}

/** customer: production panels only, with a choice of which panels to make and one picture per panel (the
 * /customerep flow). Without staff (/customerep for showing clients a demo, /experiment) there are no output
 * settings, prompt, model names, costs or image details. staff: /panels, the studio's panel page (2026-11-07): the
 * same flow plus everything the studio page shows (output settings, View prompt, costs, image details) and the back
 * as the front mirrored or copied. The studio page itself no longer makes panels: it links to /panels when the server
 * serves that page (config.panels_page), and builds its panel row hidden. client: a client page (/client_<name>):
 * what the job needs from the client's purse of our tokens (tokens.js), and Generate stays off when it can't cover it
 * (the server refuses such a job too). */
export function initRecreate(root, { customer = false, staff = false, keyPrefix = 'customer', client = '', jobsBox = null } = {}) {
  const config = getConfig();
  const defaults = config.defaults.recreate;
  const maxMb = config.limits.max_upload_mb;
  const LAST_JOB_KEY = customer ? `${keyPrefix}.lastJob` : 'recreate.lastJob';
  const PRESS_KEY = customer ? `${keyPrefix}.press` : 'recreate.press'; // a Generate not answered yet (api.pressId)
  const forClient = customer && !staff; // hide the studio's details (models, costs, prompts, sizes, badges)
  let busy = false;
  let current = null;

  /* ---------- 1. reference image(s) ---------- */
  // The studio page: one picture with a blue crop box (pattern, flat jersey and HD replica use only that).
  // "Is the back different?" (sides) and the separate back picture (backPart) belonged to the studio page's panels:
  // a front and a back picture, each with its own box. Since 2026-11-07 no page shows them (panels moved to /panels,
  // which like /customerep has one picture per panel); the code is kept, not deleted, as with the Clean-up card.
  const sides = segmented({
    legend: 'Is the back design different from the front? (apart from name and number)',
    options: [{ value: 'same', label: 'No, the same' }, { value: 'different', label: 'Yes, different' }],
    value: 'same',
    split: true,
    onChange: syncSides,
  });
  // a crop box turns only where the server knows what to do with its angle (an older server would cut it upright)
  const turns = 'front_crop_angle' in defaults;
  const crop = createCrop('front', { turns });
  const backCrop = createCrop('back', { turns });
  const front = createUploadSlot({
    maxMb, dropTitle: 'Drop a jersey photo or mockup here', addedText: 'Reference image added',
    decorate: (img) => crop.wrap(img),
    onAccept: () => crop.reset(),
    onChange: syncSides,
    paste: !customer,
  });
  const back = createUploadSlot({
    maxMb, dropTitle: 'Drop the back picture here', addedText: 'Back picture added',
    decorate: (img) => backCrop.wrap(img),
    onAccept: () => backCrop.reset(),
    onChange: syncSides,
    paste: !customer,
  });
  const frontTitle = h('div', { class: 'field-label' }, 'Front picture');
  const SAME_HINT = 'If the picture shows both the front and the back, drag the blue box around the front only. The AI then sees more of the jersey’s detail.';
  const BACK_HINT = 'If the picture shows more than the back, drag the orange box around the back only. The AI then sees more of its detail.';
  const SLEEVE_HINT = 'Drag the green box around the part of the picture to use for the sleeve, or keep the whole picture.';
  const frontTools = createCropTools(crop, 'front', SAME_HINT, turns);
  const cropTools = frontTools.el;
  const backTools = createCropTools(backCrop, 'back', 'Drag the orange box around the back jersey.', turns);
  const backMethod = segmented({
    legend: 'Back',
    options: [{ value: 'mirror', label: 'Mirror of the front' }, { value: 'copy', label: 'Copy of the front' }],
    value: defaults.back === 'copy' ? 'copy' : 'mirror',
    hint: forClient ? 'The back is made from the front. Name and number are left off.'
      : 'The back is made from the front, so it costs no extra AI image. Name and number are left off.',
  });
  const frontOnlyHint = h('p', { class: 'hint' }, 'Only the front picture is used for this output type.');
  const backPart = h('div', { class: 'upload-back' },
    h('div', { class: 'field-label' }, 'Back picture'), back.el, backTools.el, frontOnlyHint,
    callout('info', 'If one picture shows both sides, add it to both slots: box the front in the first and the back in the second.'));

  /** The panels to make (chosen in the panel row; all three on a server too old to know the choice). */
  const chosen = () => (panelPick ? panelPick.values : PANELS.map(([value]) => value));
  /** "Is the back different?" would matter only for the studio page's panels with both the front and the back. The
   * studio page no longer makes panels (2026-11-07), and the customer flow (/customerep, /panels) never puts this
   * question on the page, so it is never asked now. Pattern, flat jersey and HD replica use the front picture only. */
  function sidesAsked() {
    const sel = chosen();
    return mode.value === 'panels' && sel.includes('front') && sel.includes('back');
  }
  const differentBack = () => sidesAsked() && sides.value === 'different';

  /* The customer page: one picture slot per chosen panel, each with its own box (blue front, orange back, green
     sleeve). With the front chosen, the back can be made from the front instead (mirrored; on /panels mirrored or
     copied); a later slot can reuse the picture above it. The first chosen panel's picture is sent as the reference
     (`image`, front_crop), a back of its own as back_image, and a sleeve made with other panels as sleeve_image
     (sleeve_crop). */
  const cust = customer ? (() => {
    const sleeveCrop = createCrop('sleeve', { turns });
    const sleeve = createUploadSlot({
      maxMb, dropTitle: 'Drop the sleeve picture here', addedText: 'Sleeve picture added',
      decorate: (img) => sleeveCrop.wrap(img), onAccept: () => sleeveCrop.reset(), onChange: syncSides, paste: false,
    });
    const sleeveTools = createCropTools(sleeveCrop, 'sleeve', SLEEVE_HINT, turns);
    const backSource = segmented({
      legend: 'Back',
      options: [{ value: 'image', label: 'Upload a picture (default)' }, { value: 'same', label: 'Front and back the same' }],
      value: 'image', split: true, onChange: syncSides,
    });
    backSource.el.querySelector('legend').classList.add('visually-hidden');
    const copyFrom = (source, target) => {
      const file = source.state.file;
      if (file) target.accept(file);
    };
    const backBtn = h('button', { type: 'button', class: 'btn btn-sm', onClick: () => copyFrom(front, back) },
      icon('copy'), 'Use front picture');
    const backReuse = {
      btn: backBtn,
      el: h('div', { class: 'reuse-row' }, backBtn, h('p', { class: 'hint' },
        'To crop the back from the front picture, press “Use front picture”, or upload a separate picture.')),
    };
    const sleeveFrontBtn = h('button', { type: 'button', class: 'btn btn-sm', onClick: () => copyFrom(front, sleeve) },
      icon('copy'), 'Use front picture');
    const sleeveBackBtn = h('button', { type: 'button', class: 'btn btn-sm', onClick: () => copyFrom(back, sleeve) },
      icon('copy'), 'Use back picture');
    const sleeveReuseHint = h('p', { class: 'hint' });
    const sleeveReuse = {
      btnFront: sleeveFrontBtn,
      btnBack: sleeveBackBtn,
      hint: sleeveReuseHint,
      el: h('div', { class: 'reuse-row' }, h('div', { class: 'reuse-btns' }, sleeveFrontBtn, sleeveBackBtn), sleeveReuseHint),
    };
    frontTools.hint.textContent = 'Drag the blue box around the front jersey.';
    const backSameHint = h('p', { class: 'hint' }, 'The back is made from the front. Name and number are left off.');
    const backUpload = h('div', { class: 'upload-back' }, backReuse.el, back.el, backTools.el);
    return {
      sleeve, sleeveCrop, sleeveTools, backSource, backReuse, sleeveReuse, backSameHint, backUpload,
      partFront: h('div', { class: 'upload-part' }, h('div', { class: 'field-label' }, 'Front picture'), front.el, cropTools),
      // /panels: "Front and back the same" then asks mirror or copy (the switch's own hint replaces backSameHint)
      partBack: h('div', { class: 'upload-part' }, h('div', { class: 'field-label' }, 'Back picture'), backSource.el, backSameHint,
        staff ? backMethod.el : null, backUpload),
      partSleeve: h('div', { class: 'upload-part' }, h('div', { class: 'field-label' }, 'Sleeve picture'), sleeveReuse.el, sleeve.el, sleeveTools.el),
    };
  })() : null;

  /** The customer page: the back is made from the front ("Front and back the same"), with no picture of its own. */
  const backFromFront = () => {
    const sel = chosen();
    return sel.includes('front') && sel.includes('back') && cust.backSource.value === 'same';
  };
  /** The customer page: [panel, slot, crop] for each chosen panel that needs a picture, in order. */
  function customerSlots() {
    const sel = chosen();
    return [['front', front, crop], ['back', back, backCrop], ['sleeve', cust.sleeve, cust.sleeveCrop]]
      .filter(([p]) => sel.includes(p) && !(p === 'back' && backFromFront()));
  }

  function syncCustomer() {
    const sel = chosen();
    const slots = customerSlots();
    const first = slots.length ? slots[0][1] : null;
    const hasFront = sel.includes('front');
    const hasOwnBack = sel.includes('back') && !backFromFront();
    cust.partFront.hidden = !hasFront;
    cust.partBack.hidden = !sel.includes('back');
    cust.partSleeve.hidden = !sel.includes('sleeve');
    cust.backSource.el.hidden = !hasFront; // without the front, the back needs its own picture
    cust.backSameHint.hidden = staff || !backFromFront();
    if (staff) backMethod.el.hidden = !backFromFront(); // mirror or copy, once the back is made from the front
    cust.backUpload.hidden = backFromFront();
    cust.backReuse.el.hidden = first === back;
    cust.backReuse.btn.disabled = !front.state.file;
    cust.sleeveReuse.el.hidden = first === cust.sleeve;
    cust.sleeveReuse.btnFront.hidden = !hasFront;
    cust.sleeveReuse.btnFront.disabled = !front.state.file;
    cust.sleeveReuse.btnBack.hidden = !hasOwnBack;
    cust.sleeveReuse.btnBack.disabled = !back.state.file;
    const sleeveHint = hasFront && hasOwnBack
      ? 'To crop the sleeve from the front or back picture, press a button above, or upload a separate picture.'
      : hasFront
        ? 'To crop the sleeve from the front picture, press “Use front picture”, or upload a separate picture.'
        : 'To crop the sleeve from the back picture, press “Use back picture”, or upload a separate picture.';
    if (cust.sleeveReuse.hint.dataset.en !== sleeveHint) {
      cust.sleeveReuse.hint.dataset.en = sleeveHint;
      cust.sleeveReuse.hint.textContent = sleeveHint;
    }
    cropTools.hidden = !front.state.size;
    backTools.el.hidden = !back.state.size;
    cust.sleeveTools.el.hidden = !cust.sleeve.state.size;
    syncReady();
  }

  function syncSides() {
    if (customer) {
      syncCustomer();
      return;
    }
    const same = !differentBack();
    const panels = mode.value === 'panels';
    const sel = chosen();
    // the picture's box: the front's, or, without the front, the back's, or a sleeve's asked for alone
    const kind = !panels || !sel.length || sel.includes('front') ? 'front' : sel.includes('back') ? 'back' : 'sleeve';
    frontTools.setKind(kind);
    sides.el.hidden = !sidesAsked();
    frontTitle.hidden = same;
    cropTools.hidden = !front.state.size;
    frontTools.hint.textContent = { back: BACK_HINT, sleeve: SLEEVE_HINT }[kind]
      || (same ? SAME_HINT : 'Drag the blue box around the front jersey.');
    backTools.el.hidden = same || !back.state.size;
    backMethod.el.hidden = !same || !panels || !(sel.includes('front') && sel.includes('back'));
    backPart.hidden = same;
    frontOnlyHint.hidden = panels;
    syncReady();
  }

  /** A pasted or dropped picture: the back slot when it is the one still missing, else the front. */
  function acceptFile(file, slot) {
    if (customer && !slot) { // the first chosen panel still without a picture, else the first one
      const slots = customerSlots();
      const open = slots.find(([, s]) => !s.state.file) || slots[0];
      (open ? open[1] : front).accept(file);
      return;
    }
    const target = slot || (differentBack() && front.state.file && !back.state.file ? back : front);
    target.accept(file);
  }

  let dragDepth = 0;
  root.addEventListener('dragenter', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth += 1;
    root.classList.add('is-dragover');
  });
  root.addEventListener('dragover', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  });
  root.addEventListener('dragleave', (e) => {
    if (!hasFiles(e)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) root.classList.remove('is-dragover');
  });
  root.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth = 0;
    root.classList.remove('is-dragover');
    const files = imageFilesFrom(e.dataTransfer);
    const slots = customer ? [front, back, cust.sleeve] : [front, ...(backPart.hidden ? [] : [back])];
    const hit = e.target instanceof Node ? slots.find((s) => s.el.contains(e.target)) : null;
    if (files.length) acceptFile(files[0], hit || null);
  });

  /* ---------- 2. what to make / 3. clean-up ---------- */
  const modes = config.catalog.recreate_modes;
  const PICK_HINT = 'Choose any of them, or all three. With one panel, the picture you add is the reference for that panel.';
  // the customer page: only the panels card, with a shorter description and the choice's hint inside it (the
  // owner's wording, 2026-11-04)
  const customerModes = modes.filter((m) => m.value === 'panels')
    .map((m) => ({ ...m, description: '৩টি প্রিন্ট-রেডি প্যানেল: ফ্রন্ট, ব্যাক ও স্লিভ।', note: PICK_HINT }));
  // The studio page has no Production panels card since 2026-11-07 (the owner's choice): in its place a link to
  // /panels, the same flow as /customerep with the studio's details. The link shows only when the server serves that
  // page (config.panels_page; JERSEY_PANELS_PAGE=false turns both off).
  const studioModes = modes.filter((m) => m.value !== 'panels');
  const mode = choiceCards({
    legend: 'Output type', options: customer ? customerModes : studioModes,
    value: customer ? 'panels' : studioModes.some((m) => m.value === defaults.mode) ? defaults.mode : studioModes[0].value,
    onChange: syncMode,
  });
  if (!customer && config.panels_page === true) {
    const panelsMode = modes.find((m) => m.value === 'panels');
    // #recreate: open on the panel flow, not on whichever /panels tab was used last (its Design tab)
    mode.el.querySelector('.choices').appendChild(h('a', { class: 'choice choice-link', href: '/panels#recreate' },
      h('span', { class: 'choice-box' },
        h('span', { class: 'choice-title' }, 'Generate production-ready panels'),
        h('span', { class: 'choice-desc' }, 'Front, back and sleeve, on their own page: choose the panels, then add a picture for each.'),
        panelsMode && panelsMode.example ? choiceExample(panelsMode.example) : null)));
  }
  // Production panels: which of the three to make (any combination; at least one). A server older than this page
  // ignores the choice, so the row only shows when the server knows it (its defaults have `panels`).
  const panelPick = Array.isArray(defaults.panels) ? toggleGroup({
    legend: 'Which panels to make',
    options: PANELS.map(([value, label]) => ({ value, label })),
    values: PANELS.map(([value]) => value),
    hint: customer ? null : PICK_HINT, // the customer page shows it in the panels card instead
    onChange: () => {
      generateLabel.textContent = generateText();
      syncSides();
      syncSleeveLength();
    },
  }) : null;

  // Production panels: the sleeve as a half sleeve, or as a full sleeve to the wrist with its cuff printed (the
  // owner, 2026-12-06). There while a sleeve is among the panels to make, and only where the server knows the setting.
  const sleeveLength = 'sleeve_length' in defaults ? segmented({
    legend: 'Sleeve length',
    options: [{ value: 'half', label: 'Half sleeve' }, { value: 'full', label: 'Full sleeve' }],
    value: defaults.sleeve_length,
    block: true,
  }) : null;
  if (sleeveLength) {
    sleeveLength.el.appendChild(h('p', { class: 'hint' }, 'Full sleeve: the sleeve panel is made long, from the shoulder to the wrist, with the cuff printed on it (24 × 28 in). A picture of a half-sleeve jersey works too: its sleeve design is then continued down the arm by the AI.'));
  }
  function syncSleeveLength() {
    if (sleeveLength) sleeveLength.el.hidden = mode.value !== 'panels' || !chosen().includes('sleeve');
  }

  const removals = {};
  const removeField = h('fieldset', { class: 'fieldset field' },
    h('legend', { class: 'field-label' }, 'Remove from the design'),
    h('div', { class: 'check-grid' }, REMOVALS.map(([key, label]) => {
      const box = checkboxEl(label, defaults[key]);
      removals[key] = box.input;
      return box.el;
    })));

  const fidelityHint = h('p', { class: 'hint' }, FIDELITY_HINTS[defaults.fidelity] || '');
  const fidelity = segmented({
    legend: 'Fidelity',
    options: [{ value: 'exact', label: 'Exact (same-to-same)' }, { value: 'clean', label: 'Clean up' }],
    value: defaults.fidelity,
    block: true,
    onChange: (v) => { fidelityHint.textContent = FIDELITY_HINTS[v] || ''; },
  });
  fidelity.el.appendChild(fidelityHint);

  const seamless = switchEl({ label: 'Seamless tile', hint: 'Make the pattern repeat without visible seams.', checked: defaults.seamless });
  const correct = switchEl({
    label: 'Correct colours',
    hint: 'Undo lighting cast, shadows, folds and perspective to recover the true print colours.',
    checked: defaults.correct_colors,
  });

  const bgHint = h('p', { class: 'hint' });
  const background = segmented({
    legend: 'Background',
    options: [{ value: 'white', label: 'White' }, { value: 'transparent', label: 'Transparent' }],
    value: defaults.background,
    block: true,
  });
  background.el.appendChild(bgHint);

  const notes = h('textarea', {
    id: uid('notes'), class: 'textarea', rows: '3', maxlength: String(NOTES_MAX),
    placeholder: 'Optional, e.g. “keep the gold pinstripes thin; the collar is navy, not black”',
  });
  const notesCount = h('p', { class: 'counter', 'aria-live': 'polite' });
  notes.addEventListener('input', () => {
    notesCount.textContent = notes.value.length > NOTES_MAX * 0.8 ? `${notes.value.length} / ${NOTES_MAX}` : '';
  });
  notes.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      generate();
    }
  });
  const notesField = field('Extra instructions for the AI', notes, 'Ctrl+Enter / ⌘+Enter generates.');
  notesField.appendChild(notesCount);

  /* ---------- 4. output ---------- */
  const output = createOutputSettings({ defaults, autoLabel: 'Auto (match the reference)', onChange: syncBackground });

  function syncMode() {
    const isPattern = mode.value === 'pattern';
    // Panel mode always makes one set of three images (front, back, one sleeve for both arms), each at its own fixed
    // ratio, so Aspect ratio is hidden there. (Variants is hidden for every output type, in settings.js.)
    generateLabel.textContent = generateText();
    output.hideAspect(mode.value === 'panels');
    if (panelPick) panelPick.el.hidden = mode.value !== 'panels';
    syncSleeveLength();
    seamless.setDisabled(!isPattern);
    seamless.hintEl.textContent = isPattern
      ? 'Make the pattern repeat without visible seams.'
      : 'Only available for “Pattern only” output.';
    output.lockPrint(mode.value === 'panels',
      'Panels are always made at their 3XL print size at 300 dpi: front and back 25 × 34 in, sleeve 24 × 14 in (a full sleeve 24 × 28 in).');
    syncBackground();
    syncSides();
  }

  function generateText() {
    if (mode.value !== 'panels') return 'Generate';
    const n = chosen().length;
    return n ? `Generate ${n} panel${n === 1 ? '' : 's'}` : 'Generate panels';
  }

  function syncBackground() {
    const isPattern = mode.value === 'pattern';
    const fullBleed = isPattern || mode.value === 'panels';
    const canTransparent = Boolean(output.model().supports_transparent);
    background.disableAll(fullBleed);
    if (!fullBleed) background.disable('transparent', !canTransparent);
    if ((fullBleed || !canTransparent) && background.value === 'transparent') background.value = 'white';
    if (isPattern) bgHint.textContent = 'Pattern output is always a full-bleed image.';
    else if (fullBleed) bgHint.textContent = 'Panels always fill the whole rectangle, with no background.';
    else if (canTransparent) bgHint.textContent = 'Transparent keeps only the garment (PNG with alpha).';
    else bgHint.textContent = 'The selected model cannot make transparent backgrounds.';
  }

  function currentOptions() {
    const m = mode.value;
    const values = {
      mode: m,
      fidelity: fidelity.value,
      seamless: m === 'pattern' && seamless.input.checked,
      correct_colors: correct.input.checked,
      background: m === 'pattern' || m === 'panels' ? 'white' : background.value, // full-bleed outputs
      notes: notes.value.trim().slice(0, NOTES_MAX),
      // panels: the back from its own picture, or the front mirrored / copied (other output types ignore it)
      back: m === 'panels' && differentBack() ? 'image' : backMethod.value,
      front_crop: crop.value(),
      front_crop_angle: crop.angle(),
      back_crop: m === 'panels' && differentBack() ? backCrop.value() : null,
      back_crop_angle: m === 'panels' && differentBack() ? backCrop.angle() : 0,
      panels: m === 'panels' ? chosen() : defaults.panels, // unknown to a server older than this page: then dropped
      sleeve_length: sleeveLength && m === 'panels' && chosen().includes('sleeve') ? sleeveLength.value : 'half',
    };
    for (const [key] of REMOVALS) values[key] = removals[key].checked;
    if (customer) { // each chosen panel's own picture and box (customerFiles)
      const sel = chosen();
      const slots = customerSlots();
      const own = sel.includes('front') && sel.includes('back') && !backFromFront();
      values.front_crop = slots.length ? slots[0][2].value() : null;
      values.front_crop_angle = slots.length ? slots[0][2].angle() : 0;
      // made from the front: mirrored (/customerep), or mirrored or copied as chosen (/panels)
      values.back = own ? 'image' : staff && backFromFront() ? backMethod.value : 'mirror';
      values.back_crop = own ? backCrop.value() : null;
      values.back_crop_angle = own ? backCrop.angle() : 0;
      values.sleeve_crop = sel.includes('sleeve') && sel.length > 1 ? cust.sleeveCrop.value() : null;
      values.sleeve_crop_angle = sel.includes('sleeve') && sel.length > 1 ? cust.sleeveCrop.angle() : 0;
      values.reference_check = false; // every panel comes from the client's own box; the labels are hidden here
    }
    return pickKnown(defaults, Object.assign(values, output.values()));
  }

  /* ---------- actions ---------- */
  const promptBtn = h('button', { type: 'button', class: 'btn', onClick: showPrompt, hidden: forClient }, icon('eye'), 'View prompt');
  const generateLabel = h('span', null, 'Generate');
  const generateBtn = h('button', { type: 'button', class: 'btn btn-primary btn-lg', onClick: generate }, icon('sparkles'), generateLabel);
  const readyHint = h('p', { class: 'hint', 'aria-live': 'polite' });
  const tokenHint = client ? h('p', { class: 'hint token-need', hidden: true }) : null;
  let showShortage = false;

  /** A client page: the job's items as the server prices them (the back from its own picture, or from the front). */
  function jobItems() {
    const sel = chosen();
    const own = sel.includes('front') && sel.includes('back') && !backFromFront();
    return panelItems({ panels: sel, back: own ? 'image' : 'mirror' });
  }

  /** What is still missing before Generate can run ('' = ready); Generate stays off until then. */
  function missingInput() {
    if (mode.value === 'panels' && !chosen().length) return 'Choose at least one panel.';
    if (customer) {
      const empty = customerSlots().find(([, s]) => !s.state.file);
      return empty ? { front: 'Add the front picture.', back: 'Add the back picture.', sleeve: 'Add the sleeve picture.' }[empty[0]] : '';
    }
    if (!front.state.file) return differentBack() ? 'Add the front picture.' : 'Add a reference picture.';
    if (mode.value === 'panels' && differentBack() && !back.state.file) {
      return 'Add the back picture, or answer that the back is the same.';
    }
    return '';
  }

  function syncReady({ keepShortage = false } = {}) {
    if (!keepShortage) showShortage = false;
    const missing = missingInput();
    const short = client ? shortage(jobItems()) : '';
    if (!short) showShortage = false;
    if (!busy) generateBtn.disabled = Boolean(missing);
    const showBad = !missing && showShortage && Boolean(short);
    readyHint.textContent = missing || (showBad ? short : '');
    readyHint.className = 'hint' + (showBad ? ' token-need is-short' : '');
    readyHint.hidden = !(missing || showBad);
    if (tokenHint) { // "This needs N tokens · You have M", unless the shortage itself is shown
      const hint = chosen().length && !showBad ? needHint(jobItems()) : null;
      replace(tokenHint, hint);
      tokenHint.hidden = !hint;
    }
  }

  function showPrompt() {
    if (mode.value === 'panels' && !chosen().length) { // the server would answer with a raw validation error
      toast('Choose at least one panel.', { kind: 'warning' });
      return;
    }
    const size = front.state.size;
    const box = crop.box();
    const ratio = size ? (size.width * (box.r - box.l)) / (size.height * (box.b - box.t)) : null;
    openPromptPreview({
      tabs: [{
        kind: 'recreate',
        label: 'Image prompt',
        // panels have fixed ratios (front and back 25:34, sleeve 12:7), whatever the picture
        note: ratio || mode.value === 'panels' ? null : 'Upload the reference image to see the exact aspect ratio that will be used.',
      }],
      buildRequest: (kind) => ({ kind, options: currentOptions(), message: '', inputRatio: ratio }),
    });
  }

  async function generate() {
    if (busy) return;
    const missing = missingInput();
    if (missing) {
      toast(missing, { kind: 'warning' });
      const empty = customer ? customerSlots().find(([, s]) => !s.state.file) : null;
      if (empty) empty[1].focus();
      else if (!customer) (front.state.file ? back : front).focus();
      return;
    }
    const short = client ? shortage(jobItems()) : '';
    if (short) {
      showShortage = true;
      syncReady({ keepShortage: true });
      toast(short, { kind: 'warning' });
      return;
    }
    const options = currentOptions();
    let files; // the picture, the back picture and the sleeve picture, as sent
    if (customer) {
      const sel = chosen();
      const own = sel.includes('front') && sel.includes('back') && !backFromFront();
      files = [customerSlots()[0][1].state.file, own ? back.state.file : null,
        sel.includes('sleeve') && sel.length > 1 ? cust.sleeve.state.file : null];
    } else {
      files = [front.state.file, options.back === 'image' ? back.state.file : null, null];
    }
    // the same press again (e.g. after a lost answer) gets the job it already made, not a second, charged one
    const requestId = pressId(storage, PRESS_KEY, JSON.stringify([files.map(fileSig), options]));
    busy = true;
    setBusy(generateBtn, true, 'Uploading…');
    let res;
    try {
      res = await api.recreate(files[0], options, files[1], files[2], requestId);
    } catch (err) { // the press stays: pressed again unchanged, it is the same request (the server decides)
      busy = false;
      setBusy(generateBtn, false);
      syncReady();
      toast(err.message, { kind: 'error' });
      if (client) refreshPurse(); // e.g. 402: the purse changed meanwhile
      return;
    }
    storage.remove(PRESS_KEY); // answered: the next press is a new one
    if (client) refreshPurse(); // the job's price is now held
    setBusy(generateBtn, true, 'Generating…');
    // the job shown until now may still be being made (after a reload the button is free while it runs; so it is
    // while a failed image is generated again): it goes on in the jobs box, and this one takes the Result area
    if (leaveToBackground(current) && isActive(current.status)) {
      toast('The earlier job is still being made. It is in the box at the bottom right.', { kind: 'info' });
    }
    storage.set(LAST_JOB_KEY, res.job_id);
    showJob(res.job_id, true);
    if (window.matchMedia('(max-width: 960px)').matches) resultsCard.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  /* ---------- results ---------- */
  const resultsTitleId = uid('results-title');
  const resultsHead = h('div', { class: 'card-header' });
  const resultsBody = h('div', { class: 'card-body' });
  const resultsCard = h('section', { class: 'card results-col', 'aria-labelledby': resultsTitleId }, resultsHead, resultsBody);

  function renderEmpty() {
    replace(resultsHead, h('h2', { class: 'card-title', id: resultsTitleId }, 'Result'));
    replace(resultsBody, h('div', { class: 'empty' },
      h('div', { class: 'empty-icon' }, icon('image')),
      h('p', { class: 'empty-title' }, 'Your HD design will appear here'),
      h('p', { class: 'empty-text' }, 'Upload a reference photo or mockup, choose what to make, then press Generate. Each image usually takes 20–90 seconds.')));
  }

  function release(view) {
    if (view.fresh && busy) {
      busy = false;
      setBusy(generateBtn, false);
      syncReady();
    }
  }

  function stopCurrent() {
    if (!current) return;
    if (current.unwatch) current.unwatch();
    current.progress.stop();
    current = null;
  }

  /** `view`'s job leaves the Result area: when it is, or may be, still being made, the jobs box (jobsbox.js)
   * takes it over. True when it was handed over. */
  function leaveToBackground(view) {
    if (!jobsBox || !view || view.gone) return false;
    if (view.status !== undefined && !isActive(view.status)) return false; // it has ended: nothing is under way
    jobsBox.track(view.jobId, { active: isActive(view.status) });
    return true;
  }

  function dismiss() {
    if (current) release(current);
    leaveToBackground(current); // "Clear" while it is being made: the server goes on, the jobs box shows it
    stopCurrent();
    storage.remove(LAST_JOB_KEY);
    renderEmpty();
  }

  function showJob(jobId, fresh) {
    stopCurrent();
    if (jobsBox) jobsBox.drop(jobId); // it is the Result area's job (again)
    const view = {
      jobId, fresh, sig: '', results: null, unwatch: null, status: undefined, gone: false,
      progress: createProgress({ stageText: forClient ? withoutModel : null }),
      badge: h('span'),
      time: h('span', { class: 'muted' }),
      cost: h('span', { class: 'muted' }),
      progressSlot: h('div'),
      notesSlot: h('div', { class: 'result-stack' }),
      resultsSlot: h('div'),
    };
    current = view;
    replace(resultsHead,
      h('h2', { class: 'card-title', id: resultsTitleId }, 'Result'), view.badge, view.time, view.cost,
      h('span', { class: 'spacer' }),
      h('button', { type: 'button', class: 'btn btn-sm btn-ghost', onClick: dismiss }, 'Clear'));
    replace(resultsBody, view.progressSlot, view.notesSlot, view.resultsSlot);
    view.progressSlot.appendChild(view.progress.el);
    view.progress.update(null, {});
    view.unwatch = watchJob(jobId, (job, meta) => onUpdate(view, job, meta));
  }

  /** A failed image generated again: ask the server, then watch the job again until it is done. */
  async function retryVariant(view, job, v) {
    try {
      await api.retryVariant(job.id, v.index);
    } finally {
      if (client) refreshPurse(); // held now, or refused (402)
    }
    if (view !== current) return;
    if (view.unwatch) view.unwatch();
    view.fresh = false; // the card itself says how it ended
    view.progress.stop();
    view.progress = createProgress({ since: Date.now(), stageText: forClient ? withoutModel : null });
    replace(view.progressSlot, view.progress.el);
    view.unwatch = watchJob(job.id, (next, meta) => onUpdate(view, next, meta));
  }

  function onUpdate(view, job, meta) {
    if (view !== current) return;
    if (!job) {
      if (meta.gone) {
        view.gone = true;
        release(view);
        storage.remove(LAST_JOB_KEY);
        view.progress.stop();
        view.progressSlot.hidden = true;
        replace(view.notesSlot, callout('warning', 'This job no longer exists. It may have been deleted.'));
      } else if (meta.offline) {
        view.progress.update(null, meta);
      }
      return;
    }
    view.status = job.status;
    replace(view.badge, statusBadge(job.status));
    view.time.textContent = fmtRelative(job.created_at);
    view.time.title = fmtDateTime(job.created_at);
    view.cost.textContent = forClient ? '' : jobCostText(job);
    const active = isActive(job.status);
    view.progressSlot.hidden = !active;
    if (active) view.progress.update(job, meta);
    const sig = `${job.status}|${job.error || ''}|${job.warnings.length}`;
    if (sig !== view.sig) {
      view.sig = sig;
      const error = job.status === 'failed' && job.error ? (forClient ? customerError(job.error) : job.error) : null;
      replace(view.notesSlot, error ? callout('error', error) : null,
        (forClient ? customerWarnings(job.warnings) : job.warnings).map((w) => callout('warning', w)));
    }
    if (!view.results) {
      view.results = createResults(job, {
        compare: true, vectorsOpen: !forClient, customer: forClient, onRetry: (j, v) => retryVariant(view, j, v),
      });
      view.resultsSlot.appendChild(view.results.el);
    } else {
      view.results.update(job);
    }
    if (meta.done) {
      view.progress.stop();
      release(view);
      if (client) refreshPurse(); // charged now: each image that came out
      const ok = job.variants.filter((v) => v.status === 'succeeded').length;
      if (job.status === 'failed') {
        const why = forClient ? customerError(job.error) : job.error || 'unknown error';
        if (view.fresh) toast(`Generation failed: ${why}`, { kind: 'error' });
        announce('Generation failed.');
      } else {
        if (view.fresh) toast(`${ok} design${ok === 1 ? '' : 's'} ready.`, { kind: 'success' });
        announce(`${ok} design${ok === 1 ? '' : 's'} ready.`);
      }
    }
  }

  /* ---------- assemble ---------- */
  // The owner hid the Clean-up card for now (2026-11-02). It stays in the page, so every job still sends its
  // controls' server defaults; nothing here is stored between visits.
  const cleanup = stepCard('', 'Clean-up', [removeField, fidelity.el, seamless.el, correct.el, background.el, notesField]);
  cleanup.hidden = true;
  // /customerep makes everything with the server's defaults (default model, 2K), and shows none of it; /panels shows
  // the output settings (model, resolution), as the studio page does.
  const outputCard = stepCard(3, 'Output', [output.el]);
  outputCard.hidden = forClient;
  replace(root, h('div', { class: 'recreate-layout' },
    h('div', { class: 'recreate-form' },
      // the customer page asks which panels first, then one picture per panel
      customer ? stepCard(1, 'What to make', [mode.el, panelPick && panelPick.el, sleeveLength && sleeveLength.el])
        : stepCard(1, 'Reference image', [sides.el, frontTitle, front.el, cropTools, backMethod.el, backPart]),
      customer ? stepCard(2, 'Reference image', [cust.partFront, cust.partBack, cust.partSleeve])
        : stepCard(2, 'What to make', [mode.el, panelPick && panelPick.el, sleeveLength && sleeveLength.el]),
      cleanup,
      outputCard,
      h('div', { class: 'form-actions' }, promptBtn, generateBtn, readyHint, tokenHint)),
    resultsCard));
  syncMode();
  if (client) onPurse(() => syncReady()); // the purse read or changed: the hint and Generate follow it

  // A freshly loaded page shows nothing in the Result area until a job is made on it (the owner, 2026-12-02): the job
  // last made here is not put back. If it is still being made, the jobs box says so and where it will be found; a
  // job that has ended is in History like any other.
  const last = storage.get(LAST_JOB_KEY, null);
  storage.remove(LAST_JOB_KEY);
  renderEmpty();
  if (typeof last === 'string' && JOB_ID_RE.test(last) && jobsBox) {
    api.job(last).then((job) => {
      if (isActive(job.status)) jobsBox.track(last, { active: true });
    }).catch(() => {});
  }

  return {
    acceptFile,
    forgetJob(jobId) {
      if (current && current.jobId === jobId) dismiss();
      else if (storage.get(LAST_JOB_KEY, null) === jobId) storage.remove(LAST_JOB_KEY);
    },
    /** Show a job in the Result area (the jobs box's button on a page without a History tab); the one shown until
     * now goes to the jobs box when it is still being made. */
    show(jobId) {
      if (current && current.jobId === jobId) return;
      leaveToBackground(current);
      if (current) release(current);
      storage.set(LAST_JOB_KEY, jobId);
      showJob(jobId, false);
    },
  };
}
