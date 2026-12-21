import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  classifyCartItems,
  classifyExpense,
  classifyTransaction,
  deduplicateTransactions,
  loadLedger,
  loadTaxonomy,
  mergeLedgerUpdates,
  parseBankEmail,
  parseCsvExpenses,
  resolveAggregateTag,
} from './src/classifier.mjs';
import {
  detectEnrichmentPlatform,
  enrichTransactions,
  matchReceiptToTx,
} from './src/enrichment.mjs';
import {
  createBrowserBridgeAdapter,
  createMockPortalAdapter,
  detectBrowserPortal,
  enrichWithBrowserAgent,
  matchPortalOrderToTx,
} from './src/browser-enricher.mjs';
import { FinanceStore, monthlyEquivalent } from './src/store.mjs';
import { createProvider } from './src/agent-provider.mjs';
import { parseExpenseCommand, parseReceiptText } from './src/input-engine.mjs';
import { createServer } from './server.mjs';

const rootDir = path.dirname(fileURLToPath(import.meta.url));
const taxonomy = loadTaxonomy(path.join(rootDir, 'config', 'taxonomy.example.json'));

test('billing cycle normalization converts monthly, quarterly, and yearly accurately', () => {
  assert.equal(monthlyEquivalent(1200, 'monthly'), 1200);
  assert.equal(monthlyEquivalent(7500, 'quarterly'), 2500);
  assert.equal(monthlyEquivalent(18000, 'yearly'), 1500);
});

test('user-configurable starter taxonomy loads categories, subcategories, and supports arbitrary custom taxonomies', () => {
  const store = new FinanceStore(rootDir, { demo: true });
  assert.equal(store.config.currency, 'INR');
  assert.equal(store.config.locale, 'en-IN');

  assert.ok(Array.isArray(store.nonRecurringSpecs) && store.nonRecurringSpecs.length > 0);
  assert.deepEqual(taxonomy.customRules, []);

  // Custom user taxonomy with completely different categories (proves zero hardcoded category count)
  const customTax = {
    tags: { allowed: ['solo', 'shared'], default: 'solo' },
    non_recurring: {
      default_category: 'misc',
      default_subcategory: 'uncategorized',
      order: ['essentials', 'lifestyle', 'misc'],
      labels: { essentials: 'Essentials', lifestyle: 'Lifestyle', misc: 'Misc' },
      standard_subcategories: {
        essentials: ['grocer', 'transit'],
        lifestyle: ['dining', 'gear'],
        misc: ['uncategorized'],
      },
      category_keywords: {
        essentials: ['trader joes', 'metro'],
        lifestyle: ['blue bottle', 'patagonia'],
      },
      subcategory_rules: {
        essentials: [
          { label: 'grocer', keywords: ['trader joes'] },
          { label: 'transit', fallback: true },
        ],
        lifestyle: [
          { label: 'dining', keywords: ['blue bottle'] },
          { label: 'gear', fallback: true },
        ],
      },
    },
  };
  const customHit = classifyTransaction(
    { id: 'c1', date: '2026-12-05', amount: 18, counterparty: 'Trader Joes Market', direction: 'debit' },
    { tax: customTax }
  );
  assert.equal(customHit.category, 'essentials');
  assert.equal(customHit.subcategory, 'grocer');
  assert.equal(customHit.tag, 'solo');

  const flight = classifyExpense('IndiGo Airlines Ticket', store.config, {}, '', taxonomy);
  assert.equal(flight.category, 'travel');
  assert.equal(flight.subcategory, 'flight');
  assert.equal(flight.method, 'keyword-rule');

  const salon = classifyExpense('Corner Barber Salon', store.config, {}, '', taxonomy);
  assert.equal(salon.category, 'health');
  assert.equal(salon.subcategory, 'salon');

  const foodOnline = classifyExpense('Swiggy Food Delivery', store.config, {}, '', taxonomy);
  assert.equal(foodOnline.category, 'food');
  assert.equal(foodOnline.subcategory, 'online');

  const cached = classifyExpense('Custom Local Roaster', store.config, {
    'custom local roaster': { category: 'food', subcategory: 'offline' },
  }, '', taxonomy);
  assert.equal(cached.category, 'food');
  assert.equal(cached.subcategory, 'offline');
  assert.equal(cached.method, 'merchant-cache');
});

