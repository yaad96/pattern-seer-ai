/**
 * A client page's "Customer dashboard" tab (/client_<name>, 2026-11-23; the owner's name for it): the client's own
 * purse of our tokens: what is left, what each of its jobs used (a failed panel is free) and what it paid and when
 * (GET /api/tokens/mine). In the client's language, Bangla, through i18n.js. Without API costs and without the
 * notes on top-ups. The head admin sees the same tab for the client whose page it is on.
 * "Buy tokens" (2026-11-24, app/payments.py; the owner: "lets do manual"): the client picks a package, sends the
 * money with bKash (Send Money, to the number the head admin set) and types the TrxID bKash gave. The payment then
 * waits, listed here, until the head admin or the partner has checked it: the tokens are added, or it is rejected
 * with a reason. While no number or package is set, the button only says buying is coming.
 */
import { api, getConfig, newRequestId } from './api.js';
import { h, icon, replace, fmtDateTime, fmtInt } from './dom.js';
import { jobsScrollBox, jobsTable, pricesParts } from './tokenviews.js';
import { onPurse, purse, refreshPurse } from './tokens.js';
import { callout, closeDialog, copyText, field, inputEl, loadingRow, modal, setBusy, toast } from './ui.js';

const MINUS = '−';
const taka = (n) => `৳${fmtInt(n || 0)}`;
const signed = (n) => (n < 0 ? `${MINUS}${fmtInt(-n)}` : `+${fmtInt(n)}`);
const plain = (n) => (n < 0 ? `${MINUS}${fmtInt(-n)}` : fmtInt(n));
const TRX_RE = /^[A-Za-z0-9]{8,16}$/;
const NUMBER_RE = /^(?:\+?88)?01[3-9]\d{8}$/;
// why a payment was rejected, as the client reads it (the dashboards have their own, shorter words)
const REASONS = {
  not_found: 'This TrxID was not found in bKash. Check the TrxID and send it again.',
  amount: 'The amount does not match the package. Please contact the head admin.',
  used: 'This TrxID was already used.',
};

