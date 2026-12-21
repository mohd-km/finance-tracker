import fs from 'node:fs';
import path from 'node:path';
import {
  appendTransactionsJsonl,
  classifyExpense,
  classifySubcategory,
  getDefaultCategory,
  loadTaxonomy,
  mapCanonicalNonRecurring,
  merchantCacheKey,
  normalizeTag,
  parseBankEmail,
  parseCsvExpenses,
  resolveTaxonomyPath,
} from './classifier.mjs';
import { enrichTransactions } from './enrichment.mjs';
import { enrichWithBrowserAgent } from './browser-enricher.mjs';

const CURRENCY_META = {
  INR: { symbol: '₹', locale: 'en-IN' },
  USD: { symbol: '$', locale: 'en-US' },
  EUR: { symbol: '€', locale: 'en-US' },
  GBP: { symbol: '£', locale: 'en-GB' },
  SGD: { symbol: 'S$', locale: 'en-SG' },
  AED: { symbol: 'AED ', locale: 'en-AE' },
  AUD: { symbol: 'A$', locale: 'en-AU' },
  CAD: { symbol: 'C$', locale: 'en-CA' },
  JPY: { symbol: '¥', locale: 'ja-JP' },
};

export function monthlyEquivalent(amount, billingCycle = 'monthly') {
  const n = Number(amount) || 0;
  const c = String(billingCycle || 'monthly').toLowerCase();
  if (c === 'yearly' || c === 'annual') return Math.round((n / 12) * 100) / 100;
  if (c === 'quarterly') return Math.round((n / 3) * 100) / 100;
  return Math.round(n * 100) / 100;
}

