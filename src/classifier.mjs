import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Deterministic regex-first email parser, canonical 9-category expense classifier,
 * P2P UPI cab heuristic with repeat-payee guard, multi-category cart priority engine,
 * selective account scoping, and lock-guarded JSONL ledger merge.
 * Zero LLM calls per transaction.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_TAXONOMY_PATH = path.resolve(__dirname, '..', 'config', 'taxonomy.json');

let _cachedDefaultTaxonomy = null;

export function loadTaxonomy(filePath = DEFAULT_TAXONOMY_PATH) {
  if (filePath === DEFAULT_TAXONOMY_PATH && _cachedDefaultTaxonomy) {
    return _cachedDefaultTaxonomy;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (filePath === DEFAULT_TAXONOMY_PATH) _cachedDefaultTaxonomy = parsed;
    return parsed;
  } catch {
    return {};
  }
}

export function normalizeMerchant(raw = '') {
  return String(raw)
    .replace(/\s+/g, ' ')
    .replace(/[*#@]+/g, ' ')
    .trim();
}

export function merchantCacheKey(name = '') {
  return normalizeMerchant(name).toLowerCase().replace(/[^a-z0-9 ]+/g, '').trim();
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(1, ms));
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* spin fallback */ }
  }
}

/**
 * Cross-platform exclusive lockfile guard for JSONL ledger writers.
 * Recovers stale locks automatically and always releases in finally.
 */
export function withLedgerLock(fn, { filePath, timeoutMs = 15000, staleMs = 60000 } = {}) {
  if (!filePath) throw new Error('withLedgerLock requires filePath');
  const lockPath = `${filePath}.lock`;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  let acquired = false;
  while (!acquired) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, `${JSON.stringify({ pid: process.pid, ts: Date.now() })}\n`, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      try {
        const st = fs.statSync(lockPath);
        if (Date.now() - st.mtimeMs > staleMs) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for finance ledger lock: ${lockPath}`);
      }
      sleepSync(35);
    }
  }
  try {
    return fn();
  } finally {
    try { fs.unlinkSync(lockPath); } catch { /* already removed */ }
  }
}

export function deduplicateTransactions(rows) {
  const indexById = new Map();
  const out = [];
  for (const r of rows || []) {
    if (!r || typeof r !== 'object') continue;
    const rid = String(r.id || r.messageId || '').trim();
    if (!rid) {
      out.push(r);
      continue;
    }
    if (indexById.has(rid)) {
      out[indexById.get(rid)] = r;
    } else {
      indexById.set(rid, out.length);
      out.push(r);
    }
  }
  return out;
}

export function loadLedger(filePath, deduplicate = true) {
  if (!filePath || !fs.existsSync(filePath)) return [];
  const rows = [];
  for (const line of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      rows.push(JSON.parse(trimmed));
    } catch {
      // skip malformed line
    }
  }
  return deduplicate ? deduplicateTransactions(rows) : rows;
}

/**
 * Safe concurrent read-merge-write for transactions.jsonl under exclusive lockfile.
 * Re-reads the live file, preserves concurrent additions and manual/edited rows,
 * applies delta patches and new rows, and atomically swaps via temp file.
 */
export function mergeLedgerUpdates({ patchesById = {}, newRows = [], filePath, forceManual = false } = {}) {
  const patchMap = patchesById instanceof Map ? patchesById : new Map(Object.entries(patchesById || {}));
  const incomingNew = Array.isArray(newRows) ? newRows : [];
  if (patchMap.size === 0 && incomingNew.length === 0) {
    return { applied_patches: 0, appended_rows: 0, total_rows: loadLedger(filePath, true).length };
  }
  return withLedgerLock(() => {
    const liveRows = loadLedger(filePath, true);
    const byId = new Map();
    const byMsgId = new Map();
    for (const r of liveRows) {
      if (r?.id) byId.set(String(r.id), r);
      if (r?.messageId) byMsgId.set(String(r.messageId), r);
    }

    let appliedPatches = 0;
    let appendedRows = 0;

    for (const [id, patch] of patchMap.entries()) {
      const target = byId.get(String(id)) || byMsgId.get(String(id));
      if (!target || !patch || typeof patch !== 'object') continue;
      if (target.deleted) continue;
      if (!forceManual && (target.manual || target.edited)) continue;
      const nextPatch = { ...patch };
      if (
        typeof nextPatch.item === 'string' &&
        nextPatch.item.endsWith(' order') &&
        target.item &&
        String(target.item).trim() &&
        !String(target.item).endsWith(' order')
      ) {
        delete nextPatch.item;
        if (target.category) delete nextPatch.category;
        if (target.subcategory) delete nextPatch.subcategory;
      }
      let changed = false;
      for (const [k, v] of Object.entries(nextPatch)) {
        if (v !== undefined && target[k] !== v) {
          target[k] = v;
          changed = true;
        }
      }
      if (changed) appliedPatches += 1;
    }

    for (const row of incomingNew) {
      if (!row || typeof row !== 'object') continue;
      const rid = String(row.id || '').trim();
      const mid = String(row.messageId || '').trim();
      const existing = (rid && byId.get(rid)) || (mid && byMsgId.get(mid));
      if (existing) {
        if (existing.deleted || (!forceManual && (existing.manual || existing.edited))) continue;
        let changed = false;
        for (const k of ['category', 'subcategory', 'item', 'platform', 'order_id', 'enriched_by', 'enriched_at', 'tag']) {
          if (row[k] !== undefined && existing[k] !== row[k]) {
            existing[k] = row[k];
            changed = true;
          }
        }
        if (changed) appliedPatches += 1;
      } else {
        liveRows.push(row);
        if (rid) byId.set(rid, row);
        if (mid) byMsgId.set(mid, row);
        appendedRows += 1;
      }
    }

    if (appliedPatches > 0 || appendedRows > 0) {
      const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, `${liveRows.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');
      fs.renameSync(tmp, filePath);
    }
    return { applied_patches: appliedPatches, appended_rows: appendedRows, total_rows: liveRows.length };
  }, { filePath });
}

