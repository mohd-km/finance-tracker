import { classifyCartItems, isExcludedAccount, isSkippedCounterparty, loadTaxonomy } from './classifier.mjs';

/**
 * Zero-token email receipt & ride-invoice enrichment stage.
 * Cross-checks ambiguous multi-purpose platforms (Swiggy Food vs Instamart,
 * Amazon orders, Google Play, Vercel, Google Cloud) and ride-hailing invoices
 * (Uber, Rapido) against receipt emails with 0 LLM tokens.
 */

const AMOUNT_RE = /(?:Rs\.?|INR|₹|\$|USD|€|EUR|£|GBP)\s*([\d,]+(?:\.\d{1,2})?)/gi;

export function detectEnrichmentPlatform(tx, tax = null) {
  const t = tax || loadTaxonomy();
  if (!tx || tx.deleted || isExcludedAccount(tx, t) || isSkippedCounterparty(tx, t)) return null;
  if (tx.enriched_by && tx.item) return null;
  const hay = `${tx.counterparty || ''} ${tx.merchant || ''}`.toLowerCase();
  if (hay.includes('swiggy')) return 'swiggy';
  if (hay.includes('google play') || hay.includes('googleplay') || hay.includes('google india digital')) return 'google_play';
  if (hay.includes('vercel')) return 'vercel';
  if (hay.includes('google cloud') || hay.includes('googlecloud')) return 'google_cloud';
  if (hay.includes('amazon')) return 'amazon';
  if (hay.includes('uber')) return 'uber';
  if (hay.includes('rapido')) return 'rapido';
  return null;
}

export function extractAmounts(text = '') {
  const vals = [];
  const re = new RegExp(AMOUNT_RE.source, 'gi');
  let m;
  while ((m = re.exec(String(text || ''))) !== null) {
    const v = parseFloat(m[1].replace(/,/g, ''));
    if (Number.isFinite(v) && v > 0) vals.push(v);
  }
  return vals;
}