test('zero hardcoded amount heuristics by default; optional user-defined customRules fire only when configured', () => {
  // With default starter taxonomy (customRules: []), unknown payees at ANY amount fall back cleanly to default category
  for (const amt of [25, 180, 500, 600, 1200]) {
    const res = classifyTransaction(
      { id: `def-${amt}`, date: '2026-12-05', amount: amt, counterparty: 'Alex Morgan', direction: 'debit' },
      { tax: taxonomy }
    );
    assert.equal(res.category, 'transfer');
    assert.equal(res.subcategory, 'unclassified');
    assert.equal(res.method, 'default-fallback');
  }

  // When a user explicitly configures customRules in their taxonomy, rules fire in order
  const taxWithCustomRules = {
    ...taxonomy,
    customRules: [
      {
        id: 'frequent-local-payee',
        match: { minRepeatCount: 3, repeatWindowDays: 7, maxAmount: 250 },
        assign: { category: 'food', subcategory: 'offline' },
      },
      {
        id: 'small-coffee-band',
        match: { ltAmount: 10 },
        assign: { category: 'food', subcategory: 'offline' },
      },
      {
        id: 'commute-band',
        match: { minAmount: 10, maxAmount: 80, excludeKeywords: ['rent', 'loan'] },
        assign: { category: 'travel', subcategory: 'cab' },
      },
    ],
  };

  // Under 10 -> small-coffee-band
  const small = classifyTransaction(
    { id: 'cr1', date: '2026-12-05', amount: 6, counterparty: 'Local Vendor', direction: 'debit' },
    { tax: taxWithCustomRules }
  );
  assert.equal(small.category, 'food');
  assert.equal(small.subcategory, 'offline');
  assert.equal(small.method, 'custom-rule:small-coffee-band');

  // 10..80 -> commute-band
  const commute = classifyTransaction(
    { id: 'cr2', date: '2026-12-05', amount: 35, counterparty: 'Sam Driver', direction: 'debit' },
    { tax: taxWithCustomRules }
  );
  assert.equal(commute.category, 'travel');
  assert.equal(commute.subcategory, 'cab');
  assert.equal(commute.method, 'custom-rule:commute-band');

  // Excluded keyword skips commute-band -> falls through to default
  const excludedKw = classifyTransaction(
    { id: 'cr3', date: '2026-12-05', amount: 35, counterparty: 'Shared Rent Split', direction: 'debit' },
    { tax: taxWithCustomRules }
  );
  assert.equal(excludedKw.category, 'transfer');
  assert.equal(excludedKw.method, 'default-fallback');

  // Repeat-payee rule (>=3x in 7 days) takes priority over commute-band
  const recentHistory = [
    { id: 'rp1', date: '2026-12-01', amount: 40, counterparty: 'Corner Counter', direction: 'debit' },
    { id: 'rp2', date: '2026-12-03', amount: 45, counterparty: 'Corner Counter', direction: 'debit' },
  ];
  const repeatHit = classifyTransaction(
    { id: 'rp3', date: '2026-12-05', amount: 42, counterparty: 'Corner Counter', direction: 'debit' },
    { tax: taxWithCustomRules, history: recentHistory }
  );
  assert.equal(repeatHit.category, 'food');
  assert.equal(repeatHit.subcategory, 'offline');
  assert.equal(repeatHit.method, 'custom-rule:frequent-local-payee');

  // Outside 7-day window does not trigger repeat-payee rule, falls through to commute-band
  const oldHistory = [
    { id: 'old1', date: '2026-11-10', amount: 40, counterparty: 'Corner Counter', direction: 'debit' },
    { id: 'old2', date: '2026-11-12', amount: 45, counterparty: 'Corner Counter', direction: 'debit' },
  ];
  const notRepeat = classifyTransaction(
    { id: 'rp4', date: '2026-12-05', amount: 42, counterparty: 'Corner Counter', direction: 'debit' },
    { tax: taxWithCustomRules, history: oldHistory }
  );
  assert.equal(notRepeat.category, 'travel');
  assert.equal(notRepeat.method, 'custom-rule:commute-band');
});

