/**
 * The Naam-Nambar Tool (server: app/naamnumbertool/): a team's player list turned into a print-ready roll layout.
 *
 * A tab of the demo page (and of the client pages once the server says naam_nambar_clients), loaded when first
 * opened and only where GET /api/config says naam_nambar. The operator first picks the design (a panel job's panels,
 * or uploaded panels) and presses "Finalize Panel". Only then come the player list, one's own fonts, how the names
 * look, how the numbers look, where both stand on the back (a mock jersey on which they are dragged into place), how
 * the roll is laid out, the preview with its checks, and the print PDF (and, when asked, the same as EPS files). The
 * server works out the plan (POST /api/naam/plan); this page only draws it, as the PDF writer does, so the preview
 * and the print file always agree.
 *
 * A freshly loaded page shows no preview: nothing is worked out until a panel is finalized in this visit (the
 * owner, 2026-12-02). An uploaded panel goes to the server at once, in the background, with its progress in a box
 * at the bottom right; the page itself only ever draws the small previews the server makes, never the full picture
 * (a print-size panel drawn on every piece of the preview stops the page).
 *
 * Its styles are static/css/naamnumbertool.css, added to the page here the first time the tab opens.
 *
 * `page`: which page this is, for the head admin's requests ("client:<slug>" or "demo"); keyPrefix: the page's own
 * saved-state prefix.
 */
import { api, fileUrl, naamFileUrl, naamUploadUrl } from './api.js';
import { h, icon, replace, storage, uid, fmtBytes, fmtDateTime } from './dom.js';
import {
  announce, callout, checkboxEl, closeDialog, confirmDialog, field, inputEl, loadingRow, modal, segmented, selectEl,
  setBusy, setOptions, switchEl, toast, toggleGroup,
} from './ui.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const KINDS = ['front', 'back', 'sleeve'];
const KIND_LABEL = { front: 'Front panel', back: 'Back panel', sleeve: 'Sleeve panel' };
const COLUMNS = [['sl', 'SL'], ['name', 'Name'], ['number', 'Number'], ['size', 'Size'], ['sleeve', 'Sleeve size']];
const PDF = 'naam-nambar.pdf';
const ACTIVE = ['queued', 'running'];
const PLAN_DELAY_MS = 450;
const LIST_NOTES = 12; // what the readings of the lists said about them: as many as a plan takes (the server's limit)
const POLL_MS = 1500;
const POLL_MAX_BACKOFF_MS = 30000;
const POLL_MAX_ERRORS = 8;

let sheet = null;

/** The tool's stylesheet, added to the page once. A page without it still works, so a failed load is not waited on. */
function styles() {
  sheet = sheet || new Promise((resolve) => {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = '/static/css/naamnumbertool.css';
    link.addEventListener('load', resolve);
    link.addEventListener('error', resolve);
    document.head.appendChild(link);
  });
  return sheet;
}

/**
 * The uploads box: each panel picture on its way to the server, with a bar, at the bottom right (the owner,
 * 2026-12-02: "It should be asynced and we should see a progress bar on the bottom right"). It looks like the
 * downloads box (downloads.js), whose parts' styles it uses, and sits above it and the jobs box; the toasts sit above
 * all three (--uploads-h, app.css).
 */
const uploadsBox = (() => {
  const items = []; // oldest first: {state: waiting | sending | storing | done | failed, fraction, error, stop} + its row
  let box = null;
  let head = null;
  let list = null;
  let headShown = '';
  const ended = (it) => it.state === 'done' || it.state === 'failed';
  const TEXT = {
    waiting: 'Waiting: it starts when the one before it is done',
    sending: 'Uploading…',
    storing: 'The server is storing it…',
    done: 'Uploaded.',
  };

  function ensure() {
    if (box) return;
    head = h('div', { class: 'downloads-head' });
    list = h('div', { class: 'downloads-list' });
    box = h('section', { class: 'naam-uploadbox', 'aria-label': 'Uploads', hidden: true }, head, list);
    document.body.appendChild(box);
  }

  function remove(it) {
    items.splice(items.indexOf(it), 1);
    it.el.remove();
    render();
  }

  function paint(it) {
    // while it is sent the bar follows the bytes; while the server stores it, it waits just short of the end
    const pct = it.state === 'done' ? 100 : it.state === 'storing' ? 97 : it.state === 'sending' ? Math.round(it.fraction * 95) : 0;
    if (it.shownPct !== pct) {
      it.shownPct = pct;
      it.fill.style.width = `${pct}%`;
      it.pctEl.textContent = `${pct}%`;
      it.bar.setAttribute('aria-valuenow', String(pct));
    }
    const text = it.state === 'failed' ? it.error : TEXT[it.state];
    if (it.shownText !== text) {
      it.shownText = text;
      it.statusEl.textContent = text;
    }
    if (it.shownState === it.state) return;
    it.shownState = it.state;
    it.el.classList.toggle('is-failed', it.state === 'failed');
    it.el.classList.toggle('is-done', it.state === 'done');
    it.bar.hidden = it.state === 'failed';
    it.pctEl.hidden = it.state === 'failed' || it.state === 'waiting';
    it.mark.hidden = it.state !== 'done';
    replace(it.actionsEl, it.state === 'sending' && it.stop
      ? h('button', { type: 'button', class: 'btn btn-sm btn-ghost btn-icon', 'aria-label': 'Stop the upload', onClick: () => it.stop() }, icon('x'))
      : ended(it) ? h('button', { type: 'button', class: 'btn btn-sm btn-ghost btn-icon', 'aria-label': 'Dismiss', onClick: () => remove(it) }, icon('x')) : null);
  }

  function render() {
    ensure();
    box.hidden = !items.length;
    const finished = items.some(ended);
    const busy = items.some((it) => !ended(it));
    const shown = `${items.length}|${finished}|${busy}`;
    if (shown !== headShown) {
      headShown = shown;
      replace(head, busy ? h('span', { class: 'spinner', 'aria-hidden': 'true' }) : icon('upload'), h('span', null, 'Uploads'),
        h('span', { class: 'badge', 'data-no-translate': '' }, String(items.length)), h('span', { class: 'spacer' }),
        finished && !busy ? h('button', {
          type: 'button', class: 'btn btn-sm downloads-clear',
          onClick: () => {
            for (const it of items.filter(ended)) {
              items.splice(items.indexOf(it), 1);
              it.el.remove();
            }
            render();
          },
        }, icon('x'), 'Remove the bottom tray') : null);
    }
    for (const it of items) paint(it);
    const height = box.hidden ? 0 : box.getBoundingClientRect().height + 8;
    document.documentElement.style.setProperty('--uploads-h', `${Math.round(height)}px`);
  }

  return {
    /** A new row. `label`: what is uploaded (a node); `name`: the same in plain words, for a screen reader. Returns
     * what moves it: start(stop), progress(fraction, or null once all of it was sent), done(), fail(text). */
    add(label, name) {
      ensure();
      const it = { state: 'waiting', fraction: 0, error: '', stop: null };
      it.pctEl = h('span', { class: 'downloads-pct', 'data-no-translate': '' });
      it.fill = h('div', { class: 'downloads-fill' });
      it.bar = h('div', { class: 'downloads-bar', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-label': name }, it.fill);
      it.mark = h('span', { class: 'downloads-mark', hidden: true }, icon('check'));
      it.statusEl = h('span', { class: 'downloads-status' });
      it.actionsEl = h('span', { class: 'downloads-actions' });
      it.el = h('div', { class: 'downloads-item' },
        h('div', { class: 'downloads-top' }, h('span', { class: 'downloads-name', title: name }, label), it.pctEl),
        it.bar, h('div', { class: 'downloads-foot' }, it.mark, it.statusEl, it.actionsEl));
      items.push(it);
      list.appendChild(it.el);
      render();
      return {
        start(stop) {
          it.state = 'sending';
          it.stop = stop;
          render();
        },
        progress(fraction) {
          if (ended(it)) return;
          if (fraction === null) it.state = 'storing';
          else it.fraction = Math.max(0, Math.min(1, fraction));
          render();
        },
        done() {
          it.state = 'done';
          render();
          announce(`${name}: ${TEXT.done}`);
        },
        fail(text) {
          it.state = 'failed';
          it.error = text;
          render();
          announce(`${name}: ${text}`);
        },
      };
    },
  };
})();

/** An SVG element (dom.js's h() makes HTML ones). */
function s(tag, attrs, ...children) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value !== null && value !== undefined && value !== false) el.setAttribute(key, String(value));
  }
  for (const child of children.flat()) {
    if (child) el.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return el;
}

/** `saved` laid over `defaults`, key by key, keeping only values of the default's own type (a stale or damaged
 * saved state can't break the form, and a setting added later gets its default). */
function merged(defaults, saved) {
  if (defaults === null) return typeof saved === 'number' ? saved : null; // a number that may be left out (a text's `left`)
  if (Array.isArray(defaults)) return Array.isArray(saved) ? saved.slice() : defaults.slice();
  if (defaults && typeof defaults === 'object') {
    const out = {};
    for (const key of Object.keys(defaults)) out[key] = merged(defaults[key], saved && typeof saved === 'object' ? saved[key] : undefined);
    return out;
  }
  return typeof saved === typeof defaults ? saved : defaults;
}

/** The settings a visit starts with. The face-to-face layout is the one the print shops work with (the owner,
 * 2026-12-06), on sheets 64 inches wide and in the jersey's own size chart. So a browser that has not met these
 * yet starts with that layout and that chart,
 * whatever it had saved before; from then on what is chosen on the page is kept, as every setting is. `MET` is
 * the mark such a browser keeps (`face` in its saved settings; `true` was the layout alone, before the chart). */
const MET = 2;
function firstLayout(spec, saved, config) {
  if (saved.face === MET || !spec.layout || !('sheet_width' in spec.layout)) return spec;
  spec.layout.mode = 'face';
  if (config.pattern_sets.some((set) => set.id === 'jersey')) spec.pattern_set = 'jersey';
  return spec;
}

/** One piece in a small picture of a layout, drawn in its own measure with the neck at its top edge and laid as the
 * print file lays it: `turn` 1 a quarter turn clockwise, -1 the other way, 0 upright (geom.placing on the server).
 * A back carries a name's bar and a number's block, a front a crest, so that the two tell apart without a word. */
function diagramPiece(kind, x, y, w, h, turn = 0) {
  const r = w * 0.16;
  const marks = kind === 'back'
    ? [s('rect', { x: w * 0.27, y: h * 0.2, width: w * 0.46, height: h * 0.07, class: 'naam-dia-ink' }),
      s('rect', { x: w * 0.33, y: h * 0.34, width: w * 0.34, height: h * 0.26, class: 'naam-dia-ink' })]
    : kind === 'front' ? [s('circle', { cx: w * 0.3, cy: h * 0.3, r: w * 0.09, class: 'naam-dia-ink' })] : [];
  return s('g', {
    transform: turn > 0 ? `matrix(0 1 -1 0 ${x + h} ${y})` : turn < 0 ? `matrix(0 -1 1 0 ${x} ${y + w})` : `translate(${x} ${y})`,
  }, s('path', {
    d: kind === 'sleeve' ? `M0 0H${w}V${h}H0Z` : `M0 0H${w / 2 - r}A${r} ${r} 0 0 0 ${w / 2 + r} 0H${w}V${h}H0Z`,
    class: `naam-dia-${kind}`,
  }), marks);
}

/** A small picture of what a choice of the layout does, for a reader who would rather look than read (the owner,
 * 2026-12-06: "a diagram is worth thousand words ... so that less educated clients can understand"). `kind`: a
 * layout (face, factory, pack), or where a face-to-face sheet keeps its empty width (edges, between, none). */
function layoutDiagram(kind) {
  const row = kind === 'edges' || kind === 'between' || kind === 'none';
  const svg = s('svg', { viewBox: row ? '0 0 120 40' : '0 0 120 84', class: 'naam-dia', 'aria-hidden': 'true', focusable: 'false' });
  const add = (el) => svg.appendChild(el);
  const sheet = (x, y, w, h) => add(s('rect', { x, y, width: w, height: h, class: 'naam-dia-sheet' }));
  const put = (...piece) => add(diagramPiece(...piece));
  const empty = (x, y, w, h) => add(s('rect', { x, y, width: w, height: h, class: 'naam-dia-empty' }));
  if (kind === 'face') {
    // a file for each size: every player a row, the back and the front on their sides, the necks together
    for (const [x, rows, size] of [[6, 3, 'M'], [66, 2, 'L']]) {
      sheet(x, 5, 48, rows * 21 + 9);
      for (let i = 0; i < rows; i += 1) {
        put('back', x + 2, 5 + i * 21, 21, 22, 1);
        put('front', x + 24, 5 + i * 21, 21, 22, -1);
      }
      add(s('text', { x: x + 3, y: 5 + rows * 21 + 6.8, class: 'naam-dia-text' }, size));
    }
  } else if (kind === 'factory') {
    // one long sheet: each player's front and back upright side by side, then the sleeves
    sheet(34, 4, 52, 76);
    for (const y of [7, 34]) {
      put('front', 38, y, 17, 24);
      put('back', 59, y, 17, 24);
    }
    for (const x of [38, 50, 62, 74]) put('sleeve', x, 62, 10.5, 8);
  } else if (kind === 'pack') {
    // one sheet, shorter: every piece where it fits, some on their sides
    sheet(34, 4, 52, 63);
    put('front', 36, 6, 15, 21); put('back', 52, 6, 15, 21); put('front', 68, 6, 15, 21);
    put('back', 36, 28, 15, 21, 1); put('front', 58, 28, 15, 21, 1);
    put('back', 36, 44, 15, 21);
    for (const [x, y] of [[52, 44], [64, 44], [52, 54], [64, 54]]) put('sleeve', x, y, 11, 9);
  } else if (kind === 'none') {
    // one row of a file that is only as wide as its two pieces: the roll (the dotted line) is wider than the file
    add(s('rect', { x: 4, y: 4, width: 112, height: 32, class: 'naam-dia-roll' }));
    sheet(14, 4, 92, 32);
    put('back', 14, 5, 30, 46, 1);
    put('front', 60, 5, 30, 46, -1);
  } else {
    // one row of a face-to-face sheet, and where its empty width is: at the two edges, or between the pieces
    sheet(4, 4, 112, 32);
    const apart = kind === 'between';
    put('back', apart ? 4 : 14, 5, 30, 46, 1);
    put('front', apart ? 70 : 60, 5, 30, 46, -1);
    if (apart) empty(50, 5, 20, 30);
    else { empty(4, 5, 10, 30); empty(106, 5, 10, 30); }
  }
  return svg;
}