function dateDiffDays(d1, d2) {
  if (!d1 || !d2) return 999;
  const t1 = Date.parse(`${String(d1).slice(0, 10)}T00:00:00Z`);
  const t2 = Date.parse(`${String(d2).slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(t1) || !Number.isFinite(t2)) return 999;
  return Math.abs(Math.round((t1 - t2) / 86400000));
}

function cleanText(s = '') {
  return String(s || '')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractAmazonItem(subject, text) {
  const combined = `${subject}\n${text}`;
  const patterns = [
    /order of\s+"([^"]{3,120})"/i,
    /order of\s+'([^']{3,120})'/i,
    /Ordered:\s+"([^"]{3,120})"/i,
    /Ordered:\s+'([^']{3,120})'/i,
    /Delivered:\s+([^\n|]{3,100})/i,
    /Your Amazon(?:\.in|\.com)? order of\s+([^.\n]{3,100})/i,
  ];
  for (const pat of patterns) {
    const m = combined.match(pat);
    if (m) return cleanText(m[1]).slice(0, 100);
  }
  return '';
}

function extractSwiggyRestaurant(subject, text) {
  const combined = `${subject} ${text}`;
  const patterns = [
    /order from\s+([A-Za-z0-9 &'.-]{2,60}?)(?:\s+has|\s+was|\s+is|\.|!|,|$)/i,
    /delivered from\s+([A-Za-z0-9 &'.-]{2,60}?)(?:\.|!|,|$)/i,
  ];
  for (const pat of patterns) {
    const m = combined.match(pat);
    if (m) return cleanText(m[1]).slice(0, 60);
  }
  return '';
}

function extractRideRoute(subject, text) {
  const combined = `${subject} ${text}`;
  const routeM = combined.match(/(?:from\s+([A-Za-z0-9 ,'-]{2,40}?)\s+to\s+([A-Za-z0-9 ,'-]{2,40}?)(?:\.|,|;|$|\s+fare|\s+total))/i);
  if (routeM) {
    return `${cleanText(routeM[1])} -> ${cleanText(routeM[2])}`.slice(0, 80);
  }
  const typeM = combined.match(/\b(Uber\s+(?:Go|Premier|Auto|Moto|XL)|Rapido\s+(?:Auto|Bike|Cab))\b/i);
  if (typeM) return cleanText(typeM[1]);
  return '';
}

/**
 * Pure deterministic matcher: matches a transaction against receipt/invoice emails
 * ({ id, messageId, date, sender, subject, snippet, body }) and returns an enrichment patch or null.
 */
export function matchReceiptToTx(tx, platform, receipts = [], tax = null) {
  const t = tax || loadTaxonomy();
  const txAmt = Number(tx?.amount ?? tx?.amount_inr ?? 0);
  const txDate = String(tx?.date || '').slice(0, 10);
  const maxDays = platform === 'amazon' ? 3 : 2;
  const amtTol = 2.0;

  const candidates = [];
  for (const rc of receipts || []) {
    const dd = dateDiffDays(txDate, String(rc.date || ''));
    if (dd > maxDays) continue;
    const combined = cleanText(`${rc.subject || ''} ${rc.snippet || ''} ${rc.body || ''}`);
    const low = combined.toLowerCase();
    // Basic platform relevance check so unrelated receipts never cross-match
    const senderLow = String(rc.sender || '').toLowerCase();
    const platformMatch = (
      (platform === 'swiggy' && (low.includes('swiggy') || low.includes('instamart') || senderLow.includes('swiggy') || senderLow.includes('instamart'))) ||
      (platform === 'amazon' && (low.includes('amazon') || senderLow.includes('amazon'))) ||
      (platform === 'google_play' && (low.includes('google play') || senderLow.includes('googleplay'))) ||
      (platform === 'vercel' && (low.includes('vercel') || senderLow.includes('vercel'))) ||
      (platform === 'google_cloud' && (low.includes('google cloud') || low.includes('cloud billing'))) ||
      (platform === 'uber' && (low.includes('uber') || senderLow.includes('uber'))) ||
      (platform === 'rapido' && (low.includes('rapido') || senderLow.includes('rapido')))
    );
    if (!platformMatch) continue;

    const amts = extractAmounts(combined);
    const exactDiff = amts.length ? Math.min(...amts.map((a) => Math.abs(a - txAmt))) : 999999;
    if (platform === 'amazon') {
      // Shared-account safety: require exact debit amount match for Amazon
      if (exactDiff > amtTol) continue;
    } else if (amts.length && exactDiff > amtTol) {
      continue;
    }
    candidates.push({ dd, exactDiff, rc });
  }

  if (!candidates.length) return null;
  candidates.sort((a, b) => (a.exactDiff > amtTol ? 1 : 0) - (b.exactDiff > amtTol ? 1 : 0) || a.dd - b.dd || a.exactDiff - b.exactDiff);

  const best = candidates[0].rc;
  const subj = cleanText(best.subject || '');
  const snip = cleanText(best.snippet || '');
  const body = cleanText(best.body || '');
  const full = `${subj} ${snip} ${body}`;
  const low = full.toLowerCase();
  const msgId = String(best.messageId || best.id || '');

  if (platform === 'swiggy') {
    if (low.includes('instamart')) {
      const { category, subcategory } = classifyCartItems([full], 'shopping', 'groceries', t);
      return {
        category,
        subcategory,
        item: subj ? `Swiggy Instamart: ${subj.slice(0, 70)}` : 'Swiggy Instamart',
        enriched_by: 'email-receipt',
        enrichment_msg_id: msgId,
      };
    }
    const rest = extractSwiggyRestaurant(subj, snip);
    return {
      category: 'food',
      subcategory: 'online',
      item: rest ? `Swiggy: ${rest}` : 'Swiggy Food',
      enriched_by: 'email-receipt',
      enrichment_msg_id: msgId,
    };
  }

  if (platform === 'google_play') {
    if (/\b(refund|proration|prorated|cancelled|canceled)\b/.test(low)) {
      return {
        direction: 'refund',
        category: 'digital',
        subcategory: '',
        item: `Google Play refund: ${subj.slice(0, 60) || 'Subscription'}`,
        enriched_by: 'email-receipt',
        enrichment_msg_id: msgId,
      };
    }
    if (/\b(subscription|google one|google ai|monthly plan)\b/.test(low)) {
      return {
        category: 'bills',
        subcategory: '',
        item: `Google Play subscription: ${subj.slice(0, 60)}`,
        enriched_by: 'email-receipt',
        enrichment_msg_id: msgId,
      };
    }
    return {
      category: 'digital',
      subcategory: '',
      item: subj ? `Google Play: ${subj.slice(0, 70)}` : 'Google Play',
      enriched_by: 'email-receipt',
      enrichment_msg_id: msgId,
    };
  }

  if (platform === 'vercel') {
    const isPro = low.includes('pro plan') || low.includes('pro subscription') || low.includes('monthly invoice') || low.includes('monthly plan');
    return {
      category: isPro ? 'bills' : 'digital',
      subcategory: '',
      item: isPro ? 'Vercel Pro' : `Vercel usage: ${subj.slice(0, 60)}`,
      enriched_by: 'email-receipt',
      enrichment_msg_id: msgId,
    };
  }

  if (platform === 'google_cloud') {
    return {
      category: 'digital',
      subcategory: '',
      item: 'Google Cloud API / Billing',
      enriched_by: 'email-receipt',
      enrichment_msg_id: msgId,
    };
  }

  if (platform === 'amazon') {
    const itemName = extractAmazonItem(subj, `${snip} ${body}`) || subj.slice(0, 80) || 'Amazon order';
    const { category, subcategory } = classifyCartItems([itemName, snip], 'shopping', 'general', t);
    return {
      category,
      subcategory,
      item: itemName,
      enriched_by: 'email-receipt',
      enrichment_msg_id: msgId,
    };
  }

  if (platform === 'uber' || platform === 'rapido') {
    const label = platform === 'uber' ? 'Uber' : 'Rapido';
    const route = extractRideRoute(subj, `${snip} ${body}`);
    return {
      category: 'travel',
      subcategory: 'cab',
      item: route ? `${label} Ride: ${route}` : `${label} Ride Invoice`,
      enriched_by: 'ride-invoice',
      enrichment_msg_id: msgId,
    };
  }

  return null;
}

/**
 * Enrich a list of transactions in place using receipt/ride-invoice emails.
 * Returns { updated, changes } with zero LLM calls.
 */
export function enrichTransactions(transactions = [], receipts = [], tax = null) {
  const t = tax || loadTaxonomy();
  const changes = [];
  for (const tx of transactions) {
    const platform = detectEnrichmentPlatform(tx, t);
    if (!platform) continue;
    const patch = matchReceiptToTx(tx, platform, receipts, t);
    if (!patch) continue;
    Object.assign(tx, patch, { enriched_at: new Date().toISOString() });
    changes.push({ id: tx.id, platform, merchant: tx.merchant || tx.counterparty, patch });
  }
  return { updated: transactions, changes };
}
