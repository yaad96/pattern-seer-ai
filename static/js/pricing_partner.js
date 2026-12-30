/* Interactive real-time Partner Pricing & Profit Simulator (/pricing-partner).
   Every edit updates KPIs, P&L tables, break-even, partner split, and broadcasts
   live to /pricing-customer while auto-saving to /api/admin/pricing-model. */

import {
  computeMetrics,
  createFeatureNamesSync,
  createSyncBus,
  DEFAULT_FEATURE_NAMES,
  fetchFeatureNames,
  fetchPricingModel,
  fmtInt,
  fmtPct,
  fmtTaka,
  fmtUsd,
  h,
  replace,
  resetPricingModel,
  savePricingModel,
} from './pricing_model.js';

const appEl = document.getElementById('app');
const syncStatusEl = document.getElementById('syncStatus');
const resetBtn = document.getElementById('resetBtn');

let model = null;
let fn = { ...DEFAULT_FEATURE_NAMES };
let viewMode = 'both'; // 'real' | 'stress' | 'both'
let saveTimer = 0;
let saveSeq = 0;

// Dynamic output containers (re-rendered on every input without touching focused inputs!)
const kpiRow = h('section', { class: 'p-kpis' });
const bundleNoteEl = h('div', { class: 'p-note-bar' });
const seatNoteEl = h('div', { class: 'p-note-bar' });
const trialNoteEl = h('div', { class: 'p-note-bar' });
const jobNoteEl = h('div', { class: 'p-note-bar' });
const paygNoteEl = h('div', { class: 'p-note-bar' });
const mixNoteEl = h('div', { class: 'p-note-bar' });
const expenseRowsBox = h('div', { class: 'p-expense-list' });
let expenseRowEls = [];
const expenseTotalUsdEl = h('div', { class: 'p-num' });
const expenseTotalRealEl = h('div', { class: 'p-num' });
const expenseTotalStressEl = h('div', { class: 'p-num' });
const pnlSection = h('section', { class: 'p-stack' });

const inputRefs = new Map();

function setStatus(text, kind = '') {
  syncStatusEl.textContent = text;
  syncStatusEl.className = `p-pill${kind ? ` is-${kind}` : ''}`;
}

const bus = createSyncBus((incoming) => {
  // If another tab modified the model, pull values smoothly
  if (!model || !incoming) return;
  Object.keys(model).forEach((k) => {
    if (k in incoming && k !== 'updated_at') {
      model[k] = k === 'fixed_expenses' && Array.isArray(incoming[k])
        ? incoming[k].map((r) => ({ ...r }))
        : incoming[k];
    }
  });
  syncInputsFromModel();
  renderExpenseRows();
  renderCalculations();
});

function scheduleSave() {
  setStatus('Syncing…', 'warn');
  bus.publish(model);
  window.clearTimeout(saveTimer);
  const seq = ++saveSeq;
  saveTimer = window.setTimeout(async () => {
    try {
      const payload = { ...model };
      delete payload.updated_at;
      const saved = await savePricingModel(payload);
      if (seq === saveSeq) {
        model.updated_at = saved.updated_at;
        setStatus('Saved & synced live', 'good');
      }
    } catch (err) {
      if (seq === saveSeq) setStatus(`Save error: ${err.message}`, 'bad');
    }
  }, 350);
}

function onFieldChange(key, value) {
  model[key] = value;
  renderCalculations();
  scheduleSave();
}

function numField(key, label, { prefix = '', suffix = '', step = '1', min = '0', max = '' } = {}) {
  const inp = h('input', {
    class: 'p-input',
    type: 'number',
    step,
    min,
    max: max || null,
    value: model[key],
  });
  inp.addEventListener('input', () => {
    const raw = inp.value.trim();
    const num = raw === '' ? 0 : Number(raw);
    if (Number.isFinite(num) && num >= 0) {
      onFieldChange(key, num);
    }
  });
  inputRefs.set(key, { el: inp, kind: 'number' });
  return h('div', { class: 'p-field' },
    h('label', null, label),
    h('div', { class: 'p-input-wrap' },
      prefix ? h('span', { class: 'p-prefix' }, prefix) : null,
      inp,
      suffix ? h('span', { class: 'p-suffix' }, suffix) : null));
}

