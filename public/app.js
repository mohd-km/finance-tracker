const SYMBOLS = { INR: '₹', USD: '$', EUR: '€', GBP: '£', SGD: 'S$', AED: 'AED ', AUD: 'A$', CAD: 'C$', JPY: '¥' };
const LOCALES = { INR: 'en-IN', USD: 'en-US', EUR: 'en-US', GBP: 'en-GB', SGD: 'en-SG', AED: 'en-AE', AUD: 'en-AU', CAD: 'en-CA', JPY: 'ja-JP' };
const CURRENCY_STORAGE_KEY = 'mkm_finance_currency';
const COLORS = {
  Housing: '#1e3a5f',
  Utilities: '#0f766e',
  Software: '#0369a1',
  Subscriptions: '#b45309',
  Insurance: '#4b5563',
  Food: '#0f766e',
  Shopping: '#1e3a5f',
  Travel: '#0369a1',
  Health: '#15803d',
  Entertainment: '#b45309',
  Miscellaneous: '#78716c',
};

let currentView = null;
let currentMonth = '';
let displayCurrency = 'INR';

function loadSavedCurrency() {
  try {
    const saved = localStorage.getItem(CURRENCY_STORAGE_KEY);
    if (saved && SYMBOLS[saved]) return saved;
  } catch {
    // storage unavailable
  }
  return '';
}

function saveCurrency(code) {
  try {
    localStorage.setItem(CURRENCY_STORAGE_KEY, code);
  } catch {
    // ignore
  }
}

function syncCurrencyChrome() {
  const sym = SYMBOLS[displayCurrency] || '₹';
  const input = $('chat-input');
  if (input) {
    input.placeholder = `Ask about travel spend, 6-month trends, recurring bills, or type 'add ${sym}450 coffee'...`;
  }
  const addSym = $('add-currency-sym');
  if (addSym) addSym.textContent = sym.trim();
}

const $ = (id) => document.getElementById(id);

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtMoney(n) {
  const sym = SYMBOLS[displayCurrency] || '₹';
  const loc = LOCALES[displayCurrency] || 'en-IN';
  const val = Math.round(Number(n) || 0);
  return `${sym}${val.toLocaleString(loc)}`;
}

function fmtMonth(ym) {
  if (!ym || !ym.includes('-')) return ym || '';
  const [y, m] = ym.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, 1)).toLocaleString('en-IN', { month: 'short', year: 'numeric', timeZone: 'UTC' });
}

function showToast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.add('hidden'), 3200);
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...opts,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Request failed');
  return data;
}

function renderSummary(view) {
  const paidPct = view.totals.recurring > 0
    ? Math.round((view.totals.recurringPaid / view.totals.recurring) * 100)
    : 0;
  const prev = view.monthlyHistory[view.monthlyHistory.length - 2];
  const delta = prev ? view.totals.nonRecurring - prev.non_recurring : 0;
  const deltaLabel = prev
    ? `${delta >= 0 ? '+' : '-'}${fmtMoney(Math.abs(delta))} vs ${fmtMonth(prev.month)}`
    : '6-month trend active';

  $('summary-strip').innerHTML = `
    <div class="stat-tile">
      <div class="stat-label">Total Monthly Spend</div>
      <div class="stat-value">${fmtMoney(view.totals.combined)}</div>
      <div class="stat-sub">${fmtMonth(view.month)} combined</div>
    </div>
    <div class="stat-tile">
      <div class="stat-label">Recurring (Normalized)</div>
      <div class="stat-value">${fmtMoney(view.totals.recurring)}</div>
      <div class="stat-sub">${paidPct}% debit-matched</div>
    </div>
    <div class="stat-tile">
      <div class="stat-label">Non-Recurring</div>
      <div class="stat-value">${fmtMoney(view.totals.nonRecurring)}</div>
      <div class="stat-sub">${esc(deltaLabel)}</div>
    </div>
    <div class="stat-tile">
      <div class="stat-label">Transactions</div>
      <div class="stat-value">${view.transactions.length}</div>
      <div class="stat-sub">Deduplicated by message ID</div>
    </div>
  `;
}

