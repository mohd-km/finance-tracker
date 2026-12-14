import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { classifyExpense, parseBankEmail, parseCsvExpenses } from './src/classifier.mjs';
import { FinanceStore, monthlyEquivalent } from './src/store.mjs';
import { createProvider } from './src/agent-provider.mjs';
import { parseExpenseCommand, parseReceiptText } from './src/input-engine.mjs';
import { createServer } from './server.mjs';

const rootDir = path.dirname(fileURLToPath(import.meta.url));

test('billing cycle normalization converts monthly, quarterly, and yearly accurately', () => {
  assert.equal(monthlyEquivalent(1200, 'monthly'), 1200);
  assert.equal(monthlyEquivalent(7500, 'quarterly'), 2500);
  assert.equal(monthlyEquivalent(18000, 'yearly'), 1500);
});

test('deterministic classifier uses canonical categories and 5 one-word Travel subcategories with zero LLM calls', () => {
  const store = new FinanceStore(rootDir, { demo: true });
  assert.equal(store.config.currency, 'INR');
  assert.equal(store.config.locale, 'en-IN');

  const catKeys = store.config.nonRecurringCategories.map((c) => c.key);
  assert.deepEqual(catKeys, ['Food', 'Shopping', 'Travel', 'Health', 'Entertainment', 'Miscellaneous']);

  const travelSubs = store.config.nonRecurringCategories.find((c) => c.key === 'Travel').subcategories.map((s) => s.key);
  assert.deepEqual(travelSubs, ['Hotel', 'Flight', 'Train', 'Bus', 'Cab']);

  const flight = classifyExpense('IndiGo Airlines Ticket', store.config);
  assert.equal(flight.category, 'Travel');
  assert.equal(flight.subcategory, 'Flight');
  assert.equal(flight.method, 'keyword-rule');

  const cab = classifyExpense('Uber Airport Cab', store.config);
  assert.equal(cab.category, 'Travel');
  assert.equal(cab.subcategory, 'Cab');

  const hygiene = classifyExpense('Corner Barber & Hygiene', store.config);
  assert.equal(hygiene.category, 'Health');
  assert.equal(hygiene.subcategory, 'Hygiene');

  const medical = classifyExpense('Apollo Pharmacy Clinic', store.config);
  assert.equal(medical.category, 'Health');
  assert.equal(medical.subcategory, 'Medical');

  const foodOnline = classifyExpense('Swiggy Food Delivery', store.config);
  assert.equal(foodOnline.category, 'Food');
  assert.equal(foodOnline.subcategory, 'Online');

  const cached = classifyExpense('Custom Local Roaster', store.config, {
    'custom local roaster': { category: 'Food', subcategory: 'Offline' },
  });
  assert.equal(cached.category, 'Food');
  assert.equal(cached.subcategory, 'Offline');
  assert.equal(cached.method, 'merchant-cache');
});

test('email parser extracts INR debits, ignores OTPs, matches recurring bills, and dedupes by messageId', () => {
  const store = new FinanceStore(rootDir, { demo: true });
  const otp = parseBankEmail({
    messageId: 'm-otp',
    subject: 'Your one-time password (OTP) is 123456',
    snippet: 'Use verification code 123456 for INR 25,000.00',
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

test('CSV import parses valid INR rows and ignores malformed lines', () => {
  const store = new FinanceStore(rootDir, { demo: true });
  const csv = [
    'date,merchant,amount,account',
    '2026-12-06,Harbor Coffee Roasters,420,Credit Card *7821',
    'bad-line-no-amount',
    '2026-12-07,Marriott City Hotel,6800,Credit Card *7821',
  ].join('\n');
  const rows = parseCsvExpenses(csv, store.config);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].category, 'Food');
  assert.equal(rows[0].subcategory, 'Offline');
  assert.equal(rows[1].category, 'Travel');
  assert.equal(rows[1].subcategory, 'Hotel');
});

test('month view computes 6-month history and daily non-recurring spend in INR', () => {
  const store = new FinanceStore(rootDir, { demo: true });
  const view = store.getMonthView('2026-12');
  assert.equal(view.currency, 'INR');
  assert.equal(view.monthlyHistory.length, 6);
  assert.equal(view.monthly_history.length, 6);
  assert.equal(view.monthlyHistory[0].month, '2026-07');
  assert.equal(view.monthlyHistory[5].month, '2026-12');
  assert.equal(view.dailyNonRecurring.length, 31);
  assert.equal(view.daily_non_recurring.length, 31);
  assert.ok(view.totals.recurring > 0);
  assert.ok(view.totals.nonRecurring > 0);
  assert.equal(view.stats.recurringSharePct + view.stats.nonRecurringSharePct, 100);
  assert.ok(view.stats.dailyAverage > 0);
  assert.ok(view.stats.peakDay && view.stats.peakDay.amount > 0);
  assert.ok(view.stats.topCategory && view.stats.topCategory.label);
  assert.ok(view.stats.classification.deterministicPct >= 0 && view.stats.classification.deterministicPct <= 100);
});

test('HTTP server serves INR ledger, refresh, item CRUD (add/edit/delete), and pluggable Input Engine chat', async () => {
  const server = createServer({ demo: true, provider: { kind: 'local-deterministic', label: 'Local deterministic', answer: null } });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    const r1 = await fetch(`${base}/api/finance?month=2026-12`);
    assert.equal(r1.status, 200);
    const data = await r1.json();
    assert.equal(data.month, '2026-12');
    assert.equal(data.currency, 'INR');

    const rAdd = await fetch(`${base}/api/finance/items`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kind: 'non-recurring',
        merchant: 'Neighborhood Bakery',
        amount: 350,
        date: '2026-12-07',
        month: '2026-12',
      }),
    });
    assert.equal(rAdd.status, 201);
    const added = await rAdd.json();
    assert.equal(added.item.category, 'Food');
    assert.equal(added.item.subcategory, 'Offline');

    const rEdit = await fetch(`${base}/api/finance/items/${added.item.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ amount: 480, month: '2026-12' }),
    });
    assert.equal(rEdit.status, 200);
    const edited = await rEdit.json();
    assert.equal(edited.item.amount, 480);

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
    assert.equal(setRes.view.currency, 'USD');

    const rChatUsd = await fetch(`${base}/api/finance/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: 'How much did I spend on travel?', month: '2026-12', currency: 'USD' }),
    });
    assert.equal(rChatUsd.status, 200);
    const chatUsd = await rChatUsd.json();
    assert.match(chatUsd.reply, /\$/);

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

