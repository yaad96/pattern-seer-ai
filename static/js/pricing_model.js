/* Shared state, live cross-tab sync, formatting, and financial math for
   /pricing-partner and /pricing-customer (studio head-admin only). */

export const SYNC_CHANNEL = 'ds-pricing-model-v1';
export const SYNC_STORAGE_KEY = 'ds.pricing.model.live';

export const BN_DIGITS = ['০', '১', '২', '৩', '৪', '৫', '৬', '৭', '৮', '৯'];

/** Build a DOM element safely using textContent (never innerHTML). */
export function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'checked' || k === 'disabled' || k === 'value') el[k] = v;
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
      else el.setAttribute(k, v === true ? '' : String(v));
    }
  }
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    el.appendChild(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}

export function replace(el, ...children) {
  el.textContent = '';
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    el.appendChild(child instanceof Node ? child : document.createTextNode(String(child)));
  }
}

export function toBnDigits(str) {
  return String(str).replace(/[0-9]/g, (d) => BN_DIGITS[Number(d)]);
}

/** Format an integer with South Asian/standard commas, optionally in Bangla digits. */
export function fmtInt(n, bn = false) {
  const rounded = Math.round(Number(n) || 0);
  const s = rounded.toLocaleString('en-IN');
  return bn ? toBnDigits(s) : s;
}

export function fmtTaka(n, bn = false) {
  const rounded = Math.round(Number(n) || 0);
  const sign = rounded < 0 ? '−' : '';
  const body = Math.abs(rounded).toLocaleString('en-IN');
  const out = `${sign}৳${body}`;
  return bn ? toBnDigits(out) : out;
}

export function fmtUsd(n) {
  const val = Number(n) || 0;
  return `$${val.toFixed(2)}`;
}

export function fmtPct(n, bn = false) {
  const val = Number(n) || 0;
  const s = `${val.toFixed(1)}%`;
  return bn ? toBnDigits(s) : s;
}

/** Read the saved pricing model from the studio-only API. */
export async function fetchPricingModel() {
  const res = await fetch('/api/admin/pricing-model', { credentials: 'same-origin', cache: 'no-store' });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.detail || `Could not load pricing model (${res.status})`);
  }
  return res.json();
}

/** Save the pricing model to the server so it persists across reloads & deploys. */
export async function savePricingModel(data) {
  const res = await fetch('/api/admin/pricing-model', {
    method: 'PUT',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.detail || `Could not save pricing model (${res.status})`);
  }
  return res.json();
}

export async function resetPricingModel() {
  const res = await fetch('/api/admin/pricing-model/reset', {
    method: 'POST',
    credentials: 'same-origin',
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.detail || `Could not reset pricing model (${res.status})`);
  }
  return res.json();
}

/** Broadcast live edits across tabs immediately (BroadcastChannel + localStorage fallback). */
export function createSyncBus(onUpdate) {
  let bc = null;
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      bc = new BroadcastChannel(SYNC_CHANNEL);
      bc.addEventListener('message', (ev) => {
        if (ev.data && typeof ev.data === 'object') onUpdate(ev.data);
      });
    }
  } catch (_) { /* fallback to storage event */ }

  window.addEventListener('storage', (ev) => {
    if (ev.key !== SYNC_STORAGE_KEY || !ev.newValue) return;
    try {
      const parsed = JSON.parse(ev.newValue);
      if (parsed && typeof parsed === 'object') onUpdate(parsed);
    } catch (_) { /* ignore corrupt storage */ }
  });

  return {
    publish(model) {
      const payload = { ...model, _liveAt: Date.now() };
      try {
        if (bc) bc.postMessage(payload);
      } catch (_) { /* non-fatal */ }
      try {
        window.localStorage.setItem(SYNC_STORAGE_KEY, JSON.stringify(payload));
      } catch (_) { /* storage full or disabled */ }
    },
  };
}