function renderRecurring(view) {
  $('recurring-total').textContent = fmtMoney(view.totals.recurring);
  const groups = new Map();
  for (const item of view.recurring) {
    if (!groups.has(item.category)) groups.set(item.category, []);
    groups.get(item.category).push(item);
  }
  const html = [...groups.entries()].map(([cat, items], idx) => {
    const sum = items.reduce((s, x) => s + x.monthlyAmount, 0);
    const color = COLORS[cat] || '#334155';
    const rows = items.map((it) => `
      <div class="tx-row">
        <div class="tx-main">
          <div class="tx-name">${esc(it.name)}</div>
          <div class="tx-sub">
            <span class="badge badge-cycle">${esc(it.billingCycle)}</span>
            <span class="badge ${it.paid ? 'badge-paid' : 'badge-due'}">${it.paid ? 'Matched' : 'Expected'}</span>
            <span>${esc(it.priority)}</span>
            <span>${esc(it.account)}</span>
          </div>
        </div>
        <div class="tx-right">
          <span>${fmtMoney(it.monthlyAmount)}/mo</span>
          <button class="del-btn" data-edit-rec="${esc(it.id)}" title="Edit">✎</button>
          <button class="del-btn" data-del="${esc(it.id)}" title="Delete">×</button>
        </div>
      </div>
    `).join('');
    return `
      <details class="group-details" ${idx < 2 ? 'open' : ''}>
        <summary class="group-summary">
          <span class="group-left"><span class="dot" style="background:${color}"></span>${esc(cat)} <span class="group-meta">(${items.length})</span></span>
          <span>${fmtMoney(sum)}</span>
        </summary>
        <div class="group-rows">${rows}</div>
      </details>
    `;
  }).join('');
  $('recurring-list').innerHTML = html || '<p class="group-meta">No recurring items yet.</p>';
}

function renderNonRecurring(view) {
  $('nonrecurring-total').textContent = fmtMoney(view.totals.nonRecurring);
  const activeCats = view.nonRecurringCategories.filter((c) => c.count > 0);
  const html = activeCats.map((cat, idx) => {
    const color = COLORS[cat.key] || '#334155';
    const subEntries = Object.entries(cat.subcategories || {});
    const subBar = subEntries.length
      ? `<div class="sub-pills">${subEntries.map(([k, v]) => `<span class="sub-pill">${esc(k)}: ${fmtMoney(v)}</span>`).join('')}</div>`
      : '';
    const rows = cat.items.map((tx) => `
      <div class="tx-row">
        <div class="tx-main">
          <div class="tx-name">${esc(tx.merchant)}</div>
          <div class="tx-sub">
            <span>${esc(tx.date)}</span>
            ${tx.subcategory ? `<span class="badge badge-cycle">${esc(tx.subcategory)}</span>` : ''}
            <span>${esc(tx.account)}</span>
          </div>
        </div>
        <div class="tx-right">
          <span>${fmtMoney(tx.amount)}</span>
          <button class="del-btn" data-edit-tx="${esc(tx.id)}" title="Edit">✎</button>
          <button class="del-btn" data-del="${esc(tx.id)}" title="Delete">×</button>
        </div>
      </div>
    `).join('');
    return `
      <details class="group-details" ${idx < 2 ? 'open' : ''}>
        <summary class="group-summary">
          <span class="group-left"><span class="dot" style="background:${color}"></span>${esc(cat.label)} <span class="group-meta">(${cat.count})</span></span>
          <span>${fmtMoney(cat.total)}</span>
        </summary>
        <div class="group-rows">${subBar}${rows}</div>
      </details>
    `;
  }).join('');
  $('nonrecurring-list').innerHTML = html || '<p class="group-meta">No non-recurring spend recorded for this month.</p>';
}

function renderDonutSvg(segments, total) {
  const r = 42;
  const c = 2 * Math.PI * r;
  let offset = 0;
  const arcs = segments.filter((s) => s.value > 0).map((seg) => {
    const frac = total > 0 ? seg.value / total : 0;
    const len = frac * c;
    const el = `<circle cx="56" cy="56" r="${r}" fill="none" stroke="${seg.color}" stroke-width="14" stroke-dasharray="${len} ${c - len}" stroke-dashoffset="${-offset}" transform="rotate(-90 56 56)" />`;
    offset += len;
    return el;
  }).join('');
  return `
    <svg width="112" height="112" viewBox="0 0 112 112" aria-hidden="true">
      <circle cx="56" cy="56" r="${r}" fill="none" stroke="#f0f0ee" stroke-width="14" />
      ${arcs}
      <text x="56" y="60" text-anchor="middle" font-size="11" font-weight="700" fill="#111">${esc(fmtMoney(total))}</text>
    </svg>
  `;
}