function textField(key, label, placeholder = '') {
  const inp = h('input', {
    class: 'p-input',
    type: 'text',
    maxlength: '80',
    placeholder,
    value: model[key] || '',
  });
  inp.addEventListener('input', () => onFieldChange(key, inp.value));
  inputRefs.set(key, { el: inp, kind: 'text' });
  return h('div', { class: 'p-field' },
    h('label', null, label),
    h('div', { class: 'p-input-wrap' }, inp));
}

function checkField(key, label) {
  const inp = h('input', { type: 'checkbox', checked: Boolean(model[key]) });
  inp.addEventListener('change', () => onFieldChange(key, inp.checked));
  inputRefs.set(key, { el: inp, kind: 'bool' });
  return h('label', { class: 'p-check' }, inp, label);
}

function syncInputsFromModel() {
  for (const [key, ref] of inputRefs.entries()) {
    if (document.activeElement === ref.el) continue;
    if (ref.kind === 'bool') ref.el.checked = Boolean(model[key]);
    else ref.el.value = model[key] ?? '';
  }
}

const LEGACY_EXPENSES = [
  ['fixed_prod_server_usd', 'prod_server', 'Production Server', 'OVHcloud VPS-2 SG/Mumbai (8 GB RAM, free daily backups)'],
  ['fixed_domain_usd', 'domain', 'Domain & SSL/R2', '.com domain + free Cloudflare SSL & R2 backup'],
  ['fixed_rd_usd', 'rd', 'R&D Cost', 'Monthly research, testing & AI dev budget'],
  ['fixed_reservoir_usd', 'reservoir', 'Reservoir Server Cost', 'Reserve / staging / scale-up server allocation'],
  ['fixed_illustrator_usd', 'illustrator', 'Illustrator Monthly', 'Adobe Illustrator subscription'],
  ['fixed_other_usd', 'other', 'Other Fixed Cost', 'Optional misc monthly overhead'],
];

function ensureExpenses() {
  if (!Array.isArray(model.fixed_expenses)) {
    model.fixed_expenses = LEGACY_EXPENSES.map(([key, id, name, hint]) => ({
      id,
      name,
      hint,
      usd: Number(model[key]) || 0,
    }));
  }
  return model.fixed_expenses;
}