export function isSkippedCounterparty(tx, tax = null) {
  const t = tax || loadTaxonomy();
  const patterns = t?.account_scope?.skip_counterparty_patterns || [];
  const hay = `${tx?.counterparty || ''} ${tx?.merchant || ''} ${tx?.item || ''}`.toLowerCase();
  return patterns.some((p) => hay.includes(String(p).toLowerCase()));
}

export function isVariableDigital(tx, tax = null) {
  const t = tax || loadTaxonomy();
  const patterns = t?.variable_digital_patterns || ['google cloud', 'openai api', 'anthropic api', 'gemini api'];
  const hay = `${tx?.counterparty || ''} ${tx?.merchant || ''} ${tx?.item || ''}`.toLowerCase();
  return patterns.some((p) => hay.includes(String(p).toLowerCase()));
}

export function isRecurringGym(tx, tax = null) {
  const t = tax || loadTaxonomy();
  const patterns = t?.recurring_gym_patterns || ['cult.fit', 'fitness club', 'fitness studio'];
  const hay = `${tx?.counterparty || ''} ${tx?.merchant || ''} ${tx?.item || ''}`.toLowerCase();
  return patterns.some((p) => hay.includes(String(p).toLowerCase()));
}

export function isRecurringBill(rawCat, tx = null, tax = null) {
  const t = tax || loadTaxonomy();
  if (tx && isVariableDigital(tx, t)) return false;
  const c = String(rawCat || '').trim().toLowerCase();
  if (c === 'digital') return false;
  if (tx && isRecurringGym(tx, t)) return true;
  const billCats = new Set((t?.recurring_bill_categories || ['bills', 'bills and subscriptions']).map((x) => String(x).toLowerCase()));
  return billCats.has(c) || c.startsWith('subscription-');
}