function renderMomSvg(history) {
  const maxVal = Math.max(100, ...history.map((h) => Math.max(h.recurring, h.non_recurring)));
  const w = 640;
  const h = 175;
  const padL = 36;
  const padB = 26;
  const chartH = h - padB - 16;
  const groupW = (w - padL - 12) / history.length;

  const bars = history.map((item, i) => {
    const gx = padL + i * groupW + 10;
    const rH = Math.round((item.recurring / maxVal) * chartH);
    const nH = Math.round((item.non_recurring / maxVal) * chartH);
    const rY = 16 + chartH - rH;
    const nY = 16 + chartH - nH;
    return `
      <rect x="${gx}" y="${rY}" width="24" height="${rH}" rx="4" fill="#1e3a5f"><title>${esc(item.month)} Recurring: ${esc(fmtMoney(item.recurring))}</title></rect>
      <rect x="${gx + 28}" y="${nY}" width="24" height="${nH}" rx="4" fill="#0f766e"><title>${esc(item.month)} Non-Recurring: ${esc(fmtMoney(item.non_recurring))}</title></rect>
      <text x="${gx + 26}" y="${h - 8}" text-anchor="middle" font-size="11" fill="#666">${esc(item.month.slice(5))}/${esc(item.month.slice(2, 4))}</text>
    `;
  }).join('');

  return `
    <svg viewBox="0 0 ${w} ${h}" width="100%" height="175" role="img" aria-label="6-month comparison">
      <line x1="${padL}" y1="${16 + chartH}" x2="${w - 8}" y2="${16 + chartH}" stroke="#e5e5e3" />
      ${bars}
    </svg>
  `;
}

function renderDailySvg(daily) {
  const maxVal = Math.max(20, ...daily.map((d) => d.amount));
  const w = 640;
  const h = 135;
  const padB = 22;
  const chartH = h - padB - 12;
  const bw = (w - 16) / daily.length;

  const bars = daily.map((d, i) => {
    const bh = d.amount > 0 ? Math.max(3, Math.round((d.amount / maxVal) * chartH)) : 0;
    const x = 8 + i * bw;
    const y = 12 + chartH - bh;
    const label = (d.day === 1 || d.day % 5 === 0) ? `<text x="${x + bw / 2}" y="${h - 6}" text-anchor="middle" font-size="10" fill="#666">${d.day}</text>` : '';
    return `<rect x="${x + 1}" y="${y}" width="${Math.max(4, bw - 3)}" height="${bh}" rx="2" fill="#0f766e"><title>Day ${d.day}: ${esc(fmtMoney(d.amount))}</title></rect>${label}`;
  }).join('');

  return `
    <svg viewBox="0 0 ${w} ${h}" width="100%" height="135" role="img" aria-label="Daily spend breakdown">
      <line x1="8" y1="${12 + chartH}" x2="${w - 8}" y2="${12 + chartH}" stroke="#e5e5e3" />
      ${bars}
    </svg>
  `;
}

