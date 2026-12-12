/**
 * Background-job polling (one shared poller per job id) plus the status badge and progress UI.
 */
import { api } from './api.js';
import { h, fmtClock } from './dom.js';

const POLL_MS = 1500;
const HIDDEN_POLL_MS = 5000;
const TERMINAL = ['succeeded', 'partial', 'failed'];

export const isTerminal = (status) => TERMINAL.includes(status);
export const isActive = (status) => status === 'queued' || status === 'running';

const watchers = new Map();

/**
 * Poll GET /api/jobs/{id} while the job is queued/running.
 * listener(job, meta): meta.done on the terminal update, meta.offline while the server is
 * unreachable (job = last known state, may be null), meta.gone with job = null after a 404.
 * Returns an unsubscribe function.
 */
export function watchJob(jobId, listener) {
  let w = watchers.get(jobId);
  if (!w) {
    w = { listeners: new Set(), job: null, timer: 0, failures: 0, stopped: false };
    watchers.set(jobId, w);
    w.timer = setTimeout(() => tick(jobId, w), 0);
  } else if (w.job) {
    const snapshot = w.job;
    setTimeout(() => { if (w.listeners.has(listener)) listener(snapshot, {}); }, 0);
  }
  w.listeners.add(listener);
  return () => {
    w.listeners.delete(listener);
    if (!w.listeners.size) stop(jobId, w);
  };
}

function stop(jobId, w) {
  w.stopped = true;
  clearTimeout(w.timer);
  if (watchers.get(jobId) === w) watchers.delete(jobId);
}

function emit(w, job, meta) {
  for (const fn of Array.from(w.listeners)) fn(job, meta);
}

async function tick(jobId, w) {
  if (w.stopped) return;
  let job;
  try {
    job = await api.job(jobId);
  } catch (err) {
    if (w.stopped) return;
    if (err.status === 404) {
      stop(jobId, w);
      emit(w, null, { gone: true });
      return;
    }
    w.failures += 1;
    emit(w, w.job, { offline: true, message: err.message });
    w.timer = setTimeout(() => tick(jobId, w), Math.min(15000, POLL_MS * 2 ** Math.min(w.failures, 4)));
    return;
  }
  if (w.stopped) return;
  w.failures = 0;
  w.job = job;
  const done = isTerminal(job.status);
  if (done) stop(jobId, w);
  emit(w, job, { done });
  if (!done) w.timer = setTimeout(() => tick(jobId, w), document.hidden ? HIDDEN_POLL_MS : POLL_MS);
}

const STATUS = {
  queued: ['Queued', 'badge'],
  running: ['Working', 'badge-info'],
  succeeded: ['Done', 'badge-success'],
  partial: ['Partly done', 'badge-warning'],
  failed: ['Failed', 'badge-danger'],
};

export function statusBadge(status) {
  const [label, tone] = STATUS[status] || [String(status || 'Unknown'), 'badge'];
  return h('span', { class: ['badge', 'badge-dot', tone] }, label);
}

const PANEL_NAMES = { front: 'Front', back: 'Back', sleeve: 'Sleeve' };
const PILL_TEXT = { wait: 'Waiting', busy: 'Making', done: 'Ready', failed: 'Failed' };

function panelState(panel, variants, stage) {
  const v = variants.find((item) => item.panel === panel);
  if (v && v.status === 'succeeded') return 'done';
  if (v && v.status === 'failed') return 'failed';
  const s = String(stage || '');
  if (panel === 'front' && /front panel|front and back/i.test(s)) return 'busy';
  if (panel === 'back' && /front and back|back panel|back and sleeve|Making the back from the front/i.test(s)) return 'busy';
  if (panel === 'sleeve' && /sleeve panel|back and sleeve/i.test(s)) return 'busy';
  return 'wait';
}

/** Progress panel: spinner, server stage (aria-live), elapsed time and progress bar (milestone-anchored % for panels).
 * stageText(stage) may reword the server's stage (the customer page leaves out the model's name). */