test('agent provider selects local, API key, and handles fallback cleanly', async () => {
  const local = createProvider({ FINANCE_AGENT_BACKEND: 'local', PATH: '' });
  assert.equal(local.mode, 'local');
  assert.equal(local.answer, null);

  const mockFetch = async () => ({
    ok: true,
    json: async () => ({ choices: [{ message: { content: 'Travel spend is ₹14,900.' } }] }),
  });
  const api = createProvider({ FINANCE_AGENT_BACKEND: 'openai', OPENAI_API_KEY: 'sk-test-key' }, mockFetch);
  assert.equal(api.mode, 'api');
  assert.equal(api.kind, 'openai');
  assert.equal(await api.answer('test prompt'), 'Travel spend is ₹14,900.');

  const missingKey = createProvider({ FINANCE_AGENT_BACKEND: 'openai', PATH: '' });
  assert.equal(missingKey.mode, 'local');
  assert.match(missingKey.label, /no API key/i);
});

test('Input Engine HTTP API supports logging, quoted replies, edit with ledger sync, attachments, retry, budgets, and clear', async () => {
  let failNext = false;
  const mockProvider = {
    mode: 'api',
    kind: 'openai',
    label: 'Mock API',
    explicit: true,
    answer: async (prompt) => {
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
    // 1. Log expense via Input Engine + delivery tick reaches 'read'
    const rLog = await fetch(`${base}/api/input/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'add ₹450 Harbor Coffee', month: '2026-12', currency: 'INR', wait: true }),
    });
    assert.equal(rLog.status, 200);
    const logged = await rLog.json();
    assert.equal(logged.message.status, 'read');
    assert.equal(logged.job.state, 'done');
    assert.ok(logged.view.transactions.some((t) => t.merchant === 'Harbor Coffee' && t.amount === 450));

    // 2. Edit sent message reverts old expense and logs updated amount
    const rEdit = await fetch(`${base}/api/input/messages/${logged.message.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'add ₹620 Harbor Coffee', month: '2026-12', currency: 'INR', wait: true }),
    });
    assert.equal(rEdit.status, 200);
    const edited = await rEdit.json();
    assert.ok(edited.message.editedAt);
    assert.ok(!edited.view.transactions.some((t) => t.merchant === 'Harbor Coffee' && t.amount === 450));
    assert.ok(edited.view.transactions.some((t) => t.merchant === 'Harbor Coffee' && t.amount === 620));

    // 3. Receipt note attachment logs expense automatically
    const rReceipt = await fetch(`${base}/api/input/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: '',
        attachments: [{ name: 'bakery-receipt.txt', type: 'text/plain', size: 42, text: 'Corner Bakery\nTotal: ₹310' }],
        month: '2026-12',
        wait: true,
      }),
    });
    assert.equal(rReceipt.status, 200);
    const receiptRes = await rReceipt.json();
    assert.ok(receiptRes.view.transactions.some((t) => t.merchant === 'Corner Bakery' && t.amount === 310));

    // 4. Budget check runs deterministically
    const rBudget = await fetch(`${base}/api/input/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Check my budgets', month: '2026-12', wait: true }),
    });
    assert.equal(rBudget.status, 200);
    const budgetJob = await (await fetch(`${base}/api/input/jobs/${(await rBudget.json()).job.id}`)).json();
    assert.match(budgetJob.reply.text, /Food:/);

    // 5. Quoted reply + failure + one-tap Retry
    failNext = true;
    const rFail = await fetch(`${base}/api/input/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Why was travel higher?', replyTo: logged.message.id, month: '2026-12', wait: true }),
    });
    assert.equal(rFail.status, 200);
    const failed = await rFail.json();
    assert.equal(failed.message.status, 'failed');
    assert.equal(failed.message.quote.id, logged.message.id);

    const rRetry = await fetch(`${base}/api/input/messages/${failed.message.id}/retry`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ month: '2026-12', wait: true }),
    });
    assert.equal(rRetry.status, 200);
    const retried = await rRetry.json();
    assert.equal(retried.message.status, 'read');
    const retryJob = await (await fetch(`${base}/api/input/jobs/${retried.job.id}`)).json();
    assert.equal(retryJob.reply.text, 'Quoted follow-up answered.');

    // 6. History & Clear
    const histBefore = await (await fetch(`${base}/api/input`)).json();
    assert.ok(histBefore.messages.length >= 6);
    const rClear = await fetch(`${base}/api/input`, { method: 'DELETE' });
    assert.equal(rClear.status, 200);
    const histAfter = await (await fetch(`${base}/api/input`)).json();
    assert.equal(histAfter.messages.length, 0);
  } finally {
    server.close();
  }
});