function renderStatsContent(view) {
  $('stats-title').textContent = `${fmtMonth(view.month)} Visual Stats`;

  const recMap = new Map();
  for (const r of view.recurring) {
    recMap.set(r.category, (recMap.get(r.category) || 0) + r.monthlyAmount);
  }
  const recSegs = [...recMap.entries()].map(([k, v]) => ({ label: k, value: Math.round(v), color: COLORS[k] || '#334155' }));
  const nrSegs = view.nonRecurringCategories.filter((c) => c.total > 0).map((c) => ({
    label: c.label,
    value: Math.round(c.total),
    color: COLORS[c.key] || '#334155',
  }));

  const st = view.stats || {};
  const recShare = st.recurringSharePct ?? (view.totals.combined > 0 ? Math.round((view.totals.recurring / view.totals.combined) * 100) : 0);
  const nrShare = st.nonRecurringSharePct ?? Math.max(0, 100 - recShare);
  const dailyAvg = st.dailyAverage ?? 0;
  const activeDays = st.activeSpendDays ?? 0;
  const peak = st.peakDay;
  const topCat = st.topCategory;
  const sixAvg = st.sixMonthAvgNonRecurring ?? 0;
  const momDelta = st.momDelta ?? 0;
  const cls = st.classification || { deterministic: 0, fallback: 0, manual: 0, deterministicPct: 100 };

  const legend = (segs) => segs.map((s) => `
    <div class="legend-row">
      <span class="legend-left"><span class="dot" style="background:${s.color}"></span>${esc(s.label)}</span>
      <strong>${fmtMoney(s.value)}</strong>
    </div>
  `).join('');

  $('stats-body').innerHTML = `
    <div class="stats-kpi-grid">
      <div class="stats-kpi">
        <div class="stat-label">Recurring / Variable</div>
        <div class="stats-kpi-val">${recShare}% / ${nrShare}%</div>
        <div class="stat-sub">Monthly spend split</div>
      </div>
      <div class="stats-kpi">
        <div class="stat-label">Daily Average</div>
        <div class="stats-kpi-val">${fmtMoney(dailyAvg)}</div>
        <div class="stat-sub">Across ${activeDays} active ${activeDays === 1 ? 'day' : 'days'}</div>
      </div>
      <div class="stats-kpi">
        <div class="stat-label">Peak Spend Day</div>
        <div class="stats-kpi-val">${peak ? fmtMoney(peak.amount) : '—'}</div>
        <div class="stat-sub">${peak ? `Day ${peak.day} of ${esc(fmtMonth(view.month))}` : 'No spend recorded'}</div>
      </div>
      <div class="stats-kpi">
        <div class="stat-label">Top Category</div>
        <div class="stats-kpi-val">${topCat ? esc(topCat.label) : '—'}</div>
        <div class="stat-sub">${topCat ? `${fmtMoney(topCat.total)} (${topCat.sharePct}%)` : 'No non-recurring spend'}</div>
      </div>
    </div>
    <div class="stats-footnote">
      <span><strong>6-mo non-recurring avg:</strong> ${fmtMoney(sixAvg)}/mo (${momDelta >= 0 ? '+' : '-'}${fmtMoney(Math.abs(momDelta))} MoM)</span>
      <span><strong>Classification:</strong> ${cls.deterministicPct}% deterministic (${cls.deterministic} rules/cache${cls.manual ? `, ${cls.manual} manual` : ''}${cls.fallback ? `, ${cls.fallback} fallback` : ''})</span>
    </div>
    <div class="charts-grid">
      <div class="chart-box">
        <div class="chart-title">Recurring by Category</div>
        <div class="donut-wrap">${renderDonutSvg(recSegs, view.totals.recurring)}<div class="legend">${legend(recSegs)}</div></div>
      </div>
      <div class="chart-box">
        <div class="chart-title">Non-Recurring by Category</div>
        <div class="donut-wrap">${renderDonutSvg(nrSegs, view.totals.nonRecurring)}<div class="legend">${legend(nrSegs)}</div></div>
      </div>
    </div>
    <div class="chart-box" style="margin-bottom:16px">
      <div class="chart-title">6-Month Comparison (Navy: Recurring · Teal: Non-Recurring)</div>
      ${renderMomSvg(view.monthlyHistory)}
    </div>
    <div class="chart-box">
      <div class="chart-title">Daily Non-Recurring Spend (${esc(fmtMonth(view.month))})</div>
      ${renderDailySvg(view.dailyNonRecurring)}
    </div>
  `;
}

function openStatsModal() {
  if (!currentView) return;
  renderStatsContent(currentView);
  $('stats-dialog').showModal();
}

function populateAddAccounts() {
  const accs = currentView?.accounts || ['Savings Bank *4012', 'Credit Card *7821', 'UPI / Cash'];
  $('add-account').innerHTML = accs.map((a) => `<option value="${esc(a)}">${esc(a)}</option>`).join('');
}