export function createProgress({ since, stageText } = {}) {
  const stage = h('span', { class: 'job-progress-stage', 'aria-live': 'polite' }, 'Starting…');
  const pctEl = h('span', { class: 'job-progress-pct', hidden: true, 'data-no-translate': '' });
  const time = h('span', { class: 'job-progress-time', 'aria-hidden': 'true' }, '0:00');
  const fill = h('div', { class: 'progress-fill' });
  const bar = h('div', { class: 'progress-bar', 'aria-hidden': 'true' }, fill);
  const pills = h('div', { class: 'job-progress-panels', hidden: true });
  const note = h('p', { class: 'job-progress-note' }, 'Image models usually take 20–90 seconds per image.');
  const el = h('div', { class: 'job-progress' },
    h('div', { class: 'job-progress-row' }, h('span', { class: 'spinner', 'aria-hidden': 'true' }), stage, pctEl, time),
    bar,
    pills,
    note);
  let start = since || Date.now();
  let wave = 1;
  let waveAt = start;
  let prevPct = 6;
  let lastJob = null;
  let pillNodes = null;
  let timer = 0;
  let attached = false;

  const paintPanel = (job) => {
    const variants = (job && job.variants) || [];
    const panelList = variants.map((v) => v.panel).filter(Boolean);
    if (!panelList.length) {
      bar.classList.remove('is-det');
      pctEl.hidden = true;
      pills.hidden = true;
      return;
    }
    bar.classList.add('is-det');
    pctEl.hidden = false;
    pills.hidden = false;
    const s = String((job && job.stage) || '');
    const twoWave = panelList.includes('sleeve') && panelList.length > 1;
    let pct;
    if (!isActive(job.status)) {
      pct = 100;
    } else {
      if (twoWave && wave === 1 && /sleeve panel|back and sleeve|Making the back from the front/i.test(s)) {
        wave = 2;
        waveAt = Date.now();
      }
      const wSec = Math.max(0, (Date.now() - waveAt) / 1000);
      let raw;
      if (twoWave && wave === 1) raw = 6 + 42 * (1 - Math.exp(-wSec / 24));
      else if (twoWave) raw = 52 + 43 * (1 - Math.exp(-wSec / 26));
      else if (/Making the back from the front/i.test(s)) raw = 88 + 7 * (1 - Math.exp(-wSec / 4));
      else raw = 6 + 89 * (1 - Math.exp(-wSec / 28));
      pct = Math.max(prevPct, Math.min(95, Math.round(raw)));
    }
    prevPct = pct;
    pctEl.textContent = `${pct}%`;
    fill.style.width = `${pct}%`;
    fill.classList.toggle('is-done', pct >= 100);
    if (!pillNodes || pillNodes.length !== panelList.length) {
      pillNodes = panelList.map((p) => {
        const stEl = h('span');
        return { p, node: h('span', { class: 'job-panel-pill is-wait' }, h('span', null, PANEL_NAMES[p] || p), stEl), stEl, shown: '' };
      });
      pills.replaceChildren(...pillNodes.map((item) => item.node));
    }
    for (const item of pillNodes) {
      const ps = panelState(item.p, variants, job.stage);
      if (item.shown !== ps) {
        item.shown = ps;
        item.node.className = `job-panel-pill is-${ps}`;
        item.stEl.textContent = PILL_TEXT[ps] || ps;
      }
    }
  };

  const tickClock = () => {
    if (el.isConnected) attached = true;
    else if (attached) {
      clearInterval(timer);
      timer = 0;
      return;
    }
    time.textContent = fmtClock(Date.now() - start);
    if (lastJob) paintPanel(lastJob);
  };
  return {
    el,
    update(job, meta) {
      if (job && !since) {
        const created = Date.parse(job.created_at);
        const age = Date.now() - created;
        if (!Number.isNaN(created) && age >= 0 && age < 6 * 3600 * 1000) {
          if (start !== created) {
            start = created;
            if (wave === 1) waveAt = created;
          }
        }
      }
      lastJob = job || lastJob;
      let text = job && job.stage ? job.stage : 'Queued';
      if (stageText) text = stageText(text);
      if (meta && meta.offline) text = 'Connection lost. Retrying…';
      if (stage.textContent !== text) stage.textContent = text;
      if (job && job.variants && job.variants.length > 1) {
        const done = job.variants.filter((v) => v.status !== 'pending').length;
        note.textContent = `${done} of ${job.variants.length} variants finished. Image models usually take 20–90 seconds per image.`;
      }
      tickClock();
      if (!timer) timer = setInterval(tickClock, 1000);
    },
    stop() {
      clearInterval(timer);
      timer = 0;
    },
  };
}