export function recentMonths(anchorYm, count = 6) {
  const [y0, m0] = anchorYm.split('-').map(Number);
  const out = [];
  for (let i = count - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(y0, m0 - 1 - i, 1));
    out.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`);
  }
  return out;
}

function buildCategorySpecs(taxonomy) {
  const nr = taxonomy?.non_recurring || {};
  const order = nr.order || ['digital', 'shopping', 'food', 'travel', 'health', 'house', 'education', 'entertainment', 'transfer'];
  const labels = nr.labels || {};
  const stdSubs = nr.standard_subcategories || {};
  return order.map((key) => ({
    key,
    label: labels[key] || (key.charAt(0).toUpperCase() + key.slice(1)),
    subcategories: (stdSubs[key] || []).map((sk) => ({
      key: sk,
      label: sk.charAt(0).toUpperCase() + sk.slice(1),
    })),
  }));
}

export class FinanceStore {
  constructor(rootDir, { demo = false } = {}) {
    this.rootDir = rootDir;
    this.demo = demo;
    this.configPath = fs.existsSync(path.join(rootDir, 'config', 'finance.json'))
      ? path.join(rootDir, 'config', 'finance.json')
      : path.join(rootDir, 'config', 'finance.example.json');
    this.taxonomyPath = resolveTaxonomyPath(rootDir);
    this.sampleLedgerPath = path.join(rootDir, 'data', 'sample-ledger.json');
    this.sampleEmailsPath = path.join(rootDir, 'data', 'sample-emails.json');
    this.ledgerPath = path.join(rootDir, 'data', 'ledger.json');
    this.jsonlPath = path.join(rootDir, 'data', 'transactions.jsonl');
    this.cachePath = path.join(rootDir, 'data', 'merchant-cache.json');

    this.config = JSON.parse(fs.readFileSync(this.configPath, 'utf8'));
    this.taxonomy = loadTaxonomy(this.taxonomyPath);
    this.nonRecurringSpecs = buildCategorySpecs(this.taxonomy);
    this.merchantCache = fs.existsSync(this.cachePath)
      ? JSON.parse(fs.readFileSync(this.cachePath, 'utf8'))
      : {};
    this.state = this._loadLedger();
    this.lastRefresh = null;
  }

  _loadLedger() {
    if (!this.demo && fs.existsSync(this.ledgerPath)) {
      return JSON.parse(fs.readFileSync(this.ledgerPath, 'utf8'));
    }
    const sample = JSON.parse(fs.readFileSync(this.sampleLedgerPath, 'utf8'));
    return structuredClone(sample);
  }

  _persist() {
    if (this.demo) return;
    fs.mkdirSync(path.dirname(this.ledgerPath), { recursive: true });
    fs.writeFileSync(this.ledgerPath, JSON.stringify(this.state, null, 2), 'utf8');
    fs.writeFileSync(this.cachePath, JSON.stringify(this.merchantCache, null, 2), 'utf8');
  }

  availableMonths() {
    const set = new Set();
    for (const tx of this.state.transactions) {
      if (tx.date && tx.date.length >= 7) set.add(tx.date.slice(0, 7));
    }
    if (set.size === 0) set.add(new Date().toISOString().slice(0, 7));
    return [...set].sort();
  }

  _normalizeTx(tx) {
    const canon = mapCanonicalNonRecurring(tx.category || '', tx, this.taxonomy);
    const sub = classifySubcategory(canon, { ...tx, category: canon }, this.taxonomy);
    const tag = normalizeTag(tx, canon, this.taxonomy);
    return {
      ...tx,
      category: canon,
      subcategory: sub,
      tag,
    };
  }

  getMonthView(ym, { tag = 'all' } = {}) {
    const months = this.availableMonths();
    const selected = ym && /^\d{4}-\d{2}$/.test(ym) ? ym : months[months.length - 1];
    const tagFilter = ['personal', 'family'].includes(String(tag || '').toLowerCase())
      ? String(tag).toLowerCase()
      : 'all';

    const allRecurring = this.state.recurring.map((item) => {
      const monthly = monthlyEquivalent(item.amount, item.billingCycle);
      const paid = Array.isArray(item.paidMonths) && item.paidMonths.includes(selected);
      const itemTag = normalizeTag(item, '', this.taxonomy);
      return {
        ...item,
        tag: itemTag,
        monthlyAmount: monthly,
        dailyAllocation: Math.round(monthly / 30),
        paid,
      };
    });

    const recurringItems = tagFilter === 'all'
      ? allRecurring
      : allRecurring.filter((x) => x.tag === tagFilter);

    const recurringTotal = Math.round(recurringItems.reduce((s, x) => s + x.monthlyAmount, 0));
    const recurringPaidTotal = Math.round(recurringItems.filter((x) => x.paid).reduce((s, x) => s + x.monthlyAmount, 0));

    const monthTxAll = this.state.transactions
      .filter((tx) => String(tx.date || '').startsWith(selected))
      .map((tx) => this._normalizeTx(tx))
      .sort((a, b) => String(b.date).localeCompare(String(a.date)));

    const monthTx = tagFilter === 'all'
      ? monthTxAll
      : monthTxAll.filter((tx) => tx.tag === tagFilter);

    const nonRecurringTotal = Math.round(
      monthTx.reduce((s, x) => {
        const amt = Number(x.amount || 0);
        return s + (x.direction === 'refund' ? -amt : amt);
      }, 0)
    );
    const safeNonRecurringTotal = Math.max(0, nonRecurringTotal);

    // User-configurable category grouping with subcategories
    const defaultCat = getDefaultCategory(this.taxonomy);
    const catMap = new Map();
    for (const spec of this.nonRecurringSpecs) {
      catMap.set(spec.key, { key: spec.key, label: spec.label, total: 0, count: 0, items: [], subcategories: {} });
    }
    for (const tx of monthTx) {
      const catKey = catMap.has(tx.category) ? tx.category : defaultCat;
      if (!catMap.has(catKey)) {
        catMap.set(catKey, { key: catKey, label: catKey.charAt(0).toUpperCase() + catKey.slice(1), total: 0, count: 0, items: [], subcategories: {} });
      }
      const bucket = catMap.get(catKey);
      const signedAmt = tx.direction === 'refund' ? -Number(tx.amount || 0) : Number(tx.amount || 0);
      bucket.total = Math.max(0, Math.round((bucket.total + signedAmt) * 100) / 100);
      bucket.count += 1;
      bucket.items.push(tx);
      if (tx.subcategory) {
        const nextSub = Math.max(0, Math.round(((bucket.subcategories[tx.subcategory] || 0) + signedAmt) * 100) / 100);
        bucket.subcategories[tx.subcategory] = nextSub;
      }
    }

    // 6-month month-on-month history (oldest -> newest)
    const histMonths = recentMonths(selected, 6);
    const monthlyHistory = histMonths.map((m) => {
      const mRows = this.state.transactions
        .filter((tx) => String(tx.date || '').startsWith(m))
        .map((tx) => this._normalizeTx(tx))
        .filter((tx) => tagFilter === 'all' || tx.tag === tagFilter);
      const nr = Math.max(0, Math.round(
        mRows.reduce((s, x) => s + (x.direction === 'refund' ? -Number(x.amount || 0) : Number(x.amount || 0)), 0)
      ));
      return {
        month: m,
        recurring: recurringTotal,
        non_recurring: nr,
        total: recurringTotal + nr,
      };
    });

    // Daily non-recurring breakdown (day 1..N)
    const [yy, mm] = selected.split('-').map(Number);
    const daysInMonth = new Date(Date.UTC(yy, mm, 0)).getUTCDate();
    const dailyTotals = Array.from({ length: daysInMonth }, (_, i) => ({ day: i + 1, amount: 0, count: 0 }));
    for (const tx of monthTx) {
      const d = parseInt(String(tx.date).slice(8, 10), 10);
      if (d >= 1 && d <= daysInMonth && tx.direction !== 'refund') {
        dailyTotals[d - 1].amount = Math.round((dailyTotals[d - 1].amount + Number(tx.amount || 0)) * 100) / 100;
        dailyTotals[d - 1].count += 1;
      }
    }

    // Monthly allocation math (recurring normalized over 30 days + non-recurring over month days)
    const combinedTotal = recurringTotal + safeNonRecurringTotal;
    const recurringDailyAllocation = Math.round(recurringTotal / 30);
    const nonRecurringDailyAllocation = Math.round(safeNonRecurringTotal / daysInMonth);
    const totalDailyAllocation = Math.round(recurringTotal / 30 + safeNonRecurringTotal / daysInMonth);

    const recurringSharePct = combinedTotal > 0 ? Math.round((recurringTotal / combinedTotal) * 100) : 0;
    const nonRecurringSharePct = combinedTotal > 0 ? Math.max(0, 100 - recurringSharePct) : 0;
    const activeDays = dailyTotals.filter((d) => d.amount > 0);
    const activeSpendDays = activeDays.length;
    const dailyAverage = activeSpendDays > 0 ? Math.round(safeNonRecurringTotal / activeSpendDays) : 0;
    const peakDayObj = activeDays.reduce((best, d) => (!best || d.amount > best.amount ? d : best), null);
    const peakDay = peakDayObj ? { day: peakDayObj.day, amount: Math.round(peakDayObj.amount) } : null;
    const topCatObj = [...catMap.values()].filter((c) => c.total > 0).sort((a, b) => b.total - a.total)[0] || null;
    const topCategory = topCatObj
      ? {
          key: topCatObj.key,
          label: topCatObj.label,
          total: Math.round(topCatObj.total),
          sharePct: safeNonRecurringTotal > 0 ? Math.round((topCatObj.total / safeNonRecurringTotal) * 100) : 0,
        }
      : null;
    const sixMonthAvgNonRecurring = Math.round(
      monthlyHistory.reduce((s, h) => s + h.non_recurring, 0) / Math.max(1, monthlyHistory.length)
    );
    const prevMonth = monthlyHistory[monthlyHistory.length - 2];
    const momDelta = prevMonth ? safeNonRecurringTotal - prevMonth.non_recurring : 0;

    let deterministicCount = 0;
    let enrichedCount = 0;
    let fallbackCount = 0;
    let manualCount = 0;
    for (const tx of monthTx) {
      if (tx.enriched_by) enrichedCount += 1;
      if (tx.source === 'manual' || tx.source === 'composer') {
        manualCount += 1;
      } else if (tx.classificationMethod === 'default-fallback' || (tx.category === 'transfer' && tx.subcategory === 'unclassified')) {
        fallbackCount += 1;
      } else {
        deterministicCount += 1;
      }
    }
    const autoTotal = deterministicCount + fallbackCount;
    const deterministicPct = autoTotal > 0 ? Math.round((deterministicCount / autoTotal) * 100) : 100;

    const activeCurrency = this.state.currency || this.config.currency || 'INR';
    const curMeta = CURRENCY_META[activeCurrency] || CURRENCY_META.INR;

    return {
      month: selected,
      tagFilter,
      availableMonths: months,
      currency: activeCurrency,
      locale: this.config.locale && activeCurrency === this.config.currency ? this.config.locale : curMeta.locale,
      accounts: this.config.accounts || [],
      recurringCategories: this.config.recurringCategories || [],
      nonRecurringSpecs: this.nonRecurringSpecs,
      totals: {
        recurring: recurringTotal,
        recurringPaid: recurringPaidTotal,
        recurringDailyAllocation,
        nonRecurring: safeNonRecurringTotal,
        nonRecurringDailyAllocation,
        combined: combinedTotal,
        dailyAllocation: totalDailyAllocation,
        daysInMonth,
      },
      stats: {
        recurringSharePct,
        nonRecurringSharePct,
        activeSpendDays,
        dailyAverage,
        recurringDailyAllocation,
        totalDailyAllocation,
        peakDay,
        topCategory,
        sixMonthAvgNonRecurring,
        momDelta,
        classification: {
          deterministic: deterministicCount,
          enriched: enrichedCount,
          fallback: fallbackCount,
          manual: manualCount,
          deterministicPct,
        },
      },
      recurring: recurringItems,
      nonRecurringCategories: [...catMap.values()],
      transactions: monthTx,
      monthlyHistory,
      monthly_history: monthlyHistory,
      dailyNonRecurring: dailyTotals,
      daily_non_recurring: dailyTotals,
      lastRefresh: this.lastRefresh,
      lastUpdated: this.lastRefresh,
    };
  }

  setCurrency(currency) {
    const code = String(currency || '').toUpperCase();
    if (!CURRENCY_META[code]) throw new Error(`Unsupported currency: ${currency}`);
    this.state.currency = code;
    this._persist();
    return code;
  }

  ingestEmails(emails) {
    const existingIds = new Set(this.state.transactions.map((t) => t.messageId).filter(Boolean));
    const added = [];
    const matchedRecurring = [];
    const skipped = [];
    const receiptCandidates = [];

    for (const email of emails) {
      if (email.kind === 'receipt' || email.kind === 'ride-invoice') {
        receiptCandidates.push(email);
        continue;
      }
      if (email.messageId && existingIds.has(email.messageId)) {
        skipped.push({ messageId: email.messageId, reason: 'duplicate-message-id' });
        continue;
      }
      const res = parseBankEmail(email, this.config, this.merchantCache, this.state.recurring, this.taxonomy, this.state.transactions);
      if (res.skipped) {
        skipped.push({ messageId: res.messageId, reason: res.reason });
        continue;
      }
      if (res.type === 'recurring-match') {
        const target = this.state.recurring.find((r) => r.id === res.recurringId);
        if (target) {
          target.paidMonths = Array.isArray(target.paidMonths) ? target.paidMonths : [];
          if (!target.paidMonths.includes(res.ym)) target.paidMonths.push(res.ym);
        }
        matchedRecurring.push(res);
        continue;
      }
      if (res.type === 'transaction') {
        existingIds.add(res.transaction.messageId);
        this.state.transactions.push(res.transaction);
        added.push(res.transaction);
      }
    }

    // Zero-token email receipt & ride-invoice enrichment pass
    let enriched = [];
    if (receiptCandidates.length > 0) {
      const enrichRes = enrichTransactions(this.state.transactions, receiptCandidates, this.taxonomy);
      enriched = enrichRes.changes;
    }

    if (!this.demo && added.length > 0) {
      appendTransactionsJsonl(this.jsonlPath, added);
    }
    this.lastRefresh = new Date().toISOString();
    this._persist();
    return { added, matchedRecurring, enriched, skipped, refreshedAt: this.lastRefresh };
  }

  refreshFromInbox() {
    let emails = [];
    if (fs.existsSync(this.sampleEmailsPath)) {
      emails = JSON.parse(fs.readFileSync(this.sampleEmailsPath, 'utf8'));
    }
    return this.ingestEmails(emails);
  }

  async enrichWithBrowser({ adapter = null, llmFallback = null, maxDays, amountTolerance } = {}) {
    const res = await enrichWithBrowserAgent(this.state.transactions, {
      adapter,
      taxonomy: this.taxonomy,
      maxDays,
      amountTolerance,
      llmFallback,
    });
    if (res.changes.length > 0 || res.llmChanges.length > 0) {
      this._persist();
    }
    return res;
  }

  importCsv(csvText) {
    const rows = parseCsvExpenses(csvText, this.config, this.merchantCache, this.taxonomy);
    const existingIds = new Set(this.state.transactions.map((t) => t.messageId).filter(Boolean));
    const added = [];
    for (const tx of rows) {
      if (existingIds.has(tx.messageId)) continue;
      existingIds.add(tx.messageId);
      this.state.transactions.push(tx);
      added.push(tx);
    }
    if (!this.demo && added.length > 0) {
      appendTransactionsJsonl(this.jsonlPath, added);
    }
    this._persist();
    return { addedCount: added.length, added };
  }

  addItem(payload) {
    const tag = String(payload.tag || 'personal').toLowerCase() === 'family' ? 'family' : 'personal';
    if (payload.kind === 'recurring') {
      const item = {
        id: `rec-${Date.now()}`,
        name: String(payload.name || '').trim(),
        category: String(payload.category || this.config.recurringCategories?.[0] || 'Subscriptions'),
        amount: Number(payload.amount) || 0,
        billingCycle: ['monthly', 'quarterly', 'yearly'].includes(payload.billingCycle) ? payload.billingCycle : 'monthly',
        priority: ['essential', 'temporary', 'personal'].includes(payload.priority) ? payload.priority : 'essential',
        tag,
        dueDay: Math.min(28, Math.max(1, parseInt(payload.dueDay, 10) || 1)),
        account: String(payload.account || this.config.accounts?.[0] || 'Default Account'),
        paidMonths: payload.paid && payload.month ? [payload.month] : [],
      };
      if (!item.name || item.amount <= 0) throw new Error('Name and positive amount are required');
      this.state.recurring.push(item);
      this._persist();
      return item;
    }

    const date = String(payload.date || new Date().toISOString().slice(0, 10)).slice(0, 10);
    const merchant = String(payload.merchant || payload.name || '').trim();
    const amount = Number(payload.amount) || 0;
    if (!merchant || amount <= 0) throw new Error('Merchant and positive amount are required');

    const autoCls = classifyExpense(merchant, this.config, this.merchantCache, '', this.taxonomy, {
      amount,
      date,
      tag: payload.tag || '',
      history: this.state.transactions,
    });
    const category = payload.category
      ? mapCanonicalNonRecurring(payload.category, { merchant, amount }, this.taxonomy)
      : autoCls.category;
    const subcategory = payload.subcategory !== undefined && payload.subcategory !== ''
      ? String(payload.subcategory).toLowerCase()
      : (payload.category ? classifySubcategory(category, { merchant, subcategory: '' }, this.taxonomy) : autoCls.subcategory);

    const k = merchantCacheKey(merchant);
    if (k && payload.category) {
      this.merchantCache[k] = { category, subcategory };
    }

    const tx = {
      id: `tx-man-${Date.now()}`,
      messageId: `manual-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      date,
      merchant,
      amount: Math.round(amount * 100) / 100,
      category,
      subcategory,
      tag: payload.tag ? tag : (autoCls.tag || 'personal'),
      account: String(payload.account || this.config.accounts?.[0] || 'Default Account'),
      source: 'manual',
      manual: true,
    };
    this.state.transactions.push(tx);
    this._persist();
    return tx;
  }

  editItem(id, patch = {}) {
    const rec = this.state.recurring.find((x) => x.id === id);
    if (rec) {
      if (patch.name !== undefined && String(patch.name).trim()) rec.name = String(patch.name).trim();
      if (patch.category !== undefined && String(patch.category).trim()) rec.category = String(patch.category).trim();
      if (patch.amount !== undefined && Number(patch.amount) > 0) rec.amount = Math.round(Number(patch.amount) * 100) / 100;
      if (patch.billingCycle && ['monthly', 'quarterly', 'yearly'].includes(patch.billingCycle)) rec.billingCycle = patch.billingCycle;
      if (patch.priority && ['essential', 'temporary', 'personal'].includes(patch.priority)) rec.priority = patch.priority;
      if (patch.tag && ['personal', 'family'].includes(String(patch.tag).toLowerCase())) rec.tag = String(patch.tag).toLowerCase();
      if (patch.account !== undefined && String(patch.account).trim()) rec.account = String(patch.account).trim();
      this._persist();
      return rec;
    }
    const tx = this.state.transactions.find((x) => x.id === id);
    if (tx) {
      if (patch.merchant !== undefined && String(patch.merchant).trim()) tx.merchant = String(patch.merchant).trim();
      else if (patch.name !== undefined && String(patch.name).trim()) tx.merchant = String(patch.name).trim();
      if (patch.amount !== undefined && Number(patch.amount) > 0) tx.amount = Math.round(Number(patch.amount) * 100) / 100;
      if (patch.date && /^\d{4}-\d{2}-\d{2}$/.test(String(patch.date))) tx.date = String(patch.date);
      if (patch.category !== undefined && String(patch.category).trim()) {
        tx.category = mapCanonicalNonRecurring(patch.category, tx, this.taxonomy);
      }
      if (patch.subcategory !== undefined) tx.subcategory = String(patch.subcategory || '').trim().toLowerCase();
      if (patch.tag && ['personal', 'family'].includes(String(patch.tag).toLowerCase())) tx.tag = String(patch.tag).toLowerCase();
      if (patch.account !== undefined && String(patch.account).trim()) tx.account = String(patch.account).trim();
      tx.edited = true;
      this._persist();
      return tx;
    }
    return null;
  }

  deleteItem(id) {
    const rLen = this.state.recurring.length;
    this.state.recurring = this.state.recurring.filter((x) => x.id !== id);
    if (this.state.recurring.length !== rLen) {
      this._persist();
      return true;
    }
    const tLen = this.state.transactions.length;
    this.state.transactions = this.state.transactions.filter((x) => x.id !== id);
    if (this.state.transactions.length !== tLen) {
      this._persist();
      return true;
    }
    return false;
  }

  answerQuestion(question, ym, currencyOverride = '', { tag = 'all' } = {}) {
    const view = this.getMonthView(ym, { tag });
    const q = String(question || '').trim();
    const lower = q.toLowerCase();
    const cur = (currencyOverride && CURRENCY_META[String(currencyOverride).toUpperCase()])
      ? String(currencyOverride).toUpperCase()
      : (view.currency || 'INR');
    const meta = CURRENCY_META[cur] || CURRENCY_META.INR;
    const fmt = (n) => `${meta.symbol}${Math.round(n).toLocaleString(meta.locale)}`;

    const addMatch = q.match(/^add\s+(?:₹|rs\.?|inr|s\$|a\$|c\$|aed|\$|€|£|¥)?\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)\s+(?:for\s+|at\s+)?(.+)$/i);
    if (addMatch) {
      const amount = parseFloat(addMatch[1].replace(/,/g, ''));
      const merchant = addMatch[2].trim();
      if (amount > 0 && merchant) {
        const added = this.addItem({
          kind: 'non-recurring',
          merchant,
          amount,
          date: `${view.month}-07`,
          month: view.month,
        });
        return `Added ${added.merchant} (${fmt(added.amount)}) under ${added.category}${added.subcategory ? ` / ${added.subcategory}` : ''} for ${view.month}.`;
      }
    }

    const topCats = [...view.nonRecurringCategories]
      .filter((c) => c.total > 0)
      .sort((a, b) => b.total - a.total);

    if (/travel|flight|cab|hotel|train|bus/.test(lower)) {
      const travel = view.nonRecurringCategories.find((c) => c.key === 'travel');
      const subs = Object.entries(travel?.subcategories || {})
        .filter(([, v]) => v > 0)
        .map(([k, v]) => `${k} ${fmt(v)}`)
        .join(', ');
      return `Travel spend in ${view.month} is ${fmt(travel?.total || 0)} across ${travel?.count || 0} transactions${subs ? ` (${subs})` : ''}.`;
    }
    if (/recurring|subscription|fixed|rent|bill|allocation/.test(lower)) {
      const unpaid = view.recurring.filter((r) => !r.paid).map((r) => r.name);
      return `Monthly recurring allocation for ${view.month} is ${fmt(view.totals.recurring)}/mo (${fmt(view.totals.recurringDailyAllocation)}/day; ${fmt(view.totals.recurringPaid)} debit-matched).${unpaid.length ? ` Still expected: ${unpaid.join(', ')}.` : ' All recurring items matched.'}`;
    }
    if (/family|personal/.test(lower)) {
      const fam = this.getMonthView(view.month, { tag: 'family' });
      const per = this.getMonthView(view.month, { tag: 'personal' });
      return `In ${view.month}, personal spend is ${fmt(per.totals.combined)} (${fmt(per.totals.nonRecurring)} non-recurring) and family spend is ${fmt(fam.totals.combined)} (${fmt(fam.totals.nonRecurring)} non-recurring).`;
    }
    if (/trend|month|compare|history|mom|average/.test(lower)) {
      const avg = Math.round(view.monthlyHistory.reduce((s, h) => s + h.non_recurring, 0) / view.monthlyHistory.length);
      const prev = view.monthlyHistory[view.monthlyHistory.length - 2];
      const delta = prev ? view.totals.nonRecurring - prev.non_recurring : 0;
      const sign = delta >= 0 ? '+' : '-';
      return `6-month average non-recurring spend is ${fmt(avg)}/mo. In ${view.month}, non-recurring spend is ${fmt(view.totals.nonRecurring)} (${sign}${fmt(Math.abs(delta))} vs ${prev?.month || 'prior month'}).`;
    }
    const topLine = topCats.slice(0, 3).map((c) => `${c.label} (${fmt(c.total)})`).join(', ');
    return `In ${view.month}, total spend is ${fmt(view.totals.combined)} (${fmt(view.totals.dailyAllocation)}/day allocation): ${fmt(view.totals.recurring)} recurring + ${fmt(view.totals.nonRecurring)} non-recurring. Top non-recurring categories: ${topLine || 'none yet'}.`;
  }
}
