/**
 * History tab: recent jobs as cards (kind filter, refresh, load more) and a detail drawer with
 * results, downloads, EPS export, the AI reference check, prompts, brief, "Continue in chat" and Delete.
 * Three views of the same thing (2026-11-24; the owner: "for the customer, a similar History tab ... the exact copy
 * of the studio user's history, only filtered for that customer", "same for partner ... without the real api cost,
 * prompt and api call expander", "for all the history, add the tokens consumed per job"):
 *   studio    the head admin's, on the main page: every job, with everything
 *   customer  a client page's own: the jobs that client made; like the rest of its page it shows no model, cost,
 *             prompt or API call; no Delete (the server sends it none of that and lists only its own jobs)
 *   partner   the Partner dashboard's: the jobs made with a client login, with their files and exports; no real API
 *             cost, no prompts, no API-calls list; no Delete, no generating again, no "Continue in chat". The same
 *             for the Naam-Nambar Tool's jobs there (2026-12-07): a read list with its pasted text and rows, a print
 *             file with its downloads; the server sends this view no tokens, cost, prompt or raw answer
 * Every view says what a job cost its client in our tokens.
 */
import { api, fileUrl, getConfig, naamFileUrl } from './api.js';
import { h, icon, uid, clear, replace, fmtDateTime, fmtInt, fmtRelative } from './dom.js';
import { createProgress, isActive, statusBadge, watchJob } from './jobs.js';
import { createCallLog } from './calls.js';
import { bulletList, cardCost, createResults, customerError, customerWarnings, dotSeparated, jobCostText, modelLabel, renderBrief, specList } from './results.js';
import { promptBlock } from './settings.js';
import { onPurse } from './tokens.js';
import { part } from './tokenviews.js';
import { callout, closeDialog, confirmDialog, labelTable, loadingRow, openLightbox, segmented, setBusy, showDialog, toast } from './ui.js';

const PAGE = 60;
const MAX_LIMIT = 500; // GET /api/jobs limit upper bound
// naam_list: a player list read for the Naam-Nambar Tool. That tool keeps them, not the job store; the head admin's
// History lists them among the jobs (GET /api/naam/readings).
const KIND_LABEL = { recreate: 'Recreate', design: 'Design', naam_list: 'Player list', naam_order: 'Print file' };

const truncate = (text, n) => (text.length > n ? `${text.slice(0, n - 1)}…` : text);

function section(title, ...content) {
  return h('section', null, h('h3', { class: 'section-title' }, title), content);
}

/* Panel jobs: the AI reference check (Job.reference_analysis), one row per garment part in panel order.
   Jobs from 2026-11-01 checked left_sleeve, right_sleeve and collar instead of sleeve. */
const PART_LABELS = new Map([
  ['front', 'Front panel'], ['back', 'Back panel'], ['sleeve', 'Sleeve panel'],
  ['left_sleeve', 'Left sleeve'], ['right_sleeve', 'Right sleeve'], ['collar', 'Collar'],
]);
const VISIBILITY = new Map([
  ['full', ['Fully visible', 'source-full']],
  ['partial', ['Partly visible', 'source-partial']],
  ['none', ['Not visible', 'source-none']],
]);
const textOf = (value) => (typeof value === 'string' ? value.trim() : '');

function referenceCheck(analysis) {
  const byPart = new Map();
  for (const item of Array.isArray(analysis.parts) ? analysis.parts : []) {
    // The first entry wins when a part repeats, as it does for the panel labels.
    if (item && typeof item.part === 'string' && !byPart.has(item.part)) byPart.set(item.part, item);
  }
  const order = [...PART_LABELS.keys()].filter((p) => byPart.has(p))
    .concat([...byPart.keys()].filter((p) => !PART_LABELS.has(p)));
  const views = textOf(analysis.views);
  const summary = textOf(analysis.summary);
  if (!order.length && !views && !summary) return null;
  const rows = order.map((part) => {
    const item = byPart.get(part);
    const [label, tone] = VISIBILITY.get(item.visibility) || [textOf(item.visibility) || '—', null];
    const note = textOf(item.note);
    return [
      h('dt', null, PART_LABELS.get(part) || part.replace(/_/g, ' ')),
      h('dd', null, h('span', { class: ['badge', 'source-badge', tone] }, label), note ? h('span', { class: 'refcheck-note' }, note) : null),
    ];
  });
  return section('Reference check',
    rows.length ? h('dl', { class: 'spec-list refcheck-list' }, rows) : null,
    views ? h('p', { class: 'hint' }, h('span', null, 'Views in the reference'), ': ', views) : null,
    summary ? h('p', { class: 'hint' }, summary) : null);
}