export function normalizeTag(tx, rawCat = '', tax = null) {
  const t = tax || loadTaxonomy();
  const rawTag = String(tx?.tag || '').trim().toLowerCase();
  if (rawTag === 'family') return 'family';
  if (rawTag === 'personal') return 'personal';
  if (String(rawCat || '').trim().toLowerCase() === 'family') return 'family';
  const famKws = t?.tags?.family_keywords || ['family', 'household', 'parents', 'sibling'];
  const hay = `${tx?.counterparty || ''} ${tx?.merchant || ''} ${tx?.item || ''}`.toLowerCase();
  if (famKws.some((kw) => hay.includes(String(kw).toLowerCase()))) return 'family';
  return 'personal';
}

export function resolveAggregateTag(hasPersonal, hasFamily, fallback = 'personal') {
  if (hasPersonal && hasFamily) return 'personal';
  if (hasFamily) return 'family';
  if (hasPersonal) return 'personal';
  return fallback === 'family' ? 'family' : 'personal';
}

export function mapCanonicalNonRecurring(rawCat, tx = null, tax = null) {
  const t = tax || loadTaxonomy();
  if (tx && isVariableDigital(tx, t)) return 'digital';
  const c = String(rawCat || '').trim().toLowerCase();
  const aliases = t?.non_recurring?.category_aliases || {};
  for (const [canon, aliasList] of Object.entries(aliases)) {
    if (c === canon || (Array.isArray(aliasList) && aliasList.includes(c))) {
      return canon;
    }
  }
  return 'transfer';
}

export function classifySubcategory(catKey, tx, tax = null) {
  const t = tax || loadTaxonomy();
  const nr = t?.non_recurring || {};
  const stdSubs = nr.standard_subcategories || {};
  if (!Object.prototype.hasOwnProperty.call(stdSubs, catKey)) return '';

  if (catKey === 'transfer') {
    const rawTag = String(tx?.tag || '').trim().toLowerCase();
    const rawCat = String(tx?.category || '').trim().toLowerCase();
    if (rawTag === 'family' || rawCat === 'family') return 'family';
  }

  const rawSub = String(tx?.subcategory || '').trim().toLowerCase();
  if (rawSub) {
    if (catKey === 'travel' && rawSub === 'stays & other') return 'hotel';
    if (catKey === 'health' && (rawSub === 'fitness' || rawSub === 'gym')) return 'medical';
    if (catKey === 'health' && rawSub === 'hygiene') return 'salon';
    if (!(catKey === 'shopping' && (rawSub === 'online' || rawSub === 'offline'))) {
      if (Array.isArray(stdSubs[catKey]) && stdSubs[catKey].includes(rawSub)) return rawSub;
    }
  }

  const rules = (nr.subcategory_rules && nr.subcategory_rules[catKey]) || [];
  if (!rules.length) return '';
  const hay = `${tx?.item || ''} ${tx?.counterparty || ''} ${tx?.merchant || ''}`.toLowerCase();
  let fallbackLabel = '';
  for (const rule of rules) {
    const kws = Array.isArray(rule.keywords) ? rule.keywords : [];
    if (kws.some((kw) => hay.includes(String(kw).toLowerCase()))) {
      return String(rule.label);
    }
    if (rule.fallback) fallbackLabel = String(rule.label);
  }
  return fallbackLabel;
}

export function resolveRefundTarget(tx, tax = null) {
  const t = tax || loadTaxonomy();
  const rawCat = String(tx?.category || '').trim().toLowerCase();
  if (rawCat && !['refund', 'income', 'miscellaneous', 'other'].includes(rawCat)) {
    const canon = mapCanonicalNonRecurring(rawCat, tx, t);
    const sub = classifySubcategory(canon, tx, t);
    return { category: canon, subcategory: sub };
  }
  const hay = `${tx?.counterparty || ''} ${tx?.merchant || ''} ${tx?.item || ''}`.toLowerCase();
  const rules = t?.non_recurring?.refund_category_rules || [];
  let fb = { category: 'shopping', subcategory: 'general' };
  for (const rule of rules) {
    const kws = Array.isArray(rule.keywords) ? rule.keywords : [];
    if (kws.some((kw) => hay.includes(String(kw).toLowerCase()))) {
      return { category: String(rule.category), subcategory: String(rule.subcategory || '') };
    }
    if (rule.fallback) {
      fb = { category: String(rule.category), subcategory: String(rule.subcategory || '') };
    }
  }
  return fb;
}

