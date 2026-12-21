const SYMBOLS = { INR: '₹', USD: '$', EUR: '€', GBP: '£', SGD: 'S$', AED: 'AED ', AUD: 'A$', CAD: 'C$', JPY: '¥' };
const LOCALES = { INR: 'en-IN', USD: 'en-US', EUR: 'en-US', GBP: 'en-GB', SGD: 'en-SG', AED: 'en-AE', AUD: 'en-AU', CAD: 'en-CA', JPY: 'ja-JP' };
const CURRENCY_STORAGE_KEY = 'mkm_finance_currency';
const TIER_STORAGE_KEY = 'mkm_finance_ie_tier';
const COLORS = {
  Housing: '#1e3a5f',
  Utilities: '#0f766e',
  Software: '#0369a1',
  Subscriptions: '#b45309',
  Insurance: '#4b5563',
  digital: '#0369a1',
  shopping: '#1e3a5f',
  food: '#0f766e',
  travel: '#0d9488',
  health: '#15803d',
  house: '#92400e',
  education: '#4338ca',
  entertainment: '#b45309',
  transfer: '#78716c',
};

let currentView = null;
let currentMonth = '';
let currentTag = 'all';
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
    input.placeholder = `Ask about travel spend, budgets, or type 'add ${sym}450 coffee'...`;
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

function fmtUpdated(iso) {
  if (!iso) return 'Last updated: not refreshed yet';
  try {
    const dt = new Date(iso);
    if (Number.isNaN(dt.getTime())) return 'Last updated: just now';
    const label = dt.toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    return `Last updated: ${label}`;
  } catch {
    return 'Last updated: just now';
  }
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
  const recDaily = view.totals.recurringDailyAllocation ?? Math.round(view.totals.recurring / 30);
  const totalDaily = view.totals.dailyAllocation ?? Math.round(recDaily + (view.totals.nonRecurring / (view.totals.daysInMonth || 30)));
  const enrichedCount = view.stats?.classification?.enriched || 0;

  $('summary-strip').innerHTML = `
    <div class="stat-tile">
      <div class="stat-label">Total Monthly Spend</div>
      <div class="stat-value">${fmtMoney(view.totals.combined)}</div>
      <div class="stat-sub">${fmtMoney(totalDaily)}/day allocation · ${fmtMonth(view.month)}</div>
    </div>
    <div class="stat-tile">
      <div class="stat-label">Recurring (Allocated)</div>
      <div class="stat-value">${fmtMoney(view.totals.recurring)}</div>
      <div class="stat-sub">${fmtMoney(recDaily)}/day · ${paidPct}% matched</div>
    </div>
    <div class="stat-tile">
      <div class="stat-label">Non-Recurring</div>
      <div class="stat-value">${fmtMoney(view.totals.nonRecurring)}</div>
      <div class="stat-sub">${esc(deltaLabel)}</div>
    </div>
    <div class="stat-tile">
      <div class="stat-label">Transactions</div>
      <div class="stat-value">${view.transactions.length}</div>
      <div class="stat-sub">${enrichedCount ? `${enrichedCount} receipt-enriched · deduped` : 'Deduplicated by message ID'}</div>
    </div>
  `;

  const lu = $('last-updated');
  if (lu) lu.textContent = fmtUpdated(view.lastUpdated || view.lastRefresh);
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
    const rows = items.map((it) => {
      const tag = it.tag === 'family' ? 'family' : 'personal';
      const daily = it.dailyAllocation ?? Math.round(it.monthlyAmount / 30);
      return `
      <div class="tx-row">
        <div class="tx-main">
          <div class="tx-name">${esc(it.name)}</div>
          <div class="tx-sub">
            <span class="badge badge-cat">${esc(it.billingCycle)}</span>
            <span class="badge ${it.paid ? 'badge-paid' : 'badge-due'}">${it.paid ? 'Matched' : 'Expected'}</span>
            <span class="badge ${tag === 'family' ? 'badge-tag-family' : 'badge-tag'}">${esc(tag)}</span>
            <span>${esc(it.priority)}</span>
            <span>${esc(it.account)}</span>
          </div>
        </div>
        <div class="tx-right">
          <span>${fmtMoney(it.monthlyAmount)}/mo <span class="tx-alloc">(${fmtMoney(daily)}/d)</span></span>
          <button class="del-btn" data-edit-rec="${esc(it.id)}" title="Edit">Edit</button>
          <button class="del-btn" data-del="${esc(it.id)}" title="Delete">×</button>
        </div>
      </div>
    `;
    }).join('');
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
  $('recurring-list').innerHTML = html || '<p class="group-meta">No recurring items match this filter.</p>';
}