// The Settings table reuses the forms' labels and the catalog's choice labels (i18n.js translates them).
const OPTION_LABELS = {
  mode: 'Output type', remove_logos: 'Logos & crests', remove_sponsors: 'Sponsor marks',
  remove_names: 'Player / team names', remove_numbers: 'Numbers', remove_other_text: 'Other text',
  seamless: 'Seamless tile', correct_colors: 'Correct colours', notes: 'Extra instructions for the AI',
  print_long_edge: 'Print size', provider: 'Image AI', render_style: 'Style', text_policy: 'Lettering',
  player_number: 'Number', colors: 'Colours', use_brief_writer: 'Use the AI designer', brief_writer: 'Designer model',
  back: 'Back', front_crop: 'Front crop', back_crop: 'Back crop', panels: 'Panels',
  sleeve_crop: 'Sleeve crop', reference_check: 'AI reference check',
  front_crop_angle: 'Front crop turned', back_crop_angle: 'Back crop turned', sleeve_crop_angle: 'Sleeve crop turned',
  sleeve_length: 'Sleeve length', panel_style: 'Panel style',
};
const OPTION_CHOICES = {
  fidelity: [{ value: 'exact', label: 'Exact (same-to-same)' }, { value: 'clean', label: 'Clean up' }],
  background: [{ value: 'white', label: 'White' }, { value: 'transparent', label: 'Transparent' }],
  text_policy: [{ value: 'as_described', label: 'As described' }, { value: 'none', label: 'No text or logos' }],
  brief_writer: [{ value: 'auto', label: 'Automatic' }],
  back: [{ value: 'mirror', label: 'Mirror of the front' }, { value: 'copy', label: 'Copy of the front' }, { value: 'image', label: 'Back picture' }],
  sleeve_length: [{ value: 'half', label: 'Half sleeve' }, { value: 'full', label: 'Full sleeve' }],
  panel_style: [
    { value: 'standard', label: 'Normal full design' },
    { value: 'gradient_full', label: 'Gradient / glow (full HD image)' },
    { value: 'gradient_base', label: 'Gradient base only (shapes removed)' },
  ],
};
const CATALOG_CHOICES = {
  mode: 'recreate_modes', render_style: 'render_styles', view: 'views', aspect_ratio: 'aspect_ratios',
  resolution: 'resolutions', print_long_edge: 'print_sizes', sport: 'sports', collar: 'collars', sleeves: 'sleeves',
};

function choicesFor(key) {
  const config = getConfig();
  if (!config) return OPTION_CHOICES[key] || [];
  if (key === 'provider') return config.providers.map((p) => ({ value: p.name, label: p.label }));
  if (key === 'brief_writer') return OPTION_CHOICES.brief_writer.concat((config.brief_writers || []).map((w) => ({ value: w.name, label: w.label })));
  return OPTION_CHOICES[key] || config.catalog[CATALOG_CHOICES[key]] || [];
}

const TURNED = ['front_crop_angle', 'back_crop_angle', 'sleeve_crop_angle']; // how far each crop box was turned

function optionValue(key, value) {
  if (['front_crop', 'back_crop', 'sleeve_crop'].includes(key) && Array.isArray(value) && value.length === 4) { // l, t, r, b fractions
    const pct = (v) => Math.round(v * 100);
    return `${pct(value[0])}–${pct(value[2])}% × ${pct(value[1])}–${pct(value[3])}%`;
  }
  if (TURNED.includes(key) && typeof value === 'number') return `${value}°`; // degrees clockwise
  const choice = choicesFor(key).find((c) => c.value === value);
  if (choice) return choice.label;
  if (value === true) return 'Yes';
  if (value === false) return 'No';
  if (key === 'panels' && Array.isArray(value)) { // " · " so the Bangla layer translates each name
    return value.map((p) => ({ front: 'Front', back: 'Back', sleeve: 'Sleeve' }[p] || p)).join(' · ');
  }
  if (Array.isArray(value)) return value.length ? value.join(', ') : '—';
  if (value === null || value === undefined || value === '') return '—';
  return String(value);
}

// A client's own History leaves out the settings its page never shows it: the model and the output settings.
const CLIENT_HIDDEN_OPTIONS = new Set(['provider', 'model', 'resolution', 'aspect_ratio', 'print_long_edge', 'seed',
  'use_brief_writer', 'brief_writer', 'reference_check']);

function optionRows(options, forClient) {
  const panels = options && options.mode === 'panels';
  // back only means something for panels; panels have a fixed print size and fixed ratios, so their Print size and
  // Aspect ratio values are unused. Variants is hidden in the forms (always 1 since 2026-11-03), so it isn't listed.
  const panelOnly = (key) => ['back', 'back_crop', 'panels', 'sleeve_crop', 'reference_check', 'back_crop_angle', 'sleeve_crop_angle', 'sleeve_length', 'panel_style'].includes(key);
  const unusedInPanels = (key) => key === 'print_long_edge' || key === 'aspect_ratio';
  const shown = Object.keys(options || {}).filter((key) => key !== 'variants' && !(forClient && CLIENT_HIDDEN_OPTIONS.has(key))
    && !(TURNED.includes(key) && !options[key]) // a box that was not turned has no line of its own
    && (panelOnly(key) ? panels : !(panels && unusedInPanels(key))));
  return shown.map((key) => {
    const label = OPTION_LABELS[key] || key.replace(/_/g, ' ');
    return [label.charAt(0).toUpperCase() + label.slice(1), optionValue(key, options[key])];
  });
}

/** scope: 'studio' (the Supreme dashboard: everything), 'customer' (a page's own History: a client's jobs, or, with
 * `demo`, the demo login's on the demo page) or 'partner' (the Partner dashboard). */