export function isAllowedSelectiveAccount(tx, tax = null) {
  const t = tax || loadTaxonomy();
  if (isSkippedCounterparty(tx, t)) return false;
  const direction = String(tx?.direction || 'debit').trim().toLowerCase();
  if (direction === 'credit') return false;
  if (tx?.allow_selective_account) return true;

  const sel = t?.account_scope?.selective_account_scope || {};
  const allowedCats = new Set((sel.allowed_categories || ['food', 'shopping', 'travel']).map((x) => String(x).trim().toLowerCase()));
  const rawCat = String(tx?.category || '').trim().toLowerCase();
  if (rawCat && !['miscellaneous', 'other', 'refund'].includes(rawCat)) {
    if (isRecurringBill(rawCat, tx, t)) return false;
    const canon = mapCanonicalNonRecurring(rawCat, tx, t);
    if (!allowedCats.has(canon)) return false;
  }

  const allowedMerchantsMap = sel.allowed_merchants || {};
  const merchantPatterns = [];
  for (const [catKey, pats] of Object.entries(allowedMerchantsMap)) {
    if (allowedCats.has(String(catKey).trim().toLowerCase()) && Array.isArray(pats)) {
      for (const p of pats) merchantPatterns.push(String(p).toLowerCase());
    }
  }
  const hay = `${tx?.counterparty || ''} ${tx?.merchant || ''} ${tx?.item || ''} ${tx?.platform || ''}`.toLowerCase();
  return merchantPatterns.some((p) => hay.includes(p));
}

export function isExcludedAccount(tx, tax = null) {
  const t = tax || loadTaxonomy();
  const excludedAccts = (t?.account_scope?.excluded_accounts || []).map((x) => String(x).toLowerCase());
  const excludedPats = (t?.account_scope?.excluded_source_patterns || []).map((x) => String(x).toLowerCase());
  const combined = `${tx?.account || ''} ${tx?.source || ''} ${tx?.via || ''}`.toLowerCase();
  const isExcluded = excludedAccts.some((ex) => ex && combined.includes(ex))
    || excludedPats.some((p) => p && combined.includes(p));
  if (!isExcluded) return false;
  return !isAllowedSelectiveAccount(tx, t);
}

/**
 * Multi-category cart priority classifier:
 * electronics -> toiletries -> apparel -> groceries -> general.
 */
export function classifyCartItems(items, platformDefaultCat = 'shopping', platformDefaultSub = 'groceries', tax = null) {
  const t = tax || loadTaxonomy();
  const joined = (items || []).map((x) => String(x || '')).join(' ').trim().toLowerCase();
  if (!joined) return { category: platformDefaultCat, subcategory: platformDefaultSub };

  const shopRules = t?.non_recurring?.subcategory_rules?.shopping || [];
  for (const rule of shopRules) {
    if (rule.fallback) continue;
    const kws = Array.isArray(rule.keywords) ? rule.keywords : [];
    if (kws.some((kw) => joined.includes(String(kw).toLowerCase()))) {
      return { category: 'shopping', subcategory: String(rule.label) };
    }
  }

  const foodKws = t?.p2p_heuristic?.food_keywords || [];
  if (foodKws.some((kw) => joined.includes(String(kw).toLowerCase()))) {
    return { category: 'food', subcategory: 'online' };
  }

  return { category: platformDefaultCat, subcategory: platformDefaultSub };
}

