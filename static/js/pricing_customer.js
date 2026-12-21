/* Customer-facing natural-Bangla pricing brochure (/pricing-customer).
   2-tier machine-locked model (NNT Pro + Complete Studio Combo), zero T2D mentions,
   5-minute easy setup highlight, and live sync from /pricing-partner. */

import {
  computeMetrics,
  createFeatureNamesSync,
  createSyncBus,
  DEFAULT_FEATURE_NAMES,
  fetchFeatureNames,
  fetchPricingModel,
  fmtInt,
  fmtTaka,
  h,
  replace,
  toBnDigits,
} from './pricing_model.js';

const sheetEl = document.getElementById('sheet');
const livePillEl = document.getElementById('livePill');
const printBtn = document.getElementById('printBtn');

let model = null;
let fn = { ...DEFAULT_FEATURE_NAMES };

function bnRoundPct(val) {
  const r = Math.round(val * 10) / 10;
  return `${toBnDigits(Number.isInteger(r) ? String(r) : r.toFixed(1))}%`;
}

function fmtBnRate(val) {
  const r = Math.round(val * 100) / 100;
  if (Math.abs(r - Math.round(r)) < 0.005) {
    return `৳${toBnDigits(Math.round(r).toLocaleString('en-IN'))}`;
  }
  return `৳${toBnDigits(r.toFixed(2).replace(/0$/, ''))}`;
}

function approxPanels(tokens, avgTk) {
  if (!tokens || !avgTk || avgTk <= 0) return 0;
  return Math.round(tokens / avgTk);
}