export function initHistory(root, { onContinue, onDeleted, scope = 'studio', client = '', demo = false, showDesign = true, allowRetry = true } = {}) {
  const state = { kind: '', limit: PAGE, items: [], loaded: false, seq: 0 };
  let active = false;
  let lastPurseKey = null;
  let lastRefreshAt = 0;
  const studio = scope === 'studio';
  const forClient = scope === 'customer';
  const tokensText = (n) => (typeof n === 'number' ? `${fmtInt(n)} tokens` : '');
  // The Naam-Nambar Tool's jobs are History's too (the owner, 2026-12-07): each print file made, and each player list
  // the server was asked to read. Wherever that tool is on: the Supreme dashboard and the partner's list every
  // page's, a page's own History that page's (a customer's page only where the tool is on customers' pages).
  // The head admin gets the read lists whole, with their text, model and cost (`lists`); everyone else a card of
  // what was read and when, and nothing more.
  const settings = getConfig() || {};
  const tool = Boolean(settings.naam_nambar) && (!forClient || demo || Boolean(settings.naam_nambar_clients));
  const lists = studio && tool;

  const filter = segmented({
    legend: 'Show',
    options: [
      { value: '', label: 'All' },
      { value: 'recreate', label: 'Recreate' },
      ...(showDesign ? [{ value: 'design', label: 'Design' }] : []),
      ...(tool ? [{ value: 'naam_list', label: 'Player lists' }, { value: 'naam_order', label: 'Print files' }] : []),
    ],
    value: '',
    onChange: (value) => {
      state.kind = value;
      state.limit = PAGE;
      refresh();
    },
  });
  filter.el.querySelector('legend').classList.add('visually-hidden');
  const count = h('span', { class: 'muted' });
  const refreshBtn = h('button', { type: 'button', class: 'btn btn-sm' }, icon('refresh'), 'Refresh');
  refreshBtn.addEventListener('click', () => refresh());
  const grid = h('div', { class: 'history-grid' });
  const more = h('div', { class: 'history-more' });
  const loadMore = h('button', { type: 'button', class: 'btn' }, 'Load more');
  loadMore.addEventListener('click', () => {
    state.limit = Math.min(MAX_LIMIT, state.limit + PAGE);
    refresh();
  });
  replace(root,
    h('div', { class: 'history-toolbar' }, h('h2', null, 'History'), count, h('span', { class: 'spacer' }), filter.el, refreshBtn),
    grid, more);

  async function refresh() {
    lastRefreshAt = Date.now();
    state.seq += 1;
    const mine = state.seq;
    setBusy(refreshBtn, true, 'Refreshing…');
    if (!state.loaded) replace(grid, loadingRow('Loading history…'));
    try {
      // the Partner dashboard lists the clients' jobs, whoever looks at it (the head admin opens it too)
      // and a client page lists that client's (the head admin opens a client's page too)
      const ofTool = state.kind === 'naam_list' || state.kind === 'naam_order';
      const wantLists = tool && (!state.kind || state.kind === 'naam_list');
      const wantFiles = tool && (!state.kind || state.kind === 'naam_order');
      // the head admin's read lists come whole from their own route; the tool's other cards from its history
      const asked = studio ? (wantFiles ? 'naam_order' : null)
        : wantLists && wantFiles ? '' : wantLists ? 'naam_list' : wantFiles ? 'naam_order' : null;
      const [jobs, read, made] = await Promise.all([
        ofTool ? [] : api.listJobs({ limit: state.limit, kind: state.kind || undefined, clients: scope === 'partner', client, demo }),
        lists && wantLists ? api.naamReadings(state.limit).catch(() => []) : [],
        asked !== null ? api.naamHistory({ limit: state.limit, kind: asked, clients: scope === 'partner', client, demo }).catch(() => []) : [],
      ]);
      // ids sort by the time they were made, a reading's and a print file's like a job's
      const items = read.length || made.length
        ? [...jobs, ...read, ...made].sort((a, b) => (a.id < b.id ? 1 : -1)).slice(0, state.limit) : jobs;
      if (mine !== state.seq) return;
      state.items = items;
      state.loaded = true;
      render();
    } catch (err) {
      if (mine !== state.seq) return;
      if (!state.loaded) replace(grid, callout('error', `Could not load the history: ${err.message}`));
      else toast(err.message, { kind: 'error' });
    } finally {
      if (mine === state.seq) setBusy(refreshBtn, false);
    }
  }

  /** A player list that was read for the Naam-Nambar Tool: the first line of what was pasted, how many players,
   * what the call cost. */
  const playersText = (n) => (typeof n === 'number' ? `${n} player${n === 1 ? '' : 's'}` : '');
  const whoseJob = (s) => (forClient ? null
    : s.client_name ? h('span', { class: 'job-card-client', 'data-no-translate': '' }, s.client_name)
      : s.demo ? h('span', { class: 'job-card-client' }, 'Demo login') : null);

  /** A print file made with the Naam-Nambar Tool: its name, how many players, in which formats. One made in the
   * customer's Illustrator (the plug-in) says so: the server has none of its files. */
  function orderCard(s) {
    const meta = [s.made_in ? 'Made in Illustrator' : 'Naam-Nambar Tool', playersText(s.players), (s.formats || []).join(', ')];
    return h('button', { type: 'button', class: 'job-card', dataset: { jobId: s.id }, onClick: () => openToolJob(s) },
      h('span', { class: 'job-card-media' }, icon('jersey'),
        s.status !== 'succeeded' ? h('span', { class: 'job-card-status' }, statusBadge(s.status)) : null),
      h('span', { class: 'job-card-body' },
        h('span', { class: 'job-card-top' },
          h('span', { class: 'badge badge-accent' }, KIND_LABEL.naam_order),
          h('span', { title: fmtDateTime(s.created_at) }, fmtRelative(s.created_at))),
        s.title ? h('span', { class: 'job-card-title', 'data-no-translate': '' }, s.title) : h('span', { class: 'job-card-title' }, 'Print file'),
        whoseJob(s),
        h('span', { class: 'job-card-meta' }, dotSeparated(meta.filter(Boolean)))));
  }

  function listCard(s) {
    // the head admin opens the reading whole, the Partner dashboard the same without what its call cost (the server
    // strips it); a page's own History shows what the card itself holds
    const whole = studio || scope === 'partner';
    const meta = [whole ? modelLabel(s.provider, s.model) : 'Naam-Nambar Tool', playersText(s.players), ...(studio ? cardCost(s) : [])];
    return h('button', { type: 'button', class: 'job-card', dataset: { jobId: s.id }, onClick: () => (whole ? openReading(s.id) : openToolJob(s)) },
      h('span', { class: 'job-card-media' }, icon('sheet'),
        s.status !== 'succeeded' ? h('span', { class: 'job-card-status' }, statusBadge(s.status)) : null),
      h('span', { class: 'job-card-body' },
        h('span', { class: 'job-card-top' },
          h('span', { class: 'badge badge-accent' }, KIND_LABEL.naam_list),
          h('span', { title: fmtDateTime(s.created_at) }, fmtRelative(s.created_at))),
        s.message ? h('span', { class: 'job-card-title', 'data-no-translate': '' }, s.message) : h('span', { class: 'job-card-title' }, 'Player list'),
        whoseJob(s),
        h('span', { class: 'job-card-meta' }, dotSeparated(meta.filter(Boolean)))));
  }

  function card(s) {
    if (s.kind === 'naam_list') return listCard(s);
    if (s.kind === 'naam_order') return orderCard(s);
    const title = s.kind === 'design' ? (s.message || 'Design') : 'Recreate from image';
    const meta = [forClient ? '' : modelLabel(s.provider, s.model), `${s.succeeded}/${s.variants} variant${s.variants === 1 ? '' : 's'}`];
    if (studio) meta.push(...cardCost(s)); // the real API cost: the head admin's alone
    meta.push(tokensText(s.tokens)); // what it cost its client in our tokens (nothing for a job no client made)
    return h('button', { type: 'button', class: 'job-card', dataset: { jobId: s.id }, onClick: () => openJob(s.id) },
      h('span', { class: 'job-card-media' },
        s.preview
          ? h('img', { src: fileUrl(s.id, s.preview), alt: '', loading: 'lazy', decoding: 'async' })
          : icon(s.kind === 'design' ? 'chat' : 'image'),
        s.status !== 'succeeded' ? h('span', { class: 'job-card-status' }, statusBadge(s.status)) : null),
      h('span', { class: 'job-card-body' },
        h('span', { class: 'job-card-top' },
          h('span', { class: 'badge badge-accent' }, KIND_LABEL[s.kind] || s.kind),
          h('span', { title: fmtDateTime(s.created_at) }, fmtRelative(s.created_at))),
        h('span', { class: 'job-card-title' }, title),
        // whose job: the customer's name, or the demo login (never on a customer's own page)
        s.client_name && !forClient ? h('span', { class: 'job-card-client', 'data-no-translate': '' }, s.client_name)
          : s.demo && !forClient ? h('span', { class: 'job-card-client' }, 'Demo login') : null,
        h('span', { class: 'job-card-meta' }, dotSeparated(meta.filter(Boolean)))));
  }

  function render() {
    const n = state.items.length;
    count.textContent = n ? `${n}${n >= state.limit ? '+' : ''} job${n === 1 ? '' : 's'}` : '';
    if (!n) {
      replace(grid, h('div', { class: 'empty' },
        h('div', { class: 'empty-icon' }, icon('history')),
        h('p', { class: 'empty-title' }, 'Nothing here yet'),
        h('p', { class: 'empty-text' }, state.kind
          ? `No ${KIND_LABEL[state.kind].toLowerCase()} jobs yet.`
          : scope === 'partner' ? 'Every job your clients and the demo login make is listed here.'
            : 'Everything you make in Recreate and Design is listed here.')));
      clear(more);
      return;
    }
    const focused = grid.contains(document.activeElement) ? document.activeElement.dataset.jobId : null;
    replace(grid, state.items.map(card));
    if (focused) {
      const again = Array.from(grid.children).find((c) => c.dataset.jobId === focused);
      if (again) again.focus();
    }
    replace(more, n >= state.limit && state.limit < MAX_LIMIT ? loadMore : null);
  }

  /* ---------- a job of the Naam-Nambar Tool, from what its card holds: a print file with its downloads, or (outside
     the Supreme dashboard) a list that was read ---------- */
  function openToolJob(s) {
    const order = s.kind === 'naam_order';
    const titleId = uid('drawer-title');
    const dlg = h('dialog', { class: 'drawer', 'aria-labelledby': titleId });
    const closeBtn = h('button', { type: 'button', class: 'btn btn-icon btn-ghost', 'aria-label': 'Close details' }, icon('x'));
    closeBtn.addEventListener('click', () => closeDialog(dlg));
    // the files: the page's own login's, the head admin's and (the owner, 2026-12-07) the partner's to fetch
    const files = order && s.status === 'succeeded' ? [
      s.pdf_file ? h('a', { class: 'btn btn-primary', href: naamFileUrl(s.id, s.pdf_file, true), download: '' }, icon('download'),
        s.pdf_file.endsWith('.zip') ? 'Download PDFs (zip)' : 'Download PDF') : null,
      s.eps_file ? h('a', { class: 'btn', href: naamFileUrl(s.id, s.eps_file, true), download: '' }, icon('download'), 'Download EPS') : null,
    ].filter(Boolean) : [];
    dlg.appendChild(h('div', { class: 'drawer-panel' },
      h('header', { class: 'drawer-header' },
        h('div', { class: 'drawer-heading' },
          order && s.title ? h('h2', { class: 'drawer-title', id: titleId, 'data-no-translate': '' }, s.title)
            : h('h2', { class: 'drawer-title', id: titleId }, order ? 'Print file' : 'Player list'),
          h('div', { class: 'drawer-sub' },
            h('span', { class: 'badge badge-accent' }, KIND_LABEL[s.kind]),
            statusBadge(s.status),
            forClient ? null : s.client_name ? h('span', { class: 'badge', 'data-no-translate': '' }, s.client_name)
              : s.demo ? h('span', { class: 'badge' }, 'Demo login') : null,
            h('span', null, fmtDateTime(s.created_at)),
            forClient ? null : h('span', { class: 'mono' }, s.id))),
        closeBtn),
      h('div', { class: 'drawer-body' },
        files.length ? h('div', { class: 'drawer-actions' }, files) : null,
        order && s.made_in ? h('p', { class: 'hint' }, 'Made in Illustrator. Its files are on the computer that made them.') : null,
        h('div', { class: 'result-stack' },
          section('Naam-Nambar Tool', specList([
            ['Players', typeof s.players === 'number' ? fmtInt(s.players) : ''],
            [s.made_in ? 'Files' : 'Sheets or pages', order && s.pages ? fmtInt(s.pages) : ''],
            ['Formats', order ? (s.formats || []).join(', ') : ''],
          ]))))));
    showDialog(dlg, () => {});
  }

  /* ---------- a player list read for the Naam-Nambar Tool, whole ---------- */
  async function openReading(id) {
    const titleId = uid('drawer-title');
    const dlg = h('dialog', { class: 'drawer', 'aria-labelledby': titleId });
    const title = h('h2', { class: 'drawer-title', id: titleId }, 'Player list');
    const sub = h('div', { class: 'drawer-sub' });
    const body = h('div', { class: 'drawer-body' }, loadingRow('Loading…'));
    const closeBtn = h('button', { type: 'button', class: 'btn btn-icon btn-ghost', 'aria-label': 'Close details' }, icon('x'));
    closeBtn.addEventListener('click', () => closeDialog(dlg));
    dlg.appendChild(h('div', { class: 'drawer-panel' },
      h('header', { class: 'drawer-header' }, h('div', { class: 'drawer-heading' }, title, sub), closeBtn),
      body));
    showDialog(dlg, () => {});
    let r;
    try {
      r = await api.naamReading(id);
    } catch (err) {
      replace(body, callout('error', err.message));
      return;
    }
    if (!dlg.isConnected) return;
    const rows = Array.isArray(r.rows) ? r.rows : [];
    // the Partner dashboard is sent no tokens, cost, request, prompt or raw answer: those rows and blocks stay away
    const used = r.usage || {};
    const tokensIn = (used.input_tokens || 0) + (used.cache_read_input_tokens || 0) + (used.cache_creation_input_tokens || 0);
    const cost = studio ? cardCost(r) : [];
    replace(sub,
      h('span', { class: 'badge badge-accent' }, KIND_LABEL.naam_list),
      statusBadge(r.status),
      r.client_name ? h('span', { class: 'badge', 'data-no-translate': '' }, r.client_name)
        : r.demo ? h('span', { class: 'badge' }, 'Demo login') : null,
      h('span', null, fmtDateTime(r.at)),
      h('span', null, cost.length ? `Total cost ${cost.join(' · ')}` : ''),
      h('span', { class: 'mono' }, r.id));
    const deleteBtn = studio ? h('button', { type: 'button', class: 'btn btn-danger' }, icon('trash'), 'Delete') : null;
    if (deleteBtn) deleteBtn.addEventListener('click', async () => {
      const ok = await confirmDialog({
        title: 'Delete this player list?',
        message: 'The pasted text and what was read from it are removed from the server. Its cost stays on the dashboard. This cannot be undone.',
        confirmLabel: 'Delete',
        danger: true,
      });
      if (!ok) return;
      setBusy(deleteBtn, true, 'Deleting…');
      try {
        await api.naamReadingDelete(r.id);
      } catch (err) {
        setBusy(deleteBtn, false);
        toast(err.message, { kind: 'error' });
        return;
      }
      closeDialog(dlg);
      toast('Player list deleted.', { kind: 'success' });
      state.items = state.items.filter((item) => item.id !== r.id);
      render();
      if (onDeleted) onDeleted(r.id);
    });
    const table = rows.length
      ? labelTable(h('table', { class: 'dash-table reading-table' },
        h('thead', null, h('tr', null, ['#', 'Name', 'Number', 'Size', 'Note'].map((label) => h('th', null, label)))),
        h('tbody', null, rows.map((row, i) => h('tr', null,
          h('td', { class: 'num' }, String(i + 1)),
          h('td', { 'data-no-translate': '' }, row.name || ''),
          h('td', { 'data-no-translate': '' }, row.number || ''),
          h('td', { 'data-no-translate': '' }, row.size || ''),
          h('td', null,
            row.check ? h('span', { class: 'badge badge-danger' }, `Not found in the text as written: ${row.check}`) : null,
            row.check && row.note ? ' ' : null, row.note ? h('span', { 'data-no-translate': '' }, row.note) : null))))))
      : h('p', { class: 'hint' }, r.status === 'failed'
        ? 'The model gave no reading. The tool read this list its own way instead.' : 'No players were found in this text.');
    replace(body,
      deleteBtn ? h('div', { class: 'drawer-actions' }, deleteBtn) : null,
      h('div', { class: 'result-stack' },
        r.status === 'failed' && r.error ? callout('error', r.error) : null,
        promptBlock('Pasted text', r.text || ''),
        section('What the table got', table),
        Array.isArray(r.notes) && r.notes.length ? section('Notes about the list', bulletList(r.notes)) : null,
        section('The call', specList([
          ['Model', modelLabel(r.provider, r.model)],
          ['Sizes of the chart', (r.sizes || []).join(', ')],
          ['Notes written in', r.lang === 'bn' ? 'Bangla' : 'English'],
          ['Lines', r.lines], ['Players', r.players],
          ['Input tokens', tokensIn ? fmtInt(tokensIn) : ''], ['Output tokens', used.output_tokens ? fmtInt(used.output_tokens) : ''],
          ['Took', typeof r.seconds === 'number' ? `${r.seconds} s` : ''], ['Request', r.request_id],
        ])),
        r.prompt && (r.prompt.system || r.prompt.user) ? h('details', { class: 'vector-export' },
          h('summary', null, icon('eye'), 'Prompt sent', icon('chevron', 'chev')),
          h('div', { class: 'result-stack', style: { padding: '12px' } },
            promptBlock('System prompt', r.prompt.system || ''), promptBlock('User prompt', r.prompt.user || ''))) : null,
        r.answer ? h('details', { class: 'vector-export' },
          h('summary', null, icon('layers'), 'The model’s answer', icon('chevron', 'chev')),
          h('div', { class: 'result-stack', style: { padding: '12px' } },
            promptBlock('Answer', JSON.stringify(r.answer, null, 2)))) : null));
  }

  /* ---------- detail drawer ---------- */
  async function openJob(jobId, kind) {
    if (kind === 'naam_list') {
      openReading(jobId);
      return;
    }
    const titleId = uid('drawer-title');
    const dlg = h('dialog', { class: 'drawer', 'aria-labelledby': titleId });
    const title = h('h2', { class: 'drawer-title', id: titleId }, 'Job details');
    const sub = h('div', { class: 'drawer-sub' });
    const body = h('div', { class: 'drawer-body' }, loadingRow('Loading…'));
    const closeBtn = h('button', { type: 'button', class: 'btn btn-icon btn-ghost', 'aria-label': 'Close details' }, icon('x'));
    closeBtn.addEventListener('click', () => closeDialog(dlg));
    dlg.appendChild(h('div', { class: 'drawer-panel' },
      h('header', { class: 'drawer-header' }, h('div', { class: 'drawer-heading' }, title, sub), closeBtn),
      body));
    let unwatch = null;
    let retried = false;
    showDialog(dlg, () => {
      if (unwatch) unwatch();
      if (retried) refresh(); // the job's card in the grid shows its new status
    });
    let job;
    try {
      job = await api.job(jobId);
    } catch (err) {
      if (lists && err.status === 404) { // an id from a link may be a player list's, which is no job
        closeDialog(dlg);
        openReading(jobId);
        return;
      }
      replace(body, callout('error', err.message));
      return;
    }
    if (!dlg.isConnected) return;
    const watch = () => {
      if (unwatch) unwatch();
      unwatch = watchJob(jobId, (next, meta) => { if (next) view.update(next, meta); });
    };
    // A failed image generated again from the drawer: the job runs again, so watch it until it is done.
    const onRetry = async (j, v) => {
      await api.retryVariant(j.id, v.index);
      retried = true;
      view.restartClock();
      if (dlg.isConnected) watch();
    };
    // generating a failed image again costs an AI image: the head admin's and (outside portal-only web) the client's
    const view = renderDrawer(job, { dlg, title, sub, body, onRetry: (scope === 'partner' || !allowRetry) ? null : onRetry });
    if (isActive(job.status)) watch();
  }

  function renderDrawer(initial, { dlg, title, sub, body, onRetry }) {
    let job = initial;
    let progress = null;
    let sig = '';
    title.textContent = job.kind === 'design' ? truncate(job.message || 'Design', 90) : 'Recreate from image';
    const badge = h('span');
    const cost = h('span');
    const tokens = h('span');
    replace(sub,
      h('span', { class: 'badge badge-accent' }, KIND_LABEL[job.kind] || job.kind),
      badge,
      job.client_name && !forClient ? h('span', { class: 'badge', 'data-no-translate': '' }, job.client_name)
        : job.demo && !forClient ? h('span', { class: 'badge' }, 'Demo login') : null,
      h('span', null, fmtDateTime(job.created_at)),
      cost,
      tokens,
      h('span', { class: 'mono' }, job.id));

    const actions = h('div', { class: 'drawer-actions' });
    if (job.kind === 'design' && onContinue) {
      const continueBtn = h('button', { type: 'button', class: 'btn btn-primary' }, icon('chat'), 'Continue in chat');
      continueBtn.addEventListener('click', () => {
        closeDialog(dlg);
        onContinue(job);
      });
      actions.appendChild(continueBtn);
    }
    // deleting a job removes it for everyone, for good: the head admin's alone
    const deleteBtn = studio ? h('button', { type: 'button', class: 'btn btn-danger' }, icon('trash'), 'Delete') : null;
    if (deleteBtn) deleteBtn.addEventListener('click', async () => {
      const ok = await confirmDialog({
        title: 'Delete this job?',
        message: 'Its images and EPS/SVG/PDF files are removed from the server. This cannot be undone.',
        confirmLabel: 'Delete',
        danger: true,
      });
      if (!ok) return;
      setBusy(deleteBtn, true, 'Deleting…');
      try {
        await api.deleteJob(job.id);
      } catch (err) {
        setBusy(deleteBtn, false);
        toast(err.message, { kind: 'error' });
        return;
      }
      closeDialog(dlg);
      toast('Job deleted.', { kind: 'success' });
      state.items = state.items.filter((item) => item.id !== job.id);
      render();
      if (onDeleted) onDeleted(job.id);
    });
    if (deleteBtn) actions.appendChild(deleteBtn);

    const progressSlot = h('div');
    const textSlot = h('div', { class: 'result-stack' });
    const results = createResults(job, { compare: job.kind === 'recreate', vectorsOpen: false, onRetry, customer: forClient, noCost: !studio });
    const tokensSlot = h('div');
    const detailsSlot = h('div', { class: 'result-stack' });
    // every paid API call of the job: the head admin's alone (kept across re-renders, so it stays open while calls come in)
    const callLog = studio ? createCallLog(job) : null;
    replace(body, actions.childNodes.length ? actions : null, progressSlot, textSlot, section('Variants', results.el),
      tokensSlot, detailsSlot, callLog ? callLog.el : null);

    /** What the job cost its client in our tokens: each image that was charged, and the total. */
    function tokenParts() {
      if (typeof job.tokens !== 'number') return null; // no client login made it
      const items = Array.isArray(job.token_items) ? job.token_items : [];
      return section('Tokens used',
        items.length ? h('div', { class: 'cb-parts' }, items.map((e) => part(e.item, e.tokens, false)),
          h('span', { class: 'cb-part' }, h('span', null, 'In all'), ' ', h('strong', null, fmtInt(job.tokens))))
          : h('p', { class: 'hint' }, isActive(job.status) ? 'The tokens are taken when the job ends, for each image that comes out.'
            : 'No tokens were taken for this job.'));
    }

    function textParts() {
      const parts = [];
      // a client reads the plain words its page uses everywhere; the others the messages as they are
      if (job.status === 'failed' && job.error) parts.push(callout('error', forClient ? customerError(job.error) : job.error));
      for (const w of (forClient ? customerWarnings(job.warnings) : job.warnings || [])) parts.push(callout('warning', w));
      const o = job.options || {};
      const panelJob = job.kind === 'recreate' && o.mode === 'panels';
      // the first chosen panel (the server stores them in front, back, sleeve order); jobs before 2026-11-04 had
      // no choice: the front
      const first = (Array.isArray(o.panels) && o.panels[0]) || 'front';
      const PICTURE = { front: 'Front picture', back: 'Back picture', sleeve: 'Sleeve picture' };
      const inputs = (job.inputs || []).map((name, i) => {
        const src = fileUrl(job.id, name);
        // A recreate job has one reference picture. A panel job with more than one has the first chosen panel's
        // (input_1.png), maybe the back's own (input_2.png) and the sleeve's (input_3.png, since 2026-11-04), so
        // each is named by its file, not its place in the list.
        const own = { 'input_1.png': PICTURE[first], 'input_2.png': PICTURE.back, 'input_3.png': PICTURE.sleeve }[name];
        const recreateLabel = panelJob && job.inputs.length > 1 && own ? own : 'Reference image';
        const label = job.kind === 'recreate' ? recreateLabel : `Attached image ${i + 1}`;
        return h('button', {
          type: 'button', class: 'thumb', 'aria-label': `View ${label.toLowerCase()}`,
          onClick: () => openLightbox({ src, alt: label, caption: label, downloadUrl: fileUrl(job.id, name, true), downloadLabel: 'Download' }),
        }, h('img', { src, alt: '' }));
      });
      if (job.kind === 'design') {
        parts.push(section('Client message', h('p', { class: 'quote' }, job.message || '')));
        if (job.parent) parts.push(h('p', { class: 'hint' }, `Refinement of variant ${job.parent.variant} of job ${job.parent.job_id}.`));
        if (inputs.length) parts.push(section('Attached images', h('div', { class: 'thumbs' }, inputs)));
        if (job.reply) parts.push(section('Designer reply', h('p', null, job.reply)));
        if (job.changes && job.changes.length) parts.push(section('What changed', bulletList(job.changes)));
        if (job.suggestions && job.suggestions.length) parts.push(section('Suggestions', bulletList(job.suggestions)));
        if (job.brief) parts.push(renderBrief(job.brief, forClient ? null : job.brief_writer));
      } else if (inputs.length) {
        parts.push(section('Reference image', h('div', { class: 'thumbs' }, inputs)));
      }
      if (!forClient && job.reference_analysis && typeof job.reference_analysis === 'object') parts.push(referenceCheck(job.reference_analysis));
      return parts;
    }

    function detailParts() {
      const parts = [section('Settings', specList((forClient ? [] : [
        ['Model', modelLabel(job.provider, job.model)],
        ['Aspect ratio', job.aspect_ratio],
        ['Resolution', job.resolution],
        ['AI designer', job.brief_writer],
      ]).concat(optionRows(job.options, forClient))))];
      if (!studio) return parts; // the prompts sent to the AI: the head admin's alone
      if (job.prompt) {
        parts.push(h('details', { class: 'vector-export' },
          h('summary', null, icon('eye'), 'Image prompt sent', icon('chevron', 'chev')),
          h('div', { class: 'result-stack', style: { padding: '12px' } },
            promptBlock('System prompt', job.prompt.system), promptBlock('User prompt', job.prompt.user))));
      }
      if (job.brief_prompt) {
        parts.push(h('details', { class: 'vector-export' },
          h('summary', null, icon('layers'), 'AI designer prompt', icon('chevron', 'chev')),
          h('div', { class: 'result-stack', style: { padding: '12px' } },
            promptBlock('System prompt', job.brief_prompt.system), promptBlock('User prompt', job.brief_prompt.user))));
      }
      return parts;
    }

    let since = 0; // set when a failed image is generated again: its clock starts then
    function update(next, meta) {
      job = next;
      replace(badge, statusBadge(job.status));
      if (isActive(job.status)) {
        if (!progress) {
          progress = createProgress(since ? { since } : undefined);
          progressSlot.appendChild(progress.el);
        }
        progress.update(job, meta || {});
      } else if (progress) {
        progress.stop();
        progress.el.remove();
        progress = null;
      }
      cost.textContent = studio ? jobCostText(job) : '';
      tokens.textContent = tokensText(job.tokens);
      const nextSig = [job.status, job.error || '', (job.warnings || []).length, job.reply || '',
        job.brief ? 1 : 0, job.prompt ? 1 : 0, job.brief_prompt ? 1 : 0, job.reference_analysis ? 1 : 0,
        job.tokens, (job.token_items || []).length].join('|');
      if (nextSig !== sig) {
        sig = nextSig;
        replace(textSlot, textParts());
        replace(tokensSlot, tokenParts());
        replace(detailsSlot, detailParts());
      }
      results.update(job);
      if (callLog) callLog.update(job);
      if (deleteBtn) {
        deleteBtn.disabled = isActive(job.status);
        deleteBtn.title = deleteBtn.disabled ? 'A running job cannot be deleted.' : '';
      }
    }

    update(job, {});
    return {
      update,
      restartClock() {
        since = Date.now();
        if (progress) {
          progress.stop();
          progress.el.remove();
          progress = null;
        }
      },
    };
  }

  // Keep History synced when returning from Illustrator or when token balance changes on a client page.
  const autoRefresh = () => {
    if (!document.hidden && active && Date.now() - lastRefreshAt > 1000) refresh();
  };
  document.addEventListener('visibilitychange', autoRefresh);
  if (forClient && client) {
    onPurse((p) => {
      const key = p ? `${p.balance}:${p.available}` : null;
      if (lastPurseKey !== null && key !== lastPurseKey) autoRefresh();
      lastPurseKey = key;
    });
  }

  return {
    activate() {
      active = true;
      refresh();
    },
    deactivate() {
      active = false;
    },
    open: openJob, // the dashboard's "Details" button opens the same drawer
  };
}