function dateDiffDays(d1, d2) {
  if (!d1 || !d2) return 999;
  const t1 = Date.parse(`${String(d1).slice(0, 10)}T00:00:00Z`);
  const t2 = Date.parse(`${String(d2).slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(t1) || !Number.isFinite(t2)) return 999;
  return Math.abs(Math.round((t1 - t2) / 86400000));
}

/**
 * Counts how many transactions in `history` (including `tx` itself if not already present)
 * match the same normalized payee within `windowDays` of `tx.date`.
 */
export function countRecentPayeeOccurrences(tx, history = [], windowDays = 7) {
  const key = merchantCacheKey(tx?.counterparty || tx?.merchant || '');
  if (!key) return 1;
  const txDate = String(tx?.date || '').slice(0, 10);
  const seenIds = new Set();
  let count = 0;

  for (const h of history || []) {
    if (!h || h.deleted) continue;
    if (String(h.direction || 'debit').toLowerCase() !== 'debit') continue;
    const hKey = merchantCacheKey(h.counterparty || h.merchant || '');
    if (hKey !== key) continue;
    if (txDate && h.date && dateDiffDays(txDate, h.date) > windowDays) continue;
    const hid = String(h.id || h.messageId || '');
    if (hid) {
      if (seenIds.has(hid)) continue;
      seenIds.add(hid);
    }
    count += 1;
  }

  const txId = String(tx?.id || tx?.messageId || '');
  if (!txId || !seenIds.has(txId)) {
    count += 1;
  }
  return count;
}

export function classifyRawCategory(tx, { merchantCache = {}, tax = null } = {}) {
  const t = tax || loadTaxonomy();
  if ((tx?.manual || tx?.edited || tx?.enriched_by) && tx?.category && String(tx.category).trim()) {
    return { category: String(tx.category).trim().toLowerCase(), method: 'explicit' };
  }
  if (isVariableDigital(tx, t)) {
    return { category: 'digital', method: 'keyword-rule' };
  }

  const hay = `${tx?.counterparty || ''} ${tx?.merchant || ''} ${tx?.item || ''}`.toLowerCase();
  const cpKey = merchantCacheKey(tx?.counterparty || tx?.merchant || '');

  // Stage 1: Merchant cache lookup (instant deterministic hit)
  if (cpKey && merchantCache[cpKey]) {
    const cached = merchantCache[cpKey];
    const rawC = typeof cached === 'string' ? cached : cached.category;
    if (rawC) return { category: String(rawC).trim().toLowerCase(), method: 'merchant-cache', cachedSub: cached.subcategory || '' };
  }

  // Stage 2: Canonical category keyword rules (order preserved: digital -> shopping -> food -> travel -> health -> house -> education -> entertainment)
  const catKws = t?.non_recurring?.category_keywords || {};
  const order = t?.non_recurring?.order || Object.keys(catKws);
  for (const cat of order) {
    const words = catKws[cat] || [];
    if (words.some((w) => hay.includes(String(w).toLowerCase()))) {
      return { category: cat, method: 'keyword-rule' };
    }
  }

  // Stage 3: Food keywords guard
  const foodKws = t?.p2p_heuristic?.food_keywords || [];
  if (foodKws.some((kw) => hay.includes(String(kw).toLowerCase()))) {
    return { category: 'food', method: 'keyword-rule' };
  }

  const stored = String(tx?.category || '').trim().toLowerCase();
  if (stored && stored !== 'miscellaneous' && stored !== 'other') {
    return { category: stored, method: 'stored' };
  }

  return { category: 'miscellaneous', method: 'default-fallback' };
}

/**
 * Full canonical transaction classifier.
 * Implements 9-category taxonomy, selective account scoping, refund targeting,
 * P2P UPI cab heuristic (₹45–₹600) with repeat-payee guard (>=3x in 7d),
 * and personal/family tags.
 */
export function classifyTransaction(tx, { merchantCache = {}, tax = null, history = [] } = {}) {
  const t = tax || loadTaxonomy();
  if (tx?.deleted) return { skip: true, skip_reason: 'deleted', kind: 'skip' };
  if (isSkippedCounterparty(tx, t)) return { skip: true, skip_reason: 'skipped_counterparty', kind: 'skip' };
  if (isExcludedAccount(tx, t)) return { skip: true, skip_reason: 'excluded_account', kind: 'skip' };

  const amount = Number(tx?.amount ?? tx?.amount_inr ?? 0);
  if (!Number.isFinite(amount) || amount <= 0) {
    return { skip: true, skip_reason: 'invalid_amount', kind: 'skip' };
  }

  const direction = String(tx?.direction || 'debit').trim().toLowerCase();
  const isRefund = direction === 'refund' || String(tx?.category || '').trim().toLowerCase() === 'refund';

  if (direction === 'credit' && !isRefund) {
    return {
      skip: false,
      skip_reason: '',
      kind: 'credit',
      category: 'income',
      subcategory: '',
      tag: 'personal',
      amount,
      method: 'credit',
    };
  }

  if (isRefund) {
    const { category: refCat, subcategory: refSub } = resolveRefundTarget(tx, t);
    return {
      skip: false,
      skip_reason: '',
      kind: 'refund',
      category: refCat,
      subcategory: refSub,
      tag: normalizeTag(tx, refCat, t),
      amount,
      method: 'refund-rule',
    };
  }

  const rawRes = classifyRawCategory(tx, { merchantCache, tax: t });
  const rawCat = rawRes.category;
  const tag = normalizeTag(tx, rawCat, t);

  if (isRecurringBill(rawCat, tx, t)) {
    return {
      skip: false,
      skip_reason: '',
      kind: 'recurring',
      category: rawCat,
      subcategory: '',
      tag,
      amount,
      method: rawRes.method,
    };
  }

  // P2P UPI heuristic for unidentified personal UPIs
  const p2p = t?.p2p_heuristic || {};
  const minCab = Number(p2p.min_cab_amount_inr ?? 45);
  const maxCab = Number(p2p.max_cab_amount_inr ?? 600);
  const repeatMin = Number(p2p.repeat_payee_min_count ?? 3);
  const repeatWindow = Number(p2p.repeat_payee_window_days ?? 7);
  const exclP2p = (p2p.exclude_counterparty_patterns || []).map((x) => String(x).toLowerCase());
  const cpLow = `${tx?.counterparty || ''} ${tx?.merchant || ''}`.toLowerCase();

  let canon;
  let sub;
  let method = rawRes.method;

  if (['miscellaneous', 'other', ''].includes(rawCat) && !exclP2p.some((ex) => ex && cpLow.includes(ex))) {
    if (tag === 'family') {
      canon = 'transfer';
      sub = 'family';
      method = 'p2p-family';
    } else {
      const foodKws = p2p.food_keywords || [];
      if (foodKws.some((kw) => cpLow.includes(String(kw).toLowerCase()))) {
        canon = 'food';
        sub = classifySubcategory('food', tx, t);
        method = 'p2p-food-guard';
      } else if (amount < minCab) {
        canon = String(p2p.under_min_category || 'food');
        sub = String(p2p.under_min_subcategory || 'offline');
        method = 'p2p-under-min';
      } else if (amount <= maxCab) {
        const recentCount = countRecentPayeeOccurrences(tx, history, repeatWindow);
        if (recentCount >= repeatMin) {
          canon = String(p2p.repeat_payee_category || 'food');
          sub = String(p2p.repeat_payee_subcategory || 'offline');
          method = 'p2p-repeat-payee-guard';
        } else {
          canon = String(p2p.cab_category || 'travel');
          sub = String(p2p.cab_subcategory || 'cab');
          method = 'p2p-cab-heuristic';
        }
      } else {
        canon = String(p2p.over_threshold_category || 'transfer');
        sub = String(p2p.over_threshold_subcategory || 'unclassified');
        method = 'p2p-over-max';
      }
    }
  } else {
    canon = mapCanonicalNonRecurring(rawCat, tx, t);
    sub = rawRes.cachedSub || classifySubcategory(canon, tx, t);
  }

  return {
    skip: false,
    skip_reason: '',
    kind: 'non_recurring',
    category: canon,
    subcategory: sub,
    tag,
    amount,
    method,
  };
}

/**
 * Convenience wrapper for single-merchant classification (used by store, CSV, and tests).
 */
export function classifyExpense(merchant, config = {}, merchantCache = {}, extraText = '', taxonomy = null, txContext = {}) {
  const tax = taxonomy || loadTaxonomy();
  const cleanMerchant = normalizeMerchant(merchant);
  const res = classifyTransaction(
    {
      merchant: cleanMerchant,
      counterparty: cleanMerchant,
      item: extraText,
      amount: txContext.amount ?? 100,
      date: txContext.date || '',
      account: txContext.account || '',
      tag: txContext.tag || '',
      direction: txContext.direction || 'debit',
      id: txContext.id || '',
    },
    { merchantCache, tax, history: txContext.history || [] }
  );

  if (res.skip) {
    return {
      category: 'transfer',
      subcategory: 'unclassified',
      tag: 'personal',
      method: res.skip_reason || 'skipped',
      confidence: 0.2,
    };
  }

  return {
    category: res.category,
    subcategory: res.subcategory || '',
    tag: res.tag || 'personal',
    method: res.method || 'keyword-rule',
    confidence: res.method === 'default-fallback' ? 0.4 : 0.95,
  };
}

export function parseBankEmail(email, config = {}, merchantCache = {}, recurringItems = [], taxonomy = null, history = []) {
  const tax = taxonomy || loadTaxonomy();
  const messageId = String(email.messageId || email.id || '').trim();
  const subject = String(email.subject || '');
  const snippet = String(email.snippet || email.body || '');
  const combined = `${subject} ${snippet}`;
  const lower = combined.toLowerCase();

  const parser = (config.emailParsers && config.emailParsers[0]) || {
    amountRegex: '(?:INR|Rs\\.?|₹|USD|EUR|GBP|\\$|€|£)\\s*([0-9][0-9,]*(?:\\.[0-9]{1,2})?)',
    merchantRegex: '(?:at|to|for|merchant[:\\s]+)\\s+([A-Za-z0-9 &\'.\\-/]{2,42}?)(?:\\s+on|\\s+using|\\.|\\s*\\(|$)',
    accountRegex: '(?:card|acct|account|a/c)\\s*(?:ending\\s*(?:in\\s*)?)?(\\*?[0-9]{4})',
    debitKeywords: ['debited', 'charged', 'spent', 'purchase', 'payment', 'paid', 'transaction', 'receipt', 'renewal', 'billed'],
    ignoreKeywords: ['otp', 'one-time password', 'verification code', 'declined', 'failed', 'promo'],
  };

  if ((parser.ignoreKeywords || []).some((kw) => lower.includes(kw.toLowerCase()))) {
    return { skipped: true, reason: 'ignored-keyword', messageId };
  }

  if (!(parser.debitKeywords || []).some((kw) => lower.includes(kw.toLowerCase()))) {
    return { skipped: true, reason: 'not-a-debit-alert', messageId };
  }

  const amtMatch = combined.match(new RegExp(parser.amountRegex, 'i'));
  if (!amtMatch) {
    return { skipped: true, reason: 'no-amount-found', messageId };
  }
  const amount = Math.round(parseFloat(amtMatch[1].replace(/,/g, '')) * 100) / 100;
  if (!Number.isFinite(amount) || amount <= 0) {
    return { skipped: true, reason: 'invalid-amount', messageId };
  }

  const merchMatch = combined.match(new RegExp(parser.merchantRegex, 'i'));
  const merchant = normalizeMerchant(merchMatch ? merchMatch[1] : (email.sender || 'Unknown Merchant'));

  const acctMatch = combined.match(new RegExp(parser.accountRegex, 'i'));
  const rawLast4 = acctMatch ? acctMatch[1].replace(/^\*/, '') : '';
  const account = (config.accounts || []).find((a) => rawLast4 && a.includes(rawLast4))
    || (rawLast4 ? `Card *${rawLast4}` : (config.accounts?.[0] || 'Default Account'));

  const date = String(email.date || new Date().toISOString().slice(0, 10)).slice(0, 10);
  const ym = date.slice(0, 7);

  // Check recurring debit match first
  const matchedRecurring = (recurringItems || []).find((item) => {
    const itemName = String(item.name || '').toLowerCase();
    const mLower = merchant.toLowerCase();
    const nameMatch = itemName && (mLower.includes(itemName) || itemName.includes(mLower) || lower.includes(itemName));
    const amountClose = Math.abs(Number(item.amount || 0) - amount) <= Math.max(2, Number(item.amount || 0) * 0.08);
    return nameMatch && amountClose;
  });

  if (matchedRecurring) {
    return {
      skipped: false,
      type: 'recurring-match',
      messageId,
      date,
      ym,
      amount,
      merchant,
      account,
      recurringId: matchedRecurring.id,
      recurringName: matchedRecurring.name,
      category: matchedRecurring.category,
      method: 'recurring-debit-match',
    };
  }

  const isRefund = /\b(refund|refunded|reversed|cashback credit)\b/i.test(lower);
  const txCandidate = {
    id: `tx-${messageId || Date.now()}`,
    messageId: messageId || `gen-${date}-${merchantCacheKey(merchant)}-${amount}`,
    date,
    merchant,
    counterparty: merchant,
    amount,
    account,
    direction: isRefund ? 'refund' : 'debit',
  };

  const cls = classifyTransaction(txCandidate, { merchantCache, tax, history });
  if (cls.skip) {
    return { skipped: true, reason: cls.skip_reason, messageId };
  }

  return {
    skipped: false,
    type: 'transaction',
    transaction: {
      id: txCandidate.id,
      messageId: txCandidate.messageId,
      date,
      merchant,
      amount,
      category: cls.category,
      subcategory: cls.subcategory,
      tag: cls.tag || 'personal',
      direction: txCandidate.direction,
      account,
      source: 'email',
      classificationMethod: cls.method,
    },
    classification: cls,
  };
}

export function appendTransactionsJsonl(jsonlPath, transactions) {
  if (!transactions || transactions.length === 0) return [];
  const before = loadLedger(jsonlPath, true);
  const existingKeys = new Set(before.map((r) => r.messageId || r.id).filter(Boolean));
  const fresh = transactions.filter((tx) => {
    const k = tx.messageId || tx.id;
    if (k && existingKeys.has(k)) return false;
    if (k) existingKeys.add(k);
    return true;
  });
  if (fresh.length === 0) return [];
  mergeLedgerUpdates({ filePath: jsonlPath, newRows: fresh });
  return fresh;
}

export function parseCsvExpenses(csvText, config = {}, merchantCache = {}, taxonomy = null) {
  const tax = taxonomy || loadTaxonomy();
  const lines = String(csvText || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) return [];
  const startIdx = /^date\s*,/i.test(lines[0]) ? 1 : 0;
  const parsed = [];
  for (let i = startIdx; i < lines.length; i++) {
    const cols = lines[i].split(',').map((c) => c.trim().replace(/^"|"$/g, ''));
    if (cols.length < 3) continue;
    const [date, merchant, rawAmt, rawAccount, rawTag] = cols;
    const amount = Math.round(parseFloat(String(rawAmt).replace(/[^0-9.]/g, '')) * 100) / 100;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !merchant || !Number.isFinite(amount) || amount <= 0) continue;
    const cls = classifyExpense(merchant, config, merchantCache, '', tax, { amount, date, tag: rawTag || '', history: parsed });
    parsed.push({
      id: `csv-${date}-${i}-${Math.round(amount * 100)}`,
      messageId: `csv-${date}-${merchantCacheKey(merchant)}-${amount}`,
      date,
      merchant: normalizeMerchant(merchant),
      amount,
      category: cls.category,
      subcategory: cls.subcategory,
      tag: cls.tag || 'personal',
      account: rawAccount || (config.accounts?.[0] || 'Default Account'),
      source: 'csv',
      classificationMethod: cls.method,
    });
  }
  return parsed;
}