test('multi-category cart priority obeys configured shopping subcategory order', () => {
  assert.deepEqual(
    classifyCartItems(['Wipro Smart Plug', 'Amul Milk', 'Nykaa Sunscreen'], 'shopping', 'groceries', taxonomy),
    { category: 'shopping', subcategory: 'electronics' }
  );
  assert.deepEqual(
    classifyCartItems(['Nykaa Sunscreen', 'Uniqlo T-Shirt', 'Eggs'], 'shopping', 'general', taxonomy),
    { category: 'shopping', subcategory: 'toiletries' }
  );
  assert.deepEqual(
    classifyCartItems(['Decathlon Running Shoes', 'Bread', 'Milk'], 'shopping', 'general', taxonomy),
    { category: 'shopping', subcategory: 'apparel' }
  );
  assert.deepEqual(
    classifyCartItems(['Amul Milk', 'Brown Bread', 'Eggs'], 'shopping', 'general', taxonomy),
    { category: 'shopping', subcategory: 'groceries' }
  );
  assert.deepEqual(
    classifyCartItems(['Ceramic Desk Organizer'], 'shopping', 'general', taxonomy),
    { category: 'shopping', subcategory: 'general' }
  );
});

test('selective account scoping, refund target rules, and strict personal/family tag resolution', () => {
  const allowedShared = classifyTransaction(
    { id: 's1', account: 'Shared Card *9901', amount: 420, counterparty: 'Zepto', direction: 'debit' },
    { tax: taxonomy }
  );
  assert.equal(allowedShared.skip, false);
  assert.equal(allowedShared.category, 'shopping');
  assert.equal(allowedShared.subcategory, 'groceries');

  const excludedShared = classifyTransaction(
    { id: 's2', account: 'Shared Card *9901', amount: 4500, counterparty: 'IndiGo Airlines', direction: 'debit' },
    { tax: taxonomy }
  );
  assert.equal(excludedShared.skip, true);
  assert.equal(excludedShared.skip_reason, 'excluded_account');

  const playRefund = classifyTransaction(
    { id: 'ref1', account: 'Savings Bank *4012', amount: 1899, counterparty: 'Google Play Refund', direction: 'refund' },
    { tax: taxonomy }
  );
  assert.equal(playRefund.kind, 'refund');
  assert.equal(playRefund.category, 'digital');

  const amzRefund = classifyTransaction(
    { id: 'ref2', account: 'Savings Bank *4012', amount: 349, counterparty: 'Amazon Refund', direction: 'refund' },
    { tax: taxonomy }
  );
  assert.equal(amzRefund.kind, 'refund');
  assert.equal(amzRefund.category, 'shopping');
  assert.equal(amzRefund.subcategory, 'general');

  assert.equal(resolveAggregateTag(true, true), 'personal');
  assert.equal(resolveAggregateTag(false, true), 'family');
  assert.equal(resolveAggregateTag(true, false), 'personal');
});

