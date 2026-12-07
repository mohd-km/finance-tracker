import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { classifyExpense, parseBankEmail, parseCsvExpenses } from './src/classifier.mjs';
import { FinanceStore, monthlyEquivalent } from './src/store.mjs';
import { createServer } from './server.mjs';

const rootDir = path.dirname(fileURLToPath(import.meta.url));

test('billing cycle normalization converts monthly, quarterly, and yearly accurately', () => {
  assert.equal(monthlyEquivalent(120, 'monthly'), 120);
  assert.equal(monthlyEquivalent(135, 'quarterly'), 45);
  assert.equal(monthlyEquivalent(1140, 'yearly'), 95);
});

test('deterministic classifier resolves canonical categories and subcategories with zero LLM calls', () => {
  const store = new FinanceStore(rootDir, { demo: true });
  const flight = classifyExpense('Delta Airlines Ticket', store.config);
  assert.equal(flight.category, 'Travel');
  assert.equal(flight.subcategory, 'Flight');
  assert.equal(flight.method, 'keyword-rule');

  const cab = classifyExpense('Uber Airport Cab', store.config);
  assert.equal(cab.category, 'Travel');
  assert.equal(cab.subcategory, 'Cab');

  const hygiene = classifyExpense('Corner Barber & Hygiene', store.config);
  assert.equal(hygiene.category, 'Health');
  assert.equal(hygiene.subcategory, 'Hygiene');

  const medical = classifyExpense('City Pharmacy Clinic', store.config);
  assert.equal(medical.category, 'Health');
  assert.equal(medical.subcategory, 'Medical');

  const cached = classifyExpense('Custom Local Roaster', store.config, {
    'custom local roaster': { category: 'Food', subcategory: '' },
  });
  assert.equal(cached.category, 'Food');
  assert.equal(cached.method, 'merchant-cache');
});

test('email parser extracts debits, ignores OTPs, matches recurring bills, and dedupes by messageId', () => {
  const store = new FinanceStore(rootDir, { demo: true });
  const otp = parseBankEmail({
    messageId: 'm-otp',
    subject: 'Your one-time password (OTP) is 123456',
    snippet: 'Use verification code 123456 for $500.00',
  }, store.config, {}, store.state.recurring);
  assert.equal(otp.skipped, true);
  assert.equal(otp.reason, 'ignored-keyword');

  const first = store.refreshFromInbox();
  assert.equal(first.added.length, 2);
  assert.equal(first.matchedRecurring.length, 1);
  assert.equal(first.matchedRecurring[0].recurringName, 'City Electric Utility');

  // Re-running refresh must not double count already-ingested message IDs
  const second = store.refreshFromInbox();
  assert.equal(second.added.length, 0);
});

test('CSV import parses valid rows and ignores malformed lines', () => {
  const store = new FinanceStore(rootDir, { demo: true });
  const csv = [
    'date,merchant,amount,account',
    '2026-12-06,Harbor Coffee Roasters,18.50,Travel Card *8814',
    'bad-line-no-amount',
    '2026-12-07,Marriott City Hotel,210,Travel Card *8814',
  ].join('\n');
  const rows = parseCsvExpenses(csv, store.config);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].category, 'Food');
  assert.equal(rows[1].category, 'Travel');
  assert.equal(rows[1].subcategory, 'Hotel');
});

test('month view computes 6-month history and daily non-recurring spend', () => {
  const store = new FinanceStore(rootDir, { demo: true });
  const view = store.getMonthView('2026-12');
  assert.equal(view.monthlyHistory.length, 6);
  assert.equal(view.monthlyHistory[5].month, '2026-12');
  assert.equal(view.dailyNonRecurring.length, 31);
  assert.ok(view.totals.recurring > 0);
  assert.ok(view.totals.nonRecurring > 0);
});

test('HTTP server serves ledger, refresh, item CRUD, and pluggable Input Engine chat', async () => {
  const server = createServer({ demo: true });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    const r1 = await fetch(`${base}/api/finance?month=2026-12`);
    assert.equal(r1.status, 200);
    const data = await r1.json();
    assert.equal(data.month, '2026-12');

    const rAdd = await fetch(`${base}/api/finance/items`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kind: 'non-recurring',
        merchant: 'Neighborhood Bakery',
        amount: 25,
        date: '2026-12-07',
        month: '2026-12',
      }),
    });
    assert.equal(rAdd.status, 201);
    const added = await rAdd.json();
    assert.equal(added.item.category, 'Food');

    const rChat = await fetch(`${base}/api/finance/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: 'How much did I spend on travel?', month: '2026-12' }),
    });
    assert.equal(rChat.status, 200);
    const chat = await rChat.json();
    assert.match(chat.reply, /Travel spend in 2026-12/i);

    const rDel = await fetch(`${base}/api/finance/items/${added.item.id}?month=2026-12`, { method: 'DELETE' });
    assert.equal(rDel.status, 200);
  } finally {
    server.close();
  }
});