/** A small picture of one back as a size chart with a cut shape prints it: "box", the whole panel as a rectangle,
 * or "cut", in the chart's own cut shape (`outline`: its path in a box of 1 by 1), with what is cut away shown as
 * the other pictures show empty space. */
function shapeDiagram(kind, outline) {
  const [x, y, w, h] = [35, 6, 50, 72];
  const svg = s('svg', { viewBox: '0 0 120 84', class: 'naam-dia', 'aria-hidden': 'true', focusable: 'false' });
  if (kind === 'cut' && outline) {
    svg.appendChild(s('rect', { x, y, width: w, height: h, class: 'naam-dia-empty' }));
    svg.appendChild(s('path', { d: outline, transform: `translate(${x} ${y}) scale(${w} ${h})`, class: 'naam-dia-back', 'vector-effect': 'non-scaling-stroke' }));
  } else {
    svg.appendChild(s('path', { d: `M${x} ${y}h${w}v${h}h${-w}Z`, class: 'naam-dia-back' }));
  }
  svg.appendChild(s('rect', { x: x + w * 0.27, y: y + h * 0.2, width: w * 0.46, height: h * 0.07, class: 'naam-dia-ink' }));
  svg.appendChild(s('rect', { x: x + w * 0.33, y: y + h * 0.34, width: w * 0.34, height: h * 0.26, class: 'naam-dia-ink' }));
  return svg;
}

/** A small picture of the file the upload step asks for: one sheet with every piece on it, the front and the back on
 * their sides with the necks together, two sleeves and a strip under them. It is the same for everybody: it stands
 * beside "Choose file" until a file has given the design (the owner, 2026-12-07: the picture there "should be a
 * generic photo, not something from my upload"; a freshly loaded page showed an earlier upload's panels). */
function sheetDiagram() {
  const svg = s('svg', { viewBox: '0 0 120 84', class: 'naam-dia', 'aria-hidden': 'true', focusable: 'false' });
  svg.appendChild(s('rect', { x: 7, y: 6, width: 106, height: 72, class: 'naam-dia-sheet' }));
  svg.appendChild(diagramPiece('front', 11, 10, 30, 48, 1));
  svg.appendChild(diagramPiece('back', 61, 10, 30, 48, -1));
  svg.appendChild(diagramPiece('sleeve', 11, 45, 30, 13));
  svg.appendChild(diagramPiece('sleeve', 44, 45, 30, 13));
  svg.appendChild(diagramPiece('sleeve', 11, 63, 63, 6)); // the collar's strip
  return svg;
}

/** A setting's choices once more as small pictures with a few words each, under the buttons that choose: the one
 * chosen is marked, and a click on a picture chooses it too. `items`: [{value, title, text, picture}]. */
function pictureChoices(items, choose) {
  const buttons = items.map((item) => {
    const button = h('button', { type: 'button', class: 'naam-explain-item' },
      item.picture, h('strong', null, item.title), h('span', null, item.text));
    button.addEventListener('click', () => choose(item.value));
    return { button, value: item.value };
  });
  return {
    el: h('div', { class: 'naam-explain' }, buttons.map((entry) => entry.button)),
    mark(value) {
      for (const entry of buttons) {
        entry.button.classList.toggle('is-on', entry.value === value);
        entry.button.setAttribute('aria-pressed', String(entry.value === value));
      }
    },
  };
}

/** A numbered card of the form. `className`: a class of its own; `extra`: something for the right end of its header. */
function stepCard(step, title, children, { className, extra } = {}) {
  const id = uid('card-title');
  return h('section', { class: ['card', className], 'aria-labelledby': id },
    h('div', { class: 'card-header' },
      h('span', { class: 'step', 'aria-hidden': 'true' }, String(step)),
      h('h2', { class: 'card-title', id }, title), extra),
    h('div', { class: 'card-body' }, children));
}

