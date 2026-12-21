import {
  classifyCartItems,
  classifySubcategory,
  getDefaultCategory,
  isExcludedAccount,
  isSkippedCounterparty,
  loadTaxonomy,
  mapCanonicalNonRecurring,
} from './classifier.mjs';

/**
 * Tier 3 Enrichment: Optional Browser-Agent Order-History Enrichment adapter
 * + optional light-LLM fallback for unknown merchants.
 *
 * When Tier 1 (bank email alerts) and Tier 2 (zero-token email receipt cross-check)
 * leave a transaction unitemized or unclassified (for example, an e-commerce,
 * quick-commerce, delivery, or ride-hailing charge with no itemized email receipt),
 * this adapter connects to an authenticated browser-agent session (such as
 * `agent-browser-bridge` or a local Playwright runner) to read past order/ride
 * history and apply granular item-level categorization using the user's taxonomy.
 */

function dateDiffDays(d1, d2) {
  if (!d1 || !d2) return 999;
  const t1 = Date.parse(`${String(d1).slice(0, 10)}T00:00:00Z`);
  const t2 = Date.parse(`${String(d2).slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(t1) || !Number.isFinite(t2)) return 999;
  return Math.abs(Math.round((t1 - t2) / 86400000));
}

function getConfiguredPortals(tax = null) {
  const t = tax || loadTaxonomy();
  return t?.browser_enrichment?.portals || {};
}

/**
 * Identifies which configured browser-enrichment portal owns a transaction,
 * or returns null if the transaction is already enriched, excluded, or does
 * not match any configured portal.
 */
export function detectBrowserPortal(tx, tax = null) {
  const t = tax || loadTaxonomy();
  if (!tx || tx.deleted || isExcludedAccount(tx, t) || isSkippedCounterparty(tx, t)) return null;
  if (tx.enriched_by && tx.item) return null;

  const portals = getConfiguredPortals(t);
  const hay = `${tx.counterparty || ''} ${tx.merchant || ''} ${tx.platform || ''}`.toLowerCase();
  for (const [portalKey, cfg] of Object.entries(portals)) {
    const merchants = Array.isArray(cfg?.merchants) ? cfg.merchants : [portalKey];
    if (merchants.some((m) => hay.includes(String(m).toLowerCase()))) {
      return portalKey;
    }
  }
  return null;
}

/**
 * Deterministically matches a single ledger transaction against normalized order/ride
 * history records pulled from a logged-in portal session:
 *   { orderId, date, total, items: string[], merchant, route, platform, category, url }
 */
export function matchPortalOrderToTx(tx, portalKey, orders = [], { maxDays, amountTolerance, taxonomy = null } = {}) {
  const t = taxonomy || loadTaxonomy();
  const cfg = t?.browser_enrichment || {};
  const portalCfg = (cfg.portals && cfg.portals[portalKey]) || {};
  const dayLimit = Number.isFinite(Number(maxDays)) ? Number(maxDays) : Number(cfg.max_days_window ?? 4);
  const amtTol = Number.isFinite(Number(amountTolerance)) ? Number(amountTolerance) : Number(cfg.amount_tolerance ?? 2);

  const txAmt = Number(tx?.amount ?? tx?.amount_inr ?? 0);
  const txDate = String(tx?.date || '').slice(0, 10);
  if (!Number.isFinite(txAmt) || txAmt <= 0) return null;

  const candidates = [];
  for (const order of orders || []) {
    if (!order || typeof order !== 'object') continue;
    const orderTotal = Number(order.total ?? order.amount ?? 0);
    if (!Number.isFinite(orderTotal) || orderTotal <= 0) continue;
    const amtDiff = Math.abs(orderTotal - txAmt);
    if (amtDiff > amtTol) continue;

    const dd = dateDiffDays(txDate, String(order.date || ''));
    if (dd > dayLimit) continue;

    candidates.push({ dd, amtDiff, order });
  }

  if (!candidates.length) return null;
  candidates.sort((a, b) => a.amtDiff - b.amtDiff || a.dd - b.dd);

  const best = candidates[0].order;
  const lineItems = Array.isArray(best.items)
    ? best.items.map((x) => String(x || '').trim()).filter(Boolean)
    : [];

  const defaultCat = portalCfg.default_category || getDefaultCategory(t);
  const defaultSub = portalCfg.default_subcategory || '';

  let category = defaultCat;
  let subcategory = defaultSub;

  if (best.category) {
    category = mapCanonicalNonRecurring(best.category, { item: lineItems.join(' '), merchant: best.merchant || tx.merchant }, t);
    subcategory = best.subcategory
      ? String(best.subcategory).trim().toLowerCase()
      : classifySubcategory(category, { item: lineItems.join(' '), merchant: best.merchant || tx.merchant }, t);
  } else if (best.route) {
    category = mapCanonicalNonRecurring(defaultCat || 'travel', { item: best.route, merchant: best.merchant || tx.merchant }, t);
    subcategory = defaultSub || classifySubcategory(category, { item: best.route, merchant: best.merchant || tx.merchant }, t);
  } else if (lineItems.length > 0) {
    const classified = classifyCartItems(lineItems, defaultCat, defaultSub, t);
    category = classified.category;
    subcategory = classified.subcategory;
  }

  const labelPrefix = best.merchant || portalKey.charAt(0).toUpperCase() + portalKey.slice(1);
  let itemSummary = '';
  if (best.route) {
    itemSummary = `${labelPrefix}: ${String(best.route).trim()}`.slice(0, 100);
  } else if (lineItems.length === 1) {
    itemSummary = lineItems[0].slice(0, 100);
  } else if (lineItems.length > 1) {
    itemSummary = `${lineItems[0]} + ${lineItems.length - 1} more`.slice(0, 100);
  } else {
    itemSummary = `${labelPrefix} order`.slice(0, 100);
  }

  return {
    category,
    subcategory,
    item: itemSummary,
    items: lineItems,
    platform: portalKey,
    order_id: String(best.orderId || best.id || ''),
    enriched_by: 'browser-agent',
    enrichment_source: best.source || 'portal-order-history',
  };
}

/**
 * Pluggable HTTP adapter for `agent-browser-bridge` (or any Playwright-backed
 * order-history bridge). Never stores banking or portal passwords inside
 * finance-tracker; delegates to the user's authenticated browser session.
 */
export function createBrowserBridgeAdapter({
  bridgeUrl = process.env.AGENT_BROWSER_BRIDGE_URL || 'http://127.0.0.1:4325',
  authToken = process.env.AGENT_BROWSER_BRIDGE_TOKEN || '',
  fetchImpl = globalThis.fetch,
  endpointPath = '/api/order-history',
} = {}) {
  return {
    name: 'agent-browser-bridge',
    async fetchOrderHistory({ platform, sinceDate, untilDate, transactions = [] } = {}) {
      if (typeof fetchImpl !== 'function') {
        throw new Error('fetch is unavailable for browser-agent enrichment');
      }
      const url = `${String(bridgeUrl).replace(/\/+$/, '')}${endpointPath}`;
      const headers = { 'Content-Type': 'application/json' };
      if (authToken) headers.Authorization = `Bearer ${authToken}`;
      const res = await fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          platform,
          sinceDate,
          untilDate,
          amounts: transactions.map((t) => Number(t.amount || 0)).filter((n) => n > 0),
        }),
      });
      if (!res.ok) {
        throw new Error(`Browser bridge HTTP ${res.status} for platform ${platform}`);
      }
      const data = await res.json();
      return Array.isArray(data) ? data : (Array.isArray(data?.orders) ? data.orders : []);
    },
  };
}

/**
 * Deterministic in-memory portal fixture adapter for tests and dry-run previews.
 */
export function createMockPortalAdapter(ordersByPlatform = {}) {
  return {
    name: 'mock-portal-adapter',
    async fetchOrderHistory({ platform } = {}) {
      const list = ordersByPlatform[platform];
      return Array.isArray(list) ? list : [];
    },
  };
}

/**
 * Runs Tier 3 Browser-Agent Order-History Enrichment across transactions,
 * followed by an optional opt-in light-LLM fallback for remaining unknown merchants.
 */
export async function enrichWithBrowserAgent(
  transactions = [],
  { adapter = null, taxonomy = null, maxDays, amountTolerance, llmFallback = null } = {}
) {
  const t = taxonomy || loadTaxonomy();
  const changes = [];
  const llmChanges = [];
  const skipped = [];

  if (adapter && typeof adapter.fetchOrderHistory === 'function') {
    const byPortal = new Map();
    for (const tx of transactions) {
      const portal = detectBrowserPortal(tx, t);
      if (!portal) continue;
      if (!byPortal.has(portal)) byPortal.set(portal, []);
      byPortal.get(portal).push(tx);
    }

    for (const [portalKey, group] of byPortal.entries()) {
      const dates = group.map((x) => String(x.date || '').slice(0, 10)).filter(Boolean).sort();
      const sinceDate = dates[0] || '';
      const untilDate = dates[dates.length - 1] || '';
      let orders = [];
      try {
        orders = await adapter.fetchOrderHistory({
          platform: portalKey,
          sinceDate,
          untilDate,
          transactions: group,
        });
      } catch (err) {
        skipped.push({ platform: portalKey, reason: err?.message || 'adapter-error' });
        continue;
      }

      for (const tx of group) {
        const patch = matchPortalOrderToTx(tx, portalKey, orders, { maxDays, amountTolerance, taxonomy: t });
        if (!patch) continue;
        Object.assign(tx, patch, { enriched_at: new Date().toISOString() });
        changes.push({ id: tx.id, platform: portalKey, merchant: tx.merchant || tx.counterparty, patch });
      }
    }
  }

  // Optional opt-in light-LLM fallback for still-unclassified merchants
  if (typeof llmFallback === 'function') {
    const defaultCat = getDefaultCategory(t);
    for (const tx of transactions) {
      if (!tx || tx.deleted || tx.enriched_by || tx.manual || tx.edited) continue;
      const isFallback = tx.classificationMethod === 'default-fallback'
        || (tx.category === defaultCat && (!tx.subcategory || tx.subcategory === 'unclassified'));
      if (!isFallback) continue;
      try {
        const suggestion = await llmFallback(tx, t);
        if (!suggestion || !suggestion.category) continue;
        const canon = mapCanonicalNonRecurring(suggestion.category, tx, t);
        const sub = suggestion.subcategory !== undefined
          ? String(suggestion.subcategory).trim().toLowerCase()
          : classifySubcategory(canon, tx, t);
        const patch = {
          category: canon,
          subcategory: sub,
          ...(suggestion.item ? { item: String(suggestion.item).slice(0, 100) } : {}),
          enriched_by: 'llm-fallback',
          classificationMethod: 'llm-fallback',
        };
        Object.assign(tx, patch, { enriched_at: new Date().toISOString() });
        llmChanges.push({ id: tx.id, merchant: tx.merchant || tx.counterparty, patch });
      } catch (err) {
        skipped.push({ id: tx.id, reason: err?.message || 'llm-fallback-error' });
      }
    }
  }

  return { updated: transactions, changes, llmChanges, skipped };
}