export function initCustomerBoard(root, { client, onOpen = null }) {
  let data = null;
  let pluginInfo = null;
  let active = false;
  let seq = 0;
  const openChats = new Set(); // the Design chats opened, kept across reloads
  const refreshBtn = h('button', { type: 'button', class: 'btn btn-sm' }, icon('refresh'), 'Refresh');
  refreshBtn.addEventListener('click', () => load());
  const buyBtn = h('button', { type: 'button', class: 'btn btn-sm btn-primary' }, icon('plus'), 'Buy tokens');
  buyBtn.addEventListener('click', () => buy());
  const body = h('div', { class: 'dash-body' }, loadingRow('Loading…'));
  replace(root, h('div', { class: 'customerboard' },
    h('div', { class: 'history-toolbar' }, h('h2', null, 'Customer dashboard'), h('span', { class: 'spacer' }), refreshBtn, buyBtn),
    body));

  async function load() {
    const mine = ++seq;
    setBusy(refreshBtn, true, 'Loading…');
    try {
      const [next, latest] = await Promise.all([
        api.myTokens(client),
        api.pluginLatest().catch(() => null),
      ]);
      if (mine !== seq) return;
      data = next;
      pluginInfo = latest;
      render();
      // tokens were added (a payment verified) or used since the header's chip last looked: it follows at once,
      // not at its next half minute
      const held = purse();
      if (held && next.enabled && held.balance !== next.balance) refreshPurse();
    } catch (err) {
      if (mine === seq) replace(body, callout('error', err.message));
    } finally {
      if (mine === seq) setBusy(refreshBtn, false);
    }
  }

  /* ---------- Buy tokens: a bKash payment, checked by hand ---------- */
  function buy() {
    if (!data || !data.buy || !data.buy.enabled) {
      toast('Buying tokens here is coming soon. For now, please contact the head admin.', { kind: 'info' });
      return;
    }
    if (!data.charged) { // the head admin looking at a client's page
      toast('Only the client’s own login can send a payment. You can add tokens on the Partner dashboard.', { kind: 'info' });
      return;
    }
    const { packages, number } = data.buy;
    const full = data.prices
      ? (typeof data.prices.job_3_panels === 'number'
        ? data.prices.job_3_panels
        : (data.prices.front || 0) + (data.prices.back_picture || 0) + (data.prices.sleeve || 0))
      : 0;
    let chosen = packages[packages.length - 1]; // the largest first: the usual one
    const requestId = newRequestId(); // this dialog's payment: sent again after a lost answer, it is recorded once
    const amount = h('strong', null);
    const cards = h('div', { class: 'buy-packages', role: 'radiogroup', 'aria-label': 'Package' });
    const drawCards = () => {
      replace(cards, packages.map((p) => {
        const sets = full ? Math.floor(p.tokens / full) : 0;
        const input = h('input', { type: 'radio', name: 'buy-package', class: 'visually-hidden', checked: p === chosen });
        input.addEventListener('change', () => {
          chosen = p;
          drawCards();
        });
        return h('label', { class: ['buy-package', p === chosen && 'is-on'] }, input,
          h('span', { class: 'buy-package-main' }, h('span', null, `${fmtInt(p.tokens)} tokens`), ' · ', h('span', null, taka(p.taka))),
          sets ? h('span', { class: 'hint' }, `About ${fmtInt(sets)} full sets`) : null);
      }));
      replace(amount, taka(chosen.taka));
    };
    drawCards();
    const trxIn = inputEl({ maxlength: '20', autocapitalize: 'characters', spellcheck: 'false', class: 'input buy-trx' });
    const fromIn = inputEl({ inputmode: 'numeric', maxlength: '16', placeholder: '01XXXXXXXXX' });
    const copyBtn = h('button', { type: 'button', class: 'btn btn-sm' }, 'Copy the number');
    copyBtn.addEventListener('click', async () => {
      const ok = await copyText(number);
      toast(ok ? 'The number was copied.' : 'Copy failed. Select the text and press Ctrl+C.', { kind: ok ? 'success' : 'error', timeout: ok ? 2000 : undefined });
    });
    const sendBtn = h('button', { type: 'button', class: 'btn btn-primary' }, 'Send payment');
    const cancelBtn = h('button', { type: 'button', class: 'btn' }, 'Cancel');
    const dlg = modal({
      title: 'Buy tokens',
      className: 'buy-dialog',
      body: h('div', { class: 'buy-steps' },
        h('div', { class: 'field' }, h('span', { class: 'field-label' }, '1. Choose a package'), cards),
        h('div', { class: 'field' }, h('span', { class: 'field-label' }, '2. Send the money with bKash'),
          h('div', { class: 'buy-pay' },
            h('div', null,
              h('p', { class: 'hint' }, 'Use Send Money in the bKash app, to this number'),
              h('p', { class: 'buy-number', 'data-no-translate': '' }, number),
              h('p', null, h('span', null, 'Amount:'), ' ', amount)),
            copyBtn)),
        h('div', { class: 'field' }, h('span', { class: 'field-label' }, '3. Type the TrxID bKash gave you'),
          h('div', { class: 'field-grid' }, field('TrxID', trxIn), field('The bKash number you paid from', fromIn))),
        h('p', { class: 'buy-note' }, 'Your tokens are added as soon as your TrxID is verified. Verification can take up to 24 hours.')),
      footer: [cancelBtn, sendBtn],
    });
    cancelBtn.addEventListener('click', () => closeDialog(dlg));
    sendBtn.addEventListener('click', async () => {
      const trx = trxIn.value.replace(/\s/g, '');
      const from = fromIn.value.replace(/[\s\-()]/g, '');
      if (!TRX_RE.test(trx)) {
        toast('Enter the TrxID exactly as bKash shows it: 8 to 16 letters and digits.', { kind: 'warning' });
        trxIn.focus();
        return;
      }
      if (!NUMBER_RE.test(from)) {
        toast('Enter the bKash number you paid from as 11 digits, like 01XXXXXXXXX.', { kind: 'warning' });
        fromIn.focus();
        return;
      }
      setBusy(sendBtn, true, 'Sending…');
      try {
        await api.buyTokens(chosen.tokens, trx, from, requestId);
        closeDialog(dlg);
        toast('Payment sent. Your tokens are added as soon as your TrxID is verified.', { kind: 'success' });
        load();
      } catch (err) {
        toast(err.status === 0 ? 'Cannot reach the server. Check your internet and press Send payment again: it can’t be recorded twice.'
          : err.message, { kind: 'error' });
        if (sendBtn.isConnected) setBusy(sendBtn, false);
      }
    });
    trxIn.focus();
  }

  function tile(label, value, sub) {
    return h('div', { class: 'dash-tile' },
      h('div', { class: 'dash-tile-label' }, label),
      h('div', { class: 'dash-tile-value' }, value),
      sub ? h('div', { class: 'dash-tile-sub' }, sub) : null);
  }

  function startGuideCard() {
    const step = (n, title, detail) => h('li', { class: 'start-step' },
      h('span', { class: 'start-step-num', 'data-no-translate': '' }, n),
      h('div', { class: 'start-step-body' },
        h('strong', { class: 'start-step-title' }, title),
        h('span', { class: 'start-step-desc' }, detail)));

    const folderLabel = pluginInfo && pluginInfo.version
      ? `Downloads \u203a Design-Solutions-${pluginInfo.version}`
      : 'Downloads \u203a Design-Solutions';

    const winStage1 = h('div', { class: 'win-stage', 'data-no-translate': '', 'aria-hidden': 'true' },
      h('div', { class: 'win-bar' }, h('span', { class: 'win-crumb' }, folderLabel)),
      h('div', { class: 'win-file-row is-selected' },
        h('span', { class: 'win-file-ic is-bat' }, '>_'),
        h('span', null, 'Install on Windows'),
        h('span', { class: 'win-rclick-tag' }, 'Right-click')),
      h('div', { class: 'win-file-row' }, h('span', { class: 'win-file-ic is-txt' }, '\u2261'), 'Read me'),
      h('div', { class: 'win-file-row' }, h('span', { class: 'win-file-ic is-folder' }, '\u25a3'), 'PatternSeer'),
      h('div', { class: 'win-ctx-menu' },
        h('div', { class: 'win-ctx-icons' },
          h('span', null, '\u2702'), h('span', null, '\u29c9'), h('span', null, '\u270e'), h('span', null, '\u2715')),
        h('div', { class: 'win-ctx-item' }, 'Open'),
        h('div', { class: 'win-ctx-item' }, 'Run as administrator'),
        h('div', { class: 'win-ctx-item' }, 'Edit in Notepad'),
        h('div', { class: 'win-ctx-sep' }),
        h('div', { class: 'win-ctx-item is-hl' }, h('span', null, 'Properties'), h('span', null, 'Alt+Enter'))));

    const winStage2 = h('div', { class: 'win-stage', 'data-no-translate': '', 'aria-hidden': 'true' },
      h('div', { class: 'win-prop' },
        h('div', { class: 'win-prop-bar' }, h('span', null, 'Install on Windows Properties'), h('span', null, '\u2715')),
        h('div', { class: 'win-prop-tabs' },
          h('span', { class: 'win-prop-tab is-active' }, 'General'),
          h('span', { class: 'win-prop-tab' }, 'Security'),
          h('span', { class: 'win-prop-tab' }, 'Details')),
        h('div', { class: 'win-prop-body' },
          h('div', { class: 'win-prop-meta' },
            h('span', null, 'Type of file:'), h('b', null, 'Windows Batch File (.bat)'),
            h('span', null, 'Location:'), h('b', null, 'C:\\Users\\...\\Downloads'),
            h('span', null, 'Size:'), h('b', null, '1.92 KB')),
          h('div', { class: 'win-prop-sec' },
            h('div', { class: 'win-prop-sec-txt' },
              h('b', null, 'Security: '),
              'This file came from another computer and might be blocked to help protect this computer.'),
            h('span', { class: 'win-chk-unblock' }, h('span', { class: 'win-chk-box' }, '\u2713'), 'Unblock')),
          h('div', { class: 'win-prop-foot' },
            h('span', { class: 'win-btn is-hl' }, 'OK'),
            h('span', { class: 'win-btn' }, 'Cancel'),
            h('span', { class: 'win-btn is-hl' }, 'Apply')))));

    const winStage3 = h('div', { class: 'win-stage', 'data-no-translate': '', 'aria-hidden': 'true' },
      h('div', { class: 'win-bar' }, h('span', { class: 'win-crumb' }, folderLabel)),
      h('div', { class: 'win-file-row is-selected' },
        h('span', { class: 'win-file-ic is-bat' }, '>_'),
        h('span', null, 'Install on Windows'),
        h('span', { class: 'win-dbl-tag' }, '2\u00d7 Click')),
      h('div', { class: 'win-cmd' },
        h('div', { class: 'win-cmd-bar' }, h('span', null, 'C:\\Windows\\system32\\cmd.exe'), h('span', null, '\u2014 \u25a1 \u2715')),
        h('div', { class: 'win-cmd-body' },
          h('div', { class: 'win-cmd-ok' }, '\u2713 Design Solutions is installed.'),
          h('div', { class: 'win-cmd-line' }, 'Next: open Illustrator, then'),
          h('div', null, 'Window > Extensions > Design Solutions'),
          h('div', { class: 'win-cmd-dim' }, 'Press any key to continue . . .'))));

    const winStep = (n, heading, stage, caption) => h('div', { class: 'win-step' },
      h('div', { class: 'win-step-top' },
        h('span', { class: 'win-step-num', 'data-no-translate': '' }, n),
        h('div', { class: 'win-step-h' }, heading)),
      stage,
      h('p', { class: 'win-step-p' }, caption));

    const unblockGuide = h('details', { class: 'unblock-box' },
      h('summary', { class: 'unblock-head' },
        h('div', { class: 'unblock-head-left' },
          h('span', { class: 'unblock-dot', 'data-no-translate': '', 'aria-hidden': 'true' }, 'i'),
          h('div', { class: 'unblock-head-text' },
            h('span', { class: 'unblock-title' }, 'If Windows 11 shows “Smart App Control blocked a file”'),
            h('span', { class: 'unblock-sub' }, 'Fix it in 10 seconds with 3 steps'))),
        h('span', { class: 'unblock-pill unblock-pill-closed' }, 'Show visual guide'),
        h('span', { class: 'unblock-pill unblock-pill-open' }, 'Hide guide')),
      h('div', { class: 'win-grid' },
        winStep('১', 'Right-click the file \u2192 Properties', winStage1,
          'In the unzipped folder, right-click Install on Windows (.bat) and click Properties at the bottom.'),
        winStep('২', 'Tick Unblock \u2192 Apply \u2192 OK', winStage2,
          'At the bottom of the General tab, tick the Unblock box, then click Apply and OK.'),
        winStep('৩', 'Double-click again', winStage3,
          'Double-click Install on Windows again to finish installing with no block.')),
      h('p', { class: 'unblock-foot' },
        'Tip: If Windows 10 shows “Windows protected your PC”, click More info \u2192 Run anyway.'));

    return h('section', { class: 'card start-guide-card' },
      h('div', { class: 'card-header start-guide-head' },
        h('h3', { class: 'card-title' }, 'How to get started'),
        h('span', { class: 'badge badge-accent' }, '4 quick steps')),
      h('div', { class: 'card-body' },
        h('ol', { class: 'start-steps' },
          step('১', 'Download & unzip', 'Click “Download plug-in” below to download and unzip the ZIP file.'),
          step('২', 'Install the plug-in', 'Close Adobe Illustrator, then double-click Install on Windows.bat (Windows) or Install on Mac.command (Mac).'),
          step('৩', 'Sign in inside Illustrator', 'Reopen Adobe Illustrator, go to Window > Extensions > Design Solutions, sign in with your username & password, and confirm registering this computer the first time.'),
          step('৪', 'Language & auto-updates', 'Switch between English / Bangla at the top anytime. When a new version arrives, an update bar appears at the top.')),
        unblockGuide));
  }

  function pluginCard() {
    if (!pluginInfo || !pluginInfo.available) return null;
    const bytes = typeof pluginInfo.zip_bytes === 'number' && pluginInfo.zip_bytes > 0 ? pluginInfo.zip_bytes : 0;
    const size = bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : (bytes ? `${Math.max(1, Math.round(bytes / 1024))} KB` : '');
    const meta = [pluginInfo.version ? `v${pluginInfo.version}` : '', size].filter(Boolean).join(' · ');
    return h('section', { class: 'card' },
      h('div', { class: 'card-header' }, h('h3', { class: 'card-title' }, 'Design Solutions Illustrator plug-in')),
      h('div', { class: 'card-body' },
        h('div', { class: 'plugin-download-row' },
          h('div', { class: 'plugin-download-meta' },
            h('p', { class: 'hint' }, 'Work directly inside Adobe Illustrator (Windows & Mac).'),
            meta ? h('span', { class: 'plugin-download-ver', 'data-no-translate': '' }, meta) : null),
          h('a', { class: 'btn btn-primary', href: '/api/plugin/download', download: pluginInfo.zip_name || '' },
            icon('download'), 'Download plug-in'))));
  }

  function manualsCard() {
    const cfg = getConfig() || {};
    const fn = cfg.feature_names || {};
    const t1 = (typeof fn.tool1_bn === 'string' && fn.tool1_bn.trim()) || 'ছবি → HD প্যানেল';
    const t2 = (typeof fn.tool2_bn === 'string' && fn.tool2_bn.trim()) || 'প্যানেল → ফুল টিম প্রিন্ট';

    const tileCard = ({ key, cls, chipCls, ic, tag, title, desc, pdfName }) => h('div', { class: ['manual-tile', cls] },
      h('div', { class: 'manual-tile-head' },
        h('span', { class: 'manual-tile-icon', 'aria-hidden': 'true' }, icon(ic)),
        h('div', { class: 'manual-tile-heading' },
          h('span', { class: 'manual-tile-tag' }, tag),
          h('h4', { class: 'manual-tile-title', 'data-no-translate': '' },
            h('span', { class: ['tool-chip', chipCls] }, `“${title}” টুল`)))),
      h('p', { class: 'manual-tile-desc' }, desc),
      h('div', { class: 'manual-tile-actions' },
        h('a', {
          class: ['btn', 'btn-manual', 'btn-manual-open', cls],
          href: `/manuals/${key}`,
          target: '_blank',
          rel: 'noopener',
        }, icon('eye'), 'Read online'),
        h('a', {
          class: ['btn', 'btn-manual', 'btn-manual-pdf'],
          href: `/manuals/${key}.pdf?download=1`,
          download: pdfName,
        }, icon('download'), 'Download PDF')));

    return h('section', { class: 'card manuals-card' },
      h('div', { class: 'card-header manuals-card-head' },
        h('h3', { class: 'card-title' }, 'User manuals (Bangla)'),
        h('span', { class: 'badge badge-accent' }, 'Visual step-by-step guide')),
      h('div', { class: 'card-body' },
        h('div', { class: 'manuals-grid' },
          tileCard({
            key: 'tool1',
            cls: 'is-tool1',
            chipCls: 'is-t1',
            ic: 'sparkles',
            tag: 'Tool 1',
            title: t1,
            desc: 'From jersey photo to print-ready HD panels',
            pdfName: 'image_to_hd_panel_manual_bn.pdf',
          }),
          tileCard({
            key: 'tool2',
            cls: 'is-tool2',
            chipCls: 'is-t2',
            ic: 'jersey',
            tag: 'Tool 2',
            title: t2,
            desc: 'Auto name, number, and full team print layout in Illustrator',
            pdfName: 'panel_to_full_team_print_manual_bn.pdf',
          }))));
  }

  function render() {
    if (!data.enabled) {
      replace(body, startGuideCard(), pluginCard(), manualsCard(), callout('info', 'Tokens are not in use.'));
      return;
    }
    const jobsBox = (data.jobs || []).length ? jobsScrollBox(jobsTable(data.jobs, { openChats, onOpen }), { maxRows: 5 }) : null;
    replace(body,
      data.charged ? null : callout('info', 'Seen with the head admin login: these are this client’s tokens.'),
      h('div', { class: 'dash-tiles' },
        tile('Tokens left', fmtInt(Math.max(0, data.available)), h('span', null, 'For new jobs')),
        tile('Tokens used', fmtInt(data.used), h('span', null, 'In all')),
        tile('Tokens added', fmtInt(data.added), h('span', null, 'In all')),
        tile('Paid', taka(data.taka), h('span', null, 'In all'))),
      startGuideCard(),
      pluginCard(),
      manualsCard(),
      (data.bkash || []).length ? h('section', { class: 'card' },
        h('div', { class: 'card-header' }, h('h3', { class: 'card-title' }, 'bKash payments')),
        h('div', { class: 'card-body dash-scroll' }, bkash(data.bkash))) : null,
      h('section', { class: 'card' },
        h('div', { class: 'card-header' }, h('h3', { class: 'card-title' }, 'Token prices')),
        h('div', { class: 'card-body' }, pricesParts(data.prices),
          h('p', { class: 'hint' }, 'A panel that fails is free; making it again is charged only when it works.'))),
      h('section', { class: 'card' },
        h('div', { class: 'card-header' },
          h('h3', { class: 'card-title' }, 'Token use'),
          jobsBox ? h('span', { class: 'muted' }, `${fmtInt(jobsBox.rows)} ${jobsBox.rows === 1 ? 'job' : 'jobs'}`) : null,
          jobsBox && jobsBox.scrollable ? [h('span', { class: 'spacer' }), h('span', { class: 'dash-scroll-pill' }, 'Scroll \u2195')] : null),
        h('div', { class: 'card-body' }, jobsBox ? jobsBox.el : h('div', { class: 'empty' },
          h('p', { class: 'empty-title' }, 'No jobs yet'),
          h('p', { class: 'empty-text' }, 'Your jobs appear here with the tokens each one used.')))),
      h('section', { class: 'card' },
        h('div', { class: 'card-header' }, h('h3', { class: 'card-title' }, 'Payments and tokens added')),
        h('div', { class: 'card-body dash-scroll' }, payments(data.payments))));
  }

  /** The client's own bKash payments: waiting, verified (its tokens added) or rejected with the reason. */
  function bkash(list) {
    const status = (p) => {
      if (p.status === 'approved') return h('span', { class: 'badge badge-success' }, 'Verified · tokens added');
      if (p.status === 'rejected') {
        return [h('span', { class: 'badge badge-danger' }, 'Rejected'),
          h('div', { class: 'dash-sub' }, h('span', null, 'Reason:'), ' ',
            p.reason === 'other' ? h('span', { 'data-no-translate': '' }, p.reason_text || '') : h('span', null, REASONS[p.reason] || ''))];
      }
      return [h('span', { class: 'badge badge-warning' }, 'Waiting for verification'),
        h('div', { class: 'dash-sub' }, 'Your tokens are added as soon as it is verified.')];
    };
    return h('table', { class: 'dash-table' },
      h('thead', null, h('tr', null, ['Time', 'TrxID', 'Paid', 'Tokens', 'Status']
        .map((t, i) => h('th', { class: i === 2 || i === 3 ? 'num' : null }, t)))),
      h('tbody', null, list.map((p) => h('tr', null,
        h('td', { class: 'nowrap' }, fmtDateTime(p.at)),
        // with the number it was paid from (the client's own; nothing about phone numbers is hidden in the app)
        h('td', null, h('code', { class: 'pay-code' }, p.trx), p.sender ? h('div', { class: 'dash-sub', 'data-no-translate': '' }, p.sender) : null),
        h('td', { class: 'num' }, taka(p.taka)),
        h('td', { class: 'num' }, p.status === 'approved' ? h('strong', null, signed(p.tokens)) : fmtInt(p.tokens)),
        h('td', null, status(p))))));
  }

  function payments(list) {
    if (!list.length) return h('p', { class: 'hint' }, 'No tokens added yet.');
    return h('table', { class: 'dash-table' },
      h('thead', null, h('tr', null, ['Time', 'Tokens', 'Paid', 'Balance after']
        .map((t, i) => h('th', { class: i ? 'num' : null }, t)))),
      h('tbody', null, list.map((p) => h('tr', null,
        h('td', { class: 'nowrap' }, fmtDateTime(p.at),
          p.tokens < 0 ? h('div', { class: 'dash-sub' }, 'Correction') : p.trx ? h('div', { class: 'dash-sub', 'data-no-translate': '' }, `bKash ${p.trx}`) : null),
        h('td', { class: 'num' }, h('strong', null, signed(p.tokens))),
        h('td', { class: 'num' }, typeof p.taka === 'number' ? taka(p.taka) : '–'),
        h('td', { class: 'num' }, typeof p.balance === 'number' ? plain(p.balance) : '–')))));
  }

  // a job ended or tokens were added (the purse is read again): the open tab follows
  onPurse(() => {
    if (active) load();
  });

  return {
    activate() {
      active = true;
      load();
    },
    deactivate() {
      active = false;
    },
  };
}