function renderNonRecurring(view) {
  $('nonrecurring-total').textContent = fmtMoney(view.totals.nonRecurring);
  const activeCats = view.nonRecurringCategories.filter((c) => c.count > 0);
  const html = activeCats.map((cat, idx) => {
    const color = COLORS[cat.key] || '#334155';
    const subEntries = Object.entries(cat.subcategories || {}).filter(([, v]) => v > 0);
    const subBar = subEntries.length
      ? `<div class="sub-pills">${subEntries.map(([k, v]) => `<span class="sub-pill">${esc(k)}: ${fmtMoney(v)}</span>`).join('')}</div>`
      : '';
    const rows = cat.items.map((tx) => {
      const tag = tx.tag === 'family' ? 'family' : 'personal';
      const title = tx.item ? `${tx.merchant} · ${tx.item}` : tx.merchant;
      return `
      <div class="tx-row">
        <div class="tx-main">
          <div class="tx-name">${esc(title)}</div>
          <div class="tx-sub">
            <span>${esc(tx.date)}</span>
            ${tx.subcategory ? `<span class="badge badge-cat">${esc(tx.subcategory)}</span>` : ''}
            <span class="badge ${tag === 'family' ? 'badge-tag-family' : 'badge-tag'}">${esc(tag)}</span>
            ${tx.enriched_by ? `<span class="badge badge-enriched">${esc(tx.enriched_by)}</span>` : ''}
            <span>${esc(tx.account)}</span>
          </div>
        </div>
        <div class="tx-right">
          <span>${tx.direction === 'refund' ? '-' : ''}${fmtMoney(tx.amount)}</span>
          <button class="del-btn" data-edit-tx="${esc(tx.id)}" title="Edit">Edit</button>
          <button class="del-btn" data-del="${esc(tx.id)}" title="Delete">×</button>
        </div>
      </div>
    `;
    }).join('');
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
  $('nonrecurring-list').innerHTML = html || '<p class="group-meta">No non-recurring spend matches this filter.</p>';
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
  const h = 185;
  const padL = 56;
  const padB = 26;
  const padT = 16;
  const chartH = h - padB - padT;
  const groupW = (w - padL - 12) / history.length;

  const gridLines = [0, 0.5, 1].map((frac) => {
    const y = padT + Math.round(chartH * (1 - frac));
    const val = Math.round(maxVal * frac);
    return `
      <line x1="${padL}" y1="${y}" x2="${w - 8}" y2="${y}" stroke="${frac === 0 ? '#d4d4d0' : '#ecece9'}" stroke-dasharray="${frac === 0 ? '' : '3 3'}" />
      <text x="${padL - 8}" y="${y + 4}" text-anchor="end" font-size="10" fill="#666">${esc(fmtMoney(val))}</text>
    `;
  }).join('');

  const bars = history.map((item, i) => {
    const gx = padL + i * groupW + 10;
    const rH = Math.round((item.recurring / maxVal) * chartH);
    const nH = Math.round((item.non_recurring / maxVal) * chartH);
    const rY = padT + chartH - rH;
    const nY = padT + chartH - nH;
    return `
      <rect x="${gx}" y="${rY}" width="22" height="${rH}" rx="4" fill="#1e3a5f"><title>${esc(item.month)} Recurring: ${esc(fmtMoney(item.recurring))}</title></rect>
      <rect x="${gx + 26}" y="${nY}" width="22" height="${nH}" rx="4" fill="#0f766e"><title>${esc(item.month)} Non-Recurring: ${esc(fmtMoney(item.non_recurring))}</title></rect>
      <text x="${gx + 24}" y="${h - 8}" text-anchor="middle" font-size="11" fill="#666">${esc(item.month.slice(5))}/${esc(item.month.slice(2, 4))}</text>
    `;
  }).join('');

  return `
    <svg viewBox="0 0 ${w} ${h}" width="100%" height="185" role="img" aria-label="6-month comparison">
      ${gridLines}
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
  const dailyAlloc = st.totalDailyAllocation ?? view.totals.dailyAllocation ?? 0;
  const recDaily = st.recurringDailyAllocation ?? view.totals.recurringDailyAllocation ?? 0;
  const peak = st.peakDay;
  const topCat = st.topCategory;
  const sixAvg = st.sixMonthAvgNonRecurring ?? 0;
  const momDelta = st.momDelta ?? 0;
  const cls = st.classification || { deterministic: 0, enriched: 0, fallback: 0, manual: 0, deterministicPct: 100 };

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
        <div class="stat-label">Daily Allocation</div>
        <div class="stats-kpi-val">${fmtMoney(dailyAlloc)}/d</div>
        <div class="stat-sub">Recurring ${fmtMoney(recDaily)}/d (30d)</div>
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
      <span><strong>Classification:</strong> ${cls.deterministicPct}% deterministic (${cls.deterministic} rules/cache${cls.enriched ? `, ${cls.enriched} enriched` : ''}${cls.manual ? `, ${cls.manual} manual` : ''}${cls.fallback ? `, ${cls.fallback} fallback` : ''})</span>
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
    $('add-tag').value = editItem.tag === 'family' ? 'family' : 'personal';
    populateAddSubcategories();
    if (kind === 'recurring') {
      $('add-name').value = editItem.name || '';
      $('add-cycle').value = editItem.billingCycle || 'monthly';
      $('add-priority').value = editItem.priority || 'essential';
      if (editItem.account) $('add-account').value = editItem.account;
    } else {
      $('add-name').value = editItem.merchant || '';
      $('add-date').value = editItem.date || `${currentMonth}-07`;
      if (editItem.subcategory) $('add-subcategory').value = editItem.subcategory;
      if (editItem.account) $('add-account').value = editItem.account;
    }
  } else {
    $('add-name').value = '';
    $('add-amount').value = '';
    $('add-tag').value = currentTag === 'family' ? 'family' : 'personal';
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
  const params = new URLSearchParams();
  if (ym) params.set('month', ym);
  if (currentTag && currentTag !== 'all') params.set('tag', currentTag);
  const q = params.toString() ? `?${params.toString()}` : '';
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
    tag: $('add-tag').value,
    account: $('add-account').value,
    billingCycle: $('add-cycle').value,
    priority: $('add-priority').value,
    month: currentMonth,
  };
  const res = editId
    ? await api(`/api/finance/items/${encodeURIComponent(editId)}`, { method: 'PATCH', body: JSON.stringify(payload) })
    : await api('/api/finance/items', { method: 'POST', body: JSON.stringify(payload) });
  await loadMonth(currentMonth);
  $('add-dialog').close();
  showToast(editId ? `Updated ${payload.name}` : `Saved ${payload.name}`);
});

document.querySelectorAll('[data-tag-filter]').forEach((btn) => {
  btn.addEventListener('click', () => {
    currentTag = btn.getAttribute('data-tag-filter') || 'all';
    document.querySelectorAll('[data-tag-filter]').forEach((b) => {
      const on = b === btn;
      b.classList.toggle('is-active', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    loadMonth(currentMonth);
  });
});

$('refresh-btn').addEventListener('click', () => {
  $('refresh-dialog').showModal();
});

$('refresh-confirm-btn').addEventListener('click', async () => {
  $('refresh-dialog').close();
  const btn = $('refresh-btn');
  btn.classList.add('spinning');
  try {
    const params = new URLSearchParams({ month: currentMonth });
    if (currentTag !== 'all') params.set('tag', currentTag);
    const [res] = await Promise.all([
      api(`/api/finance/refresh?${params.toString()}`, { method: 'POST' }),
      new Promise((r) => setTimeout(r, 500)),
    ]);
    renderAll(res.view);
    const { added, matchedRecurring, enriched = [] } = res.report;
    const parts = [];
    if (added.length) parts.push(`${added.length} new`);
    if (matchedRecurring.length) parts.push(`${matchedRecurring.length} recurring matched`);
    if (enriched.length) parts.push(`${enriched.length} enriched`);
    showToast(parts.length ? `Ledger refreshed: ${parts.join(', ')}` : 'Ledger up to date');
  } finally {
    btn.classList.remove('spinning');
  }
});

function loadSavedTier() {
  try {
    const t = localStorage.getItem(TIER_STORAGE_KEY);
    if (['auto', 'fast', 'think'].includes(t)) return t;
  } catch { /* ignore */ }
  return 'auto';
}

// Unified Input Engine state (Option A: Auto + opt-in Fast/Think toggle)
const ie = {
  messages: [],
  backendLabel: 'Local engine',
  tier: loadSavedTier(),
  replyTo: null,      // { id, role, text }
  editingId: null,    // user message id
  attachments: [],    // [{ name, type, size, text?, dataUrl? }]
  activeJobId: null,
  clearArmed: false,
  clearTimer: null,
  historyOpen: false,
};

function syncTierButtons() {
  document.querySelectorAll('[data-ie-tier]').forEach((btn) => {
    const on = btn.getAttribute('data-ie-tier') === ie.tier;
    btn.classList.toggle('is-active', on);
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
}

document.querySelectorAll('[data-ie-tier]').forEach((btn) => {
  btn.addEventListener('click', () => {
    ie.tier = btn.getAttribute('data-ie-tier') || 'auto';
    try { localStorage.setItem(TIER_STORAGE_KEY, ie.tier); } catch { /* ignore */ }
    syncTierButtons();
  });
});
syncTierButtons();

function syncHistoryBottom() {
  const dock = $('composer-dock');
  const overlay = $('history-overlay');
  if (dock && overlay) {
    overlay.style.bottom = `${dock.offsetHeight}px`;
  }
}

function autoResizeInput() {
  const el = $('chat-input');
  if (!el) return;
  el.style.height = 'auto';
  el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
  syncHistoryBottom();
}

function formatTick(status) {
  if (status === 'read') return '<span class="ie-tick ie-tick-read" title="Answered">✓✓</span>';
  if (status === 'delivered') return '<span class="ie-tick ie-tick-delivered" title="Delivered">✓✓</span>';
  if (status === 'failed') return '<span class="ie-tick ie-tick-failed" title="Failed">!</span>';
  return '<span class="ie-tick ie-tick-sent" title="Sent">✓</span>';
}

function renderMessageHtml(m) {
  const isUser = m.role === 'user';
  const failed = m.status === 'failed';
  const quoteHtml = m.quote
    ? `<div class="ie-quote-box"><span class="ie-quote-role">${m.quote.role === 'user' ? 'You' : 'Input Engine'}</span>${esc(m.quote.text)}</div>`
    : '';
  const filesHtml = (m.attachments && m.attachments.length)
    ? `<div class="ie-msg-files">${m.attachments.map((f) => (
      f.dataUrl
        ? `<span class="ie-msg-file"><img src="${esc(f.dataUrl)}" alt="" /><span>${esc(f.name)}</span></span>`
        : `<span class="ie-msg-file"><span>${esc(f.name)}</span></span>`
    )).join('')}</div>`
    : '';
  const bodyHtml = m.text ? esc(m.text) : (filesHtml ? '' : '<em>Attachment</em>');
  const actions = [
    `<button type="button" class="ie-act-btn" data-ie-reply="${esc(m.id)}">Reply</button>`,
    ...(isUser ? [`<button type="button" class="ie-act-btn" data-ie-edit="${esc(m.id)}">Edit</button>`] : []),
    ...(isUser && failed ? [`<button type="button" class="ie-act-btn ie-act-retry" data-ie-retry="${esc(m.id)}">Retry</button>`] : []),
    ...(isUser && !failed ? [`<button type="button" class="ie-act-btn" data-ie-retry="${esc(m.id)}">Retry</button>`] : []),
  ].join('');
  const metaParts = [
    isUser ? formatTick(m.status) : `<span class="ie-backend-tag">${esc(m.backend || 'local')}</span>`,
    m.editedAt ? '<span class="ie-edited">edited</span>' : '',
    `<span class="ie-actions">${actions}</span>`,
  ].filter(Boolean).join('');
  const errHtml = failed && m.error ? `<div class="ie-err-note">${esc(m.error)}</div>` : '';

  return `
    <div class="ie-msg ${isUser ? 'ie-msg-user' : 'ie-msg-assistant'}${failed ? ' is-failed' : ''}" data-ie-msg="${esc(m.id)}">
      <div class="ie-bubble">${quoteHtml}${filesHtml}${bodyHtml}</div>
      ${errHtml}
      <div class="ie-meta">${metaParts}</div>
    </div>
  `;
}

function bindMessageEvents(container) {
  container.querySelectorAll('[data-ie-reply]').forEach((btn) => {
    btn.addEventListener('click', () => startReply(btn.getAttribute('data-ie-reply')));
  });
  container.querySelectorAll('[data-ie-edit]').forEach((btn) => {
    btn.addEventListener('click', () => startEdit(btn.getAttribute('data-ie-edit')));
  });
  container.querySelectorAll('[data-ie-retry]').forEach((btn) => {
    btn.addEventListener('click', () => retryMessage(btn.getAttribute('data-ie-retry')));
  });
  // Swipe right on any message bubble to quote-reply
  container.querySelectorAll('[data-ie-msg]').forEach((el) => {
    let startX = 0;
    let startY = 0;
    let swiping = false;
    el.addEventListener('pointerdown', (e) => {
      if (e.target.closest('button')) return;
      startX = e.clientX;
      startY = e.clientY;
      swiping = true;
    });
    el.addEventListener('pointermove', (e) => {
      if (!swiping) return;
      const dx = e.clientX - startX;
      const dy = Math.abs(e.clientY - startY);
      if (dy > 32) { swiping = false; el.style.transform = ''; return; }
      if (dx > 8) el.style.transform = `translateX(${Math.min(dx * 0.5, 42)}px)`;
    });
    const finish = (e) => {
      if (!swiping) return;
      const dx = e.clientX - startX;
      swiping = false;
      el.style.transform = '';
      if (dx > 48) startReply(el.getAttribute('data-ie-msg'));
    };
    el.addEventListener('pointerup', finish);
    el.addEventListener('pointercancel', () => { swiping = false; el.style.transform = ''; });
  });
}

function renderInputEngine() {
  $('ie-backend-badge').textContent = ie.backendLabel;
  $('history-backend-pill').textContent = ie.backendLabel;

  const count = ie.messages.length;
  const countEl = $('ie-history-count');
  countEl.textContent = String(count);
  countEl.classList.toggle('hidden', count === 0);

  // Compact preview in dock (latest 2 messages)
  const preview = $('ie-preview');
  const recent = ie.messages.slice(-2);
  if (recent.length && !ie.historyOpen) {
    preview.classList.remove('hidden');
    preview.innerHTML = recent.map(renderMessageHtml).join('');
    bindMessageEvents(preview);
    preview.scrollTop = preview.scrollHeight;
  } else {
    preview.classList.add('hidden');
    preview.innerHTML = '';
  }

  // Full-screen History thread
  const histThread = $('history-thread');
  if (ie.messages.length) {
    histThread.innerHTML = ie.messages.map(renderMessageHtml).join('');
    bindMessageEvents(histThread);
    histThread.scrollTop = histThread.scrollHeight;
  } else {
    const sym = SYMBOLS[displayCurrency] || '₹';
    histThread.innerHTML = `
      <div class="history-empty">
        <strong>Start a conversation</strong>
        Log an expense like "add ${esc(sym)}450 coffee", ask "How much did I spend on travel?", check budgets, or attach a receipt note. Swipe right on any message to quote-reply.
      </div>
    `;
  }

  // Context banner (reply or edit)
  const banner = $('ie-context-banner');
  if (ie.editingId) {
    const msg = ie.messages.find((m) => m.id === ie.editingId);
    banner.classList.remove('hidden');
    banner.classList.add('is-edit');
    $('ie-context-label').textContent = 'Editing message';
    $('ie-context-snippet').textContent = msg ? msg.text : '';
    $('ie-send-btn').textContent = 'Update';
  } else if (ie.replyTo) {
    banner.classList.remove('hidden');
    banner.classList.remove('is-edit');
    $('ie-context-label').textContent = `Replying to ${ie.replyTo.role === 'user' ? 'yourself' : 'Input Engine'}`;
    $('ie-context-snippet').textContent = ie.replyTo.text;
    $('ie-send-btn').textContent = 'Send';
  } else {
    banner.classList.add('hidden');
    banner.classList.remove('is-edit');
    $('ie-send-btn').textContent = 'Send';
  }

  // Attachment chips
  const attachRow = $('ie-attach-row');
  if (ie.attachments.length) {
    attachRow.classList.remove('hidden');
    attachRow.innerHTML = ie.attachments.map((f, idx) => `
      <span class="ie-attach-chip">
        ${f.dataUrl ? `<img src="${esc(f.dataUrl)}" alt="" />` : `<span class="ie-attach-ext">${esc((f.name.split('.').pop() || 'FILE').toUpperCase().slice(0, 4))}</span>`}
        <span>${esc(f.name)}</span>
        <button type="button" class="ie-attach-rm" data-rm-attach="${idx}" aria-label="Remove attachment">×</button>
      </span>
    `).join('');
    attachRow.querySelectorAll('[data-rm-attach]').forEach((btn) => {
      btn.addEventListener('click', () => {
        ie.attachments.splice(Number(btn.getAttribute('data-rm-attach')), 1);
        renderInputEngine();
      });
    });
  } else {
    attachRow.classList.add('hidden');
    attachRow.innerHTML = '';
  }

  syncHistoryBottom();
}

function setProgress(text) {
  const bar = $('ie-progress');
  if (!text) {
    bar.classList.add('hidden');
    return;
  }
  $('ie-progress-text').textContent = text;
  bar.classList.remove('hidden');
  syncHistoryBottom();
}

function setHistoryOpen(open) {
  ie.historyOpen = open;
  $('history-overlay').classList.toggle('hidden', !open);
  document.body.classList.toggle('history-open', open);
  renderInputEngine();
  if (open) $('chat-input').focus();
}

function startReply(id) {
  const m = ie.messages.find((x) => x.id === id);
  if (!m) return;
  ie.editingId = null;
  ie.replyTo = { id: m.id, role: m.role, text: (m.text || m.attachments?.[0]?.name || '').slice(0, 140) };
  renderInputEngine();
  $('chat-input').focus();
}

function startEdit(id) {
  const m = ie.messages.find((x) => x.id === id && x.role === 'user');
  if (!m) return;
  ie.replyTo = null;
  ie.editingId = m.id;
  $('chat-input').value = m.text || '';
  autoResizeInput();
  renderInputEngine();
  $('chat-input').focus();
}

function cancelContext() {
  ie.replyTo = null;
  ie.editingId = null;
  renderInputEngine();
}

function upsertMessage(msg) {
  if (!msg) return;
  const idx = ie.messages.findIndex((m) => m.id === msg.id);
  if (idx >= 0) ie.messages[idx] = msg;
  else ie.messages.push(msg);
}

async function pollJob(jobId) {
  ie.activeJobId = jobId;
  setProgress('Received...');
  for (let i = 0; i < 120; i++) {
    if (ie.activeJobId !== jobId) return;
    const data = await api(`/api/input/jobs/${encodeURIComponent(jobId)}?month=${encodeURIComponent(currentMonth)}`);
    const lastStage = data.job?.stages?.[data.job.stages.length - 1];
    if (data.message) upsertMessage(data.message);
    if (data.job?.state === 'running') {
      setProgress(`${lastStage?.label || 'Working'}...`);
      renderInputEngine();
      await new Promise((r) => setTimeout(r, 180));
      continue;
    }
    setProgress('');
    if (data.reply) {
      const userIdx = ie.messages.findIndex((m) => m.id === data.message?.id);
      ie.messages = ie.messages.filter((m) => m.id !== data.reply.id && m.replyFor !== data.message?.id);
      if (userIdx >= 0) ie.messages.splice(userIdx + 1, 0, data.reply);
      else ie.messages.push(data.reply);
    }
    if (data.view) renderAll(data.view);
    renderInputEngine();
    return;
  }
  setProgress('');
}

async function retryMessage(id) {
  try {
    const res = await api(`/api/input/messages/${encodeURIComponent(id)}/retry`, {
      method: 'POST',
      body: JSON.stringify({ month: currentMonth }),
    });
    ie.messages = ie.messages.filter((m) => m.replyFor !== id);
    upsertMessage(res.message);
    renderInputEngine();
    if (res.job?.id) await pollJob(res.job.id);
  } catch (err) {
    showToast(err.message || 'Retry failed');
  }
}

async function loadInputHistory() {
  try {
    const data = await api('/api/input');
    ie.backendLabel = data.label || 'Local engine';
    ie.messages = Array.isArray(data.messages) ? data.messages : [];
    renderInputEngine();
  } catch {
    // keep default state
  }
}

function addFiles(fileList) {
  const files = Array.from(fileList || []);
  for (const file of files) {
    if (ie.attachments.length >= 4) {
      showToast('Up to 4 attachments per message');
      break;
    }
    const isImage = file.type.startsWith('image/');
    const isText = file.type.startsWith('text/') || /\.(txt|csv|md)$/i.test(file.name);
    if (!isImage && !isText) {
      showToast(`Unsupported file type: ${file.name}`);
      continue;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const entry = { name: file.name || (isImage ? 'receipt.png' : 'receipt.txt'), type: file.type || (isImage ? 'image/png' : 'text/plain'), size: file.size || 0 };
      if (isImage) {
        if (String(reader.result || '').length > 450_000) {
          showToast('Image is larger than 450 KB limit');
          return;
        }
        entry.dataUrl = String(reader.result || '');
      } else {
        entry.text = String(reader.result || '').slice(0, 20_000);
      }
      ie.attachments.push(entry);
      renderInputEngine();
    };
    if (isImage) reader.readAsDataURL(file);
    else reader.readAsText(file);
  }
}

$('ie-history-btn').addEventListener('click', () => setHistoryOpen(!ie.historyOpen));
$('history-close-btn').addEventListener('click', () => setHistoryOpen(false));
$('ie-context-cancel').addEventListener('click', cancelContext);
$('ie-attach-btn').addEventListener('click', () => $('ie-file-input').click());
$('ie-file-input').addEventListener('change', (e) => {
  addFiles(e.target.files);
  e.target.value = '';
});

$('ie-clear-btn').addEventListener('click', async () => {
  const btn = $('ie-clear-btn');
  if (!ie.clearArmed) {
    ie.clearArmed = true;
    btn.classList.add('is-armed');
    btn.textContent = 'Confirm clear?';
    clearTimeout(ie.clearTimer);
    ie.clearTimer = setTimeout(() => {
      ie.clearArmed = false;
      btn.classList.remove('is-armed');
      btn.textContent = 'Clear';
    }, 3500);
    return;
  }
  clearTimeout(ie.clearTimer);
  ie.clearArmed = false;
  btn.classList.remove('is-armed');
  btn.textContent = 'Clear';
  await api(`/api/input?month=${encodeURIComponent(currentMonth)}`, { method: 'DELETE' });
  ie.messages = [];
  ie.replyTo = null;
  ie.editingId = null;
  ie.activeJobId = null;
  setProgress('');
  renderInputEngine();
  showToast('Conversation cleared');
});

$('chat-input').addEventListener('input', autoResizeInput);
$('chat-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    $('chat-form').requestSubmit();
  }
});
$('chat-input').addEventListener('paste', (e) => {
  const items = e.clipboardData?.items;
  if (!items) return;
  const files = [];
  for (const item of items) {
    if (item.kind === 'file') {
      const f = item.getAsFile();
      if (f) files.push(f);
    }
  }
  if (files.length) addFiles(files);
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && ie.historyOpen) setHistoryOpen(false);
});

if (typeof ResizeObserver !== 'undefined') {
  new ResizeObserver(syncHistoryBottom).observe($('composer-dock'));
}

$('chat-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const q = $('chat-input').value.trim();
  if (!q && !ie.attachments.length) return;
  const editingId = ie.editingId;
  const replyTo = ie.replyTo?.id || null;
  const attachments = [...ie.attachments];

  $('chat-input').value = '';
  ie.replyTo = null;
  ie.editingId = null;
  ie.attachments = [];
  autoResizeInput();
  renderInputEngine();

  try {
    let res;
    if (editingId) {
      res = await api(`/api/input/messages/${encodeURIComponent(editingId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ text: q, month: currentMonth, currency: displayCurrency, tier: ie.tier }),
      });
      ie.messages = ie.messages.filter((m) => m.replyFor !== editingId);
    } else {
      res = await api('/api/input/messages', {
        method: 'POST',
        body: JSON.stringify({ text: q, replyTo, attachments, month: currentMonth, currency: displayCurrency, tier: ie.tier }),
      });
    }
    if (res.label) ie.backendLabel = res.label;
    upsertMessage(res.message);
    renderInputEngine();
    if (res.job?.id) await pollJob(res.job.id);
  } catch (err) {
    showToast(err.message || 'Could not send message');
  }
});

loadMonth();
loadInputHistory();
