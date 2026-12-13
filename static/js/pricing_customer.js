/* Customer-facing natural-Bangla pricing brochure (/pricing-customer).
   Loads live numbers from /api/admin/pricing-model and updates in real time
   whenever any price or setting changes in /pricing-partner. */

import {
  computeMetrics,
  createSyncBus,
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

function bnRoundPct(val) {
  const r = Math.round(val * 10) / 10;
  return `${toBnDigits(Number.isInteger(r) ? String(r) : r.toFixed(1))}%`;
}

function approxPanels(tokens, avgTk) {
  if (!tokens || !avgTk || avgTk <= 0) return 0;
  return Math.round(tokens / avgTk);
}

function render(m) {
  const x = computeMetrics(m);
  const separateTotal = (Number(m.ai_price) || 0) + (Number(m.nnt_price) || 0);
  const savings = separateTotal - (Number(m.combo_price) || 0);

  const comboPanels = approxPanels(m.combo_tokens, x.avgTokensPerPanel);
  const aiPanels = approxPanels(m.ai_tokens, x.avgTokensPerPanel);
  const trialSets = m.job_3_panels > 0 ? Math.floor(m.trial_tokens / m.job_3_panels) : 0;
  const trialPanels = approxPanels(m.trial_tokens, x.avgTokensPerPanel);
  const month1AfterCredit = Math.max(0, (Number(m.combo_price) || 0) - (Number(m.trial_price) || 0));

  const j1 = Number(m.job_1_panel) || 0;
  const j2 = Number(m.job_2_panels) || 0;
  const j3 = Number(m.job_3_panels) || 0;
  const d2 = j1 > 0 ? Math.max(0, (1 - j2 / (2 * j1)) * 100) : 0;
  const d3 = j1 > 0 ? Math.max(0, (1 - j3 / (3 * j1)) * 100) : 0;

  const paygPacks = [
    { name: 'স্টার্টার টোকেন', tokens: m.payg_starter_tokens, price: m.payg_starter_price },
    { name: 'গ্রোথ টোকেন', tokens: m.payg_growth_tokens, price: m.payg_growth_price },
    { name: 'ফ্যাক্টরি টোকেন', tokens: m.payg_factory_tokens, price: m.payg_factory_price },
  ];

  // Hero
  const hero = h('section', { class: 'c-hero' },
    h('div', { class: 'c-hero-badge' }, 'Design Solutions · Adobe Illustrator প্লাগ-ইন ও ওয়েব অ্যাপ'),
    h('h1', null, 'জার্সি ডিজাইন থেকে প্রিন্ট-রেডি ফাইল — ২ ঘণ্টার কাজ এখন ২ মিনিটে'),
    h('p', null,
      'কাস্টমারের দেওয়া যেকোনো ছবি থেকে সরাসরি প্রিন্ট-রেডি ফ্রন্ট, ব্যাক ও স্লিভ বানান। '
      + 'আর টিমের সব প্লেয়ারের নাম-নাম্বার ও সাইজ লেআউট রেডি করুন সরাসরি Adobe Illustrator-এ।'),
    h('div', { class: 'c-trust' },
      h('span', { class: 'c-trust-chip' }, '✓ এডিটেবল ভেক্টর EPS ও Raster EPS'),
      h('span', { class: 'c-trust-chip' }, '✓ সরাসরি Illustrator-এ নাম-নাম্বার ও সাইজ লেআউট'),
      h('span', { class: 'c-trust-chip' }, '✓ ফেইলড প্যানেলে কোনো টোকেন কাটে না')));

  // Trial Spotlight
  const trialBox = h('section', { class: 'c-trial' },
    h('div', null,
      h('span', { class: 'c-trial-tag' }, 'নতুন শপ ও ফ্যাক্টরির জন্য স্পেশাল ট্রায়াল · একবার মাত্র'),
      h('h2', null, `আগে নিজের কাজের ওপর যাচাই করে নিন — মাত্র ${fmtTaka(m.trial_price, true)}`),
      h('p', { class: 'c-trial-desc' },
        `পাচ্ছেন ${fmtInt(m.trial_tokens, true)} টোকেন`
        + (trialSets > 0 ? ` (${fmtInt(trialSets, true)}টি ফুল জার্সি সেট বা প্রায় ${fmtInt(trialPanels, true)}টি প্যানেল)` : '')
        + ` এবং টানা ${fmtInt(m.trial_days, true)} দিন আনলিমিটেড নাম-নাম্বার টুল ব্যবহারের সুযোগ।`)),
    h('div', { class: 'c-trial-price-box' },
      h('div', { class: 'c-trial-amount' }, fmtTaka(m.trial_price, true)),
      h('div', { class: 'c-trial-once' }, `${fmtInt(m.trial_tokens, true)} টোকেন + ${fmtInt(m.trial_days, true)} দিন NNT`)),
    m.trial_upgrade_credit
      ? h('div', { class: 'c-trial-hook' },
        `★ স্পেশাল বোনাস: ${fmtInt(m.trial_days, true)} দিনের মধ্যে অল-ইন-ওয়ান কম্বো (${fmtTaka(m.combo_price, true)}) নিলে `
        + `ট্রায়ালের ${fmtTaka(m.trial_price, true)} পুরোটা প্রথম মাসের বিলে অ্যাডজাস্ট হয়ে যাবে — `
        + `অর্থাৎ প্রথম মাসে দিতে হবে মাত্র ${fmtTaka(month1AfterCredit, true)}!`)
      : null);

  // 3 Monthly Plans
  const nntCard = h('article', { class: 'c-plan' },
    h('span', { class: 'c-plan-badge' }, 'শুধু নাম-নাম্বার টুল'),
    h('h3', null, 'নাম-নাম্বার প্রো'),
    h('p', { class: 'c-plan-sub' }, 'যাঁদের নিজস্ব ডিজাইনার আছে, কিন্তু প্রতি অর্ডারে নাম-নাম্বার ও সাইজ বসাতে অনেক সময় চলে যায়।'),
    h('div', { class: 'c-plan-price' },
      h('span', { class: 'c-plan-amount' }, fmtTaka(m.nnt_price, true)),
      h('span', { class: 'c-plan-per' }, '/ মাস (ফিক্সড)')),
    h('ul', { class: 'c-plan-list' },
      h('li', null, h('strong', null, 'আনলিমিটেড নাম-নাম্বার ও সাইজ লেআউট'), ' — যত ইচ্ছা টিম অর্ডার'),
      h('li', null, 'সরাসরি ', h('strong', null, 'Adobe Illustrator প্লাগ-ইন'), ' ও ওয়েব ভার্সন'),
      h('li', null, `এলোমেলো WhatsApp লিস্ট অটো-রিড (মাসে ${fmtInt(m.nnt_fair_reads, true)} বার পর্যন্ত)`),
      h('li', null, 'বাংলা ও ইংরেজি নাম্বার, লম্বা নাম অটো-ফিট এবং নিজস্ব সাইজ চার্ট'),
      h('li', null, '১টি শপ / ডিজাইনার কম্পিউটারের জন্য'),
      h('li', { class: 'is-off' }, 'প্যাটার্নসিয়ার ও টেক্সট-টু-ডিজাইন এই প্যাকে নেই')));

  const comboCard = h('article', { class: 'c-plan is-featured' },
    h('span', { class: 'c-plan-badge' }, '★ সবচেয়ে জনপ্রিয় · বেস্ট ভ্যালু'),
    h('h3', null, 'অল-ইন-ওয়ান কম্বো'),
    h('p', { class: 'c-plan-sub' }, 'এক প্যাকেজেই পুরো জার্সি ফ্যাক্টরির ডিজাইন ও প্রোডাকশন সমাধান — সব ৩টি টুল একসাথে।'),
    h('div', { class: 'c-plan-price' },
      h('span', { class: 'c-plan-amount' }, fmtTaka(m.combo_price, true)),
      h('span', { class: 'c-plan-per' }, '/ মাস')),
    savings > 0
      ? h('div', { class: 'c-plan-save' }, `আলাদা নিলে ${fmtTaka(separateTotal, true)} — কম্বোতে ${fmtTaka(savings, true)} সাশ্রয়!`)
      : null,
    h('ul', { class: 'c-plan-list' },
      h('li', null, h('strong', null, 'সব ৩টি টুল:'), ' প্যাটার্নসিয়ার + টেক্সট-টু-ডিজাইন + আনলিমিটেড নাম-নাম্বার টুল'),
      h('li', null, h('strong', null, `${fmtInt(m.combo_tokens, true)} টোকেন / মাস`), ` (প্রায় ${fmtInt(comboPanels, true)}টি প্রিন্ট-রেডি প্যানেল)`),
      h('li', null, h('strong', null, 'আনলিমিটেড নাম-নাম্বার টুল'), ' — সরাসরি Illustrator প্লাগ-ইনসহ'),
      h('li', null, h('strong', null, 'নিজস্ব ব্র্যান্ডেড পোর্টাল একদম ফ্রি'), ' (আপনার শপের নাম ও লোগোসহ)'),
      m.combo_rollover > 0
        ? h('li', null, `রিনিউ করলে অব্যবহৃত ${fmtInt(m.combo_rollover, true)} টোকেন পর্যন্ত পরের মাসে যোগ হবে`)
        : null,
      h('li', null, `বাড়তি টোকেন লাগলে স্পেশাল মেম্বার রেট: মাত্র ${fmtTaka(m.combo_extra_per_100, true)} / ১০০ টোকেন`)));

  const aiCard = h('article', { class: 'c-plan' },
    h('span', { class: 'c-plan-badge' }, 'প্যাটার্নসিয়ার + টেক্সট-টু-ডিজাইন'),
    h('h3', null, 'ডিজাইন স্টুডিও প্যাক'),
    h('p', { class: 'c-plan-sub' }, 'কাস্টমারের ছবি থেকে প্রিন্ট-রেডি প্যানেল ও কথা লিখে একদম নতুন জার্সি ডিজাইন বানানোর জন্য।'),
    h('div', { class: 'c-plan-price' },
      h('span', { class: 'c-plan-amount' }, fmtTaka(m.ai_price, true)),
      h('span', { class: 'c-plan-per' }, '/ মাস')),
    h('ul', { class: 'c-plan-list' },
      h('li', null, h('strong', null, `${fmtInt(m.ai_tokens, true)} টোকেন / মাস`), ` (প্রায় ${fmtInt(aiPanels, true)}টি প্রিন্ট-রেডি প্যানেল)`),
      h('li', null, 'ছবি থেকে হাই-কোয়ালিটি ফ্রন্ট, ব্যাক ও স্লিভ (ভেক্টর EPS ও Raster EPS)'),
      h('li', null, 'টেক্সট-টু-ডিজাইন চ্যাট দিয়ে একদম নতুন কনসেপ্ট তৈরি ও এডিট'),
      h('li', null, 'Adobe Illustrator প্লাগ-ইন ও ওয়েব অ্যাপ — দুটোই ব্যবহারযোগ্য'),
      h('li', null, `বাড়তি টোকেন রেট: ${fmtTaka(m.ai_extra_per_100, true)} / ১০০ টোকেন`),
      h('li', { class: 'is-off' }, 'নাম-নাম্বার টুল এই প্যাকে নেই')));

  const plansSection = h('section', null,
    h('div', { class: 'c-sec-head' },
      h('h2', null, 'মাসিক প্যাকেজসমূহ'),
      h('p', null, 'আপনার ফ্যাক্টরি বা শপের কাজের ধরন অনুযায়ী সেরা প্যাকেজটি বেছে নিন')),
    h('div', { class: 'c-plans' }, nntCard, comboCard, aiCard));

  // Per-job multi-panel discount
  const jobsSection = h('section', { class: 'c-box' },
    h('h2', null, 'একসাথে বেশি প্যানেল বানালে টোকেন খরচ আরও কম'),
    h('p', { class: 'c-box-sub' }, 'একই জবে একসাথে ২টি বা পুরো ৩টি প্যানেল বানালে স্বয়ংক্রিয়ভাবে ডিসকাউন্ট পাবেন:'),
    h('div', { class: 'c-jobs-grid' },
      h('div', { class: 'c-job-card' },
        h('div', { class: 'c-job-title' }, '১টি প্যানেল'),
        h('div', { class: 'c-job-tokens' }, `${fmtInt(j1, true)} টোকেন`),
        h('div', { class: 'c-job-desc' }, 'যেকোনো একটি — ফ্রন্ট, ব্যাক অথবা স্লিভ')),
      h('div', { class: 'c-job-card' },
        h('div', { class: 'c-job-title' }, 'একসাথে ২টি প্যানেল'),
        h('div', { class: 'c-job-tokens' }, `${fmtInt(j2, true)} টোকেন`),
        h('div', { class: 'c-job-desc' }, 'যেমন: ফ্রন্ট + স্লিভ বা ফ্রন্ট + আলাদা ব্যাক'),
        d2 > 0 ? h('span', { class: 'c-job-badge' }, `${bnRoundPct(d2)} সাশ্রয়`) : null),
      h('div', { class: 'c-job-card' },
        h('div', { class: 'c-job-title' }, 'পুরো সেট (৩টি প্যানেল)'),
        h('div', { class: 'c-job-tokens' }, `${fmtInt(j3, true)} টোকেন`),
        h('div', { class: 'c-job-desc' }, 'ফ্রন্ট + আলাদা ব্যাক + স্লিভ একসাথে'),
        d3 > 0 ? h('span', { class: 'c-job-badge' }, `${bnRoundPct(d3)} সাশ্রয়`) : null),
      h('div', { class: 'c-job-card is-free' },
        h('div', { class: 'c-job-title' }, 'ফ্রন্টের কপি / মিরর ব্যাক'),
        h('div', { class: 'c-job-tokens' }, 'একদম ফ্রি'),
        h('div', { class: 'c-job-desc' }, 'ব্যাক যদি ফ্রন্টের মতোই হয় — ০ টোকেন!'))),
    h('p', { class: 'c-box-foot' },
      `• কোনো প্যানেল ফেইল করলে ১ টোকেনও কাটা যাবে না।  `
      + `• টেক্সট-টু-ডিজাইনে প্রতিটি নতুন ডিজাইন: ${fmtInt(m.job_design_msg, true)} টোকেন।`));

  // PAYG extra packs
  const paygSection = h('section', { class: 'c-box' },
    h('h2', null, 'মাসিক প্যাক ছাড়া শুধু টোকেন কিনতে চাইলে'),
    h('p', { class: 'c-box-sub' }, 'যখন যতটুকু কাজ, শুধু ততটুকু টোকেন নিয়ে প্যাটার্নসিয়ার ও টেক্সট-টু-ডিজাইন ব্যবহার করুন (নাম-নাম্বার টুল ছাড়া):'),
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
      h('h3', null, 'কম খরচে ৩ গুণ বেশি অর্ডার ডেলিভারি'),
      h('p', null, 'একজন জুনিয়র ডিজাইনারের মাসিক বেতনের চার ভাগের এক ভাগেই আপনার টিম দিনে ৩ গুণ বেশি জার্সি রেডি করতে পারবে।')),
    h('div', { class: 'c-why' },
      h('h3', null, 'নাম-নাম্বার ও সাইজ ভুলের ঝামেলা শেষ'),
      h('p', null, 'হাতে টাইপ করার ভুল কমে যাবে — লম্বা নাম অটো ফিট হয়ে সব সাইজের সঠিক লেআউটে সরাসরি প্রিন্ট ফাইল তৈরি হবে।')),
    h('div', { class: 'c-why' },
      h('h3', null, 'সরাসরি Adobe Illustrator-এ কাজ'),
      h('p', null, 'আউটপুট পাবেন এডিটেবল EPS ও PDF-এ — আপনার ডিজাইনার নিজের পছন্দমতো ফন্ট, রং ও লোগো মুহূর্তেই বদলাতে পারবেন।')));

  // Footer CTA
  const phone = (m.contact_phone || '').trim();
  const footer = h('footer', { class: 'c-footer' },
    h('div', null,
      h('h3', null, 'আজই ৫ মিনিটের লাইভ ডেমো দেখুন বা ট্রায়াল শুরু করুন'),
      h('p', null, 'বিকাশ বা ব্যাংক ট্রান্সফারের মাধ্যমে মাত্র ৫ মিনিটেই আপনার শপের অ্যাকাউন্ট ও Illustrator প্লাগ-ইন চালু করে দেওয়া হয়।')),
    phone
      ? h('div', { class: 'c-contact-pill' }, `যোগাযোগ / WhatsApp: ${phone}`)
      : h('div', { class: 'c-contact-pill' }, 'ডেমো ও অ্যাকাউন্টের জন্য ইনবক্স / কল করুন'));

  replace(sheetEl, hero, h('div', { class: 'c-body' }, trialBox, plansSection, jobsSection, paygSection, whySection, footer));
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

if (printBtn) {
  printBtn.addEventListener('click', () => window.print());
}

async function boot() {
  try {
    model = await fetchPricingModel();
    render(model);
  } catch (err) {
    replace(sheetEl, h('div', { style: 'padding:36px;text-align:center;color:#b91c1c;font-weight:600' },
      `প্রাইসিং পেজ লোড করা যায়নি: ${err.message}`));
  }
}

boot();