export async function initNaam(root, { page, keyPrefix }) {
  const KEY = `${keyPrefix}.naam`;
  replace(root, loadingRow('Loading…'));
  const [config] = await Promise.all([api.naamConfig(page), styles()]);
  const saved = storage.get(KEY, null) || {};
  const state = {
    spec: { ...firstLayout(merged(config.defaults, saved.spec), saved, config), title: '' },
    // the player list and the order's name are never saved: they belong to the panel they were begun for, and a
    // freshly loaded page, like a newly chosen panel, starts with an empty table (the owner, 2026-12-04: "when a new
    // panel is chosen, why do we still have all the old rows? It would make the clients confused")
    rows: [],
    // what the reading of the pasted list said about it as a whole (the server's `notes`); the plan shows them
    listNotes: [],
    listFor: null, // the design the list was begun for (designMark)
    design: {
      mode: saved.mode === 'upload' ? 'upload' : 'job',
      // never saved: on a freshly loaded page no panel job is chosen, so "Finalize Panel" is off until one is picked
      // (the owner, 2026-12-04: it "should be disabled until one panel is selected")
      jobId: '',
      // never saved either: a freshly loaded page has no uploaded design, and the picture beside "Choose file" is
      // the generic one until a file is chosen in this visit (the owner, 2026-12-07: "not something from my upload")
      uploadId: '', // the server's set of the file uploaded in this visit
      panels: {}, // the uploaded panels by kind: {name, v}; v changes with each upload, so its preview is fetched afresh
      orderId: '', // an earlier order whose uploaded panels are used (after "Open again")
      final: false, // "Finalize Panel" was pressed in this visit: only then is anything else shown or worked out
    },
    jobs: [],
    plan: null,
    orders: [],
    seq: 0,
    timer: 0,
    pollTimer: 0,
    ordersSeq: 0,
    pollErrors: 0,
  };

  function remember() {
    storage.set(KEY, { spec: { ...state.spec, title: '' }, mode: state.design.mode, face: MET }); // face: see firstLayout
  }

  const inchFields = []; // the fields that show a share of the plan in inches (see inchInput)
  /** Something changed: keep it, and (once a panel is finalized) work the plan out again a moment later. */
  function changed() {
    syncInches();
    remember();
    if (!state.design.final) return;
    clearTimeout(state.timer);
    state.timer = setTimeout(plan, PLAN_DELAY_MS);
    status.textContent = 'Updating…';
  }

  // ---------- 1. the design ----------

  const design = state.design;
  const jobGrid = h('div', { class: 'naam-jobs' });
  const uploads = h('div', { class: 'naam-uploads' });
  let sending = false; // the design's file is on its way to the server

  function currentJob() {
    return state.jobs.find((job) => job.id === design.jobId) || null;
  }

  /** What the order's design is, as the server wants it; null while none is chosen. */
  function designRef() {
    if (design.mode === 'job') return currentJob() ? { job_id: design.jobId } : null;
    if (design.orderId) return { order_id: design.orderId };
    const panels = KINDS.filter((kind) => design.panels[kind]);
    return design.uploadId && panels.length ? { upload_id: design.uploadId, panels } : null;
  }

  /** What the design is, to tell whether the list in the table was begun for it: the panel job, the earlier order,
   * or each uploaded panel's own upload. */
  function designMark() {
    if (design.mode === 'job') return { job: design.jobId };
    if (design.orderId) return { order: design.orderId };
    return { panels: Object.fromEntries(KINDS.filter((kind) => design.panels[kind]).map((kind) => [kind, design.panels[kind].v])) };
  }

  /** Whether a list begun for the design `was` is the design `now`'s too. Uploaded panels are the same design while
   * none of them was replaced by another file: one added or taken away changes nothing. */
  function sameDesign(was, now) {
    if (!was) return false;
    if ('job' in now || 'job' in was) return now.job === was.job;
    if ('order' in now || 'order' in was) return now.order === was.order;
    const shared = Object.keys(was.panels).filter((kind) => kind in now.panels);
    return shared.length > 0 && shared.every((kind) => was.panels[kind] === now.panels[kind]);
  }

  /** An uploaded panel's small preview (the server's own, about 1,000 px): the page never draws the full picture. */
  function uploadedUrl(kind) {
    const panel = design.panels[kind];
    if (!panel) return null;
    return design.orderId ? naamFileUrl(design.orderId, `panel_${kind}.webp`)
      : `${naamUploadUrl(design.uploadId, `panel_${kind}.webp`, page)}&v=${panel.v}`;
  }

  /** The boxes an uploaded design's picture has: the front and the back, and a sleeve's only where the design has
   * a sleeve. The owner, 2026-12-07: "remove the third box ... for naam nambar tool, no sleeve input is necessary";
   * a sheet's sleeve is "not needed" at first, so the empty box under the two bodies was there for nothing. */
  function uploadedKinds() {
    return KINDS.filter((kind) => kind !== 'sleeve' || design.panels.sleeve);
  }

  function panelUrl(kind) {
    if (design.mode !== 'job') return uploadedUrl(kind);
    const job = currentJob();
    return job && job.panels[kind] ? fileUrl(job.id, job.panels[kind]) : null;
  }

  /** A design's panels as one framed picture: front and back side by side, the sleeve under them. `kinds`: the
   * panels that get a box in it. */
  function panelSet(urlOf, kinds = KINDS) {
    return h('span', { class: 'naam-set' }, kinds.map((kind) => {
      const url = urlOf(kind);
      return h('span', { class: ['naam-set-cell', `is-${kind}`, !url && 'is-empty'], title: KIND_LABEL[kind] },
        url ? h('img', { src: url, alt: KIND_LABEL[kind], loading: 'lazy', decoding: 'async' }) : icon('image'));
    }));
  }

  function renderJobs() {
    if (!state.jobs.length) {
      replace(jobGrid, h('p', { class: 'hint' }, 'No panel job yet. Make panels in the Recreate tab first, or upload panels here.'));
      return;
    }
    replace(jobGrid, state.jobs.map((job) => {
      const on = job.id === design.jobId;
      const btn = h('button', { type: 'button', class: ['naam-job', on && 'is-on'], 'aria-pressed': on },
        panelSet((kind) => (job.panels[kind] ? fileUrl(job.id, job.panels[kind]) : null)),
        h('span', { class: 'naam-job-date', 'data-no-translate': '' }, fmtDateTime(job.created_at)));
      btn.addEventListener('click', () => {
        design.jobId = job.id;
        for (const other of jobGrid.querySelectorAll('.naam-job')) {
          other.classList.toggle('is-on', other === btn);
          other.setAttribute('aria-pressed', String(other === btn));
        }
        syncDesign();
        remember();
      });
      return btn;
    }));
  }

  /** What an uploaded file gave becomes the design: its own set on the server and the panels it filled. Whatever
   * was uploaded before, or taken from an earlier order, is left behind. */
  function take(setId, kinds, name) {
    const v = Date.now(); // new with each file: its previews are fetched afresh, and the list's design is told apart
    design.orderId = '';
    design.uploadId = setId;
    design.panels = Object.fromEntries(kinds.map((kind) => [kind, { name, v }]));
  }

  /** Send the chosen file to the server, in the background; its row in the uploads box shows how far it is. One file
   * is the whole design (the owner, 2026-12-07: "make the upload form to take only 1 file ... thats kind of the
   * norm"): it starts a set of its own on the server, and what it gives takes the place of what was there. */
  async function upload(file) {
    if (file.size > config.max_panel_mb * 1024 * 1024) {
      toast(`“${file.name}” is larger than ${config.max_panel_mb} MB.`, { kind: 'error' });
      return;
    }
    const row = uploadsBox.add(h('span', { 'data-no-translate': '' }, file.name), file.name);
    sending = true;
    piecesBox.close(); // an earlier file's pieces are no longer the question
    fileRow.show();
    syncDesign();
    // kind: the panel that a file of one piece is. A sheet of several pieces fills none (res.sheet), and for a file
    // of several pages the server says which panels it filled (res.filled)
    const call = api.naamUpload({ page, setId: '', kind: 'front', file }, (fraction) => row.progress(fraction));
    row.start(call.abort);
    try {
      const res = await call.promise;
      row.done();
      if (res.sheet && Array.isArray(res.sheet.pieces) && res.sheet.pieces.length) {
        // several pieces on one sheet (a front and a back side by side): the file does not say which piece is
        // which, so the person does (piecesBox), and only then is it the design
        piecesBox.open(res.set, res.sheet.pieces, file.name);
      } else {
        const filled = Array.isArray(res.filled) && res.filled.length ? res.filled : ['front'];
        take(res.set, filled, file.name);
        if (filled.length > 1) toast('This file has several pages. They were taken as the front, the back and the sleeve, in that order.', { kind: 'info' });
      }
    } catch (err) {
      row.fail(err.message);
    }
    sending = false;
    fileRow.show();
    syncDesign();
    remember();
  }

  /* A file that holds several pieces on one sheet (the owner, 2026-12-07, on the print shops' word that clients send
     one EPS with every piece on it). The server finds the pieces and guesses which is which; no file says, so the
     person does here: for each piece which panel it is (or none) and, with Turn, which way is up. "Use these pieces"
     then makes them the design (take); until then, and after "Cancel", the design is what it was. */
  const piecesBox = (() => {
    const CHOICES = [{ value: 'front', label: 'Front panel' }, { value: 'back', label: 'Back panel' },
      { value: 'sleeve', label: 'Sleeve panel' }, { value: '', label: 'Not needed' }];
    const list = h('div', { class: 'naam-pieces-list' });
    const useBtn = h('button', { type: 'button', class: 'btn btn-primary btn-sm' }, icon('check'), 'Use these pieces');
    const cancelBtn = h('button', { type: 'button', class: 'btn btn-ghost btn-sm' }, 'Cancel');
    const el = h('div', { class: 'naam-pieces', hidden: true },
      h('p', { class: 'naam-pieces-title' }, 'This file holds several pieces. Which is which?'),
      h('p', { class: 'hint' }, 'Choose the panel each piece is. Press Turn until the neck is at the top.'),
      list, h('div', { class: 'naam-pieces-actions' }, useBtn, cancelBtn));
    let found = [];
    let setId = ''; // the file's own set on the server
    let fileName = '';
    let stamp = 0;
    const inches = (n) => String(Math.round(n * 10) / 10);

    function draw() {
      replace(list, found.map((piece) => {
        const img = h('img', { src: `${naamUploadUrl(setId, `piece_${piece.n}.webp`, page)}&v=${stamp}`, alt: '' });
        img.style.transform = `rotate(${piece.turn}deg)`;
        const pick = selectEl(CHOICES, piece.kind, (value) => {
          // a panel is one piece: the piece that had this panel before gives it up
          if (value) for (const other of found) if (other !== piece && other.kind === value) other.kind = '';
          piece.kind = value;
          draw();
        });
        pick.setAttribute('aria-label', 'Which panel this piece is');
        const turn = h('button', { type: 'button', class: 'btn btn-sm' }, icon('refresh'), 'Turn');
        turn.addEventListener('click', () => {
          piece.turn = (piece.turn + 90) % 360;
          img.style.transform = `rotate(${piece.turn}deg)`;
        });
        return h('div', { class: ['naam-piece', piece.kind && 'is-on'], dataset: { piece: String(piece.n) } },
          h('span', { class: 'naam-piece-frame' }, img),
          h('span', { class: 'naam-piece-size', 'data-no-translate': '' }, `${inches(piece.w)} × ${inches(piece.h)} in`),
          pick, turn);
      }));
      useBtn.disabled = !found.some((piece) => piece.kind);
    }

    function close() {
      found = [];
      el.hidden = true;
      replace(list);
    }

    useBtn.addEventListener('click', async () => {
      const use = found.filter((piece) => piece.kind).map((piece) => ({ n: piece.n, kind: piece.kind, turn: piece.turn }));
      if (!use.length) return;
      setBusy(useBtn, true, 'Working…');
      try {
        const res = await api.naamUploadPieces(setId, page, use);
        take(setId, res.filled || [], fileName);
        close();
        toast('The pieces were taken as the panels you chose.', { kind: 'success' });
      } catch (err) {
        toast(err.message, { kind: 'error' });
      }
      setBusy(useBtn, false);
      fileRow.show();
      syncDesign();
      remember();
    });
    cancelBtn.addEventListener('click', () => {
      close();
      syncDesign();
    });

    return {
      el,
      close,
      isOpen: () => !el.hidden,
      /** set: the file's set on the server; pieces: [{n, w, h, is, kind, turn}] as the server found and guessed
       * them; name: the file's. */
      open(set, pieces, name) {
        found = pieces.map((piece) => ({ n: piece.n, w: piece.w, h: piece.h, kind: piece.kind || '', turn: piece.turn || 0 }));
        setId = set;
        fileName = name;
        stamp = Date.now();
        el.hidden = false;
        draw();
        el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      },
    };
  })();

  // The design as one file (the owner, 2026-12-07: "make the upload form to take only 1 file, just like eps i
  // shared, because thats kind of the norm"); three slots stood here, one for each panel. The file is a designer's
  // own PDF, which the print PDF then holds as it is (app/naamnumbertool/artwork.py), or an EPS where the server can
  // read one (config.eps: Ghostscript is there). No .ai: the owner, 2026-12-03 ("lets just take pdf type inputs").
  // No pictures: the owner, 2026-12-07 ("do not input image anymore"); the server itself still takes one.
  const fileRow = (() => {
    const accept = `application/pdf,.pdf${config.eps ? ',application/postscript,.eps' : ''}`;
    const input = h('input', { type: 'file', accept, class: 'visually-hidden', id: uid('naam-file') });
    const name = h('span', { class: 'naam-up-name' });
    const choose = h('label', { class: 'btn btn-sm', for: input.id }, icon('upload'), 'Choose file');
    input.addEventListener('change', () => {
      const file = input.files[0];
      input.value = '';
      if (file) upload(file);
    });
    function show() {
      const held = KINDS.filter((kind) => design.panels[kind]);
      const names = [...new Set(held.map((kind) => design.panels[kind].name).filter(Boolean))];
      if (sending) replace(name, h('span', { class: 'spinner', 'aria-hidden': 'true' }), h('span', { class: 'muted' }, 'Uploading…'));
      else if (names.length) replace(name, h('span', { 'data-no-translate': '' }, names.join(', ')));
      else replace(name, h('span', { class: 'muted' }, !held.length ? 'No file' : design.orderId ? 'From the earlier order' : 'Uploaded'));
      choose.hidden = sending; // one file at a time
      input.disabled = sending;
    }
    show();
    return { el: h('div', { class: 'naam-up' }, choose, name, input), show };
  })();
  // Beside the button: a generic picture of such a file until a file has given the design, and from then on the
  // design's own panels, as the panel jobs are shown (syncDesign). The owner, 2026-12-07: the picture "should be a
  // generic photo, not something from my upload", and then: "after i click on 'ei piece gulo byabohar korun', the
  // selected pieces should be rendered in the thumbnail preview". So nothing of an earlier visit shows there: an
  // upload is not kept over a reload.
  const uploadSet = h('div', { class: 'naam-up-set' });
  const genericSheet = sheetDiagram();
  // One short line under the button and no more: the owner, 2026-12-07 ("Do not be too verbose in anything, it only
  // creates more confusion"). Three paragraphs stood here, then two lines for three slots.
  uploads.appendChild(h('div', { class: 'naam-uploads-row' }, uploadSet, h('div', { class: 'naam-up-list' }, fileRow.el,
    h('p', { class: 'hint' }, config.eps
      ? 'Upload one PDF or EPS file that holds all the pieces on one sheet. Then say which piece is the front and which the back.'
      : 'Upload one PDF file that holds all the pieces on one sheet. Then say which piece is the front and which the back.'))));
  uploads.appendChild(piecesBox.el);

  const designMode = segmented({
    legend: 'Where the design comes from',
    options: [{ value: 'job', label: 'My panels' }, { value: 'upload', label: 'Upload panels' }],
    value: design.mode,
    block: true,
    onChange: (value) => {
      design.mode = value;
      syncDesign();
      remember();
    },
  });
  // the owner's words (2026-12-02): "Finalize Panel (ei panel ti print er jonno final korun)"; what follows the design
  // is shown only once this was pressed
  const finalizeBtn = h('button', { type: 'button', class: 'btn btn-primary', disabled: true }, icon('check'), 'Finalize Panel');
  finalizeBtn.addEventListener('click', () => {
    if (!designReady()) return;
    const mark = designMark();
    if (!sameDesign(state.listFor, mark)) { // another panel: its table starts empty, the order's name too
      if (state.rows.length) toast('This is another panel, so the player list starts empty.', { kind: 'info' });
      state.rows = [];
      state.listNotes = [];
      state.spec.title = '';
    }
    state.listFor = mark;
    design.final = true;
    build();
    plan();
    root.scrollIntoView({ block: 'start' });
  });
  const changeBtn = h('button', { type: 'button', class: 'btn btn-sm' }, icon('edit'), 'Change panel');
  changeBtn.addEventListener('click', () => {
    design.final = false;
    clearTimeout(state.timer);
    state.seq += 1; // a plan still on its way is no longer wanted
    state.plan = null;
    build();
  });

  /** Whether there is a design to finalize: one is chosen, no file is on its way, and no uploaded file's pieces are
   * still waiting to be told apart ("Use these pieces" or "Cancel" comes first). */
  function designReady() {
    return Boolean(designRef()) && !sending && !(design.mode === 'upload' && piecesBox.isOpen());
  }

  /** Which way of choosing shows, and whether there is a design to finalize. */
  function syncDesign() {
    jobGrid.hidden = design.mode !== 'job';
    uploads.hidden = design.mode !== 'upload';
    if (design.mode === 'upload') replace(uploadSet, KINDS.some((kind) => design.panels[kind]) ? panelSet(uploadedUrl, uploadedKinds()) : genericSheet);
    finalizeBtn.disabled = !designReady();
  }

  // ---------- 2. the player list ----------

  const title = inputEl({ value: state.spec.title, maxlength: 80 });
  title.addEventListener('input', () => {
    state.spec.title = title.value;
    remember();
  });
  const paste = h('textarea', {
    class: 'textarea naam-paste', id: uid('naam-paste'), rows: 5, spellcheck: 'false', 'data-no-translate': '',
    placeholder: 'Name\tNumber\tSize\nRAHIM\t10\tM\nKARIM\t07\tL',
  });
  const readBtn = h('button', { type: 'button', class: 'btn btn-sm btn-primary' }, icon('check'), 'Read the list');
  const fileInput = h('input', { type: 'file', accept: '.csv,.tsv,.txt,.xlsx,text/csv,text/plain', class: 'visually-hidden', id: uid('naam-list') });
  const addBtn = h('button', { type: 'button', class: 'btn btn-sm' }, icon('plus'), 'Add a player');
  const clearBtn = h('button', { type: 'button', class: 'btn btn-sm btn-ghost' }, icon('trash'), 'Clear the list');
  const tableWrap = h('div', { class: 'naam-table-wrap' });
  const listNote = h('p', { class: 'hint' });

  async function readList(source) {
    setBusy(readBtn, true, 'Reading…');
    try {
      // the list may be typed any way: the server sorts it out (app/naamnumbertool/reading.py), and says what the
      // operator should know of it in the rows' `note` and `check` and in `notes`, which the plan then lists
      const { rows, bangla_numbers: inBangla, notes } = await api.naamPlayers({
        ...source, sizes: currentSet().sizes.map((entry) => entry.size), lang: document.documentElement.lang === 'bn' ? 'bn' : 'en',
      });
      if (!rows.length) {
        toast('No players were found in that list.', { kind: 'warning' });
        return;
      }
      // what was read is added to the rows that are there, never put in their place (the owner, 2026-12-04: "append
      // the names to the existing rows"): a team's list comes in several messages. A row with nothing in it goes
      const kept = state.rows.filter((row) => COLUMNS.some(([key]) => String(row[key] || '').trim()));
      if (kept.length + rows.length > config.max_players) {
        toast(`With these the list would have ${kept.length + rows.length} players. The most in one order is ${config.max_players}.`, { kind: 'error' });
        return;
      }
      state.rows = kept.concat(rows);
      state.listNotes = state.listNotes.concat(Array.isArray(notes) ? notes : []).slice(-LIST_NOTES);
      paste.value = '';
      if (inBangla && state.spec.number.digits !== 'bangla') { // the numbers are printed as the list wrote them
        state.spec.number.digits = 'bangla';
        build();
        toast('The list’s numbers are in Bangla numerals, so the jersey numbers are set to Bangla too. You can change that under Numbers.', { kind: 'info' });
      } else renderRows();
      if (kept.length) { // the new rows stand under the old ones, which the table may not show without scrolling
        const first = tableWrap.querySelector(`tbody tr:nth-child(${kept.length + 1})`);
        if (first) tableWrap.scrollTop = first.offsetTop - tableWrap.querySelector('thead').offsetHeight;
        toast(rows.length === 1 ? 'One player was added to the list.' : `${rows.length} players were added to the list.`, { kind: 'success' });
      }
      changed();
    } catch (err) {
      toast(err.message, { kind: 'error' });
    } finally {
      setBusy(readBtn, false);
    }
  }
  readBtn.addEventListener('click', () => {
    if (paste.value.trim()) readList({ text: paste.value });
    else toast('Paste the list into the box first.', { kind: 'warning' });
  });
  fileInput.addEventListener('change', () => {
    const file = fileInput.files[0];
    fileInput.value = '';
    if (file) readList({ file });
  });
  addBtn.addEventListener('click', () => {
    if (state.rows.length >= config.max_players) return;
    state.rows.push({ sl: '', name: '', number: '', size: '', sleeve: '', pant: '', remarks: '' });
    renderRows();
    const name = tableWrap.querySelector('tbody tr:last-child .naam-cell-name');
    if (name) name.focus();
    changed();
  });
  clearBtn.addEventListener('click', async () => {
    if (!state.rows.length) return;
    if (!await confirmDialog({ title: 'Clear the list?', message: 'Every player is removed from the list.', confirmLabel: 'Clear the list', danger: true })) return;
    state.rows = [];
    state.listNotes = [];
    renderRows();
    changed();
  });

  /** The players left out of the print file: their places in the list (the rows whose tick was taken off). The
   * owner, 2026-12-03: one name was wrong and the rest is printed, so only that player is made again. */
  function skipped() {
    return state.rows.map((row, index) => (row.off ? index : -1)).filter((index) => index >= 0);
  }

  const pickNote = h('p', { class: 'hint naam-picknote', role: 'status' });
  const pickAll = h('input', { type: 'checkbox', 'aria-label': 'Print every player' });
  pickAll.addEventListener('change', () => {
    for (const row of state.rows) row.off = !pickAll.checked;
    renderRows();
    changed();
  });
  /** The tick in the table's heading (all, some, none) and the line that says how many are printed. */
  function syncPicks() {
    const on = state.rows.filter((row) => !row.off).length;
    pickAll.checked = on === state.rows.length;
    pickAll.indeterminate = on > 0 && on < state.rows.length;
    pickNote.hidden = on === state.rows.length;
    pickNote.textContent = on === state.rows.length ? '' : `${on} of ${state.rows.length} players are ticked. Only they are printed.`;
  }

  function renderRows() {
    clearBtn.hidden = !state.rows.length;
    if (!state.rows.length) {
      replace(tableWrap);
      pickNote.hidden = true;
      listNote.hidden = true;
      return;
    }
    listNote.hidden = false;
    listNote.textContent = 'You can correct any cell here. Take the tick off a player to leave them out of the print file.';
    const body = h('tbody', null, state.rows.map((row, index) => {
      const pick = h('input', { type: 'checkbox', checked: !row.off, 'aria-label': 'Print this player' });
      pick.addEventListener('change', () => {
        row.off = !pick.checked;
        tr.classList.toggle('is-off', row.off);
        syncPicks();
        changed();
      });
      const tr = h('tr', { class: [row.off && 'is-off'], dataset: { row: index } },
        h('td', { class: 'naam-pick' }, pick),
        h('td', { class: 'num naam-rowno' }, String(index + 1)),
        COLUMNS.map(([key, label]) => {
          const input = h('input', { class: ['input', 'naam-cell', `naam-cell-${key}`], type: 'text', value: row[key] || '', 'aria-label': label, autocomplete: 'off', spellcheck: 'false' });
          input.addEventListener('input', () => {
            row[key] = input.value;
            row.check = ''; // the operator has corrected the row: nothing is left to compare with the message
            changed();
          });
          return h('td', null, input);
        }));
      const remove = h('button', { type: 'button', class: 'btn btn-sm btn-ghost btn-icon', 'aria-label': 'Remove this player' }, icon('x'));
      remove.addEventListener('click', () => {
        state.rows.splice(index, 1);
        renderRows();
        changed();
      });
      tr.appendChild(h('td', null, remove));
      return tr;
    }));
    replace(tableWrap, h('table', { class: 'dash-table naam-table' },
      h('thead', null, h('tr', null, h('th', { class: 'naam-pick' }, pickAll), h('th', null, '#'), COLUMNS.map(([, label]) => h('th', null, label)), h('th'))), body));
    syncPicks();
    markRows();
  }

  /** Each row shows whether the plan found a problem in it. */
  function markRows() {
    const problems = state.plan ? state.plan.problems : [];
    for (const tr of tableWrap.querySelectorAll('tbody tr')) {
      const mine = problems.filter((p) => p.row === Number(tr.dataset.row));
      tr.classList.toggle('is-error', mine.some((p) => p.level === 'error'));
      tr.classList.toggle('is-warning', mine.some((p) => p.level === 'warning') && !mine.some((p) => p.level === 'error'));
    }
  }

  // ---------- 3. one's own fonts, 4. the names, 5. the numbers ----------

  function numberInput(obj, key, { min, max, step, whole }) {
    const input = inputEl({ type: 'number', value: obj[key], min, max, step: step || 'any', inputmode: whole ? 'numeric' : 'decimal' });
    input.addEventListener('change', () => {
      const value = whole ? Math.round(Number(input.value)) : Number(input.value);
      if (input.value.trim() !== '' && Number.isFinite(value)) obj[key] = Math.min(max, Math.max(min, value));
      input.value = obj[key];
      changed();
    });
    return input;
  }

  function colourInput(obj, key) {
    const input = h('input', { type: 'color', class: 'naam-colour', id: uid('colour'), value: obj[key] });
    input.addEventListener('input', () => {
      obj[key] = input.value.toUpperCase();
      changed();
    });
    return input;
  }

  const fontSelects = [];
  /** A Font list. `onPick(font)`: told which font was chosen, before the plan is asked for. */
  function fontSelect(style, onPick) {
    const select = selectEl(config.fonts.map((f) => ({ value: f.id, label: f.label })), style.font, (value) => {
      style.font = value;
      if (onPick) onPick(config.fonts.find((f) => f.id === value));
      changed();
    });
    select.setAttribute('data-no-translate', '');
    fontSelects.push({ select, style });
    return select;
  }

  /** The Font lists, after a font was added. */
  function syncFonts() {
    for (const { select, style } of fontSelects) setOptions(select, config.fonts.map((f) => ({ value: f.id, label: f.label })), style.font);
  }

  // One's own fonts are a card of their own, before the names and the numbers (the owner, 2026-12-02). Several files
  // can be chosen at once; they go one after another, each small. Nothing here removes a font: the owner found that
  // crowded ("remove 'apnar font shoran' feature completely").
  const fontInput = h('input', { type: 'file', accept: '.ttf,.otf,font/ttf,font/otf', multiple: true, class: 'visually-hidden', id: uid('naam-font') });
  fontInput.addEventListener('change', async () => {
    const files = [...fontInput.files];
    fontInput.value = '';
    if (!files.length) return;
    let added = 0;
    for (const file of files) {
      try {
        const font = await api.naamFont(page, file);
        if (!config.fonts.some((f) => f.id === font.id)) config.fonts.push(font); // the same file again is the same font
        added += 1;
      } catch (err) {
        toast(files.length > 1 ? `“${file.name}”: ${err.message}` : err.message, { kind: 'error' });
      }
    }
    if (!added) return;
    syncFonts();
    toast(added === 1 ? 'The font was added. Choose it in the Font list.' : `${added} fonts were added. Choose them in the Font list.`, { kind: 'success' });
  });

  function fontsCard() {
    return stepCard(3, 'Add your own fonts', [
      h('p', { class: 'hint' }, 'Optional. TTF or OTF files you are allowed to use; you can choose several at once. They are then in the Font lists of the names and the numbers. Old Bangla fonts (Bijoy, ANSI) work too.'),
      h('div', { class: 'naam-row' }, h('label', { class: 'btn btn-sm', for: fontInput.id }, icon('upload'), 'Choose font files'), fontInput),
    ]);
  }

  const upper = switchEl({
    label: 'English names in capitals',
    checked: state.spec.name.upper,
    onChange: (on) => {
      state.spec.name.upper = on;
      changed();
    },
  });

  // Three settings of the lettering are shares in the plan: how wide a text may be (of its piece's width), the space
  // between letters and the smallest size of a long name (both of the letter height). The page shows and takes them
  // in inches (the owner, 2026-12-06: "should all be in inches. The clients dont know much about percentage"): what
  // is typed is turned into the share, and a field follows when what it is a share of changes (the letter height,
  // dragged on the mock jersey; the size chart). The inches are those of the largest size, as the heights are.
  // (`inchFields`, the list of these fields, is declared above `changed`, which brings them up to date.)
  function refWidth() {
    const sizes = currentSet().sizes;
    const ref = sizes.find((entry) => entry.size === state.spec.ref_size) || sizes.reduce((a, b) => (b.body[0] > a.body[0] ? b : a));
    return ref.body[0];
  }
  function inchInput({ read, write, step, places }) {
    const show = () => String(Number(read().toFixed(places)));
    const input = inputEl({ type: 'number', value: show(), min: 0, step, inputmode: 'decimal' });
    input.addEventListener('change', () => {
      const value = Number(input.value);
      if (input.value.trim() !== '' && Number.isFinite(value) && value >= 0) write(value);
      input.value = show();
      changed();
    });
    inchFields.push({ input, show });
    return input;
  }
  function syncInches() {
    for (const entry of inchFields) {
      if (document.activeElement !== entry.input) entry.input.value = entry.show();
    }
  }
  /** A share of `whole` kept as a percentage within the plan's own limits, from what was typed in inches. */
  const share = (inches, whole, limits) => Math.round(within(whole > 0 ? inches / whole * 100 : 0, limits) * 1000) / 1000;

  // The player's number once more, on the front (the owner, 2026-12-06: "football jerseys have player number in the
  // front as well ... lets build a checkbox asking 'Front Panel e number boshbe'"). Unticked, nothing of it shows
  // and the print is as it always was. Ticked for the first time it takes the look of the number on the back (font,
  // colour, outline) and has its own from then on; its place and size are set on a mock jersey of the front.
  let frontRow = null; // its row in the table of exact values (placeCard)
  function syncFront() {
    const on = Boolean(state.spec.front_number && state.spec.front_number.show);
    if (frontRow) frontRow.hidden = !on;
    frontStage.hidden = !on;
  }
  function frontNumberBlock(back) {
    const style = state.spec.front_number;
    if (!style) return null; // a server that does not know this setting yet
    const looks = ['font', 'fill', 'stroke', 'stroke_width'];
    const font = fontSelect(style);
    const fill = colourInput(style, 'fill');
    const stroke = colourInput(style, 'stroke');
    const width = numberInput(style, 'stroke_width', { min: 0, max: 1, step: 0.01 });
    const fields = h('div', { class: 'field-grid', hidden: !style.show },
      field('Font', font),
      field('Widest (inches)', inchInput({
        read: () => style.max_width / 100 * refWidth(),
        write: (inches) => { style.max_width = share(inches, refWidth(), [10, 100]); },
        step: 0.1, places: 1,
      }), 'On the largest size. Smaller sizes get the same share of their own width.'),
      field('Colour', fill),
      field('Outline colour', stroke),
      field('Outline width (inches)', width, '0 = no outline'));
    const ask = checkboxEl('Will the number be on the front panel too?', style.show, (on) => {
      const fresh = config.defaults.front_number || {};
      if (on && looks.every((key) => style[key] === fresh[key])) { // never set: it begins as the back's number looks
        for (const key of looks) style[key] = back[key];
        setOptions(font, config.fonts.map((f) => ({ value: f.id, label: f.label })), style.font);
        fill.value = style.fill;
        stroke.value = style.stroke;
        width.value = style.stroke_width;
      }
      style.show = on;
      fields.hidden = !on;
      syncFront();
      changed();
    });
    return h('div', { class: 'naam-front' }, ask.el,
      h('p', { class: 'hint' }, 'For jerseys that carry the player’s number on the front as well, as football jerseys do. It begins with the look of the number on the back; its place and size are set on the mock jersey of the front, below.'),
      fields);
  }

  /** What the names' card and the numbers' card share: the switch, then the font, the colours and the widest width.
   * Each card has its own colour and a sample at the right of its header, so that the two are told apart at a glance
   * (the owner, 2026-12-02: "visibly more separated and distinct"). Where they stand and how tall they are is set on
   * the mock jersey (placeCard). */
  function lettersCard(step, what) {
    const isName = what === 'name';
    const style = state.spec[what];
    const show = switchEl({
      label: isName ? 'Print the names' : 'Print the numbers',
      checked: style.show,
      onChange: (on) => {
        style.show = on;
        changed();
      },
    });
    // the numerals the numbers are printed in; the list keeps English ones either way. The owner's wording
    // (2026-12-02): "Number ki english font e hobe naki banglay"
    const digits = isName ? null : segmented({
      legend: 'Will the numbers be in English or in Bangla?',
      options: [{ value: 'latin', label: 'English (0-9)' }, { value: 'bangla', label: 'Bangla (০-৯)' }],
      value: style.digits,
      block: true,
      hint: 'The list keeps its numbers in English numerals; this is how they are printed on the jersey.',
      onChange: (value) => {
        style.digits = value;
        changed();
      },
    });
    // an old ANSI Bangla font holds Bangla numerals only: choosing it for the numbers means Bangla numerals
    const font = fontSelect(style, isName ? null : (picked) => {
      if (!picked || !picked.ansi || style.digits === 'bangla') return;
      style.digits = 'bangla';
      digits.value = 'bangla';
      toast('This font has Bangla numerals only, so the numbers are set to Bangla.', { kind: 'info' });
    });
    return stepCard(step, isName ? 'Names' : 'Numbers', [
      show.el,
      digits && digits.el,
      h('div', { class: 'field-grid' },
        field('Font', font),
        field('Widest (inches)', inchInput({
          read: () => style.max_width / 100 * refWidth(),
          write: (inches) => { style.max_width = share(inches, refWidth(), [10, 100]); },
          step: 0.1, places: 1,
        }), 'On the largest size. Smaller sizes get the same share of their own width.'),
        field('Colour', colourInput(style, 'fill')),
        field('Outline colour', colourInput(style, 'stroke')),
        field('Outline width (inches)', numberInput(style, 'stroke_width', { min: 0, max: 1, step: 0.01 }), '0 = no outline'),
        isName ? field('Letter spacing (inches)', inchInput({
          read: () => style.tracking / 100 * style.height,
          write: (inches) => { style.tracking = share(inches, style.height, [0, 60]); },
          step: 0.01, places: 2,
        })) : null,
        isName ? h('div', { class: 'span-2' }, field('Smallest letter height for a long name (inches)', inchInput({
          read: () => style.min_scale / 100 * style.height,
          write: (inches) => { style.min_scale = share(inches, style.height, [20, 100]); },
          step: 0.1, places: 1,
        }),
          'A long name is printed smaller, down to this. Below it the name is squeezed, with a warning.')) : null),
      isName ? upper.el : frontNumberBlock(style),
    ], {
      className: isName ? 'naam-card-name' : 'naam-card-number',
      extra: [h('span', { class: 'spacer' }), h('span', { class: 'naam-tag', 'aria-hidden': 'true', 'data-no-translate': '' }, isName ? 'ABC' : '10')],
    });
  }

  // ---------- 6. the mock jersey: the name and the number dragged into place ----------
  // The owner (2026-12-02): "a rectangular screen, with some bg that notifies that this is a mock jersey, and we can
  // with the mouse drag, reposition, resize name and number fonts ... once we lift the mouse, we can see the final
  // position in the Preview Panel". The stage is one back piece of the plan, drawn as the preview draws it. A drag
  // moves only what is on the stage; letting go writes the settings it stands for (the letter height, the distance
  // from the top edge, and where the letters begin from the left edge) and asks for the plan at once.
  // Sideways too (the owner, 2026-12-06: the distance from the left edge should be "operable from the name and
  // number resize and vertical positioning pane", so that a client "can easily center name or number without typing
  // the inch value"): near the middle of the back a text catches on the middle; there it has no distance from the
  // left edge at all, as the field left empty has. (A line down the back showed that for a few hours: the owner
  // had it taken out, "it will confuse people".)

  const stageEl = h('div', { class: 'naam-stage' });
  const stageTag = h('p', { class: 'naam-stage-tag' });
  // the front's own mock jersey, for the number on the front: there only while that number is asked for
  const frontStageEl = h('div', { class: 'naam-stage' });
  const frontStageTag = h('p', { class: 'naam-stage-tag' });
  const frontStage = h('div', { class: 'naam-front-stage', hidden: true }, frontStageTag, frontStageEl);
  const placeInputs = { name: {}, number: {}, front_number: {} }; // the number fields under the stages, which show what a drag has set
  const HEIGHT = [0.3, 24]; // the settings' own limits (plan.py TextStyle), in inches
  const TOP = [0, 60];
  const LEFT = [0, 60];
  const CATCH = 7; // screen pixels: this near the middle of the back, a dragged text is in the middle
  const SLACK = 4; // screen pixels a pointer may stray sideways before a text follows it: up and down stays up and down
  const within = (value, [low, high]) => Math.min(high, Math.max(low, value));
  const tenth = (value) => Math.round(value * 10) / 10; // the number fields go in tenths of an inch
  let dragging = false;
  let stageStale = false; // a plan came while something was being dragged

  const scaleWithSize = switchEl({
    label: 'Smaller sizes get smaller letters',
    hint: 'The heights above are for the largest size. Other sizes get them in proportion to their width.',
    checked: state.spec.scale_with_size,
    onChange: (on) => {
      state.spec.scale_with_size = on;
      changed();
    },
  });

  /** The back the stage shows: one whose name and number are printed at their full size (a long name that was made
   * smaller to fit is not what the settings say), and of those the largest piece. A smaller size is shorter, so
   * what has room on the largest may not have it there: the plan then moves it to stay on the piece, and says so. */
  function stagePiece(planData, kind) {
    let best = null;
    for (const piece of planData.pieces) {
      if (piece.kind !== kind || !piece.texts.some((text) => text.box)) continue;
      const fitted = piece.texts.some((text) => text.fit);
      if (!best || (best.fitted && !fitted) || (best.fitted === fitted && piece.w > best.piece.w + 1e-6)) best = { piece, fitted };
    }
    return best && best.piece;
  }

  /** One text of the stage: its letters, a frame that is dragged about, and four corners that resize it. */
  function stageText(svg, piece, text, clip) {
    const style = state.spec[text.what];
    const k = text.k || 1; // this piece's share of the reference size: the settings are in that size's inches
    const [bx0, by0, bx1, by1] = text.box;
    const drawn = text.base - text.top; // the letters' height as drawn here
    const pad = piece.w * 0.012;
    const frame = { x0: bx0 - pad, y0: Math.min(by0, text.top) - pad, x1: bx1 + pad, y1: Math.max(by1, text.base) + pad };
    const side = piece.w * 0.03; // a corner's side
    const middle = piece.w / 2;
    const widest = piece.w * style.max_width / 100;
    const box = { x: frame.x0, y: frame.y0, width: frame.x1 - frame.x0, height: frame.y1 - frame.y0 };
    const grip = s('rect', { ...box, class: 'naam-drag-frame' });
    // the letters are cut off at the piece's outline, as in the print file; the frame and its corners are not, so
    // that they can always be taken hold of. Both move together while something is dragged (place())
    const letters = s('g', null,
      s('path', { d: text.d, fill: text.fill, stroke: text.stroke || 'none', 'stroke-width': text.stroke ? 2 * text.sw : 0, 'stroke-linejoin': 'round', 'paint-order': 'stroke' }));
    const body = s('g', null, s('rect', { ...box, class: 'naam-drag-frame is-under' }), grip);
    const place = (transform) => {
      for (const el of [letters, body]) {
        if (transform) el.setAttribute('transform', transform);
        else el.removeAttribute('transform');
      }
    };
    // how wide the text may get ("Widest"), shown while a corner is dragged
    const guides = s('g', { class: 'naam-drag-guides' },
      [middle - widest / 2, middle + widest / 2].map((x) => s('line', { x1: x, y1: 0, x2: x, y2: piece.h })));
    const sideways = 'left' in style; // a server that does not know the setting yet moves a text up and down only
    const group = s('g', { class: 'naam-drag' }, guides, s('g', { 'clip-path': `url(#${clip})` }, letters), body);

    /** A drag from `event`. `corner`: "tl", "tr", "bl" or "br"; none: the whole text is moved. */
    function start(event, corner) {
      if (event.button) return; // the main button only
      const rect = svg.getBoundingClientRect();
      const scale = rect.width / piece.w; // screen pixels to the inch
      if (!(scale > 0) || !(drawn > 0)) return;
      event.preventDefault();
      const target = event.currentTarget;
      // a corner scales the text about the middle of the far edge: the bottom corners keep the letters' top where it
      // is, the top corners the line the letters stand on
      const low = corner && corner[0] === 'b';
      const anchor = low ? text.top : text.base;
      const from = corner ? { x: (corner[1] === 'r' ? frame.x1 : frame.x0) - middle, y: (low ? frame.y1 : frame.y0) - anchor } : null;
      let next = null; // the settings the drag stands for, once the pointer has really moved

      function move(ev) {
        const dx = (ev.clientX - event.clientX) / scale;
        const dy = (ev.clientY - event.clientY) / scale;
        if (!next && Math.hypot(dx, dy) * scale < 3) return; // a click is no drag
        if (!corner) {
          const shift = within(dy, [-text.top, piece.h - text.base]); // the letters stay on the piece
          // by the line the letters stand on, as drawn: a long text printed smaller keeps that line, and one that the
          // plan had to move onto this piece stands elsewhere than the setting says
          const line = (top) => (top + style.height) * k;
          const top = within(tenth((text.base + shift) / k - style.height), TOP);
          // sideways: by the letters' left end, which is what the setting says. In the middle it is no distance at all
          let left = sideways ? style.left : undefined;
          let across = 0;
          if (sideways) {
            const slack = SLACK / scale;
            const wide = bx1 - bx0;
            const room = Math.max(0, piece.w - wide);
            const begin = within(bx0 + (Math.abs(dx) > slack ? dx - Math.sign(dx) * slack : 0), [0, room]);
            if (Math.abs(begin + wide / 2 - middle) <= CATCH / scale) {
              left = null;
              across = style.left === null ? 0 : middle - wide / 2 - bx0; // one that stands in the middle stays put
            } else {
              left = within(tenth(begin / k), [LEFT[0], Math.min(LEFT[1], Math.floor(room / k * 10) / 10)]);
              across = left * k - bx0;
            }
          }
          place(`translate(${across} ${line(top) - text.base})`);
          next = { top, height: style.height, left };
          return;
        }
        // how far the corner was pulled along its own line from the anchor
        let factor = ((from.x + dx) * from.x + (from.y + dy) * from.y) / (from.x * from.x + from.y * from.y);
        const room = (low ? piece.h - text.top : text.base) / drawn; // the letters stay on the piece
        const wide = Math.max(1, widest / (bx1 - bx0)); // and within the widest width: beyond it the text is only shrunk again
        factor = Math.min(factor, room, wide);
        const height = within(tenth(drawn * factor / k), HEIGHT);
        factor = height * k / drawn; // what is shown is what will be set
        // a text that stands where the settings say keeps its top as it was typed; one printed smaller, or moved by
        // the plan to stay on this piece, is set by where it stands
        const asSet = !text.fit && Math.abs(text.top - style.top * k) < 0.02;
        const top = low && asSet ? style.top : within(tenth((low ? text.top : text.base - drawn * factor) / k), TOP);
        const pivot = typeof style.left === 'number' ? bx0 : middle; // a text that begins at a set place keeps its left end
        place(`translate(${pivot} ${anchor}) scale(${factor}) translate(${-pivot} ${-anchor})`);
        next = { top, height, left: style.left };
      }

      function end(ev) {
        target.removeEventListener('pointermove', move);
        target.removeEventListener('pointerup', end);
        target.removeEventListener('pointercancel', end);
        if (target.hasPointerCapture && target.hasPointerCapture(event.pointerId)) target.releasePointerCapture(event.pointerId);
        dragging = false;
        group.classList.remove('is-dragging', 'is-resizing');
        if (ev.type === 'pointercancel' || !next || (next.top === style.top && next.height === style.height && next.left === style.left)) {
          place('');
          if (stageStale) renderStage();
          return;
        }
        style.top = next.top;
        style.height = next.height;
        if (sideways) style.left = next.left;
        for (const key of ['top', 'height', 'left']) {
          if (placeInputs[text.what][key]) placeInputs[text.what][key].value = style[key] === null ? '' : style[key];
        }
        syncInches();
        remember();
        plan(); // at once: the preview shows the new place as soon as the mouse is let go
      }

      dragging = true;
      group.classList.add('is-dragging');
      if (corner) group.classList.add('is-resizing');
      if (target.setPointerCapture) target.setPointerCapture(event.pointerId);
      target.addEventListener('pointermove', move);
      target.addEventListener('pointerup', end);
      target.addEventListener('pointercancel', end);
    }

    grip.addEventListener('pointerdown', (event) => start(event, ''));
    for (const corner of ['tl', 'tr', 'bl', 'br']) {
      const x = corner[1] === 'r' ? frame.x1 : frame.x0;
      const y = corner[0] === 'b' ? frame.y1 : frame.y0;
      const handle = s('rect', { x: x - side / 2, y: y - side / 2, width: side, height: side, rx: side * 0.2, class: `naam-drag-corner is-${corner}` });
      handle.addEventListener('pointerdown', (event) => start(event, corner));
      body.appendChild(handle);
    }
    return group;
  }

  function renderStage() {
    if (dragging) { // what is under the pointer stays until it is let go
      stageStale = true;
      return;
    }
    stageStale = false;
    drawStage('back', stageEl, stageTag);
    syncFront();
    if (!frontStage.hidden) drawStage('front', frontStageEl, frontStageTag);
  }

  /** One mock jersey: a back with its name and number, or a front with its number. */
  function drawStage(kind, el, tag) {
    const planData = state.plan;
    const piece = planData ? stagePiece(planData, kind) : null;
    if (!piece) {
      replace(tag);
      replace(el, h('div', { class: 'empty' }, h('div', { class: 'empty-icon' }, icon('jersey')),
        h('p', { class: 'empty-text' }, !state.rows.length ? 'Add the player list first. A player’s name and number are then shown here, to drag into place.'
          : kind === 'back' ? 'Nothing to show yet: a name or a number on a back is needed here.'
            : 'Nothing to show yet: a number on a front is needed here.')));
      return;
    }
    const row = state.rows[piece.player] || {};
    replace(tag, h('span', { class: 'badge badge-accent' }, 'Mock jersey'), h('span', null, kind === 'back' ? 'Back' : 'Front'),
      h('span', { 'data-no-translate': '' }, `· ${[piece.size, row.name, row.number].filter(Boolean).join(' · ')}`));
    const shape = planData.shapes[piece.shape];
    const clip = uid('naam-stage-clip');
    const svg = s('svg', {
      viewBox: `0 0 ${piece.w} ${piece.h}`, class: 'naam-stage-svg', role: 'img',
      'aria-label': 'Mock jersey: drag the name or the number to move it, drag a corner to resize it',
    }, s('defs', null, s('clipPath', { id: clip }, s('path', { d: shape }))));
    const url = panelUrl(kind);
    const [ax, ay, aw, ah] = piece.art;
    svg.appendChild(url
      ? s('image', { href: url, x: ax, y: ay, width: aw, height: ah, preserveAspectRatio: filling(planData, kind), 'clip-path': `url(#${clip})` })
      : s('path', { d: shape, class: 'naam-noart' }));
    svg.appendChild(s('path', { d: shape, class: 'naam-stage-outline' }));
    // a collar line along the top edge, so that the piece reads as a jersey's back or front: a cue only, nothing is cut by it
    const neck = `M${piece.w * 0.36} 0C${piece.w * 0.4} ${piece.h * 0.055} ${piece.w * 0.6} ${piece.h * 0.055} ${piece.w * 0.64} 0`;
    svg.appendChild(s('path', { d: neck, class: 'naam-stage-neck is-under' }));
    svg.appendChild(s('path', { d: neck, class: 'naam-stage-neck' }));
    for (const text of piece.texts) {
      if (text.box) svg.appendChild(stageText(svg, piece, text, clip));
    }
    replace(el, svg);
  }

  function placeCard(step) {
    const row = (what, label) => {
      const style = state.spec[what];
      const height = numberInput(style, 'height', { min: HEIGHT[0], max: HEIGHT[1], step: 0.1 });
      const top = numberInput(style, 'top', { min: TOP[0], max: TOP[1], step: 0.1 });
      const said = { name: ['Names: letter height (inches)', 'Names: from the top edge (inches)', 'Names: from the left edge (inches)'],
        number: ['Numbers: letter height (inches)', 'Numbers: from the top edge (inches)', 'Numbers: from the left edge (inches)'],
        front_number: ['Number on the front: letter height (inches)', 'Number on the front: from the top edge (inches)', 'Number on the front: from the left edge (inches)'] }[what];
      height.setAttribute('aria-label', said[0]);
      top.setAttribute('aria-label', said[1]);
      // where the letters begin, from the piece's left edge; left empty, the text stands in the middle of the back
      // (the owner, 2026-12-06). The server that does not know it yet has no such setting, and gets no field
      const left = 'left' in style ? inputEl({ type: 'number', value: style.left === null ? '' : style.left, min: LEFT[0], max: LEFT[1], step: 0.1, inputmode: 'decimal' }) : null;
      placeInputs[what] = { height, top, left };
      if (left) {
        left.setAttribute('aria-label', said[2]);
        left.addEventListener('change', () => {
          const value = Number(left.value);
          style.left = left.value.trim() === '' || !Number.isFinite(value) ? null : within(tenth(value), LEFT);
          left.value = style.left === null ? '' : style.left;
          changed();
        });
      }
      return h('tr', null, h('th', { scope: 'row' }, label), h('td', null, height), h('td', null, top), left ? h('td', null, left) : null);
    };
    const leftCol = 'left' in state.spec.name;
    frontRow = state.spec.front_number ? row('front_number', 'Number on the front') : null;
    syncFront();
    return stepCard(step, 'Place and size of the name and number', [
      stageTag, stageEl, frontStage,
      h('p', { class: 'hint' }, leftCol
        ? 'Drag the name or the number to move it: up, down or sideways. Near the middle of the back it catches on the middle. Drag a corner to make it larger or smaller. When you let go, the preview shows the result.'
        : 'Drag the name or the number up or down to move it. Drag a corner to make it larger or smaller. When you let go, the preview shows the result.'),
      h('p', { class: 'hint' }, 'Every size gets them at the same place from its top edge. A smaller size is shorter: where there is no room for that, they are moved to stay on the piece. You can also type the exact values:'),
      h('table', { class: ['naam-place', leftCol && 'has-left'] },
        h('thead', null, h('tr', null, h('td'), h('th', { scope: 'col' }, 'Letter height (inches)'), h('th', { scope: 'col' }, 'From the top edge (inches)'),
          leftCol ? h('th', { scope: 'col' }, 'From the left edge (inches)') : null)),
        h('tbody', null, row('name', 'Names'), row('number', 'Numbers'), frontRow)),
      leftCol ? h('p', { class: 'hint' }, 'From the left edge: how far from the jersey’s left edge the name or the number begins. Leave it empty to keep it in the middle of the back.') : null,
      scaleWithSize.el,
    ]);
  }

  // ---------- 7. sizes and layout ----------

  function currentSet() {
    return config.pattern_sets.find((set) => set.id === state.spec.pattern_set) || config.pattern_sets[0];
  }
  const setSelect = selectEl([], null, (value) => {
    state.spec.pattern_set = value;
    syncSet();
    changed();
  });
  const setNote = h('p', { class: 'hint' });
  const setDelete = h('button', { type: 'button', class: 'btn btn-sm btn-ghost' }, icon('trash'), 'Delete this size chart');
  const setNew = h('button', { type: 'button', class: 'btn btn-sm' }, icon('plus'), 'New size chart');
  // A size chart that can be printed either way (the jersey's own, `either`): every piece a plain box, or in the
  // chart's cut shape (the owner, 2026-12-06: "Ask the client to print in box shape or the current cut out layout").
  // A chart with one way only has no such choice, nor has a server that does not know the setting yet.
  const pieceShape = segmented({
    legend: 'Each piece is printed as',
    options: [{ value: 'box', label: 'Box shape' }, { value: 'cut', label: 'Cut-out shape' }],
    value: state.spec.piece_shape || 'box',
    block: true,
    onChange: (value) => setPieceShape(value),
  });
  function setPieceShape(value) {
    state.spec.piece_shape = value;
    shapePictures.mark(value);
    changed();
  }
  const cutOutline = ((config.pattern_sets.find((set) => set.either) || {}).outlines || {}).back;
  const shapePictures = pictureChoices([
    { value: 'box', title: 'Box shape', picture: shapeDiagram('box'), text: 'The whole panel is printed as a rectangle. Nothing is cut away.' },
    { value: 'cut', title: 'Cut-out shape', picture: shapeDiagram('cut', cutOutline), text: 'Each piece is printed in the jersey’s cut shape. Nothing is printed in the neck, beyond the shoulders or in the armholes.' },
  ], (value) => {
    pieceShape.value = value;
    setPieceShape(value);
  });
  pieceShape.el.appendChild(shapePictures.el);
  function syncSet() {
    const set = currentSet();
    state.spec.pattern_set = set.id;
    setOptions(setSelect, config.pattern_sets.map((p) => ({ value: p.id, label: p.name })), set.id);
    replace(setNote, h('span', null, 'Sizes:'), ' ', h('span', { 'data-no-translate': '' }, set.sizes.map((entry) => entry.size).join(', ')),
      set.sample ? [' ', h('strong', null, 'These sizes are made up. Use your factory’s own sizes for real orders.')] : null);
    setDelete.hidden = !set.own;
    pieceShape.el.hidden = !set.either || !('piece_shape' in state.spec);
    shapePictures.mark(state.spec.piece_shape);
  }
  setDelete.addEventListener('click', async () => {
    const set = currentSet();
    if (!set.own || !await confirmDialog({ title: 'Delete this size chart?', message: 'Orders already made keep their print files.', confirmLabel: 'Delete', danger: true })) return;
    try {
      await api.naamChartDelete(set.id, page);
      config.pattern_sets = config.pattern_sets.filter((p) => p.id !== set.id);
      syncSet();
      changed();
    } catch (err) {
      toast(err.message, { kind: 'error' });
    }
  });
  setNew.addEventListener('click', () => openChart());
  // A size chart in the design's own shape (the owner, 2026-12-03). A designer's file holds each piece inside its
  // real cut shape, the factory's pattern for one size; the server reads it and makes every size of it, scaled.
  // Offered when the design is such a file (the plan says: `vector`).
  const setOwn = h('button', { type: 'button', class: 'btn btn-sm', hidden: true }, icon('jersey'), 'Size chart from the design’s own shape');
  setOwn.addEventListener('click', async () => {
    const ref = designRef();
    if (!ref) return;
    setBusy(setOwn, true, 'Reading the shape…');
    try {
      const set = await api.naamChartOwn(page, ref);
      config.pattern_sets.push(set);
      state.spec.pattern_set = set.id;
      syncSet();
      changed();
      toast('A size chart was made from the design’s own shape and chosen. Its sizes are a first guess: the designer’s piece is taken as L, and each size is an inch wider or narrower. Put in your own with “New size chart”.', { kind: 'success', duration: 12000 });
    } catch (err) {
      toast(err.message, { kind: 'error' });
    } finally {
      setBusy(setOwn, false);
    }
  });

  function openChart() {
    const base = currentSet();
    const name = inputEl({ maxlength: 60 });
    // a chart in a design's own shape can be made again with other sizes: the shape goes along with it
    const shape = segmented({
      legend: 'Each piece is printed as',
      options: [{ value: 'rect', label: 'A plain block' }, { value: 'outline', label: 'The sample outline' },
        ...(base.shape === 'own' ? [{ value: 'own', label: base.own ? 'The design’s own shape' : 'The jersey’s cut shape' }] : [])],
      value: base.shape,
      block: true,
    });
    const rows = base.sizes.map((entry) => ({ size: entry.size, bw: entry.body[0], bh: entry.body[1], sw: entry.sleeve[0], sh: entry.sleeve[1] }));
    const body = h('tbody');
    function draw() {
      replace(body, rows.map((row, index) => {
        const cell = (key, attrs) => {
          const input = h('input', Object.assign({ class: 'input naam-cell', value: row[key], 'aria-label': key }, attrs));
          input.addEventListener('input', () => { row[key] = input.value; });
          return h('td', null, input);
        };
        const numberAttrs = { type: 'number', min: 0, max: 60, step: 'any', inputmode: 'decimal' };
        const remove = h('button', { type: 'button', class: 'btn btn-sm btn-ghost btn-icon', 'aria-label': 'Remove this size' }, icon('x'));
        remove.addEventListener('click', () => {
          rows.splice(index, 1);
          draw();
        });
        return h('tr', null, cell('size', { type: 'text', maxlength: 5 }), cell('bw', numberAttrs), cell('bh', numberAttrs),
          cell('sw', numberAttrs), cell('sh', numberAttrs), h('td', null, remove));
      }));
    }
    draw();
    const add = h('button', { type: 'button', class: 'btn btn-sm' }, icon('plus'), 'Add a size');
    add.addEventListener('click', () => {
      rows.push({ size: '', bw: '', bh: '', sw: '', sh: '' });
      draw();
    });
    const cancel = h('button', { type: 'button', class: 'btn' }, 'Cancel');
    const save = h('button', { type: 'button', class: 'btn btn-primary' }, 'Save the size chart');
    const dlg = modal({
      title: 'New size chart',
      className: 'naam-chart-dialog',
      body: [
        field('Name of the size chart', name),
        shape.el,
        h('p', { class: 'hint' }, 'Width and height of each piece as it is printed, in inches. Leave a sleeve at 0 when that size has none.'),
        h('div', { class: 'naam-table-wrap' }, h('table', { class: 'dash-table naam-table' },
          h('thead', null, h('tr', null, ['Size', 'Body width', 'Body height', 'Sleeve width', 'Sleeve height', ''].map((text) => h('th', null, text)))),
          body)),
        add,
      ],
      footer: [cancel, save],
    });
    cancel.addEventListener('click', () => closeDialog(dlg));
    save.addEventListener('click', async () => {
      const chart = {
        name: name.value,
        shape: shape.value,
        ...(shape.value === 'own' ? { outlines: base.outlines } : {}),
        sizes: rows.map((row) => ({ size: row.size, body: [Number(row.bw), Number(row.bh)], sleeve: [Number(row.sw) || 0, Number(row.sh) || 0] })),
      };
      setBusy(save, true, 'Saving…');
      try {
        const set = await api.naamChart(page, chart);
        config.pattern_sets.push(set);
        state.spec.pattern_set = set.id;
        syncSet();
        changed();
        closeDialog(dlg);
      } catch (err) {
        toast(err.message, { kind: 'error' });
        setBusy(save, false);
      }
    });
    name.focus();
  }

  const lay = state.spec.layout;
  const pieces = toggleGroup({
    legend: 'Pieces to make',
    options: [{ value: 'front', label: 'Fronts' }, { value: 'back', label: 'Backs' }, { value: 'sleeve', label: 'Sleeves' }],
    values: state.spec.pieces,
    onChange: () => {
      state.spec.pieces = pieces.values;
      changed();
    },
  });
  const mode = segmented({
    legend: 'Layout',
    options: [{ value: 'face', label: 'Face to face, by size' }, { value: 'factory', label: 'Factory layout' }, { value: 'pack', label: 'Pack by shape' }],
    value: lay.mode,
    block: true,
    onChange: (value) => setMode(value),
  });
  function setMode(value) {
    lay.mode = value;
    syncMode();
    changed();
  }
  // what each layout is, as a small picture with a few words (the owner, 2026-12-06): they stand in the place of
  // the one long sentence that explained all three
  const modePictures = pictureChoices([
    { value: 'face', title: 'Face to face, by size', picture: layoutDiagram('face'), text: 'One file for each size. Each player is one row: the back and the front lie on their sides, necks together.' },
    { value: 'factory', title: 'Factory layout', picture: layoutDiagram('factory'), text: 'One long sheet. Each player’s front and back stand side by side, then the sleeves.' },
    { value: 'pack', title: 'Pack by shape', picture: layoutDiagram('pack'), text: 'One long sheet. Every piece goes where it fits, to use less roll.' },
  ], (value) => {
    mode.value = value;
    setMode(value);
  });
  mode.el.appendChild(modePictures.el);
  // face to face: where the width that a row's two pieces leave of the sheet stays empty (the owner, 2026-12-06:
  // "make the user choose where (in-between or in the edge) to put the empty/ spare spaces")
  const spare = segmented({
    legend: 'Empty space on the sheet',
    options: [{ value: 'edges', label: 'At the two edges' }, { value: 'between', label: 'Between the two pieces' }, { value: 'none', label: 'No empty space' }],
    value: lay.spare,
    block: true,
    onChange: (value) => setSpare(value),
  });
  function setSpare(value) {
    lay.spare = value;
    syncMode();
    changed();
  }
  const sparePictures = pictureChoices([
    { value: 'edges', title: 'At the two edges', picture: layoutDiagram('edges'), text: 'The two pieces meet in the middle of the sheet. The empty space is at its two edges.' },
    { value: 'between', title: 'Between the two pieces', picture: layoutDiagram('between'), text: 'Each piece lies against its edge of the sheet. The empty space is between the two.' },
    { value: 'none', title: 'No empty space', picture: layoutDiagram('none'), text: 'The file is only as wide as its two pieces. The printer software places it on the roll.' },
  ], (value) => {
    spare.value = value;
    setSpare(value);
  });
  spare.el.appendChild(sparePictures.el);
  const order = segmented({
    legend: 'Order of the players',
    options: [{ value: 'list', label: 'As in the list' }, { value: 'size', label: 'By size' }],
    value: lay.order,
    block: true,
    onChange: (value) => {
      lay.order = value;
      changed();
    },
  });
  const sleeves = segmented({
    legend: 'Sleeves',
    options: [{ value: 'all', label: 'Every sleeve' }, { value: 'block', label: 'One pair per size' }, { value: 'none', label: 'None' }],
    value: lay.sleeves,
    block: true,
    hint: 'One pair per size: each size’s pair gets a page of its own, to be repeated on the machine.',
    onChange: (value) => {
      lay.sleeves = value;
      changed();
    },
  });
  const turn = switchEl({
    label: 'Turn pieces a quarter where it saves roll',
    hint: 'Only when the fabric may be printed either way.',
    checked: lay.rotate === 'auto',
    onChange: (on) => {
      lay.rotate = on ? 'auto' : 'never';
      changed();
    },
  });
  const labels = switchEl({
    label: 'Print a small label under each piece',
    hint: 'The player’s serial, name, number and size, in the gap between pieces.',
    checked: lay.labels,
    onChange: (on) => {
      lay.labels = on;
      changed();
    },
  });
  // The number fields of the layout are made anew with the form (build), so that they show an earlier order's
  // values after "Open again". Face to face (the print shops' own sheet, 2026-12-06) has two fields of its own, how
  // many players one file holds and how wide every sheet is (64 inches, whatever the size: it stands where the
  // roll's width stands for the other layouts), and no use for some of the others: it sorts by size itself, holds
  // no sleeves, lays every piece on its side, and has nothing between its pieces (so no margin, no gap, no label
  // under a piece).
  const sizeFields = { perFile: null, sheet: null, roll: null, margin: null, gap: null, longest: null };
  function makeSizeFields() {
    sizeFields.perFile = field('Players in one file', numberInput(lay, 'per_file', { min: 1, max: 12, step: 1, whole: true }),
      'How many players’ rows one file holds at most. A size with more players gets more files, the last one holding the rest. Sleeves are not in this layout.');
    sizeFields.sheet = field('Sheet width (inches)', numberInput(lay, 'sheet_width', { min: 10, max: 130, step: 0.5 }),
      'Every file is this wide, whatever the size.');
    sizeFields.roll = field('Roll width (inches)', numberInput(lay, 'roll', { min: 10, max: 130, step: 0.5 }));
    sizeFields.margin = field('Edge margin (inches)', numberInput(lay, 'margin', { min: 0, max: 5, step: 0.1 }));
    sizeFields.gap = field('Gap between pieces (inches)', numberInput(lay, 'gap', { min: 0, max: 5, step: 0.1 }));
    sizeFields.longest = field('Longest page (inches)', numberInput(lay, 'max_page', { min: 40, max: 200, step: 1 }), 'A long order is cut into pages of this length at most.');
  }
  const makeHint = h('p', { class: 'hint' });
  function syncMode() {
    const face = lay.mode === 'face';
    if (sizeFields.perFile) sizeFields.perFile.hidden = !face;
    // a file that is only as wide as its pieces has no sheet width to set
    if (sizeFields.sheet) sizeFields.sheet.hidden = !face || lay.spare === 'none';
    spare.el.hidden = !face || !('spare' in lay); // a server that does not know the choice yet has none to offer
    modePictures.mark(lay.mode);
    sparePictures.mark(lay.spare);
    for (const el of [order.el, sleeves.el, turn.el, labels.el, sizeFields.roll, sizeFields.margin, sizeFields.gap, sizeFields.longest]) {
      if (el) el.hidden = face;
    }
    const sleeve = pieces.el.querySelector('input[value="sleeve"]');
    if (sleeve) sleeve.disabled = face;
    makeHint.textContent = face
      ? 'PDF: real size, one file for each sheet shown below; several sheets come together as one zip file. EPS: the same drawing, a file for each sheet, for Illustrator, CorelDRAW or a RIP that asks for EPS; many times larger than the PDF. The preview shows exactly what is in them.'
      : 'PDF: real size, one page for each stretch of roll. EPS: the same drawing, one file for each page, for Illustrator, CorelDRAW or a RIP that asks for EPS; many times larger than the PDF. The preview shows exactly what is in them.';
  }
  const mirror = switchEl({
    label: 'Mirror the print file',
    hint: 'Only when your RIP software does not mirror for transfer paper itself. The preview stays unmirrored.',
    checked: lay.mirror,
    onChange: (on) => {
      lay.mirror = on;
      changed();
    },
  });
  const dpi = selectEl([100, 150, 200, 300].map((value) => ({ value, label: `${value} dpi` })), state.spec.dpi, (value) => {
    state.spec.dpi = Number(value);
    changed();
  });
  dpi.setAttribute('data-no-translate', '');
  const dpiNote = h('p', { class: 'hint' });
  /** Only the resolutions these panels can make use of are offered (the plan says which: routes.py design_dpi and
   * plan.py dpi_options), so nobody picks 300 dpi for a picture that holds 60 (the owner, 2026-12-02). The plan's
   * own `dpi` is the chosen one brought down to the highest on offer. */
  function syncDpi(planData) {
    const options = Array.isArray(planData.dpi_options) && planData.dpi_options.length ? planData.dpi_options : [100, 150, 200, 300];
    const top = options[options.length - 1];
    if (state.spec.dpi !== planData.dpi) {
      state.spec.dpi = planData.dpi;
      remember();
    }
    setOptions(dpi, options.map((value) => ({ value, label: `${value} dpi` })), planData.dpi);
    dpiNote.textContent = Array.isArray(planData.vector) && planData.vector.length
      ? 'A panel that is a designer’s own PDF goes into the print PDF as it is. For such a panel the resolution only counts in EPS files.'
      : !planData.native_dpi ? ''
        : top < 300 ? `These panels hold about ${planData.native_dpi} dots per inch. Higher values than ${top} dpi would add nothing, so they are not offered.`
          : `These panels hold about ${planData.native_dpi} dots per inch.`;
  }

  // ---------- the preview, the checks and the print file ----------

  const status = h('span', { class: 'hint naam-status', role: 'status' });
  const stats = h('div', { class: 'naam-stats' });
  const problemsEl = h('div', { class: 'naam-problems' });
  const pagesEl = h('div', { class: 'naam-pages', 'data-no-translate': '' });
  // The owner's words (2026-12-02): "Print File Format:" with two boxes, PDF and EPS, then the button "Print File Banan
  // selected format gulo te"; with neither chosen the button stays off. The formats are no part of the layout:
  // changing them keeps the preview as it is.
  const makeBtn = h('button', { type: 'button', class: 'btn btn-primary', disabled: true }, icon('download'), 'Make the print file in the selected formats');
  const formats = {};
  for (const [key, label] of [['pdf', 'PDF'], ['eps', 'EPS']]) {
    formats[key] = checkboxEl(label, state.spec[key], (on) => {
      state.spec[key] = on;
      remember();
      syncMake();
    });
    formats[key].el.setAttribute('data-no-translate', '');
  }
  /** The button is on when the plan can be made and at least one format is chosen. */
  function syncMake() {
    makeBtn.disabled = !(state.plan && state.plan.ok && (state.spec.pdf || state.spec.eps));
  }
  const zoomBtn = h('button', { type: 'button', class: 'btn btn-sm', 'aria-pressed': 'false', hidden: true }, icon('zoom'), 'Zoom');
  zoomBtn.addEventListener('click', () => {
    const on = !pagesEl.classList.contains('is-zoomed');
    pagesEl.classList.toggle('is-zoomed', on);
    zoomBtn.setAttribute('aria-pressed', String(on));
  });

  function stat(label, value) {
    return h('span', { class: 'naam-stat' }, h('span', { class: 'naam-stat-label' }, label), h('strong', { 'data-no-translate': '' }, value));
  }

  function emptyPreview(text) {
    stats.hidden = true;
    zoomBtn.hidden = true;
    replace(problemsEl);
    replace(pagesEl, h('div', { class: 'empty' }, h('div', { class: 'empty-icon' }, icon('jersey')), h('p', { class: 'empty-text', 'data-no-translate': null }, text)));
    pagesEl.removeAttribute('data-no-translate');
    makeBtn.disabled = true;
    setOwn.hidden = true;
    renderStage();
  }

  /** How a panel's preview fills the panel's place on a piece. A picture of other proportions shows its middle, as
   * the print file takes it. A designer's own page keeps its top instead when the plan keeps the panel's top: such a
   * piece has its neckline there (pdf.py places the page the same way). */
  function filling(planData, kind) {
    return (planData.vector || []).includes(kind) && planData.anchor === 'top' ? 'xMidYMin slice' : 'xMidYMid slice';
  }

  function pageSvg(planData, number) {
    const sheet = planData.pages[number];
    const svg = s('svg', { viewBox: `0 0 ${sheet.w} ${sheet.h}`, class: 'naam-page', role: 'img', 'aria-label': `Page ${number + 1}` });
    const defs = s('defs');
    svg.appendChild(defs);
    svg.appendChild(s('rect', { width: sheet.w, height: sheet.h, class: 'naam-paper' }));
    const clips = new Map();
    for (const piece of planData.pieces) {
      if (piece.page !== number) continue;
      const shape = planData.shapes[piece.shape];
      if (!clips.has(piece.shape)) {
        clips.set(piece.shape, uid('naam-clip'));
        defs.appendChild(s('clipPath', { id: clips.get(piece.shape) }, s('path', { d: shape })));
      }
      // a turned piece lies a quarter turn clockwise, as in the print file, or (the fronts of a face-to-face sheet)
      // the other way: geom.placing on the server. A picture of other proportions than its panel shows its middle
      // ("slice"), which is what the print file holds (imaging.upscale_to_size)
      const turn = typeof piece.turn === 'number' ? piece.turn : (piece.turned ? 1 : 0);
      const group = s('g', {
        transform: turn > 0 ? `matrix(0 1 -1 0 ${piece.x + piece.h} ${piece.y})`
          : turn < 0 ? `matrix(0 -1 1 0 ${piece.x} ${piece.y + piece.w})` : `translate(${piece.x} ${piece.y})`,
      });
      const url = panelUrl(piece.kind);
      const [ax, ay, aw, ah] = piece.art;
      group.appendChild(url
        ? s('image', { href: url, x: ax, y: ay, width: aw, height: ah, preserveAspectRatio: filling(planData, piece.kind), 'clip-path': `url(#${clips.get(piece.shape)})` })
        : s('path', { d: shape, class: 'naam-noart' }));
      group.appendChild(s('path', { d: shape, class: 'naam-outline' }));
      for (const text of piece.texts) { // cut off at the piece's outline, as in the print file: nothing prints on a neighbour
        group.appendChild(s('path', {
          d: text.d, fill: text.fill, stroke: text.stroke || 'none', 'stroke-width': text.stroke ? 2 * text.sw : 0, 'stroke-linejoin': 'round', 'paint-order': 'stroke',
          'clip-path': `url(#${clips.get(piece.shape)})`,
        }));
      }
      const tag = planData.tags && planData.tags[piece.tag]; // a face-to-face sheet: the size on the piece's hem
      if (tag) {
        const clip = `url(#${clips.get(piece.shape)})`;
        group.appendChild(s('rect', { x: tag.box[0], y: tag.box[1], width: tag.box[2], height: tag.box[3], fill: tag.fill, class: 'naam-hem', 'clip-path': clip }));
        group.appendChild(s('path', { d: tag.d, fill: tag.ink, class: 'naam-hem', 'clip-path': clip }));
      }
      svg.appendChild(group);
      if (piece.label) {
        svg.appendChild(s('text', {
          x: piece.x, y: piece.y + (piece.turned ? piece.w : piece.h) + planData.label_gap + planData.label_h, 'font-size': planData.label_h * 1.3, class: 'naam-label',
        }, piece.label));
      }
    }
    if (sheet.foot) { // a face-to-face sheet says at its foot which size it holds
      svg.appendChild(s('text', { x: sheet.foot.x, y: sheet.foot.y + sheet.foot.h, 'font-size': sheet.foot.h * 1.3, class: 'naam-label' }, sheet.foot.text));
    }
    return svg;
  }

  function renderPlan() {
    const planData = state.plan;
    markRows();
    if (!planData) return;
    const sum = planData.summary;
    stats.hidden = false;
    replace(stats,
      stat('Players', sum.listed > sum.players ? `${sum.players} / ${sum.listed}` : String(sum.players)), // printed / in the list
      sum.by_size.length ? stat('Sizes', sum.by_size.map((entry) => `${entry.size} × ${entry.count}`).join(', ')) : null,
      stat('Pieces', String(sum.pieces.front + sum.pieces.back + sum.pieces.sleeve)),
      sum.pages ? stat('Roll length', `${sum.length_m} m (${sum.length_in} in)`) : null,
      sum.pages ? stat(planData.mode === 'face' ? 'Files' : 'Pages', String(sum.pages)) : null,
      sum.pages ? stat('Roll used', `${sum.used_pct}%`) : null,
      sum.sleeve_blocks.length ? stat('Repeat each sleeve page', sum.sleeve_blocks.map((entry) => `${entry.size} × ${entry.repeat}`).join(', ')) : null);
    // a note is something the tool did by itself (a text set in another font): said, but nothing to decide
    const errors = planData.problems.filter((p) => p.level === 'error');
    const warnings = planData.problems.filter((p) => p.level === 'warning');
    const notes = planData.problems.filter((p) => p.level === 'note');
    replace(problemsEl,
      errors.length ? problemList('error', 'Correct these before the print file can be made:', errors) : null,
      warnings.length ? problemList('warning', 'Look at these before you print:', warnings) : null,
      !errors.length && !warnings.length && planData.ok ? callout('info', 'No problems found. Check the preview, then make the print file.') : null,
      notes.length ? problemList('info', 'Good to know:', notes) : null);
    pagesEl.setAttribute('data-no-translate', '');
    zoomBtn.hidden = !planData.pages.length;
    replace(pagesEl, planData.pages.map((sheet, number) => h('figure', { class: 'naam-sheet' },
      pageSvg(planData, number),
      h('figcaption', { class: 'hint' }, `${sheet.title || `${number + 1} / ${planData.pages.length}`} · ${sheet.w} × ${sheet.h} in`))));
    syncMake();
    renderStage();
    // the design is a designer's own file (its front or back): its cut shape can make a size chart
    // (the jersey's built-in chart has a cut shape of its own too, the shop's: that is not the design's)
    setOwn.hidden = !(planData.vector || []).some((kind) => kind !== 'sleeve') || (currentSet().shape === 'own' && currentSet().own);
  }

  /** For a size that was not understood, the size it was probably meant to be (players.py, suggest_size): offered
   * for the operator to take, never put in by itself (the owner, 2026-12-03: show "did you mean XL?"). */
  function suggestion(p) {
    const row = p.suggest && (p.field === 'size' || p.field === 'sleeve') ? state.rows[p.row] : null;
    if (!row) return null;
    const btn = h('button', { type: 'button', class: 'btn btn-sm naam-suggest' }, `Did you mean ${p.suggest}?`);
    btn.addEventListener('click', () => {
      row[p.field] = p.suggest;
      renderRows();
      changed();
    });
    return btn;
  }

  function problemList(kind, heading, list) {
    const shown = list.slice(0, 40);
    return callout(kind, h('p', { class: 'naam-problems-head' }, heading),
      h('ul', { class: 'naam-problem-list' }, shown.map((p) => h('li', null,
        p.row !== null && p.row !== undefined ? h('span', { class: 'badge' }, `Row ${p.row + 1}`) : null,
        p.row !== null && p.row !== undefined && state.rows[p.row] && state.rows[p.row].name
          ? h('span', { class: 'naam-problem-name', 'data-no-translate': '' }, state.rows[p.row].name) : null,
        h('span', null, p.text),
        p.value ? h('span', { class: 'naam-problem-value', 'data-no-translate': '' }, p.value) : null,
        suggestion(p)))),
      list.length > shown.length ? h('p', { class: 'hint' }, 'And more like these.') : null);
  }

  async function plan() {
    clearTimeout(state.timer);
    if (!design.final) return; // nothing is worked out or shown before "Finalize Panel"
    const ref = designRef();
    if (!ref) {
      state.plan = null;
      markRows();
      status.textContent = '';
      emptyPreview(design.mode === 'job' ? 'Choose a design to see the preview.' : 'Upload the panels to see the preview.');
      return;
    }
    if (!state.rows.length) {
      state.plan = null;
      status.textContent = '';
      emptyPreview('Add the player list to see the preview.');
      return;
    }
    const seq = ++state.seq;
    status.textContent = 'Updating…';
    try {
      const result = await api.naamPlan({ page, design: ref, rows: state.rows, skip: skipped(), spec: state.spec, list_notes: state.listNotes });
      if (seq !== state.seq) return; // a newer change is already being worked out
      state.plan = result;
      syncDpi(result);
      status.textContent = '';
      renderPlan();
    } catch (err) {
      if (seq !== state.seq) return;
      state.plan = null;
      status.textContent = '';
      emptyPreview(err.message);
    }
  }

  // ---------- orders ----------

  const ordersEl = h('div', { class: 'naam-orders' });

  function orderRow(item) {
    const busy = ACTIVE.includes(item.status);
    const badge = busy ? h('span', { class: 'badge badge-info' }, h('span', { class: 'spinner', 'aria-hidden': 'true' }), 'Being made')
      : item.status === 'done' ? h('span', { class: 'badge badge-success' }, 'Ready')
        : h('span', { class: 'badge badge-danger' }, 'Not made');
    const open = h('button', { type: 'button', class: 'btn btn-sm' }, icon('edit'), 'Open again');
    open.addEventListener('click', () => reopen(item.id));
    const remove = h('button', { type: 'button', class: 'btn btn-sm btn-ghost btn-icon', 'aria-label': 'Delete this order', disabled: busy }, icon('trash'));
    remove.addEventListener('click', async () => {
      if (!await confirmDialog({ title: 'Delete this order?', message: 'Its print file is deleted too.', confirmLabel: 'Delete', danger: true })) return;
      try {
        await api.naamOrderDelete(item.id, page);
      } catch (err) {
        toast(err.message, { kind: 'error' });
      }
      loadOrders();
    });
    const sum = item.summary;
    return h('div', { class: 'naam-order' },
      h('div', { class: 'naam-order-main' },
        h('div', { class: 'naam-order-title' }, item.title ? h('strong', { 'data-no-translate': '' }, item.title) : h('strong', null, 'Order'), badge),
        h('div', { class: 'hint' },
          h('span', { 'data-no-translate': '' }, fmtDateTime(item.created_at)),
          sum ? [' · ', h('span', null, 'Players'), h('span', { 'data-no-translate': '' }, ` ${sum.players} · ${sum.length_m} m`)] : null,
          item.pdf_bytes ? h('span', { 'data-no-translate': '' }, ` · PDF ${fmtBytes(item.pdf_bytes)}`) : null,
          item.eps_bytes ? h('span', { 'data-no-translate': '' }, ` · EPS ${fmtBytes(item.eps_bytes)}`) : null),
        item.status === 'failed' && item.error ? h('div', { class: 'hint is-bad' }, item.error) : null),
      h('div', { class: 'naam-order-actions' },
        item.status === 'done' && item.pdf_bytes ? h('a', { class: 'btn btn-sm btn-primary', href: naamFileUrl(item.id, item.pdf_file || PDF, true), download: '' }, icon('download'),
          /\.zip$/.test(item.pdf_file || '') ? 'Download PDFs (zip)' : 'Download PDF') : null,
        item.status === 'done' && item.eps_file ? h('a', { class: 'btn btn-sm', href: naamFileUrl(item.id, item.eps_file, true), download: '' }, icon('download'), 'Download EPS') : null,
        open, remove));
  }

  const making = new Set(); // the orders seen being made here: each says so once when it ends

  async function loadOrders(retrying = false) {
    const mySeq = ++state.ordersSeq;
    if (!retrying) state.pollErrors = 0;
    clearTimeout(state.pollTimer);
    state.pollTimer = 0;
    let list;
    try {
      list = await api.naamOrders(page);
    } catch (_) {
      if (mySeq !== state.ordersSeq) return;
      if (state.orders.some((item) => ACTIVE.includes(item.status)) || making.size) {
        if (state.pollErrors < POLL_MAX_ERRORS) {
          state.pollErrors += 1;
          const delay = Math.min(POLL_MS * (2 ** state.pollErrors), POLL_MAX_BACKOFF_MS);
          state.pollTimer = setTimeout(() => loadOrders(true), delay);
        }
      }
      return; // shown as it was; bounded retry while orders are active
    }
    if (mySeq !== state.ordersSeq) return;
    state.pollErrors = 0;
    state.orders = list;
    for (const item of state.orders) {
      if (ACTIVE.includes(item.status)) making.add(item.id);
      else if (making.delete(item.id)) {
        if (item.status === 'done') toast('The print file is ready. Download it under Orders.', { kind: 'success' });
        else toast(item.error || 'The print file could not be made. Try again.', { kind: 'error' });
      }
    }
    replace(ordersEl, state.orders.length ? state.orders.map(orderRow) : h('p', { class: 'hint' }, 'No order yet. The print files you make are kept here.'));
    if (state.orders.some((item) => ACTIVE.includes(item.status))) state.pollTimer = setTimeout(() => loadOrders(false), POLL_MS);
  }

  /** Put an earlier order back into the form: its list, its settings and its design. */
  async function reopen(orderId) {
    try {
      const item = await api.naamOrderGet(orderId, page);
      state.spec = merged(config.defaults, item.spec);
      state.rows = item.rows || [];
      state.listNotes = [];
      for (const index of item.skip || []) { // the players that order left out
        if (state.rows[index]) state.rows[index].off = true;
      }
      if (item.design.job_id) {
        design.mode = 'job';
        design.jobId = item.design.job_id;
        if (!currentJob()) toast('The panel job this order used is no longer here. Choose a design.', { kind: 'warning' });
      } else {
        design.mode = 'upload';
        design.orderId = item.id;
        design.panels = Object.fromEntries(item.design.panels.map((kind) => [kind, { name: '', v: 0 }]));
      }
      design.final = Boolean(designRef()); // the order's own panel, as it was finalized then
      state.listFor = designMark(); // the list is that panel's
      remember();
      build(); // the whole form again, from the order's settings
      plan();
      root.scrollIntoView({ block: 'start' });
    } catch (err) {
      toast(err.message, { kind: 'error' });
    }
  }

  async function make() {
    const ref = designRef();
    if (!ref || !state.plan || !state.plan.ok || !(state.spec.pdf || state.spec.eps)) return;
    const warnings = state.plan.problems.filter((p) => p.level === 'warning').length;
    if (warnings && !await confirmDialog({
      title: 'Make the print file with these warnings?',
      message: 'The list of things to look at is above the preview. If they are fine as they are, go on.',
      confirmLabel: 'Make the print file',
    })) return;
    setBusy(makeBtn, true, 'Making the print file…');
    try {
      const created = await api.naamOrder({ page, design: ref, rows: state.rows, skip: skipped(), spec: state.spec });
      if (created && created.id && (!created.status || ACTIVE.includes(created.status))) making.add(created.id);
      toast('The print file is being made. It appears under Orders.', { kind: 'success' });
      await loadOrders();
      ordersEl.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    } catch (err) {
      toast(err.message, { kind: 'error' });
    } finally {
      setBusy(makeBtn, false);
      syncMake();
    }
  }
  makeBtn.addEventListener('click', make);

  // ---------- the page ----------

  const finalizeNote = h('p', { class: 'hint' }, 'The player list, the names and numbers and the layout come after this.');
  const previewCard = h('section', { class: 'card' },
    h('div', { class: 'card-header' }, h('h2', { class: 'card-title' }, 'Preview'), status, h('span', { class: 'spacer' }), zoomBtn),
    // the button stays above the pages: a long order's preview is many screens tall
    h('div', { class: 'card-body' }, stats, problemsEl,
      h('div', { class: 'naam-make' }, h('span', { class: 'naam-make-label' }, 'Print file format:'), formats.pdf.el, formats.eps.el, makeBtn),
      makeHint,
      pagesEl));
  const ordersCard = h('section', { class: 'card' },
    h('div', { class: 'card-header' }, h('h2', { class: 'card-title' }, 'Orders')),
    h('div', { class: 'card-body' }, ordersEl));
  const form = h('div', { class: 'naam-form' });
  const side = h('div', { class: 'naam-side' });
  const layout = h('div', { class: 'naam-layout' }, form, side);

  function build() {
    designMode.value = design.mode;
    fileRow.show();
    renderJobs();
    syncDesign();
    layout.classList.toggle('is-choosing', !design.final);
    if (!design.final) {
      // only the choice of the panels (wide, for their pictures) and the earlier orders: the list, the settings and
      // the preview come with "Finalize Panel"
      replace(form, stepCard(1, 'Design', [designMode.el, jobGrid, uploads, h('div', { class: 'naam-finalize' }, finalizeBtn, finalizeNote)]));
      replace(side, ordersCard);
      return;
    }
    fontSelects.length = 0;
    title.value = state.spec.title;
    renderRows();
    syncSet();
    // the cards whose controls read the settings are made again (after an earlier order was opened)
    inchFields.length = 0; // the cards are made anew: so are their fields
    const letters = [fontsCard(), lettersCard(4, 'name'), lettersCard(5, 'number'), placeCard(6)];
    const live = state.spec.layout;
    upper.input.checked = state.spec.name.upper;
    scaleWithSize.input.checked = state.spec.scale_with_size;
    for (const input of pieces.el.querySelectorAll('input')) input.checked = state.spec.pieces.includes(input.value);
    if ('piece_shape' in state.spec) pieceShape.value = state.spec.piece_shape;
    mode.value = live.mode;
    spare.value = live.spare;
    order.value = live.order;
    sleeves.value = live.sleeves;
    turn.input.checked = live.rotate === 'auto';
    labels.input.checked = live.labels;
    mirror.input.checked = live.mirror;
    dpi.value = String(state.spec.dpi);
    formats.pdf.input.checked = state.spec.pdf;
    formats.eps.input.checked = state.spec.eps;
    syncMake();
    Object.assign(lay, live);
    state.spec.layout = lay;
    makeSizeFields();
    syncMode();
    const layoutCard = stepCard(7, 'Sizes and layout', [
      field('Size chart', setSelect), setNote, h('div', { class: 'naam-row' }, setNew, setOwn, setDelete),
      pieceShape.el,
      pieces.el, mode.el, order.el, sleeves.el, turn.el,
      h('div', { class: 'field-grid' }, sizeFields.perFile, sizeFields.sheet, sizeFields.roll, sizeFields.margin, sizeFields.gap, sizeFields.longest),
      spare.el,
      // what the number means, in the field itself (the owner asked, 2026-12-02)
      field('Picture resolution', dpi, 'How fine the panel pictures are in the print file: dots per inch at real size. Only the values these panels can make use of are offered. A higher value makes the file larger and slower to make. Names and numbers are sharp at any value.'), dpiNote,
      labels.el, mirror.el,
    ]);
    const job = design.mode === 'job' ? currentJob() : null;
    replace(form,
      stepCard(1, 'Design', [h('div', { class: 'naam-final' }, panelSet(panelUrl, design.mode === 'job' ? KINDS : uploadedKinds()),
        h('div', { class: 'naam-final-text' },
          h('span', { class: 'badge badge-success' }, icon('check'), 'Panel finalized for printing'),
          job ? h('span', { class: 'hint', 'data-no-translate': '' }, fmtDateTime(job.created_at)) : h('span', { class: 'hint' }, 'Uploaded panels'),
          changeBtn))]),
      stepCard(2, 'Player list', [
        field('Team or order name', title),
        // the owner's words (2026-12-04): "jevabe khushi player der size information paste korun, amra sort kore felbo"
        h('div', { class: 'field' }, h('label', { class: 'field-label', for: paste.id }, 'Paste the list here'), paste,
          h('p', { class: 'hint naam-paste-hint' }, 'Paste the players’ size information any way you like; we will sort it out.')),
        h('div', { class: 'naam-row' }, readBtn, h('label', { class: 'btn btn-sm', for: fileInput.id }, icon('upload'), 'Upload a file'), fileInput, addBtn, clearBtn),
        listNote, tableWrap, pickNote,
      ]),
      letters, layoutCard);
    replace(side, previewCard, ordersCard);
    renderStage();
  }

  build();
  replace(root, layout);

  async function loadJobs() {
    try {
      state.jobs = await api.naamJobs(page);
    } catch (_) {
      state.jobs = [];
    }
    renderJobs();
    syncDesign();
  }

  let opened = false;
  return {
    /** The tab was opened: the newest panel jobs and orders are read again. */
    async activate() {
      await Promise.all([loadJobs(), loadOrders()]);
      if (design.final && (!opened || !state.plan)) plan();
      opened = true;
    },
  };
}