test('ledger lock and safe concurrent merge preserves concurrent rows, manual edits, and cleans lockfile', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'finance-tracker-lock-'));
  try {
    const ledgerFile = path.join(tmpDir, 'transactions.jsonl');
    const initial = [
      { id: 'tx-1', messageId: 'm-1', date: '2026-12-05', merchant: 'Zepto', amount: 682, category: 'shopping', subcategory: 'groceries' },
      { id: 'tx-man', messageId: 'm-man', date: '2026-12-05', merchant: 'Manual Rent', amount: 500, category: 'house', manual: true },
    ];
    fs.writeFileSync(ledgerFile, `${initial.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');

    fs.appendFileSync(ledgerFile, `${JSON.stringify({ id: 'tx-conc', messageId: 'm-conc', date: '2026-12-06', merchant: 'Uber', amount: 220 })}\n`, 'utf8');

    const res = mergeLedgerUpdates({
      filePath: ledgerFile,
      patchesById: {
        'tx-1': { subcategory: 'electronics', item: 'Wipro Smart Plug', enriched_by: 'email-receipt' },
        'tx-man': { category: 'transfer', item: 'Must not overwrite manual' },
      },
      newRows: [
        { id: 'tx-new', messageId: 'm-new', date: '2026-12-07', merchant: 'Blinkit', amount: 310, category: 'shopping', subcategory: 'groceries' },
      ],
    });

    assert.equal(res.applied_patches, 1);
    assert.equal(res.appended_rows, 1);
    assert.equal(res.total_rows, 4);
    assert.equal(fs.existsSync(`${ledgerFile}.lock`), false);

    const rows = loadLedger(ledgerFile, true);
    const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
    assert.equal(byId['tx-1'].subcategory, 'electronics');
    assert.equal(byId['tx-man'].category, 'house');
    assert.equal(byId['tx-conc'].merchant, 'Uber');
    assert.equal(byId['tx-new'].merchant, 'Blinkit');

    const deduped = deduplicateTransactions([
      { id: 'd1', amount: 100, subcategory: 'groceries' },
      { id: 'd1', amount: 100, subcategory: 'electronics' },
    ]);
    assert.equal(deduped.length, 1);
    assert.equal(deduped[0].subcategory, 'electronics');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Tier 2 zero-token email receipt and ride-invoice cross-check upgrades Swiggy, Amazon, Google Play, Vercel, and Uber/Rapido', () => {
  const txs = [
    { id: 'e1', date: '2026-12-07', merchant: 'Swiggy', amount: 682, category: 'food', subcategory: 'online' },
    { id: 'e2', date: '2026-12-06', merchant: 'Amazon', amount: 1499, category: 'shopping', subcategory: 'general' },
    { id: 'e3', date: '2026-12-05', merchant: 'Google Play', amount: 1899, category: 'digital', subcategory: '' },
    { id: 'e4', date: '2026-12-04', merchant: 'Vercel', amount: 20, category: 'digital', subcategory: '' },
    { id: 'e5', date: '2026-12-02', merchant: 'Uber', amount: 680, category: 'travel', subcategory: 'cab' },
    { id: 'e6', date: '2026-12-03', merchant: 'Rapido', amount: 85, category: 'travel', subcategory: 'cab' },
  ];
  const receipts = [
    { id: 'r1', date: '2026-12-07', sender: 'noreply@instamart.in', subject: 'Swiggy Instamart order: Wipro Smart Plug + Milk', snippet: 'Grand Total Rs. 682' },
    { id: 'r2', date: '2026-12-06', sender: 'auto-confirm@amazon.in', subject: 'Your Amazon.in order of "Anker USB-C Charger" has been dispatched', snippet: 'Order Total INR 1,499.00' },
    { id: 'r3', date: '2026-12-05', sender: 'googleplay-noreply@google.com', subject: 'Google Play Refund Receipt', snippet: 'Your prorated refund of Rs. 1,899 has been processed.' },
    { id: 'r4', date: '2026-12-04', sender: 'billing@vercel.com', subject: 'Vercel Pro Plan monthly invoice', snippet: 'Paid $20 for Pro subscription.' },
    { id: 'r5', date: '2026-12-02', sender: 'uber.india@uber.com', subject: 'Your Uber Go trip receipt', snippet: 'Total ₹680. Trip from Indiranagar to Airport.' },
    { id: 'r6', date: '2026-12-03', sender: 'receipts@rapido.bike', subject: 'Rapido Auto invoice', snippet: 'Fare Rs. 85. Trip from Metro Station to Office Park.' },
  ];

  assert.equal(detectEnrichmentPlatform(txs[0], taxonomy), 'swiggy');
  assert.equal(detectEnrichmentPlatform(txs[4], taxonomy), 'uber');
  assert.equal(detectEnrichmentPlatform(txs[5], taxonomy), 'rapido');

  // Shared-account safety rejects mismatched amount
  assert.equal(matchReceiptToTx({ id: 'mismatch', date: '2026-12-06', merchant: 'Amazon', amount: 999 }, 'amazon', receipts, taxonomy), null);

  const { changes } = enrichTransactions(txs, receipts, taxonomy);
  assert.equal(changes.length, 6);
  assert.equal(txs[0].category, 'shopping');
  assert.equal(txs[0].subcategory, 'electronics');
  assert.equal(txs[1].subcategory, 'electronics');
  assert.match(txs[1].item, /Anker USB-C Charger/);
  assert.equal(txs[2].direction, 'refund');
  assert.equal(txs[3].category, 'bills');
  assert.equal(txs[4].enriched_by, 'ride-invoice');
  assert.match(txs[4].item, /Indiranagar -> Airport/);
  assert.equal(txs[5].enriched_by, 'ride-invoice');
  assert.match(txs[5].item, /Metro Station -> Office Park/);
});

test('Tier 3 browser-agent order-history enrichment + optional light-LLM fallback enriches unitemized charges from portal fixtures', async () => {
  const txs = [
    { id: 'b1', date: '2026-12-08', merchant: 'Amazon', amount: 2499, category: 'shopping', subcategory: 'general' },
    { id: 'b2', date: '2026-12-08', merchant: 'Uber', amount: 340, category: 'travel', subcategory: 'cab' },
    { id: 'b3', date: '2026-12-07', merchant: 'Swiggy', amount: 520, category: 'food', subcategory: 'online' },
    { id: 'b4', date: '2026-12-07', merchant: 'Kestrel Precision Lab', amount: 1850, category: 'transfer', subcategory: 'unclassified', classificationMethod: 'default-fallback' },
  ];

  assert.equal(detectBrowserPortal(txs[0], taxonomy), 'amazon');
  assert.equal(detectBrowserPortal(txs[1], taxonomy), 'uber');
  assert.equal(detectBrowserPortal(txs[3], taxonomy), null);

  const mockAdapter = createMockPortalAdapter({
    amazon: [
      { orderId: 'AMZ-901', date: '2026-12-08', total: 2499, items: ['Anker USB-C Hub', 'AA Batteries'], merchant: 'Amazon' },
    ],
    uber: [
      { orderId: 'UBR-442', date: '2026-12-08', total: 340, route: 'Downtown Station -> Tech Park', merchant: 'Uber' },
    ],
    swiggy: [
      { orderId: 'SWG-118', date: '2026-12-07', total: 520, items: ['Amul Milk', 'Brown Bread', 'Eggs'], merchant: 'Swiggy Instamart' },
    ],
  });

  // Verify direct matcher ignores mismatched amounts
  assert.equal(matchPortalOrderToTx({ id: 'x', date: '2026-12-08', amount: 999 }, 'amazon', await mockAdapter.fetchOrderHistory({ platform: 'amazon' }), { taxonomy }), null);

  const llmCalls = [];
  const res = await enrichWithBrowserAgent(txs, {
    adapter: mockAdapter,
    taxonomy,
    llmFallback: async (tx) => {
      llmCalls.push(tx.merchant);
      return { category: 'health', subcategory: 'medical', item: 'Diagnostic Lab Test' };
    },
  });

  assert.equal(res.changes.length, 3);
  assert.equal(res.llmChanges.length, 1);
  assert.deepEqual(llmCalls, ['Kestrel Precision Lab']);

  assert.equal(txs[0].category, 'shopping');
  assert.equal(txs[0].subcategory, 'electronics');
  assert.equal(txs[0].enriched_by, 'browser-agent');
  assert.equal(txs[0].order_id, 'AMZ-901');
  assert.deepEqual(txs[0].items, ['Anker USB-C Hub', 'AA Batteries']);

  assert.equal(txs[1].category, 'travel');
  assert.equal(txs[1].subcategory, 'cab');
  assert.equal(txs[1].enriched_by, 'browser-agent');
  assert.match(txs[1].item, /Downtown Station -> Tech Park/);

  assert.equal(txs[2].category, 'shopping');
  assert.equal(txs[2].subcategory, 'groceries');
  assert.equal(txs[2].enriched_by, 'browser-agent');

  assert.equal(txs[3].category, 'health');
  assert.equal(txs[3].subcategory, 'medical');
  assert.equal(txs[3].enriched_by, 'llm-fallback');

  // Verify HTTP bridge adapter request contract
  let capturedReq = null;
  const bridgeAdapter = createBrowserBridgeAdapter({
    bridgeUrl: 'http://127.0.0.1:4325',
    authToken: 'test-token',
    fetchImpl: async (url, init) => {
      capturedReq = { url, headers: init.headers, body: JSON.parse(init.body) };
      return { ok: true, json: async () => ({ orders: [{ orderId: 'BR-1', date: '2026-12-08', total: 100, items: ['USB-C Cable'] }] }) };
    },
  });
  const fetched = await bridgeAdapter.fetchOrderHistory({ platform: 'amazon', sinceDate: '2026-12-01', untilDate: '2026-12-08', transactions: [{ amount: 100 }] });
  assert.equal(fetched.length, 1);
  assert.equal(capturedReq.url, 'http://127.0.0.1:4325/api/order-history');
  assert.equal(capturedReq.headers.Authorization, 'Bearer test-token');
  assert.equal(capturedReq.body.platform, 'amazon');
});

test('Tier 1 email parser extracts debits, ignores OTPs, matches recurring bills, runs Tier 2 enrichment, and dedupes by messageId', () => {
  const store = new FinanceStore(rootDir, { demo: true });
  const otp = parseBankEmail({
    messageId: 'm-otp',
    subject: 'Your one-time password (OTP) is 123456',
    snippet: 'Use verification code 123456 for INR 25,000.00',
  }, store.config, {}, store.state.recurring, taxonomy);
  assert.equal(otp.skipped, true);
  assert.equal(otp.reason, 'ignored-keyword');

  const first = store.refreshFromInbox();
  assert.equal(first.added.length, 2);
  assert.equal(first.matchedRecurring.length, 1);
  assert.equal(first.matchedRecurring[0].recurringName, 'City Electric Utility');
  assert.equal(first.enriched.length, 2);

  // Re-running refresh must not double count already-ingested message IDs
  const second = store.refreshFromInbox();
  assert.equal(second.added.length, 0);
});

test('CSV import parses valid rows and ignores malformed lines', () => {
  const store = new FinanceStore(rootDir, { demo: true });
  const csv = [
    'date,merchant,amount,account,tag',
    '2026-12-06,Harbor Coffee Roasters,420,Credit Card *7821,personal',
    'bad-line-no-amount',
    '2026-12-07,Marriott City Hotel,6800,Credit Card *7821,family',
  ].join('\n');
  const rows = parseCsvExpenses(csv, store.config, {}, taxonomy);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].category, 'food');
  assert.equal(rows[0].subcategory, 'offline');
  assert.equal(rows[0].tag, 'personal');
  assert.equal(rows[1].category, 'travel');
  assert.equal(rows[1].subcategory, 'hotel');
  assert.equal(rows[1].tag, 'family');
});

test('month view computes monthly allocation math, personal/family filter, 6-month history, and daily spend', () => {
  const store = new FinanceStore(rootDir, { demo: true });
  const allView = store.getMonthView('2026-12');
  assert.equal(allView.currency, 'INR');
  assert.equal(allView.monthlyHistory.length, 6);
  assert.equal(allView.dailyNonRecurring.length, 31);
  assert.equal(allView.totals.recurringDailyAllocation, Math.round(allView.totals.recurring / 30));
  assert.equal(
    allView.totals.dailyAllocation,
    Math.round(allView.totals.recurring / 30 + allView.totals.nonRecurring / 31)
  );
  assert.equal(allView.stats.recurringSharePct + allView.stats.nonRecurringSharePct, 100);

  const personalView = store.getMonthView('2026-12', { tag: 'personal' });
  const familyView = store.getMonthView('2026-12', { tag: 'family' });
  assert.equal(personalView.tagFilter, 'personal');
  assert.equal(familyView.tagFilter, 'family');
  assert.ok(personalView.transactions.every((t) => t.tag === 'personal'));
  assert.ok(familyView.transactions.every((t) => t.tag === 'family'));
  assert.equal(personalView.transactions.length + familyView.transactions.length, allView.transactions.length);
});

test('HTTP server serves ledger, tag filter, refresh, item CRUD, and pluggable Input Engine chat', async () => {
  const server = createServer({ demo: true, provider: { kind: 'local-deterministic', label: 'Local deterministic', answer: null } });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    const r1 = await fetch(`${base}/api/finance?month=2026-12&tag=family`);
    assert.equal(r1.status, 200);
    const data = await r1.json();
    assert.equal(data.month, '2026-12');
    assert.equal(data.tagFilter, 'family');
    assert.ok(data.transactions.every((t) => t.tag === 'family'));

    const rAdd = await fetch(`${base}/api/finance/items`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kind: 'non-recurring',
        merchant: 'Neighborhood Bakery',
        amount: 350,
        tag: 'personal',
        date: '2026-12-07',
        month: '2026-12',
      }),
    });
    assert.equal(rAdd.status, 201);
    const added = await rAdd.json();
    assert.equal(added.item.category, 'food');
    assert.equal(added.item.subcategory, 'offline');

    const rEdit = await fetch(`${base}/api/finance/items/${added.item.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ amount: 480, tag: 'family', month: '2026-12' }),
    });
    assert.equal(rEdit.status, 200);
    const edited = await rEdit.json();
    assert.equal(edited.item.amount, 480);
    assert.equal(edited.item.tag, 'family');

    const rChat = await fetch(`${base}/api/finance/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: 'How much did I spend on travel?', month: '2026-12' }),
    });
    assert.equal(rChat.status, 200);
    const chat = await rChat.json();
    assert.match(chat.reply, /Travel spend in 2026-12/i);
    assert.match(chat.reply, /₹/);

    const rSet = await fetch(`${base}/api/finance/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ currency: 'USD', month: '2026-12' }),
    });
    assert.equal(rSet.status, 200);
    const setRes = await rSet.json();
    assert.equal(setRes.currency, 'USD');

    const rDel = await fetch(`${base}/api/finance/items/${added.item.id}?month=2026-12`, { method: 'DELETE' });
    assert.equal(rDel.status, 200);
  } finally {
    server.close();
  }
});