function populateAddSubcategories() {
  const isRec = $('add-kind').value === 'recurring';
  const cat = $('add-category').value;
  $('add-sub-label').textContent = isRec ? 'Preset Item' : 'Subcategory';
  if (isRec) {
    const items = (currentView?.recurring || []).filter((r) => r.category === cat).map((r) => r.name);
    const opts = ['<option value="__custom__">Custom item...</option>', ...items.map((n) => `<option value="${esc(n)}">${esc(n)}</option>`)];
    $('add-subcategory').innerHTML = opts.join('');
    $('add-name-wrap').classList.remove('hidden');
  } else {
    const spec = (currentView?.nonRecurringSpecs || []).find((s) => s.key === cat);
    const subs = (spec?.subcategories || []).map((s) => s.key);
    if (subs.length) {
      $('add-subcategory').innerHTML = subs.map((s) => `<option value="${esc(s)}">${esc(s)}</option>`).join('');
    } else {
      $('add-subcategory').innerHTML = '<option value="">General</option>';
    }
    $('add-name-wrap').classList.remove('hidden');
  }
}

function populateAddCategories() {
  const isRec = $('add-kind').value === 'recurring';
  $('add-rec-fields').classList.toggle('hidden', !isRec);
  $('add-nr-fields').classList.toggle('hidden', isRec);
  $('add-currency-sym').textContent = SYMBOLS[displayCurrency] || '₹';
  if (isRec) {
    const cats = currentView?.recurringCategories || ['Housing', 'Utilities', 'Software', 'Subscriptions', 'Insurance'];
    $('add-category').innerHTML = cats.map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join('');
  } else {
    const specs = currentView?.nonRecurringSpecs || [];
    $('add-category').innerHTML = specs.map((s) => `<option value="${esc(s.key)}">${esc(s.label)}</option>`).join('');
  }
  populateAddSubcategories();
}

function openAddModal(editItem = null, kind = 'non-recurring') {
  populateAddAccounts();
  $('add-edit-id').value = editItem ? editItem.id : '';
  $('add-dialog-title').textContent = editItem ? 'Edit Expense' : 'Add Expense';
  $('add-submit-btn').textContent = editItem ? 'Update Entry' : 'Save to Ledger';
  $('add-kind').value = kind;
  $('add-kind').disabled = Boolean(editItem);
  populateAddCategories();

  if (editItem) {
    $('add-amount').value = String(editItem.amount);
    $('add-category').value = editItem.category || $('add-category').value;
    populateAddSubcategories();
    if (kind === 'recurring') {
      $('add-name').value = editItem.name || '';
      $('add-cycle').value = editItem.billingCycle || 'monthly';
      $('add-priority').value = editItem.priority || 'essential';
    } else {
      $('add-name').value = editItem.merchant || '';
      $('add-date').value = editItem.date || `${currentMonth}-07`;
      if (editItem.subcategory) $('add-subcategory').value = editItem.subcategory;
      if (editItem.account) $('add-account').value = editItem.account;
    }
  } else {
    $('add-name').value = '';
    $('add-amount').value = '';
    $('add-date').value = `${currentMonth || '2026-12'}-07`;
  }
  $('add-dialog').showModal();
}

function renderAll(view) {
  currentView = view;
  currentMonth = view.month;
  $('month-label').textContent = fmtMonth(view.month);
  syncCurrencyChrome();
  renderSummary(view);
  renderRecurring(view);
  renderNonRecurring(view);
  if ($('stats-dialog').open) renderStatsContent(view);

  document.querySelectorAll('[data-del]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.getAttribute('data-del');
      const res = await api(`/api/finance/items/${encodeURIComponent(id)}?month=${encodeURIComponent(currentMonth)}`, { method: 'DELETE' });
      renderAll(res.view);
      showToast('Item removed from ledger');
    });
  });

  document.querySelectorAll('[data-edit-rec]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const item = view.recurring.find((x) => x.id === btn.getAttribute('data-edit-rec'));
      if (item) openAddModal(item, 'recurring');
    });
  });

  document.querySelectorAll('[data-edit-tx]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const item = view.transactions.find((x) => x.id === btn.getAttribute('data-edit-tx'));
      if (item) openAddModal(item, 'non-recurring');
    });
  });
}