function addExpenseRow() {
  const list = ensureExpenses();
  if (list.length >= 50) return;
  const id = `exp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  list.push({ id, name: '', hint: '', usd: 0 });
  renderExpenseRows(list.length - 1);
  renderCalculations();
  scheduleSave();
}

function renderExpenseRows(focusIndex = -1) {
  const list = ensureExpenses();
  expenseRowEls = [];
  if (list.length === 0) {
    replace(expenseRowsBox, h('div', { class: 'p-expense-empty' }, 'No fixed expenses listed — total $0.00/mo. Click "+ Add expense" below to add one.'));
    return;
  }
  const nodes = list.map((row, idx) => {
    const nameIn = h('input', {
      class: 'p-expense-title-in',
      type: 'text',
      maxlength: '80',
      placeholder: 'Expense name (e.g. Marketing, Staff)',
      value: row.name || '',
    });
    nameIn.addEventListener('input', () => {
      row.name = nameIn.value;
      scheduleSave();
    });

    const hintIn = h('input', {
      class: 'p-expense-hint-in',
      type: 'text',
      maxlength: '140',
      placeholder: 'Note (optional)',
      value: row.hint || '',
    });
    hintIn.addEventListener('input', () => {
      row.hint = hintIn.value;
      scheduleSave();
    });

    const usdIn = h('input', {
      class: 'p-input',
      type: 'number',
      step: '0.5',
      min: '0',
      value: row.usd ?? 0,
    });
    usdIn.addEventListener('input', () => {
      const num = usdIn.value.trim() === '' ? 0 : Number(usdIn.value);
      if (Number.isFinite(num) && num >= 0) {
        row.usd = num;
        renderCalculations();
        scheduleSave();
      }
    });

    const realEl = h('div', { class: 'p-num' });
    const stressEl = h('div', { class: 'p-num is-muted' });
    expenseRowEls.push({ row, realEl, stressEl });

    const delBtn = h('button', {
      type: 'button',
      class: 'p-del-btn',
      title: `Delete ${row.name || 'expense'}`,
      'aria-label': `Delete ${row.name || 'expense'}`,
      onClick: () => {
        const cur = ensureExpenses();
        const at = cur.indexOf(row);
        if (at >= 0) cur.splice(at, 1);
        renderExpenseRows();
        renderCalculations();
        scheduleSave();
      },
    }, '×');

    if (idx === focusIndex) {
      window.requestAnimationFrame(() => nameIn.focus());
    }

    return h('div', { class: 'p-expense-row' },
      h('div', { class: 'p-expense-name' }, nameIn, hintIn),
      h('div', { class: 'p-input-wrap' }, h('span', { class: 'p-prefix' }, '$'), usdIn, h('span', { class: 'p-suffix' }, '/mo')),
      realEl,
      stressEl,
      delBtn);
  });
  replace(expenseRowsBox, ...nodes);
}

const tool1En = () => h('span', { class: 'tool-chip is-t1 is-sm' }, `“${fn.tool1_en}” Tool`);
const tool2En = () => h('span', { class: 'tool-chip is-t2 is-sm' }, `“${fn.tool2_en}” Tool`);

function buildLayout() {
  inputRefs.clear();
  const customerCard = h('div', { class: 'p-card' },
    h('div', { class: 'p-card-head' },
      h('h2', { class: 'p-card-title' }, '1. Customer-Facing Prices (Live-Synced to Bangla Page)'),
      h('span', { class: 'p-card-sub' }, 'All edits reflect immediately on /pricing-customer')),

    h('div', { class: 'p-section-label' }, 'Monthly Plans (2 Tiers · Policy 2 Machine-Locked)'),
    h('div', { class: 'p-fields cols-3' },
      numField('nnt_price', ['Tier 1: ', tool2En(), ' Only'], { prefix: '৳', step: '100' }),
      numField('combo_price', 'Tier 2: Full Studio Combo (Both)', { prefix: '৳', step: '100' }),
      numField('base_devices', 'Included Locked PCs', { suffix: 'PCs', step: '1', min: '1', max: '20' })),
    h('div', { class: 'p-fields cols-4', style: 'margin-top:10px' },
      numField('combo_tokens', 'Combo Tokens/mo', { step: '100' }),
      numField('combo_rollover', 'Rollover Cap', { step: '50' }),
      numField('combo_extra_per_100', 'Combo Extra/100', { prefix: '৳', step: '5' }),
      numField('nnt_fair_reads', [tool2En(), ' AI List Reads/mo'], { step: '50' })),
    bundleNoteEl,

    h('div', { class: 'p-section-label' }, 'Extra Locked-Computer Seats (Policy 2 Add-on)'),
    h('div', { class: 'p-fields cols-4' },
      numField('extra_device_price', '+1 Extra PC / mo', { prefix: '৳', step: '100' }),
      numField('extra_device_pack_qty', 'Factory Pack Qty', { prefix: '+', suffix: 'PCs', step: '1', min: '1', max: '20' }),
      numField('extra_device_pack_price', 'Factory Pack Price', { prefix: '৳', step: '100' }),
      numField('free_device_swap_months', 'Free PC Swap Every', { suffix: 'mo', step: '1', min: '1', max: '24' })),
    seatNoteEl,

    h('div', { class: 'p-section-label' }, 'New Customer Starter Trial (One-Time)'),
    h('div', { class: 'p-fields cols-4' },
      numField('trial_price', 'Trial Price', { prefix: '৳', step: '50' }),
      numField('trial_tokens', 'Trial Tokens', { step: '50' }),
      numField('trial_days', ['Trial ', tool2En(), ' Days'], { suffix: 'days', min: '1' }),
      numField('trial_devices', 'Trial Locked PCs', { suffix: 'PC', min: '1', max: '10' })),
    checkField('trial_upgrade_credit', 'Upgrade hook: credit full trial price toward Month 1 if they upgrade to either monthly plan within trial days'),
    trialNoteEl,

    h('div', { class: 'p-section-label' }, 'Per-Job Multi-Panel Discount (', tool1En(), ' Tokens)'),
    h('div', { class: 'p-fields cols-3' },
      numField('job_1_panel', '1 AI Panel', { suffix: 'tk', step: '5' }),
      numField('job_2_panels', '2 AI Panels', { suffix: 'tk', step: '5' }),
      numField('job_3_panels', '3 AI Panels (Full Set)', { suffix: 'tk', step: '5' })),
    jobNoteEl,

    h('div', { class: 'p-section-label' }, 'Extra Token Top-Up Packs (Never Expire)'),
    h('div', { class: 'p-fields cols-3' },
      numField('payg_starter_tokens', 'Starter Tokens', { step: '50' }),
      numField('payg_growth_tokens', 'Growth Tokens', { step: '50' }),
      numField('payg_factory_tokens', 'Factory Tokens', { step: '100' })),
    h('div', { class: 'p-fields cols-3', style: 'margin-top:8px' },
      numField('payg_starter_price', 'Starter Price', { prefix: '৳', step: '10' }),
      numField('payg_growth_price', 'Growth Price', { prefix: '৳', step: '50' }),
      numField('payg_factory_price', 'Factory Price', { prefix: '৳', step: '50' })),
    paygNoteEl,

    h('div', { class: 'p-section-label' }, 'Customer Page Contact CTA (Optional)'),
    textField('contact_phone', 'WhatsApp / Phone shown on bottom of Bangla pricing page', 'e.g. 017XX-XXXXXX (WhatsApp)'),
  );

  const fixedCard = h('div', { class: 'p-card' },
    h('div', { class: 'p-card-head' },
      h('div', null,
        h('h2', { class: 'p-card-title' }, '2. Monthly Fixed Expenses (Internal — Editable Live)'),
        h('div', { class: 'p-card-sub' }, 'Edit names/amounts, delete any row, or add new expenses · USD/mo → Real ৳ & Stress ৳')),
      h('button', { type: 'button', class: 'p-btn p-btn-primary', onClick: addExpenseRow }, '+ Add expense')),
    h('div', { class: 'p-expense-list' },
      h('div', { class: 'p-expense-row', style: 'border-bottom:1px solid var(--p-border);padding-bottom:8px;font-size:11.5px;color:var(--p-muted);text-transform:uppercase;font-weight:700' },
        h('div', null, 'Expense Item'),
        h('div', null, 'Monthly USD'),
        h('div', { class: 'p-num is-muted' }, 'Real ৳'),
        h('div', { class: 'p-num is-muted' }, 'Stress ৳'),
        h('div', null, '')),
      expenseRowsBox,
      h('div', { class: 'p-expense-row is-total' },
        h('div', null, 'Total Monthly Fixed Cost'),
        expenseTotalUsdEl,
        expenseTotalRealEl,
        expenseTotalStressEl,
        h('div', null, ''))),
    h('div', { class: 'p-expense-foot' },
      h('button', { type: 'button', class: 'p-btn', onClick: addExpenseRow }, '+ Add new expense row')));

  const assumptionsCard = h('div', { class: 'p-card' },
    h('div', { class: 'p-card-head' },
      h('h2', { class: 'p-card-title' }, '3. Cost & Mix Assumptions (Internal)'),
      h('span', { class: 'p-card-sub' }, 'Real Today vs Worst-Case Stress Test')),
    h('div', { class: 'p-fields cols-3' },
      numField('panels_per_cust', 'Panels / Cust / Mo', { step: '10', min: '1' }),
      numField('custom_customers', 'Custom Cust Count', { step: '1', min: '1' }),
      numField('partner_split_pct', 'Partner Profit Split', { suffix: '%', step: '5', max: '100' })),
    h('div', { class: 'p-section-label' }, 'Exchange Rate & Variable AI / Payment Costs'),
    h('div', { class: 'p-fields' },
      numField('fx_real', 'FX Rate — Real Today', { prefix: '৳', suffix: '/$', step: '1', min: '1' }),
      numField('fx_stress', 'FX Rate — Stress Test', { prefix: '৳', suffix: '/$', step: '1', min: '1' }),
      numField('ai_cost_panel_real', 'OpenAI / Panel — Real', { prefix: '$', step: '0.005' }),
      numField('ai_cost_panel_stress', 'OpenAI / Panel — Stress', { prefix: '$', step: '0.005' }),
      numField('nnt_cost_real_bdt', [tool2En(), ' AI Cost / Cust — Real'], { prefix: '৳', step: '5' }),
      numField('nnt_cost_stress_bdt', [tool2En(), ' AI Cost / Cust — Stress'], { prefix: '৳', step: '5' }),
      numField('fee_pct_real', 'Payment Fee — Real', { suffix: '%', step: '0.1', max: '50' }),
      numField('fee_pct_stress', 'Payment Fee — Stress', { suffix: '%', step: '0.05', max: '50' })),
    h('div', { class: 'p-section-label' }, 'Blended 2-Tier Mix & Extra Seat Attach (%)'),
    h('div', { class: 'p-fields cols-3' },
      numField('mix_combo_pct', 'Full Combo (Both)', { suffix: '%', step: '5', max: '100' }),
      numField('mix_nnt_pct', [tool2En(), ' Only'], { suffix: '%', step: '5', max: '100' }),
      numField('extra_seat_attach_pct', 'Extra PC Attach', { suffix: '%', step: '5', max: '200' })),
    mixNoteEl);

  replace(appEl,
    kpiRow,
    h('div', { class: 'p-grid-2' },
      customerCard,
      h('div', { class: 'p-stack' }, fixedCard, assumptionsCard)),
    pnlSection);
}

function profitCell(amount, margin) {
  const cls = amount < 0 ? 'p-num is-bad' : 'p-num is-good';
  return h('td', { class: cls }, `${fmtTaka(amount)} (${fmtPct(margin)})`);
}

function renderPnlTable(title, subtitle, rows, showSplitNote = false) {
  const headCells = [h('th', null, 'Scenario'), h('th', null, 'Panels/mo'), h('th', null, 'Revenue')];
  if (viewMode === 'real' || viewMode === 'both') {
    headCells.push(
      h('th', null, 'Var Cost (Real)'),
      h('th', null, 'Fixed (Real)'),
      h('th', null, 'Net Profit (Real)'),
      h('th', null, `Partner (${model.partner_split_pct}%)`),
    );
  }
  if (viewMode === 'stress' || viewMode === 'both') {
    headCells.push(
      h('th', null, 'Var Cost (Stress)'),
      h('th', null, 'Fixed (Stress)'),
      h('th', null, 'Net Profit (Stress)'),
      h('th', null, `Partner Stress (${model.partner_split_pct}%)`),
    );
  }
  const bodyRows = rows.map(({ label, data, highlight }) => {
    const cells = [
      h('td', null, h('strong', null, label), showSplitNote && data.splitLabel ? h('span', { class: 'p-expense-hint' }, data.splitLabel) : null),
      h('td', { class: 'p-num is-muted' }, fmtInt(data.panels)),
      h('td', { class: 'p-num' }, fmtTaka(data.rev)),
    ];
    if (viewMode === 'real' || viewMode === 'both') {
      cells.push(
        h('td', { class: 'p-num is-muted' }, fmtTaka(data.varReal)),
        h('td', { class: 'p-num is-muted' }, fmtTaka(data.fixedReal)),
        profitCell(data.profitReal, data.marginReal),
        h('td', { class: data.partnerReal < 0 ? 'p-num is-bad' : 'p-num' }, fmtTaka(data.partnerReal)),
      );
    }
    if (viewMode === 'stress' || viewMode === 'both') {
      cells.push(
        h('td', { class: 'p-num is-muted' }, fmtTaka(data.varStress)),
        h('td', { class: 'p-num is-muted' }, fmtTaka(data.fixedStress)),
        profitCell(data.profitStress, data.marginStress),
        h('td', { class: data.partnerStress < 0 ? 'p-num is-bad' : 'p-num' }, fmtTaka(data.partnerStress)),
      );
    }
    return h('tr', { class: highlight ? 'is-highlight' : null }, ...cells);
  });

  return h('div', { class: 'p-card' },
    h('div', { class: 'p-card-head' },
      h('div', null, h('h2', { class: 'p-card-title' }, title), h('div', { class: 'p-card-sub' }, subtitle)),
      modeTabs()),
    h('div', { class: 'p-table-wrap' },
      h('table', { class: 'p-table' },
        h('thead', null, h('tr', null, ...headCells)),
        h('tbody', null, ...bodyRows))));
}

function modeTabs() {
  const opts = [
    ['both', 'Side-by-Side'],
    ['real', `Real Today (৳${model.fx_real}/$)`],
    ['stress', `Stress Test (৳${model.fx_stress}/$)`],
  ];
  return h('div', { class: 'p-mode-tabs' }, ...opts.map(([id, label]) => h('button', {
    type: 'button',
    class: `p-mode-tab${viewMode === id ? ' is-active' : ''}`,
    onClick: () => {
      viewMode = id;
      renderCalculations();
    },
  }, label)));
}

function fmtBe(n) {
  return Number.isFinite(n) ? `${n.toFixed(1)} cust` : 'Never';
}

function renderCalculations() {
  const x = computeMetrics(model);
  const customN = Math.max(1, Math.round(Number(model.custom_customers) || 20));
  const counts = [5, 10, 15];
  if (!counts.includes(customN)) counts.push(customN);

  const b10 = x.blendedPnl(10);
  const b15 = x.blendedPnl(15);

  // 1. KPI strip
  replace(kpiRow,
    h('div', { class: 'p-kpi' },
      h('div', { class: 'p-kpi-label' }, 'Total Monthly Fixed Cost'),
      h('div', { class: 'p-kpi-value' }, fmtUsd(x.fixedUsd)),
      h('div', { class: 'p-kpi-note' }, `Real: ${fmtTaka(x.fixedReal)}/mo · Stress: ${fmtTaka(x.fixedStress)}/mo`)),
    h('div', { class: 'p-kpi' },
      h('div', { class: 'p-kpi-label' }, 'Break-Even (Blended Mix)'),
      h('div', { class: `p-kpi-value${x.blendedUnit.breakEvenReal <= 5 ? ' is-good' : ''}` }, fmtBe(x.blendedUnit.breakEvenReal)),
      h('div', { class: 'p-kpi-note' }, `Stress: ${fmtBe(x.blendedUnit.breakEvenStress)} · Combo-only: ${fmtBe(x.combo.breakEvenReal)}`)),
    h('div', { class: 'p-kpi' },
      h('div', { class: 'p-kpi-label' }, '10 Customers (Blended) · Net Profit'),
      h('div', { class: `p-kpi-value ${b10.profitReal < 0 ? 'is-bad' : 'is-good'}` }, fmtTaka(b10.profitReal)),
      h('div', { class: 'p-kpi-note' }, `${fmtPct(b10.marginReal)} margin · Stress: ${fmtTaka(b10.profitStress)} (${fmtPct(b10.marginStress)})`)),
    h('div', { class: 'p-kpi' },
      h('div', { class: 'p-kpi-label' }, '15 Customers (Blended) · Net Profit'),
      h('div', { class: `p-kpi-value ${b15.profitReal < 0 ? 'is-bad' : 'is-good'}` }, fmtTaka(b15.profitReal)),
      h('div', { class: 'p-kpi-note' }, `Annualized: ${fmtTaka(b15.profitReal * 12)}/yr · Stress: ${fmtTaka(b15.profitStress)}/mo`)));

  // 2. Inline helper notes (including cannibalization / ৳100-floor guard!)
  const healthyCombo = x.comboEffectivePer100 >= 99.5 && x.comboMarginDeltaStress > 0;
  bundleNoteEl.className = `p-note-bar ${healthyCombo ? 'is-good' : 'is-warn'}`;
  replace(bundleNoteEl,
    h('span', null, `Combo adds ${fmtTaka(x.comboIncrement)} over `, tool2En(), ` Only for ${fmtInt(model.combo_tokens)} tokens = ৳${x.comboEffectivePer100.toFixed(0)} / 100 tokens`),
    h('strong', null, healthyCombo
      ? [`Healthy: +${fmtTaka(x.comboMarginDeltaReal)} real / +${fmtTaka(x.comboMarginDeltaStress)} stress profit vs `, tool2En(), ' Only']
      : [`Warning: below ৳100/100 floor or lower stress profit than `, tool2En(), ` Only (${fmtTaka(x.comboMarginDeltaStress)})!`]));

  const packNormal = (Number(model.extra_device_price) || 0) * (Number(model.extra_device_pack_qty) || 3);
  const packSave = packNormal - (Number(model.extra_device_pack_price) || 0);
  const packTotalPcs = (Number(model.base_devices) || 2) + (Number(model.extra_device_pack_qty) || 3);
  seatNoteEl.className = 'p-note-bar is-good';
  replace(seatNoteEl,
    h('span', null, `+1 Extra PC profit: ${fmtTaka(x.extraSeat.contribReal)} real (${x.extraSeat.price > 0 ? fmtPct(x.extraSeat.contribReal / x.extraSeat.price * 100) : '0%'})`),
    h('strong', null, `Factory Pack (${packTotalPcs} PCs total): ${packSave > 0 ? `saves buyer ${fmtTaka(packSave)}/mo` : 'no pack discount'}`));

  trialNoteEl.className = `p-note-bar ${x.trial.profitReal >= 0 ? 'is-good' : 'is-warn'}`;
  replace(trialNoteEl,
    h('span', null, `Trial (~${x.trial.panels.toFixed(1)} panels, ${model.trial_devices} PC): Cost ${fmtTaka(x.trial.varReal)} real / ${fmtTaka(x.trial.varStress)} stress`),
    h('strong', null, `Trial Profit: ${fmtTaka(x.trial.profitReal)} (${fmtPct(x.trial.marginReal)})`
      + (model.trial_upgrade_credit ? ` · Month-1 Combo after credit: ${fmtTaka(x.trial.month1UpgradedNet)}` : '')));

  const j1 = Number(model.job_1_panel) || 0;
  const d2 = j1 > 0 ? (1 - (Number(model.job_2_panels) || 0) / (2 * j1)) * 100 : 0;
  const d3 = j1 > 0 ? (1 - (Number(model.job_3_panels) || 0) / (3 * j1)) * 100 : 0;
  jobNoteEl.className = 'p-note-bar';
  replace(jobNoteEl,
    h('span', null, `2-panel discount: ${fmtPct(d2)} · 3-panel discount: ${fmtPct(d3)} · Back copy of front: 0 tk (FREE)`),
    h('strong', null, `Avg ${x.avgTokensPerPanel.toFixed(1)} tk/panel → ${model.panels_per_cust} panels ≈ ${fmtInt(x.tokensForMonthlyPanels)} tk`));

  const rStarter = model.payg_starter_tokens > 0 ? (model.payg_starter_price / model.payg_starter_tokens) * 100 : 0;
  const rGrowth = model.payg_growth_tokens > 0 ? (model.payg_growth_price / model.payg_growth_tokens) * 100 : 0;
  const rFactory = model.payg_factory_tokens > 0 ? (model.payg_factory_price / model.payg_factory_tokens) * 100 : 0;
  const overCap = rStarter > 130.5 || rGrowth > 130.5 || rFactory > 130.5;
  paygNoteEl.className = `p-note-bar ${overCap ? 'is-warn' : ''}`;
  replace(paygNoteEl,
    h('span', null, `Effective / 100 tokens → Starter: ৳${rStarter.toFixed(1)} · Growth: ৳${rGrowth.toFixed(1)} · Factory: ৳${rFactory.toFixed(1)}`),
    overCap ? h('strong', null, 'Above ৳130/100 ceiling!') : h('strong', null, 'Within ৳130/100 ceiling'));

  mixNoteEl.className = `p-note-bar ${x.mixSum === 100 ? '' : 'is-warn'}`;
  replace(mixNoteEl,
    h('span', null, `Blended ARPU (incl. ${model.extra_seat_attach_pct}% extra PCs): ${fmtTaka(x.blendedUnit.price)}/mo`),
    h('strong', null, x.mixSum === 100 ? 'Tier mix sums to 100%' : `Tier mix sums to ${x.mixSum}% (auto-normalized)`));

  // 3. Fixed expense live BDT columns
  for (const item of expenseRowEls) {
    const usd = Number(item.row.usd) || 0;
    item.realEl.textContent = fmtTaka(usd * x.fxReal);
    item.stressEl.textContent = fmtTaka(usd * x.fxStress);
  }
  expenseTotalUsdEl.textContent = fmtUsd(x.fixedUsd);
  expenseTotalRealEl.textContent = fmtTaka(x.fixedReal);
  expenseTotalStressEl.textContent = fmtTaka(x.fixedStress);

  // 4. P&L Tables
  const blendedRows = counts.map((n) => ({
    label: `${n} Customers${n === customN && ![5, 10, 15].includes(n) ? ' (Custom)' : ''}`,
    data: x.blendedPnl(n),
    highlight: n === 10 || n === 15,
  }));
  const comboRows = counts.map((n) => ({
    label: `${n} Combo Customers${n === customN && ![5, 10, 15].includes(n) ? ' (Custom)' : ''}`,
    data: x.pnlFor(x.combo, n),
    highlight: n === 10 || n === 15,
  }));
  const nntRows = counts.map((n) => ({
    label: [`${n} `, tool2En(), ` Only Customers${n === customN && ![5, 10, 15].includes(n) ? ' (Custom)' : ''}`],
    data: x.pnlFor(x.nntOnly, n),
    highlight: n === 10 || n === 15,
  }));

  const unitRows = [
    [['Tier 1: ', tool2En(), ` Only (${model.base_devices} locked PCs)`], x.nntOnly],
    [['Tier 2: Full Studio Combo (', tool1En(), ' + ', tool2En(), `, ${model.base_devices} PCs, ${fmtInt(model.combo_tokens)} tk)`], x.combo],
    ['Add-on: +1 Extra Locked PC Seat', x.extraSeat],
    [`Blended Average Customer (+${model.extra_seat_attach_pct}% extra seats)`, x.blendedUnit],
  ].map(([name, u]) => h('tr', null,
    h('td', null, h('strong', null, name)),
    h('td', { class: 'p-num' }, fmtTaka(u.price)),
    h('td', { class: 'p-num is-muted' }, fmtTaka(u.varAiReal)),
    h('td', { class: 'p-num is-muted' }, fmtTaka(u.varNntReal)),
    h('td', { class: 'p-num is-muted' }, fmtTaka(u.varFeeReal)),
    h('td', { class: u.contribReal >= 0 ? 'p-num is-good' : 'p-num is-bad' }, `${fmtTaka(u.contribReal)} (${u.price > 0 ? fmtPct(u.contribReal / u.price * 100) : '0%'})`),
    h('td', { class: u.contribStress >= 0 ? 'p-num' : 'p-num is-bad' }, `${fmtTaka(u.contribStress)} (${u.price > 0 ? fmtPct(u.contribStress / u.price * 100) : '0%'})`),
    h('td', { class: 'p-num' }, `${fmtBe(u.breakEvenReal)} / ${fmtBe(u.breakEvenStress)}`)));

  const unitCard = h('div', { class: 'p-card' },
    h('div', { class: 'p-card-head' },
      h('div', null,
        h('h2', { class: 'p-card-title' }, 'Per-Customer Unit Economics & Break-Even'),
        h('div', { class: 'p-card-sub' }, `OpenAI: ${fmtTaka(x.aiPanelReal)}/panel real · ${fmtTaka(x.aiPanelStress)}/panel stress · Fixed pool: ${fmtTaka(x.fixedReal)} real / ${fmtTaka(x.fixedStress)} stress`))),
    h('div', { class: 'p-table-wrap' },
      h('table', { class: 'p-table' },
        h('thead', null, h('tr', null,
          h('th', null, 'Plan / Add-on'),
          h('th', null, 'Monthly Price'),
          h('th', null, 'AI Cost (Real)'),
          h('th', null, tool2En(), ' AI (Real)'),
          h('th', null, 'Fee (Real)'),
          h('th', null, 'Contribution (Real)'),
          h('th', null, 'Contribution (Stress)'),
          h('th', null, 'Break-Even (Real / Stress)'))),
        h('tbody', null, ...unitRows))));

  const expCount = ensureExpenses().length;
  replace(pnlSection,
    renderPnlTable(
      [`Realistic Blended P&L (${model.mix_combo_pct}% Combo · ${model.mix_nnt_pct}% `, tool2En(), ` Only · +${model.extra_seat_attach_pct}% Extra PCs)`],
      `Includes ${expCount} monthly fixed expense item${expCount === 1 ? '' : 's'} totaling ${fmtUsd(x.fixedUsd)}/mo`,
      blendedRows,
      true,
    ),
    renderPnlTable(
      [`All-Combo P&L (${fmtTaka(model.combo_price)}/mo · ${fmtInt(model.combo_tokens)} `, tool1En(), ' tokens + Unlimited ', tool2En(), ` · ${model.base_devices} PCs)`],
      'Pure Tier 2 Combo base revenue (before extra PC seat upsells)',
      comboRows,
    ),
    renderPnlTable(
      ['All-', tool2En(), `-Only P&L (${fmtTaka(model.nnt_price)}/mo · Unlimited `, tool2En(), ` · ${model.base_devices} PCs)`],
      ['Pure Tier 1 ', tool2En(), ' Only base revenue (~98% gross margin before fixed costs)'],
      nntRows,
    ),
    unitCard);
}

resetBtn.addEventListener('click', async () => {
  resetBtn.disabled = true;
  setStatus('Resetting…', 'warn');
  try {
    model = await resetPricingModel();
    syncInputsFromModel();
    renderExpenseRows();
    renderCalculations();
    bus.publish(model);
    setStatus('Reset to defaults & synced', 'good');
  } catch (err) {
    setStatus(`Reset failed: ${err.message}`, 'bad');
  } finally {
    resetBtn.disabled = false;
  }
});

createFeatureNamesSync((incoming) => {
  fn = incoming;
  if (model) {
    buildLayout();
    renderExpenseRows();
    renderCalculations();
  }
});

async function boot() {
  try {
    [model, fn] = await Promise.all([fetchPricingModel(), fetchFeatureNames()]);
    buildLayout();
    renderExpenseRows();
    renderCalculations();
    bus.publish(model);
    setStatus('Saved & synced live', 'good');
  } catch (err) {
    setStatus('Load failed', 'bad');
    replace(appEl, h('div', { class: 'p-card' }, h('strong', null, 'Could not load pricing simulator: '), err.message));
  }
}

boot();