test('Input Engine parses expense commands and receipt notes deterministically', () => {
  assert.deepEqual(parseExpenseCommand('add ₹450 coffee'), { amount: 450, merchant: 'Coffee' });
  assert.deepEqual(parseExpenseCommand('spent 1,250 on Apollo Pharmacy'), { amount: 1250, merchant: 'Apollo Pharmacy' });
  assert.deepEqual(parseExpenseCommand('paid Uber 380'), { amount: 380, merchant: 'Uber' });
  assert.equal(parseExpenseCommand('How much did I spend on travel?'), null);

  const receipt = parseReceiptText('Harbor Coffee Roasters\nLatte x2\nGrand Total: ₹540');
  assert.deepEqual(receipt, { amount: 540, merchant: 'Harbor Coffee Roasters' });
});

test('agent provider selects local, API key with fast/think tier models, and handles fallback cleanly', async () => {
  const local = createProvider({ FINANCE_AGENT_BACKEND: 'local', PATH: '' });
  assert.equal(local.mode, 'local');
  assert.equal(local.answer, null);

  const seenModels = [];
  const mockFetch = async (_url, init) => {
    seenModels.push(JSON.parse(init.body).model);
    return {
      ok: true,
      json: async () => ({ choices: [{ message: { content: 'Travel spend is ₹14,900.' } }] }),
    };
  };
  const api = createProvider({
    FINANCE_AGENT_BACKEND: 'openai',
    OPENAI_API_KEY: 'sk-test-key',
    OPENAI_FAST_MODEL: 'gpt-4o-mini',
    OPENAI_THINK_MODEL: 'gpt-4o',
  }, mockFetch);
  assert.equal(api.mode, 'api');
  assert.equal(await api.answer('fast prompt', { tier: 'fast' }), 'Travel spend is ₹14,900.');
  assert.equal(await api.answer('think prompt', { tier: 'think' }), 'Travel spend is ₹14,900.');
  assert.deepEqual(seenModels, ['gpt-4o-mini', 'gpt-4o']);
});

