import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Deterministic regex-first email alert parser (Tier 1), user-configurable taxonomy
 * classifier, optional user-defined customRules engine (amount / repeat-payee / keyword
 * rules with zero hardcoded thresholds), multi-category cart priority engine,
 * selective account scoping, and lock-guarded JSONL ledger merge.
 * Zero LLM calls per transaction.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const USER_TAXONOMY_PATH = path.resolve(__dirname, '..', 'config', 'taxonomy.json');
export const EXAMPLE_TAXONOMY_PATH = path.resolve(__dirname, '..', 'config', 'taxonomy.example.json');
export const DEFAULT_TAXONOMY_PATH = fs.existsSync(USER_TAXONOMY_PATH)
  ? USER_TAXONOMY_PATH
  : EXAMPLE_TAXONOMY_PATH;

let _cachedDefaultTaxonomy = null;

export function resolveTaxonomyPath(rootDir = path.resolve(__dirname, '..')) {
  const userPath = path.join(rootDir, 'config', 'taxonomy.json');
  if (fs.existsSync(userPath)) return userPath;
  return path.join(rootDir, 'config', 'taxonomy.example.json');
}

export function loadTaxonomy(filePath = null) {
  const target = filePath || resolveTaxonomyPath();
  if (!filePath && _cachedDefaultTaxonomy) {
    return _cachedDefaultTaxonomy;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
    if (!filePath) _cachedDefaultTaxonomy = parsed;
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
        for (const k of ['category', 'subcategory', 'item', 'items', 'platform', 'order_id', 'enriched_by', 'enriched_at', 'tag']) {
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

export function getDefaultCategory(tax = null) {
  const t = tax || loadTaxonomy();
  const nr = t?.non_recurring || {};
  if (nr.default_category) return String(nr.default_category).trim().toLowerCase();
  const order = Array.isArray(nr.order) ? nr.order : [];
  if (order.length) return String(order[order.length - 1]).trim().toLowerCase();
  return 'other';
}

export function getDefaultSubcategory(tax = null) {
  const t = tax || loadTaxonomy();
  const nr = t?.non_recurring || {};
  if (nr.default_subcategory !== undefined) return String(nr.default_subcategory).trim().toLowerCase();
  return 'unclassified';
}

export function isSkippedCounterparty(tx, tax = null) {
  const t = tax || loadTaxonomy();
  const patterns = t?.account_scope?.skip_counterparty_patterns || [];
  const hay = `${tx?.counterparty || ''} ${tx?.merchant || ''} ${tx?.item || ''}`.toLowerCase();
  return patterns.some((p) => hay.includes(String(p).toLowerCase()));
}

export function isVariableDigital(tx, tax = null) {
  const t = tax || loadTaxonomy();
  const patterns = t?.variable_digital_patterns || [];
  const hay = `${tx?.counterparty || ''} ${tx?.merchant || ''} ${tx?.item || ''}`.toLowerCase();
  return patterns.some((p) => hay.includes(String(p).toLowerCase()));
}

export function isRecurringGym(tx, tax = null) {
  const t = tax || loadTaxonomy();
  const patterns = t?.recurring_gym_patterns || [];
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
  const allowed = (t?.tags?.allowed || ['personal', 'family']).map((x) => String(x).trim().toLowerCase());
  const defaultTag = String(t?.tags?.default || allowed[0] || 'personal').trim().toLowerCase();
  const rawTag = String(tx?.tag || '').trim().toLowerCase();
  if (rawTag && allowed.includes(rawTag)) return rawTag;
  const catLow = String(rawCat || '').trim().toLowerCase();
  if (catLow && allowed.includes(catLow) && catLow !== defaultTag) return catLow;
  const famKws = t?.tags?.family_keywords || [];
  const hay = `${tx?.counterparty || ''} ${tx?.merchant || ''} ${tx?.item || ''}`.toLowerCase();
  if (allowed.includes('family') && famKws.some((kw) => hay.includes(String(kw).toLowerCase()))) return 'family';
  return defaultTag;
}

export function resolveAggregateTag(hasPersonal, hasFamily, fallback = 'personal') {
  if (hasPersonal && hasFamily) return 'personal';
  if (hasFamily) return 'family';
  if (hasPersonal) return 'personal';
  return fallback === 'family' ? 'family' : 'personal';
}

export function mapCanonicalNonRecurring(rawCat, tx = null, tax = null) {
  const t = tax || loadTaxonomy();
  const nr = t?.non_recurring || {};
  const order = Array.isArray(nr.order) ? nr.order.map((x) => String(x).trim().toLowerCase()) : [];
  if (tx && isVariableDigital(tx, t) && (order.length === 0 || order.includes('digital'))) return 'digital';
  const c = String(rawCat || '').trim().toLowerCase();
  if (c && order.includes(c)) return c;
  const aliases = nr.category_aliases || {};
  for (const [canon, aliasList] of Object.entries(aliases)) {
    const canonLow = String(canon).trim().toLowerCase();
    if (c === canonLow || (Array.isArray(aliasList) && aliasList.map((a) => String(a).toLowerCase()).includes(c))) {
      return canonLow;
    }
  }
  return getDefaultCategory(t);
}

export function classifySubcategory(catKey, tx, tax = null) {
  const t = tax || loadTaxonomy();
  const nr = t?.non_recurring || {};
  const stdSubs = nr.standard_subcategories || {};
  if (!Object.prototype.hasOwnProperty.call(stdSubs, catKey)) return '';

  const defaultCat = getDefaultCategory(t);
  if (catKey === defaultCat) {
    const rawTag = String(tx?.tag || '').trim().toLowerCase();
    const rawCat = String(tx?.category || '').trim().toLowerCase();
    if ((rawTag === 'family' || rawCat === 'family') && Array.isArray(stdSubs[catKey]) && stdSubs[catKey].includes('family')) {
      return 'family';
    }
  }

  const rawSub = String(tx?.subcategory || '').trim().toLowerCase();
  if (rawSub && Array.isArray(stdSubs[catKey]) && stdSubs[catKey].includes(rawSub)) {
    return rawSub;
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
  let fb = { category: getDefaultCategory(t), subcategory: getDefaultSubcategory(t) };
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
  const allowedCats = new Set((sel.allowed_categories || []).map((x) => String(x).trim().toLowerCase()));
  const rawCat = String(tx?.category || '').trim().toLowerCase();
  if (rawCat && !['miscellaneous', 'other', 'refund'].includes(rawCat)) {
    if (isRecurringBill(rawCat, tx, t)) return false;
    const canon = mapCanonicalNonRecurring(rawCat, tx, t);
    if (allowedCats.size > 0 && !allowedCats.has(canon)) return false;
  }

  const allowedMerchantsMap = sel.allowed_merchants || {};
  const merchantPatterns = [];
  for (const [catKey, pats] of Object.entries(allowedMerchantsMap)) {
    if ((allowedCats.size === 0 || allowedCats.has(String(catKey).trim().toLowerCase())) && Array.isArray(pats)) {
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
 * Multi-category cart priority classifier driven by the user's configured
 * shopping subcategory_rules order (e.g. electronics -> toiletries -> apparel -> groceries -> general).
 */
export function classifyCartItems(items, platformDefaultCat = 'shopping', platformDefaultSub = 'general', tax = null) {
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

  const foodKws = t?.non_recurring?.category_keywords?.food || [];
  if (foodKws.some((kw) => joined.includes(String(kw).toLowerCase()))) {
    return { category: 'food', subcategory: classifySubcategory('food', { item: joined }, t) };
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

/**
 * Evaluates user-defined customRules from config/taxonomy.json in order.
 * Zero hardcoded thresholds: rules only fire if explicitly configured by the user.
 */
export function evaluateCustomRules(tx, { amount, rawCat, tag, history = [], tax = null } = {}) {
  const t = tax || loadTaxonomy();
  const rules = Array.isArray(t?.customRules) ? t.customRules : [];
  if (!rules.length) return null;

  const isUnclassified = ['miscellaneous', 'other', ''].includes(String(rawCat || '').toLowerCase());
  const hay = `${tx?.counterparty || ''} ${tx?.merchant || ''} ${tx?.item || ''}`.toLowerCase();
  const acctLow = String(tx?.account || '').toLowerCase();

  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i];
    if (!rule || rule.enabled === false) continue;
    const match = rule.match || {};
    const assign = rule.assign || {};
    if (!assign.category) continue;

    // By default, custom rules only target unclassified debits unless onlyUnclassified is explicitly false
    const onlyUnclassified = match.onlyUnclassified !== false;
    if (onlyUnclassified && !isUnclassified) continue;

    if (match.minAmount !== undefined && Number.isFinite(Number(match.minAmount))) {
      if (amount < Number(match.minAmount)) continue;
    }
    if (match.maxAmount !== undefined && Number.isFinite(Number(match.maxAmount))) {
      if (amount > Number(match.maxAmount)) continue;
    }
    if (match.ltAmount !== undefined && Number.isFinite(Number(match.ltAmount))) {
      if (!(amount < Number(match.ltAmount))) continue;
    }
    if (match.gtAmount !== undefined && Number.isFinite(Number(match.gtAmount))) {
      if (!(amount > Number(match.gtAmount))) continue;
    }

    if (Array.isArray(match.includeKeywords) && match.includeKeywords.length > 0) {
      if (!match.includeKeywords.some((kw) => hay.includes(String(kw).toLowerCase()))) continue;
    }
    if (Array.isArray(match.excludeKeywords) && match.excludeKeywords.length > 0) {
      if (match.excludeKeywords.some((kw) => hay.includes(String(kw).toLowerCase()))) continue;
    }
    if (Array.isArray(match.accounts) && match.accounts.length > 0) {
      if (!match.accounts.some((a) => acctLow.includes(String(a).toLowerCase()))) continue;
    }
    if (Array.isArray(match.tags) && match.tags.length > 0) {
      const allowedTags = match.tags.map((x) => String(x).toLowerCase());
      if (!allowedTags.includes(String(tag || '').toLowerCase())) continue;
    }

    if (match.minRepeatCount !== undefined && Number.isFinite(Number(match.minRepeatCount))) {
      const windowDays = Number.isFinite(Number(match.repeatWindowDays)) ? Number(match.repeatWindowDays) : 7;
      const occurrences = countRecentPayeeOccurrences(tx, history, windowDays);
      if (occurrences < Number(match.minRepeatCount)) continue;
    }

    const canon = mapCanonicalNonRecurring(assign.category, tx, t);
    const sub = assign.subcategory !== undefined
      ? String(assign.subcategory).trim().toLowerCase()
      : classifySubcategory(canon, tx, t);
    const nextTag = assign.tag ? normalizeTag({ tag: assign.tag }, canon, t) : tag;
    return {
      category: canon,
      subcategory: sub,
      tag: nextTag,
      method: `custom-rule:${rule.id || i + 1}`,
    };
  }

  return null;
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

  // Stage 2: User-configured category keyword rules (evaluated in taxonomy.non_recurring.order)
  const catKws = t?.non_recurring?.category_keywords || {};
  const order = t?.non_recurring?.order || Object.keys(catKws);
  for (const cat of order) {
    const words = catKws[cat] || [];
    if (words.some((w) => hay.includes(String(w).toLowerCase()))) {
      return { category: cat, method: 'keyword-rule' };
    }
  }

  const stored = String(tx?.category || '').trim().toLowerCase();
  if (stored && stored !== 'miscellaneous' && stored !== 'other') {
    return { category: stored, method: 'stored' };
  }

  return { category: 'miscellaneous', method: 'default-fallback' };
}

/**
 * Full transaction classifier driven 100% by the user's taxonomy config.
 * Evaluates selective account scoping, refunds, recurring bills, merchant cache,
 * category keyword rules, optional user-configured customRules (zero hardcoded
 * amount thresholds), and configurable tags.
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
      tag: normalizeTag(tx, '', t),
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
  let tag = normalizeTag(tx, rawCat, t);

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

  let canon;
  let sub;
  let method = rawRes.method;

  // Evaluate user-defined customRules (only fires when configured in taxonomy.customRules)
  const customHit = evaluateCustomRules(tx, { amount, rawCat, tag, history, tax: t });
  if (customHit) {
    canon = customHit.category;
    sub = customHit.subcategory;
    tag = customHit.tag;
    method = customHit.method;
  } else if (['miscellaneous', 'other', ''].includes(rawCat)) {
    canon = getDefaultCategory(t);
    sub = classifySubcategory(canon, { ...tx, tag }, t) || getDefaultSubcategory(t);
    method = 'default-fallback';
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
      category: getDefaultCategory(tax),
      subcategory: getDefaultSubcategory(tax),
      tag: normalizeTag({}, '', tax),
      method: res.skip_reason || 'skipped',
      confidence: 0.2,
    };
  }

  return {
    category: res.category,
    subcategory: res.subcategory || '',
    tag: res.tag || normalizeTag({}, '', tax),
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
      tag: cls.tag || normalizeTag({}, '', tax),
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
      tag: cls.tag || normalizeTag({}, '', tax),
      account: rawAccount || (config.accounts?.[0] || 'Default Account'),
      source: 'csv',
      classificationMethod: cls.method,
    });
  }
  return parsed;
}