function render(m) {
  const x = computeMetrics(m);
  const baseDevices = Math.max(1, Number(m.base_devices) || 2);
  const trialDevices = Math.max(1, Number(m.trial_devices) || 1);
  const extraPrice = Number(m.extra_device_price) || 1000;
  const packQty = Math.max(1, Number(m.extra_device_pack_qty) || 3);
  const packPrice = Number(m.extra_device_pack_price) || 2500;
  const packTotalPcs = baseDevices + packQty;
  const packSavings = Math.max(0, extraPrice * packQty - packPrice);
  const swapMonths = Math.max(1, Number(m.free_device_swap_months) || 3);

  const comboSets = m.job_3_panels > 0 ? Math.floor(m.combo_tokens / m.job_3_panels) : 0;
  const comboPanels = approxPanels(m.combo_tokens, x.avgTokensPerPanel);
  const trialSets = m.job_3_panels > 0 ? Math.floor(m.trial_tokens / m.job_3_panels) : 0;
  const trialPanels = approxPanels(m.trial_tokens, x.avgTokensPerPanel);
  const month1ComboAfterCredit = Math.max(0, (Number(m.combo_price) || 0) - (Number(m.trial_price) || 0));
  const month1NntAfterCredit = Math.max(0, (Number(m.nnt_price) || 0) - (Number(m.trial_price) || 0));

  const j1 = Number(m.job_1_panel) || 0;
  const j2 = Number(m.job_2_panels) || 0;
  const j3 = Number(m.job_3_panels) || 0;
  const d2 = j1 > 0 ? Math.max(0, (1 - j2 / (2 * j1)) * 100) : 0;
  const d3 = j1 > 0 ? Math.max(0, (1 - j3 / (3 * j1)) * 100) : 0;

  // Effective Combo token rate: (combo_price - nnt_price) / combo_tokens (e.g. ৳3,000 / 3,000 = ৳1 per token)
  const comboDelta = (Number(m.combo_price) || 0) - (Number(m.nnt_price) || 0);
  const tkRate = comboDelta > 0 && Number(m.combo_tokens) > 0 ? comboDelta / Number(m.combo_tokens) : 0;
  const cost1 = Math.round(j1 * tkRate);
  const cost2 = Math.round(j2 * tkRate);
  const cost3 = Math.round(j3 * tkRate);
  const perPanel2 = Math.round((j2 * tkRate) / 2);
  const perPanel3 = Math.round((j3 * tkRate) / 3);

  const paygPacks = [
    { name: 'স্টার্টার টপ-আপ', tokens: m.payg_starter_tokens, price: m.payg_starter_price },
    { name: 'গ্রোথ টপ-আপ', tokens: m.payg_growth_tokens, price: m.payg_growth_price },
    { name: 'ফ্যাক্টরি টপ-আপ', tokens: m.payg_factory_tokens, price: m.payg_factory_price },
  ];

  // Hero
  const hero = h('section', { class: 'c-hero' },
    h('div', { class: 'c-hero-badge' }, 'Design Solutions · Adobe Illustrator প্লাগ-ইন'),
    h('h1', null, 'জার্সি ডিজাইন থেকে প্রিন্ট-রেডি ফাইল — ২ ঘণ্টার কাজ এখন ২ মিনিটে'),
    h('p', null,
      'টিমের সব প্লেয়ারের নাম-নাম্বার ও সাইজ লেআউট রেডি করুন সরাসরি Adobe Illustrator-এ, '
      + 'আর কাস্টমারের ছবি থেকে প্রিন্ট-রেডি ফ্রন্ট, ব্যাক ও স্লিভ বানান এক ক্লিকে।'),
    h('div', { class: 'c-trust' },
      h('span', { class: 'c-trust-chip' }, '✓ ৫ মিনিটেরও কম সময়ে সেটআপ'),
      h('span', { class: 'c-trust-chip' }, `✓ প্রতিটি প্যাকে ${fmtInt(baseDevices, true)}টি কম্পিউটার সাপোর্ট`),
      h('span', { class: 'c-trust-chip' }, '✓ ফেইলড প্যানেলে কোনো টোকেন কাটে না')));

  // 5-Minute Easy Setup Spotlight (no complicated steps, no separate .exe files)
  const setupBox = h('section', { class: 'c-setup-box' },
    h('div', { class: 'c-setup-main' },
      h('span', { class: 'c-setup-badge' }, 'দ্রুত ও সহজ সেটআপ · কোনো ঝামেলা নেই'),
      h('h2', null, '৫ মিনিটেরও কম সময়ে সেটআপ — সরাসরি Illustrator-এ কাজ শুরু!'),
      h('p', null,
        'অন্যান্য অ্যাপ চালাতে অনেক জটিল ধাপ, আলাদা .exe ফাইল ও কঠিন কনফিগারেশন করতে হয়। '
        + 'আমাদের Design Solutions প্লাগ-ইন কোনো ঝামেলা ছাড়াই ৫ মিনিটেরও কম সময়ে সরাসরি আপনার Adobe Illustrator-এ সেটআপ হয়ে কাজ শুরু হয়ে যায়।')),
    h('div', { class: 'c-setup-points' },
      h('div', { class: 'c-setup-chip' }, '✓ আলাদা .exe ফাইল বা জটিল ধাপ নেই'),
      h('div', { class: 'c-setup-chip' }, '✓ নিজের ডিজাইনেই সরাসরি স্যাম্পল ও প্রিন্ট ফাইল'),
      h('div', { class: 'c-setup-chip' }, '✓ ১ ক্লিকে প্যানেল থেকেই নতুন আপডেট')));

  // Trial Spotlight
  const trialBox = h('section', { class: 'c-trial' },
    h('div', null,
      h('span', { class: 'c-trial-tag' }, `নতুন শপ ও ফ্যাক্টরির জন্য স্পেশাল ট্রায়াল · একবার মাত্র (${fmtInt(trialDevices, true)}টি কম্পিউটার)`),
      h('h2', null, `আগে নিজের কাজের ওপর যাচাই করে নিন — মাত্র ${fmtTaka(m.trial_price, true)}`),
      h('p', { class: 'c-trial-desc' },
        `পাচ্ছেন ${fmtInt(m.trial_tokens, true)} টোকেন`
        + (trialSets > 0 ? ` (${fmtInt(trialSets, true)}টি ফুল জার্সি সেট বা প্রায় ${fmtInt(trialPanels, true)}টি প্যানেল)` : '')
        + ` এবং টানা ${fmtInt(m.trial_days, true)} দিন আনলিমিটেড ${fn.tool2_bn} ব্যবহারের সুযোগ।`)),
    h('div', { class: 'c-trial-price-box' },
      h('div', { class: 'c-trial-amount' }, fmtTaka(m.trial_price, true)),
      h('div', { class: 'c-trial-once' }, `${fmtInt(m.trial_tokens, true)} টোকেন + ${fmtInt(m.trial_days, true)} দিন ${fn.tool2_bn}`)),
    m.trial_upgrade_credit
      ? h('div', { class: 'c-trial-hook' },
        `★ স্পেশাল বোনাস: ${fmtInt(m.trial_days, true)} দিনের মধ্যে যেকোনো মাসিক প্যাকে আপগ্রেড করলে `
        + `ট্রায়ালের ${fmtTaka(m.trial_price, true)} পুরোটা প্রথম মাসের বিলে অ্যাডজাস্ট হয়ে যাবে `
        + `(${fn.tool2_bn} প্রো মাত্র ${fmtTaka(month1NntAfterCredit, true)} অথবা কম্বো মাত্র ${fmtTaka(month1ComboAfterCredit, true)})!`)
      : null);

  // 2 Monthly Plans (Tier 1: Feature 2 Pro, Tier 2: Complete Studio Combo)
  const nntCard = h('article', { class: 'c-plan' },
    h('span', { class: 'c-plan-badge' }, `শুধু ${fn.tool2_bn}`),
    h('h3', null, `${fn.tool2_bn} প্রো`),
    h('p', { class: 'c-plan-sub' }, 'যাঁদের নিজস্ব ডিজাইনার আছে, কিন্তু প্রতি অর্ডারে নাম-নাম্বার ও সাইজ বসাতে অনেক সময় চলে যায়।'),
    h('div', { class: 'c-plan-price' },
      h('span', { class: 'c-plan-amount' }, fmtTaka(m.nnt_price, true)),
      h('span', { class: 'c-plan-per' }, '/ মাস (ফিক্সড)')),
    h('div', { class: 'c-plan-device-pill' }, `🔒 ${fmtInt(baseDevices, true)}টি নির্ধারিত কম্পিউটার অন্তর্ভুক্ত`),
    h('ul', { class: 'c-plan-list' },
      h('li', null, h('strong', null, `আনলিমিটেড ${fn.tool2_bn} ও সাইজ লেআউট`), ' — যত ইচ্ছা টিম অর্ডার'),
      h('li', null, 'সরাসরি ', h('strong', null, 'Adobe Illustrator প্লাগ-ইন'), ' — ৫ মিনিটেই সেটআপ'),
      h('li', null, `এলোমেলো WhatsApp / Excel লিস্ট অটো-রিড (মাসে ${fmtInt(m.nnt_fair_reads, true)} বার পর্যন্ত)`),
      h('li', null, 'বাংলা ও ইংরেজি নাম্বার, নিজের ফন্ট/রং/লোগো অটুট রেখেই প্রিন্ট-রেডি AI, EPS ও PDF'),
      h('li', null, `প্রতি ${fmtInt(swapMonths, true)} মাসে ১ বার ফ্রি কম্পিউটার পরিবর্তনের সুবিধা`),
      h('li', { class: 'is-off' }, `${fn.tool1_bn} এই প্যাকে নেই`)));

  const comboCard = h('article', { class: 'c-plan is-featured' },
    h('span', { class: 'c-plan-badge' }, '★ সবচেয়ে জনপ্রিয় · বেস্ট ভ্যালু'),
    h('h3', null, 'কমপ্লিট স্টুডিও কম্বো'),
    h('p', { class: 'c-plan-sub' }, `${fn.tool1_bn} + ${fn.tool2_bn} একসাথে — পুরো জার্সি ফ্যাক্টরির ডিজাইন ও প্রোডাকশন সমাধান।`),
    h('div', { class: 'c-plan-price' },
      h('span', { class: 'c-plan-amount' }, fmtTaka(m.combo_price, true)),
      h('span', { class: 'c-plan-per' }, '/ মাস')),
    tkRate > 0
      ? h('div', { class: 'c-rate-ribbon' },
        h('div', { class: 'c-rate-big' }, `১ টোকেন = মাত্র ${fmtBnRate(tkRate)}!`),
        h('div', { class: 'c-rate-sub' },
          `১টি প্যানেল মাত্র ${fmtTaka(cost1, true)} · পুরো জার্সি সেট মাত্র ${fmtTaka(cost2, true)}–${toBnDigits(String(cost3))}`))
      : null,
    h('div', { class: 'c-plan-device-pill is-accent' }, `🔒 ${fmtInt(baseDevices, true)}টি নির্ধারিত কম্পিউটার অন্তর্ভুক্ত`),
    h('ul', { class: 'c-plan-list' },
      h('li', null, h('strong', null, `${fn.tool2_bn} প্রো-এর সব সুবিধা`), ' — আনলিমিটেড টিম লেআউট'),
      h('li', null, h('strong', null, `${fmtInt(m.combo_tokens, true)} ${fn.tool1_bn} টোকেন / মাস`),
        (comboDelta > 0 ? ` — মাত্র ${fmtTaka(comboDelta, true)} বাড়িয়ে ` : ' ')
        + `(${fmtInt(comboSets, true)}টি ফুল সেট বা প্রায় ${fmtInt(comboPanels, true)}টি প্যানেল)`),
      h('li', null, 'ছবি থেকে প্রিন্ট-রেডি ফ্রন্ট, ব্যাক ও স্লিভ — এডিটেবল ভেক্টর EPS ও Raster EPS'),
      h('li', null, h('strong', null, 'নিজস্ব ব্র্যান্ডেড কাস্টমার পোর্টাল ফ্রি'), ' (আপনার শপের নাম ও লোগোসহ)'),
      m.combo_rollover > 0
        ? h('li', null, `রিনিউ করলে অব্যবহৃত ${fmtInt(m.combo_rollover, true)} টোকেন পর্যন্ত পরের মাসে যোগ হবে`)
        : null,
      h('li', null, `বাড়তি টোকেন লাগলে স্পেশাল মেম্বার রেট: মাত্র ${fmtTaka(m.combo_extra_per_100, true)} / ১০০ টোকেন`)));

  const plansSection = h('section', null,
    h('div', { class: 'c-sec-head' },
      h('h2', null, 'মাসিক প্যাকেজসমূহ'),
      h('p', null, 'মাত্র ২টি সহজ প্ল্যান — আপনার ফ্যাক্টরি বা শপের প্রয়োজন অনুযায়ী বেছে নিন')),
    h('div', { class: 'c-plans' }, nntCard, comboCard));

  // Extra Computer Seats Box (Policy 2 Add-on)
  const seatsSection = h('section', { class: 'c-box' },
    h('h2', null, 'অতিরিক্ত কম্পিউটার যোগ করতে চাইলে'),
    h('p', { class: 'c-box-sub' },
      `প্রতিটি মাসিক প্যাকে ${fmtInt(baseDevices, true)}টি নির্ধারিত (লকড) কম্পিউটার থাকছে। আপনার শপে আরও ডিজাইনার পিসি থাকলে সহজেই যোগ করতে পারবেন:`),
    h('div', { class: 'c-seats-grid' },
      h('div', { class: 'c-seat-card' },
        h('div', { class: 'c-seat-title' }, 'অতিরিক্ত ১টি কম্পিউটার'),
        h('div', { class: 'c-seat-price' }, `+${fmtTaka(extraPrice, true)}`, h('span', null, ' / মাস প্রতি পিসি')),
        h('div', { class: 'c-seat-desc' }, 'একই অ্যাকাউন্ট ও টোকেন ব্যালেন্সে ৩য়, ৪র্থ বা যেকোনো অতিরিক্ত ডিজাইনার কম্পিউটার যোগ করুন।')),
      h('div', { class: 'c-seat-card is-highlight' },
        h('div', { class: 'c-seat-title' }, `ফ্যাক্টরি মাল্টি-পিসি প্যাক (+${fmtInt(packQty, true)}টি পিসি · মোট ${fmtInt(packTotalPcs, true)}টি পিসি)`),
        h('div', { class: 'c-seat-price' }, `+${fmtTaka(packPrice, true)}`, h('span', null, ' / মাস')),
        h('div', { class: 'c-seat-desc' },
          packSavings > 0
            ? `একসাথে ${fmtInt(packQty, true)}টি অতিরিক্ত কম্পিউটার নিলে মাসে ${fmtTaka(packSavings, true)} সাশ্রয় — বড় প্রিন্ট ফ্যাক্টরির জন্য সেরা!`
            : `মোট ${fmtInt(packTotalPcs, true)}টি ডিজাইনার কম্পিউটারের জন্য।`))),
    h('p', { class: 'c-box-foot' },
      `• কম্পিউটার নষ্ট হলে বা বদলাতে চাইলে প্রতি ${fmtInt(swapMonths, true)} মাসে ১ বার একদম ফ্রি কম্পিউটার পরিবর্তন করে দেওয়া হয়।`));

  // Per-job multi-panel discount (NO Design Message!)
  const jobsSection = h('section', { class: 'c-box' },
    h('h2', null, `${fn.tool1_bn}: একসাথে বেশি প্যানেল বানালে খরচ আরও কম`),
    h('p', { class: 'c-box-sub' },
      tkRate > 0
        ? `কম্বো প্যাকে ১ টোকেন = মাত্র ${fmtBnRate(tkRate)} — একই জবে ২টি বা ৩টি প্যানেল একসাথে বানালে প্রতিটি কাজের আসল খরচ দেখুন:`
        : 'একই জবে একসাথে ২টি বা পুরো ৩টি প্যানেল বানালে স্বয়ংক্রিয়ভাবে ডিসকাউন্ট পাবেন:'),
    h('div', { class: 'c-jobs-grid' },
      h('div', { class: 'c-job-card' },
        h('div', { class: 'c-job-title' }, '১টি প্যানেল'),
        h('div', { class: 'c-job-tokens' }, `${fmtInt(j1, true)} টোকেন`),
        tkRate > 0 ? h('div', { class: 'c-job-taka' }, `কম্বোতে মাত্র ${fmtTaka(cost1, true)}`) : null,
        h('div', { class: 'c-job-desc' }, 'যেকোনো একটি — ফ্রন্ট, ব্যাক অথবা স্লিভ')),
      h('div', { class: 'c-job-card' },
        h('div', { class: 'c-job-title' }, 'একসাথে ২টি প্যানেল'),
        h('div', { class: 'c-job-tokens' }, `${fmtInt(j2, true)} টোকেন`),
        tkRate > 0 ? h('div', { class: 'c-job-taka' }, `মাত্র ${fmtTaka(cost2, true)} (${fmtTaka(perPanel2, true)}/প্যানেল)`) : null,
        h('div', { class: 'c-job-desc' }, 'ফ্রন্ট + স্লিভ (অথবা কপি ব্যাকসহ ফুল সেট!)'),
        d2 > 0 ? h('span', { class: 'c-job-badge' }, `${bnRoundPct(d2)} সাশ্রয়`) : null),
      h('div', { class: 'c-job-card' },
        h('div', { class: 'c-job-title' }, 'পুরো সেট (৩টি প্যানেল)'),
        h('div', { class: 'c-job-tokens' }, `${fmtInt(j3, true)} টোকেন`),
        tkRate > 0 ? h('div', { class: 'c-job-taka is-blue' }, `মাত্র ${fmtTaka(cost3, true)} (${fmtTaka(perPanel3, true)}/প্যানেল)`) : null,
        h('div', { class: 'c-job-desc' }, 'ফ্রন্ট + আলাদা ব্যাক + স্লিভ একসাথে'),
        d3 > 0 ? h('span', { class: 'c-job-badge' }, `${bnRoundPct(d3)} সাশ্রয়`) : null),
      h('div', { class: 'c-job-card is-free' },
        h('div', { class: 'c-job-title' }, 'ব্যাক (ফ্রন্টের কপি)'),
        h('div', { class: 'c-job-tokens' }, 'একদম ফ্রি'),
        h('div', { class: 'c-job-taka' }, '৳০ · ০ টোকেন!'),
        h('div', { class: 'c-job-desc' }, 'ব্যাক যদি ফ্রন্টের মতোই হয় — কোনো খরচ নেই!'))),
    h('p', { class: 'c-box-foot' },
      '• কোনো প্যানেল ফেইল করলে ১ টোকেনও কাটা যাবে না — শুধুমাত্র সফল প্যানেলের টোকেনই হিসাব হয়।'));

  // PAYG extra packs (for Combo customers needing extra tokens)
  const paygSection = h('section', { class: 'c-box' },
    h('h2', null, 'কম্বো গ্রাহকদের জন্য অতিরিক্ত টোকেন টপ-আপ'),
    h('p', { class: 'c-box-sub' }, 'মাসের নির্ধারিত টোকেন শেষ হয়ে গেলে যেকোনো সময় বাড়তি টোকেন কিনতে পারবেন (মেয়াদ কখনো শেষ হয় না):'),
    h('div', { class: 'c-payg-grid' }, ...paygPacks.map((pk) => {
      const per100 = pk.tokens > 0 ? Math.round((pk.price / pk.tokens) * 100) : 0;
      const estPanels = approxPanels(pk.tokens, x.avgTokensPerPanel);
      return h('div', { class: 'c-payg-card' },
        h('div', { class: 'c-payg-name' }, pk.name),
        h('div', { class: 'c-payg-price' }, fmtTaka(pk.price, true)),
        h('div', { class: 'c-payg-meta' }, `${fmtInt(pk.tokens, true)} টোকেন (প্রায় ${fmtInt(estPanels, true)}টি প্যানেল)`),
        h('div', { class: 'c-payg-sub' }, `প্রতি ১০০ টোকেন ${fmtTaka(per100, true)} · মেয়াদ শেষ হয় না`));
    })));

  // Why switch
  const whySection = h('section', { class: 'c-why-grid' },
    h('div', { class: 'c-why' },
      h('h3', null, '৫ মিনিটেই সহজ সেটআপ'),
      h('p', null, 'জটিল কোনো ধাপ বা আলাদা .exe ফাইলের ঝামেলা নেই — ১ ক্লিকে ইনস্টল করে নিজের ডিজাইনেই কাজ শুরু করুন।')),
    h('div', { class: 'c-why' },
      h('h3', null, 'নাম-নাম্বার ও সাইজ ভুলের ঝামেলা শেষ'),
      h('p', null, 'হাতে টাইপ করার ভুল কমে যাবে — লম্বা নাম অটো ফিট হয়ে সব সাইজের সঠিক লেআউটে সরাসরি প্রিন্ট ফাইল তৈরি হবে।')),
    h('div', { class: 'c-why' },
      h('h3', null, 'সরাসরি Adobe Illustrator-এ এডিটেবল ফাইল'),
      h('p', null, 'আউটপুট পাবেন AI, EPS ও PDF-এ — আপনার ডিজাইনার নিজের পছন্দমতো ফন্ট, রং ও লোগো মুহূর্তেই বদলাতে পারবেন।')));

  // Footer CTA
  const phone = (m.contact_phone || '').trim();
  const footer = h('footer', { class: 'c-footer' },
    h('div', null,
      h('h3', null, 'আজই ৫ মিনিটের লাইভ ডেমো দেখুন বা ট্রায়াল শুরু করুন'),
      h('p', null, 'বিকাশ বা ব্যাংক ট্রান্সফারের মাধ্যমে মাত্র ৫ মিনিটেই আপনার শপের অ্যাকাউন্ট ও Illustrator প্লাগ-ইন চালু করে দেওয়া হয়।')),
    phone
      ? h('div', { class: 'c-contact-pill' }, `যোগাযোগ / WhatsApp: ${phone}`)
      : h('div', { class: 'c-contact-pill' }, 'ডেমো ও অ্যাকাউন্টের জন্য ইনবক্স / কল করুন'));

  replace(sheetEl, hero, h('div', { class: 'c-body' }, setupBox, plansSection, seatsSection, trialBox, jobsSection, paygSection, whySection, footer));
}

createSyncBus((incoming) => {
  if (!incoming || typeof incoming !== 'object') return;
  model = { ...(model || {}), ...incoming };
  render(model);
  if (livePillEl) {
    livePillEl.textContent = 'লাইভ আপডেট হয়েছে ✓';
    livePillEl.className = 'p-pill is-good';
  }
});

createFeatureNamesSync((incoming) => {
  fn = incoming;
  if (model) render(model);
  if (livePillEl) {
    livePillEl.textContent = 'লাইভ আপডেট হয়েছে ✓';
    livePillEl.className = 'p-pill is-good';
  }
});

if (printBtn) {
  printBtn.addEventListener('click', () => window.print());
}

async function boot() {
  try {
    [model, fn] = await Promise.all([fetchPricingModel(), fetchFeatureNames()]);
    render(model);
  } catch (err) {
    replace(sheetEl, h('div', { style: 'padding:36px;text-align:center;color:#b91c1c;font-weight:600' },
      `প্রাইসিং পেজ লোড করা যায়নি: ${err.message}`));
  }
}

boot();
