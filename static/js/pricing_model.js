/* Shared state, live cross-tab sync, formatting, and financial math for
   /pricing-partner and /pricing-customer (studio head-admin only). */

export const SYNC_CHANNEL = 'ds-pricing-model-v1';
export const SYNC_STORAGE_KEY = 'ds.pricing.model.live';
export const FEATURE_NAMES_CHANNEL = 'ds-feature-names-v1';
export const FEATURE_NAMES_STORAGE_KEY = 'ds.feature_names.live';

export const DEFAULT_FEATURE_NAMES = {
  tool1_en: 'Image → HD Panel',
  tool1_bn: 'ছবি → HD প্যানেল',
  tool2_en: 'Panel → Full Team Print',
  tool2_bn: 'প্যানেল → ফুল টিম প্রিন্ট',
};

export function normalizeFeatureNames(raw) {
  const src = (raw && typeof raw === 'object') ? raw : {};
  return {
    tool1_en: (typeof src.tool1_en === 'string' && src.tool1_en.trim()) ? src.tool1_en.trim() : DEFAULT_FEATURE_NAMES.tool1_en,
    tool1_bn: (typeof src.tool1_bn === 'string' && src.tool1_bn.trim()) ? src.tool1_bn.trim() : DEFAULT_FEATURE_NAMES.tool1_bn,
    tool2_en: (typeof src.tool2_en === 'string' && src.tool2_en.trim()) ? src.tool2_en.trim() : DEFAULT_FEATURE_NAMES.tool2_en,
    tool2_bn: (typeof src.tool2_bn === 'string' && src.tool2_bn.trim()) ? src.tool2_bn.trim() : DEFAULT_FEATURE_NAMES.tool2_bn,
  };
}

export async function fetchFeatureNames() {
  try {
    const res = await fetch('/api/feature-names', { cache: 'no-store' });
    if (!res.ok) return { ...DEFAULT_FEATURE_NAMES };
    return normalizeFeatureNames(await res.json());
  } catch {
    return { ...DEFAULT_FEATURE_NAMES };
  }
}