async function loadMonth(ym = '') {
  const q = ym ? `?month=${encodeURIComponent(ym)}` : '';
  const view = await api(`/api/finance${q}`);
  if (!currentView) {
    const saved = loadSavedCurrency();
    displayCurrency = saved || (view.currency && SYMBOLS[view.currency] ? view.currency : 'INR');
    $('currency-select').value = displayCurrency;
  }
  renderAll(view);
}

function stepMonth(delta) {
  if (!currentView) return;
  const idx = currentView.availableMonths.indexOf(currentMonth);
  const next = currentView.availableMonths[idx + delta];
  if (next) loadMonth(next);
}

$('prev-month').addEventListener('click', () => stepMonth(-1));
$('next-month').addEventListener('click', () => stepMonth(1));
$('currency-select').addEventListener('change', async (e) => {
  displayCurrency = e.target.value;
  saveCurrency(displayCurrency);
  syncCurrencyChrome();
  if (currentView) renderAll(currentView);
  try {
    await api('/api/finance/settings', {
      method: 'PATCH',
      body: JSON.stringify({ currency: displayCurrency, month: currentMonth }),
    });
  } catch {
    // localStorage still persists display currency
  }
});
$('stats-btn').addEventListener('click', openStatsModal);
$('fab-add').addEventListener('click', () => openAddModal(null, 'non-recurring'));

document.querySelectorAll('[data-close]').forEach((btn) => {
  btn.addEventListener('click', () => $(btn.getAttribute('data-close')).close());
});

$('add-kind').addEventListener('change', populateAddCategories);
$('add-category').addEventListener('change', populateAddSubcategories);
$('add-subcategory').addEventListener('change', () => {
  if ($('add-kind').value === 'recurring' && $('add-subcategory').value !== '__custom__') {
    $('add-name').value = $('add-subcategory').value;
  }
});

$('add-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const editId = $('add-edit-id').value;
  const kind = $('add-kind').value;
  const payload = {
    kind,
    name: $('add-name').value.trim(),
    merchant: $('add-name').value.trim(),
    amount: Number($('add-amount').value),
    date: $('add-date').value,
    category: $('add-category').value,
    subcategory: kind === 'non-recurring' ? $('add-subcategory').value : '',
    account: $('add-account').value,
    billingCycle: $('add-cycle').value,
    priority: $('add-priority').value,
    month: currentMonth,
  };
  const res = editId
    ? await api(`/api/finance/items/${encodeURIComponent(editId)}`, { method: 'PATCH', body: JSON.stringify(payload) })
    : await api('/api/finance/items', { method: 'POST', body: JSON.stringify(payload) });
  renderAll(res.view);
  $('add-dialog').close();
  showToast(editId ? `Updated ${payload.name}` : `Saved ${payload.name}`);
});

$('refresh-btn').addEventListener('click', async () => {
  const btn = $('refresh-btn');
  btn.classList.add('spinning');
  try {
    const [res] = await Promise.all([
      api(`/api/finance/refresh?month=${encodeURIComponent(currentMonth)}`, { method: 'POST' }),
      new Promise((r) => setTimeout(r, 700)),
    ]);
    renderAll(res.view);
    const { added, matchedRecurring } = res.report;
    const msg = added.length || matchedRecurring.length
      ? `Ledger refreshed: ${added.length} new, ${matchedRecurring.length} recurring matched`
      : 'Ledger up to date';
    showToast(msg);
  } finally {
    btn.classList.remove('spinning');
  }
});

$('chat-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const q = $('chat-input').value.trim();
  if (!q) return;
  $('chat-input').value = '';
  const thread = $('chat-thread');
  thread.classList.remove('hidden');
  thread.innerHTML += `<div class="chat-msg chat-user">${esc(q)}</div>`;
  const res = await api('/api/finance/chat', {
    method: 'POST',
    body: JSON.stringify({ question: q, month: currentMonth, currency: displayCurrency }),
  });
  thread.innerHTML += `<div class="chat-msg chat-bot">${esc(res.reply)}</div>`;
  thread.scrollTop = thread.scrollHeight;
  if (res.view) renderAll(res.view);
});

loadMonth();