test('Input Engine HTTP API supports Option A Auto/Fast/Think tiers, logging, quoted replies, edit with ledger sync, retry, budgets, and clear', async () => {
  let failNext = false;
  const seenTiers = [];
  const mockProvider = {
    mode: 'api',
    kind: 'openai',
    label: 'Mock API',
    explicit: true,
    answer: async (prompt, opts = {}) => {
      seenTiers.push(opts.tier || 'auto');
      if (failNext) {
        failNext = false;
        throw new Error('simulated timeout');
      }
      return prompt.includes('replying to:') ? 'Quoted follow-up answered.' : 'Answered from mock API.';
    },
  };
  const server = createServer({ demo: true, provider: mockProvider });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    const rLog = await fetch(`${base}/api/input/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'add ₹450 Harbor Coffee', month: '2026-12', currency: 'INR', tier: 'fast', wait: true }),
    });
    assert.equal(rLog.status, 200);
    const logged = await rLog.json();
    assert.equal(logged.message.status, 'read');
    assert.equal(logged.message.tier, 'fast');
    assert.ok(logged.view.transactions.some((t) => t.merchant === 'Harbor Coffee' && t.amount === 450));

    const rEdit = await fetch(`${base}/api/input/messages/${logged.message.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'add ₹620 Harbor Coffee', month: '2026-12', currency: 'INR', wait: true }),
    });
    assert.equal(rEdit.status, 200);
    const edited = await rEdit.json();
    assert.ok(!edited.view.transactions.some((t) => t.merchant === 'Harbor Coffee' && t.amount === 450));
    assert.ok(edited.view.transactions.some((t) => t.merchant === 'Harbor Coffee' && t.amount === 620));

    const rBudget = await fetch(`${base}/api/input/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Check my budgets', month: '2026-12', wait: true }),
    });
    assert.equal(rBudget.status, 200);
    const budgetJob = await (await fetch(`${base}/api/input/jobs/${(await rBudget.json()).job.id}`)).json();
    assert.match(budgetJob.reply.text, /Food:/);

    failNext = true;
    const rFail = await fetch(`${base}/api/input/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Why was travel higher?', replyTo: logged.message.id, tier: 'think', month: '2026-12', wait: true }),
    });
    assert.equal(rFail.status, 200);
    const failed = await rFail.json();
    assert.equal(failed.message.status, 'failed');
    assert.equal(failed.message.tier, 'think');

    const rRetry = await fetch(`${base}/api/input/messages/${failed.message.id}/retry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ month: '2026-12', wait: true }),
    });
    assert.equal(rRetry.status, 200);
    const retried = await rRetry.json();
    assert.equal(retried.message.status, 'read');
    assert.deepEqual(seenTiers, ['think', 'think']);

    const rClear = await fetch(`${base}/api/input`, { method: 'DELETE' });
    assert.equal(rClear.status, 200);
    const histAfter = await (await fetch(`${base}/api/input`)).json();
    assert.equal(histAfter.messages.length, 0);
  } finally {
    server.close();
  }
});