export function createFeatureNamesSync(onNames) {
  let channel = null;
  if (typeof BroadcastChannel !== 'undefined') {
    try {
      channel = new BroadcastChannel(FEATURE_NAMES_CHANNEL);
      channel.onmessage = (ev) => {
        if (ev.data && ev.data.type === 'feature-names' && ev.data.names) {
          onNames(normalizeFeatureNames(ev.data.names));
        }
      };
    } catch {
      channel = null;
    }
  }
  window.addEventListener('storage', (ev) => {
    if (ev.key !== FEATURE_NAMES_STORAGE_KEY || !ev.newValue) return;
    try {
      const parsed = JSON.parse(ev.newValue);
      if (parsed && parsed.names) onNames(normalizeFeatureNames(parsed.names));
    } catch {}
  });
  return { close() { if (channel) try { channel.close(); } catch {} } };
}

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
  const nntOnly = planUnit(m.nnt_price, false, true);

  // Extra locked-computer seat add-on (near-zero variable cost: bKash fee + small incremental NNT reads)
  const seatPrice = Math.max(0, Number(m.extra_device_price) || 0);
  const seatVarNntReal = Math.min(nntReal, 5);
  const seatVarNntStress = Math.min(nntStress, 10);
  const extraSeat = {
    price: seatPrice,
    hasAi: false,
    hasNnt: true,
    varAiReal: 0,
    varAiStress: 0,
    varNntReal: seatVarNntReal,
    varNntStress: seatVarNntStress,
    varFeeReal: seatPrice * feeReal,
    varFeeStress: seatPrice * feeStress,
    varReal: seatVarNntReal + seatPrice * feeReal,
    varStress: seatVarNntStress + seatPrice * feeStress,
  };
  extraSeat.contribReal = extraSeat.price - extraSeat.varReal;
  extraSeat.contribStress = extraSeat.price - extraSeat.varStress;
  extraSeat.breakEvenReal = extraSeat.contribReal > 0 ? fixedReal / extraSeat.contribReal : Infinity;
  extraSeat.breakEvenStress = extraSeat.contribStress > 0 ? fixedStress / extraSeat.contribStress : Infinity;

  function pnlFor(unit, count, { extraSeats = 0 } = {}) {
    const n = Math.max(0, Number(count) || 0);
    const s = Math.max(0, Number(extraSeats) || 0);
    const revBase = unit.price * n;
    const revSeats = extraSeat.price * s;
    const rev = revBase + revSeats;
    const aiReal = unit.varAiReal * n;
    const aiStress = unit.varAiStress * n;
    const nntR = unit.varNntReal * n + extraSeat.varNntReal * s;
    const nntS = unit.varNntStress * n + extraSeat.varNntStress * s;
    const fReal = unit.varFeeReal * n + extraSeat.varFeeReal * s;
    const fStress = unit.varFeeStress * n + extraSeat.varFeeStress * s;
    const varReal = unit.varReal * n + extraSeat.varReal * s;
    const varStress = unit.varStress * n + extraSeat.varStress * s;
    const profitReal = rev - fixedReal - varReal;
    const profitStress = rev - fixedStress - varStress;
    return {
      count: n,
      extraSeats: s,
      panels: unit.hasAi ? Math.round(panels * n) : 0,
      revBase,
      revSeats,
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

  // 2-tier blended mix (Combo + NNT-Only) + optional extra computer seats attach rate
  const mc = Math.max(0, Number(m.mix_combo_pct) || 0);
  const mn = Math.max(0, Number(m.mix_nnt_pct) || 0);
  const mixSum = mc + mn;
  const wc = mixSum > 0 ? mc / mixSum : 1;
  const wn = mixSum > 0 ? mn / mixSum : 0;
  const seatAttach = Math.max(0, Number(m.extra_seat_attach_pct) || 0) / 100;

  const blendedUnit = {
    price: combo.price * wc + nntOnly.price * wn + extraSeat.price * seatAttach,
    basePrice: combo.price * wc + nntOnly.price * wn,
    hasAi: wc > 0,
    hasNnt: true,
    varAiReal: combo.varAiReal * wc,
    varAiStress: combo.varAiStress * wc,
    varNntReal: combo.varNntReal * wc + nntOnly.varNntReal * wn + extraSeat.varNntReal * seatAttach,
    varNntStress: combo.varNntStress * wc + nntOnly.varNntStress * wn + extraSeat.varNntStress * seatAttach,
    varFeeReal: combo.varFeeReal * wc + nntOnly.varFeeReal * wn + extraSeat.varFeeReal * seatAttach,
    varFeeStress: combo.varFeeStress * wc + nntOnly.varFeeStress * wn + extraSeat.varFeeStress * seatAttach,
    varReal: combo.varReal * wc + nntOnly.varReal * wn + extraSeat.varReal * seatAttach,
    varStress: combo.varStress * wc + nntOnly.varStress * wn + extraSeat.varStress * seatAttach,
    aiShare: wc,
  };
  blendedUnit.contribReal = blendedUnit.price - blendedUnit.varReal;
  blendedUnit.contribStress = blendedUnit.price - blendedUnit.varStress;
  blendedUnit.breakEvenReal = blendedUnit.contribReal > 0 ? fixedReal / blendedUnit.contribReal : Infinity;
  blendedUnit.breakEvenStress = blendedUnit.contribStress > 0 ? fixedStress / blendedUnit.contribStress : Infinity;

  function blendedPnl(count) {
    const nCombo = Math.round(count * wc);
    const nNnt = Math.max(0, count - nCombo);
    const nSeats = Math.round(count * seatAttach);
    const revBase = nCombo * combo.price + nNnt * nntOnly.price;
    const revSeats = nSeats * extraSeat.price;
    const rev = revBase + revSeats;
    const aiReal = nCombo * combo.varAiReal;
    const aiStress = nCombo * combo.varAiStress;
    const nntR = nCombo * combo.varNntReal + nNnt * nntOnly.varNntReal + nSeats * extraSeat.varNntReal;
    const nntS = nCombo * combo.varNntStress + nNnt * nntOnly.varNntStress + nSeats * extraSeat.varNntStress;
    const fReal = rev * feeReal;
    const fStress = rev * feeStress;
    const varReal = aiReal + nntR + fReal;
    const varStress = aiStress + nntS + fStress;
    const profitReal = rev - fixedReal - varReal;
    const profitStress = rev - fixedStress - varStress;
    return {
      count,
      extraSeats: nSeats,
      panels: Math.round(panels * nCombo),
      revBase,
      revSeats,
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
      splitLabel: `${nCombo} Combo · ${nNnt} NNT${nSeats > 0 ? ` · +${nSeats} extra PC${nSeats === 1 ? '' : 's'}` : ''}`,
    };
  }

  // Incremental PatternSeer price inside Combo vs NNT-Only (protects against margin cannibalization!)
  const comboTokens = Math.max(0, Number(m.combo_tokens) || 0);
  const comboIncrement = combo.price - nntOnly.price;
  const comboEffectivePer100 = comboTokens > 0 ? (comboIncrement / comboTokens) * 100 : 0;
  const comboMarginDeltaReal = combo.contribReal - nntOnly.contribReal;
  const comboMarginDeltaStress = combo.contribStress - nntOnly.contribStress;

  // Trial unit economics
  const trialPrice = Number(m.trial_price) || 0;
  const trialTokens = Number(m.trial_tokens) || 0;
  const trialDays = Math.max(1, Number(m.trial_days) || 5);
  const trialPanels = avgTokensPerPanel > 0 ? trialTokens / avgTokensPerPanel : 0;
  const trialVarReal = trialPanels * aiPanelReal + nntReal * (trialDays / 30) + trialPrice * feeReal;
  const trialVarStress = trialPanels * aiPanelStress + nntStress * (trialDays / 30) + trialPrice * feeStress;
  const trialProfitReal = trialPrice - trialVarReal;
  const trialProfitStress = trialPrice - trialVarStress;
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
    nntOnly,
    extraSeat,
    blendedUnit,
    mixSum,
    pnlFor,
    blendedPnl,
    comboIncrement,
    comboEffectivePer100,
    comboMarginDeltaReal,
    comboMarginDeltaStress,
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