/** Pure financial calculations shared across KPIs, P&L tables, and unit-economics breakdown. */
export function computeMetrics(m) {
  const fixedList = Array.isArray(m.fixed_expenses) ? m.fixed_expenses : null;
  const fixedUsd = fixedList
    ? fixedList.reduce((acc, row) => acc + (Number(row && row.usd) || 0), 0)
    : (Number(m.fixed_prod_server_usd) || 0) +
      (Number(m.fixed_domain_usd) || 0) +
      (Number(m.fixed_rd_usd) || 0) +
      (Number(m.fixed_reservoir_usd) || 0) +
      (Number(m.fixed_illustrator_usd) || 0) +
      (Number(m.fixed_other_usd) || 0);

  const fxReal = Math.max(1, Number(m.fx_real) || 128);
  const fxStress = Math.max(1, Number(m.fx_stress) || 150);
  const fixedReal = fixedUsd * fxReal;
  const fixedStress = fixedUsd * fxStress;

  const panels = Math.max(0, Number(m.panels_per_cust) || 0);
  const aiPanelReal = (Number(m.ai_cost_panel_real) || 0) * fxReal;
  const aiPanelStress = (Number(m.ai_cost_panel_stress) || 0) * fxStress;
  const nntReal = Number(m.nnt_cost_real_bdt) || 0;
  const nntStress = Number(m.nnt_cost_stress_bdt) || 0;
  const feeReal = (Number(m.fee_pct_real) || 0) / 100;
  const feeStress = (Number(m.fee_pct_stress) || 0) / 100;
  const splitPct = Math.min(100, Math.max(0, Number(m.partner_split_pct) || 50)) / 100;

  // Weighted average tokens/panel under 20% 1-panel, 35% 2-panel, 45% 3-panel mix (avg 2.25 panels/job)
  const j1 = Number(m.job_1_panel) || 0;
  const j2 = Number(m.job_2_panels) || 0;
  const j3 = Number(m.job_3_panels) || 0;
  const avgTokensPerPanel = (0.20 * j1 + 0.35 * j2 + 0.45 * j3) / 2.25;
  const tokensForMonthlyPanels = Math.round(panels * avgTokensPerPanel);

  function planUnit(price, hasAi, hasNnt) {
    const p = Number(price) || 0;
    const varAiReal = hasAi ? panels * aiPanelReal : 0;
    const varAiStress = hasAi ? panels * aiPanelStress : 0;
    const varNntReal = hasNnt ? nntReal : 0;
    const varNntStress = hasNnt ? nntStress : 0;
    const varFeeReal = p * feeReal;
    const varFeeStress = p * feeStress;
    const varReal = varAiReal + varNntReal + varFeeReal;
    const varStress = varAiStress + varNntStress + varFeeStress;
    const contribReal = p - varReal;
    const contribStress = p - varStress;
    return {
      price: p,
      hasAi,
      hasNnt,
      varAiReal,
      varAiStress,
      varNntReal,
      varNntStress,
      varFeeReal,
      varFeeStress,
      varReal,
      varStress,
      contribReal,
      contribStress,
      breakEvenReal: contribReal > 0 ? fixedReal / contribReal : Infinity,
      breakEvenStress: contribStress > 0 ? fixedStress / contribStress : Infinity,
    };
  }

  const combo = planUnit(m.combo_price, true, true);
  const aiOnly = planUnit(m.ai_price, true, false);
  const nntOnly = planUnit(m.nnt_price, false, true);

  function pnlFor(unit, count) {
    const n = Math.max(0, Number(count) || 0);
    const rev = unit.price * n;
    const aiReal = unit.varAiReal * n;
    const aiStress = unit.varAiStress * n;
    const nntR = unit.varNntReal * n;
    const nntS = unit.varNntStress * n;
    const fReal = unit.varFeeReal * n;
    const fStress = unit.varFeeStress * n;
    const varReal = unit.varReal * n;
    const varStress = unit.varStress * n;
    const profitReal = rev - fixedReal - varReal;
    const profitStress = rev - fixedStress - varStress;
    return {
      count: n,
      panels: unit.hasAi ? Math.round(panels * n) : 0,
      rev,
      fixedReal,
      fixedStress,
      aiReal,
      aiStress,
      nntReal: nntR,
      nntStress: nntS,
      feeReal: fReal,
      feeStress: fStress,
      varReal,
      varStress,
      profitReal,
      profitStress,
      marginReal: rev > 0 ? (profitReal / rev) * 100 : 0,
      marginStress: rev > 0 ? (profitStress / rev) * 100 : 0,
      partnerReal: profitReal * splitPct,
      ownerReal: profitReal * (1 - splitPct),
      partnerStress: profitStress * splitPct,
      ownerStress: profitStress * (1 - splitPct),
    };
  }

  // Blended mix weighted unit
  const mc = Math.max(0, Number(m.mix_combo_pct) || 0);
  const ma = Math.max(0, Number(m.mix_ai_pct) || 0);
  const mn = Math.max(0, Number(m.mix_nnt_pct) || 0);
  const mixSum = mc + ma + mn;
  const wc = mixSum > 0 ? mc / mixSum : 1;
  const wa = mixSum > 0 ? ma / mixSum : 0;
  const wn = mixSum > 0 ? mn / mixSum : 0;

  const blendedUnit = {
    price: combo.price * wc + aiOnly.price * wa + nntOnly.price * wn,
    hasAi: wc + wa > 0,
    hasNnt: wc + wn > 0,
    varAiReal: combo.varAiReal * wc + aiOnly.varAiReal * wa,
    varAiStress: combo.varAiStress * wc + aiOnly.varAiStress * wa,
    varNntReal: combo.varNntReal * wc + nntOnly.varNntReal * wn,
    varNntStress: combo.varNntStress * wc + nntOnly.varNntStress * wn,
    varFeeReal: combo.varFeeReal * wc + aiOnly.varFeeReal * wa + nntOnly.varFeeReal * wn,
    varFeeStress: combo.varFeeStress * wc + aiOnly.varFeeStress * wa + nntOnly.varFeeStress * wn,
    varReal: combo.varReal * wc + aiOnly.varReal * wa + nntOnly.varReal * wn,
    varStress: combo.varStress * wc + aiOnly.varStress * wa + nntOnly.varStress * wn,
    aiShare: wc + wa,
  };
  blendedUnit.contribReal = blendedUnit.price - blendedUnit.varReal;
  blendedUnit.contribStress = blendedUnit.price - blendedUnit.varStress;
  blendedUnit.breakEvenReal = blendedUnit.contribReal > 0 ? fixedReal / blendedUnit.contribReal : Infinity;
  blendedUnit.breakEvenStress = blendedUnit.contribStress > 0 ? fixedStress / blendedUnit.contribStress : Infinity;

  function blendedPnl(count) {
    const out = pnlFor(blendedUnit, count);
    out.panels = Math.round(panels * count * blendedUnit.aiShare);
    const nCombo = Math.round(count * wc);
    const nAi = Math.round(count * wa);
    const nNnt = Math.max(0, count - nCombo - nAi);
    out.splitLabel = `${nCombo} Combo · ${nAi} AI · ${nNnt} NNT`;
    return out;
  }

  // Trial unit economics
  const trialPrice = Number(m.trial_price) || 0;
  const trialTokens = Number(m.trial_tokens) || 0;
  const trialDays = Math.max(1, Number(m.trial_days) || 5);
  const trialPanels = avgTokensPerPanel > 0 ? trialTokens / avgTokensPerPanel : 0;
  const trialVarReal = trialPanels * aiPanelReal + nntReal * (trialDays / 30) + trialPrice * feeReal;
  const trialVarStress = trialPanels * aiPanelStress + nntStress * (trialDays / 30) + trialPrice * feeStress;
  const trialProfitReal = trialPrice - trialVarReal;
  const trialProfitStress = trialPrice - trialVarStress;
  const comboSavings = (aiOnly.price + nntOnly.price) - combo.price;
  const month1UpgradedNet = m.trial_upgrade_credit ? Math.max(0, combo.price - trialPrice) : combo.price;
  const month1UpgradedProfitReal = combo.price - (combo.varReal + trialPanels * aiPanelReal);

  return {
    fixedUsd,
    fixedReal,
    fixedStress,
    fxReal,
    fxStress,
    aiPanelReal,
    aiPanelStress,
    avgTokensPerPanel,
    tokensForMonthlyPanels,
    combo,
    aiOnly,
    nntOnly,
    blendedUnit,
    mixSum,
    pnlFor,
    blendedPnl,
    comboSavings,
    trial: {
      price: trialPrice,
      tokens: trialTokens,
      days: trialDays,
      panels: trialPanels,
      varReal: trialVarReal,
      varStress: trialVarStress,
      profitReal: trialProfitReal,
      profitStress: trialProfitStress,
      marginReal: trialPrice > 0 ? (trialProfitReal / trialPrice) * 100 : 0,
      marginStress: trialPrice > 0 ? (trialProfitStress / trialPrice) * 100 : 0,
      month1UpgradedNet,
      month1UpgradedProfitReal,
    },
  };
}
