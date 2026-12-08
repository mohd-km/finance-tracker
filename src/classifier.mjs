import fs from 'node:fs';
import path from 'node:path';

/**
 * Deterministic regex-first email parser and expense classifier.
 * Zero LLM calls per email: uses merchant cache -> keyword rules -> subcategory rules -> recurring match.
 */

export function normalizeMerchant(raw = '') {
  return String(raw)
    .replace(/\s+/g, ' ')
    .replace(/[*#@]+/g, ' ')
    .trim();
}

export function merchantCacheKey(name = '') {
  return normalizeMerchant(name).toLowerCase().replace(/[^a-z0-9 ]+/g, '').trim();
}

export function classifyExpense(merchant, config, merchantCache = {}, extraText = '') {
  const cleanMerchant = normalizeMerchant(merchant);
  const key = merchantCacheKey(cleanMerchant);
  const haystack = `${cleanMerchant} ${extraText}`.toLowerCase();

  // Stage 1: Merchant cache lookup (instant deterministic hit)
  if (key && merchantCache[key]) {
    const cached = merchantCache[key];
    return {
      category: cached.category,
      subcategory: cached.subcategory || '',
      method: 'merchant-cache',
      confidence: 1.0,
    };
  }

  // Stage 2: Canonical category keyword rules + subcategory resolution
  const specs = config.nonRecurringCategories || [];
  for (const cat of specs) {
    if (!cat.keywords || cat.keywords.length === 0) continue;
    const matchedKw = cat.keywords.find((kw) => haystack.includes(kw.toLowerCase()));
    if (!matchedKw) continue;

    let subcategory = '';
    if (Array.isArray(cat.subcategories) && cat.subcategories.length > 0) {
      for (const sub of cat.subcategories) {
        if ((sub.keywords || []).some((sk) => haystack.includes(sk.toLowerCase()))) {
          subcategory = sub.key;
          break;
        }
      }
    }

    return {
      category: cat.key,
      subcategory,
      method: 'keyword-rule',
      matchedKeyword: matchedKw,
      confidence: 0.95,
    };
  }

  // Stage 3: Fallback to Miscellaneous (optional pluggable LLM hook can override outside this pure function)
  return {
    category: 'Miscellaneous',
    subcategory: '',
    method: 'default-fallback',
    confidence: 0.4,
  };
}

export function parseBankEmail(email, config, merchantCache = {}, recurringItems = []) {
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

  // Ignore OTPs, declined alerts, promos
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

  // Check if this email matches an expected recurring payment (debit matching / subscription renewal)
  const matchedRecurring = (recurringItems || []).find((item) => {
    const itemName = String(item.name || '').toLowerCase();
    const mLower = merchant.toLowerCase();
    const nameMatch = itemName && (mLower.includes(itemName) || itemName.includes(mLower) || combined.toLowerCase().includes(itemName));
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

  const classification = classifyExpense(merchant, config, merchantCache, subject);

  return {
    skipped: false,
    type: 'transaction',
    transaction: {
      id: `tx-${messageId || Date.now()}`,
      messageId: messageId || `gen-${date}-${merchantCacheKey(merchant)}-${amount}`,
      date,
      merchant,
      amount,
      category: classification.category,
      subcategory: classification.subcategory,
      account,
      source: 'email',
      classificationMethod: classification.method,
    },
    classification,
  };
}

export function appendTransactionsJsonl(jsonlPath, transactions) {
  const existingIds = new Set();
  if (fs.existsSync(jsonlPath)) {
    const lines = fs.readFileSync(jsonlPath, 'utf8').split(/\r?\n/).filter(Boolean);
    for (const line of lines) {
      try {
        const obj = JSON.parse(line);
        if (obj.messageId) existingIds.add(obj.messageId);
      } catch {
        // skip malformed line
      }
    }
  }
  fs.mkdirSync(path.dirname(jsonlPath), { recursive: true });
  const appended = [];
  for (const tx of transactions) {
    if (tx.messageId && existingIds.has(tx.messageId)) continue;
    if (tx.messageId) existingIds.add(tx.messageId);
    fs.appendFileSync(jsonlPath, `${JSON.stringify(tx)}\n`, 'utf8');
    appended.push(tx);
  }
  return appended;
}

export function parseCsvExpenses(csvText, config, merchantCache = {}) {
  const lines = String(csvText || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) return [];
  const startIdx = /^date\s*,/i.test(lines[0]) ? 1 : 0;
  const parsed = [];
  for (let i = startIdx; i < lines.length; i++) {
    const cols = lines[i].split(',').map((c) => c.trim().replace(/^"|"$/g, ''));
    if (cols.length < 3) continue;
    const [date, merchant, rawAmt, rawAccount] = cols;
    const amount = Math.round(parseFloat(String(rawAmt).replace(/[^0-9.]/g, '')) * 100) / 100;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !merchant || !Number.isFinite(amount) || amount <= 0) continue;
    const cls = classifyExpense(merchant, config, merchantCache);
    parsed.push({
      id: `csv-${date}-${i}-${Math.round(amount * 100)}`,
      messageId: `csv-${date}-${merchantCacheKey(merchant)}-${amount}`,
      date,
      merchant: normalizeMerchant(merchant),
      amount,
      category: cls.category,
      subcategory: cls.subcategory,
      account: rawAccount || (config.accounts?.[0] || 'Default Account'),
      source: 'csv',
      classificationMethod: cls.method,
    });
  }
  return parsed;
}
