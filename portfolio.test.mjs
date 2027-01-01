import test from 'node:test';
import assert from 'node:assert/strict';
import { CapitalLadder, KillSwitch, aggregateHoldings, concentrationAudit, createRiskGuard, feedLiveness } from './src/portfolio-guard.mjs';

const holdings = [
  { symbol: 'aaa', qty: 10, price: 100, currency: 'INR', sector: 'tech', geography: 'IN', source: 'broker-a' },
  { symbol: 'AAA', qty: 5, price: 100, currency: 'INR', sector: 'tech', geography: 'IN', source: 'broker-b' },
  { symbol: 'BBB', qty: 2, price: 10, currency: 'USD', sector: 'health', geography: 'US', source: 'broker-b' },
  { symbol: 'CCC', qty: 1, price: 5, currency: 'XXX' },
  { symbol: '', qty: 1, price: 1 }
];
const fx = { USD: 100 };

test('aggregation merges sources, converts currency, weights positions, and reports bad rows', () => {
  const p = aggregateHoldings(holdings, { baseCurrency: 'INR', fxRates: fx });
  assert.equal(p.total, 3500);
  assert.deepEqual(p.positions.map(x => [x.symbol, x.qty, x.value, x.weightPct]), [['AAA', 15, 1500, 42.86], ['BBB', 2, 2000, 57.14]].sort((a, b) => b[2] - a[2]));
  assert.deepEqual(p.positions.find(x => x.symbol === 'AAA').sources, ['broker-a', 'broker-b']);
  assert.equal(p.problems.length, 2);
  assert.match(p.problems[0].reason, /no FX rate for XXX/);
});

test('concentration audit only checks configured limits', () => {
  const p = aggregateHoldings(holdings, { fxRates: fx });
  assert.deepEqual(concentrationAudit(p, {}), { ok: true, findings: [] });
  const a = concentrationAudit(p, { maxPositionPct: 50, maxSectorPct: 50, maxGeographyPct: 50 });
  assert.equal(a.ok, false);
  assert.deepEqual(a.findings.map(f => `${f.kind}:${f.name}`).sort(), ['geography:US', 'position:BBB', 'sector:health']);
});

test('feed liveness reports live, stale, missing and diverged feeds', () => {
  const now = 1_000_000;
  const quotes = {
    LIVE: [{ source: 'a', price: 100, at: now - 10_000 }, { source: 'b', price: 100.5, at: now - 20_000 }],
    OLD: [{ source: 'a', price: 100, at: now - 900_000 }],
    SPLIT: [{ source: 'a', price: 100, at: now - 1000 }, { source: 'b', price: 110, at: now - 1000 }],
    STALEB: [{ source: 'a', price: 100, at: now - 1000 }, { source: 'b', price: 200, at: now - 900_000 }]
  };
  const r = feedLiveness(['live', 'old', 'split', 'none', 'staleb'], quotes, { maxAgeSeconds: 300, parityTolerancePct: 1, now });
  assert.deepEqual(Object.fromEntries(Object.entries(r.symbols).map(([k, v]) => [k, v.status])), { LIVE: 'live', OLD: 'stale', SPLIT: 'diverged', NONE: 'missing', STALEB: 'live' });
  assert.equal(r.ok, false);
  assert.equal(feedLiveness(['live'], quotes, { now }).ok, true);
});

test('capital ladder climbs one step at a time with approval and evidence, and steps down freely', () => {
  const ladder = new CapitalLadder({ caps: { SCOUT: 1000, LIVE: 9000 }, requirements: { SCOUT: { sessions: 3 }, LIVE: { sessions: 5 } } });
  assert.equal(ladder.promote({ sessions: 99 }).reason, 'owner_approval_required');
  assert.equal(ladder.promote({ ownerApproved: true, sessions: 2 }).reason, 'not_enough_sessions');
  assert.deepEqual(ladder.promote({ ownerApproved: true, sessions: 3 }), { ok: true, stage: 'SCOUT' });
  assert.equal(ladder.capFor(), 1000);
  assert.equal(ladder.promote({ ownerApproved: true, sessions: 5 }).stage, 'LIVE');
  assert.equal(ladder.promote({ ownerApproved: true, sessions: 5 }).reason, 'already_at_top');
  assert.deepEqual(ladder.demote(), { ok: true, stage: 'SCOUT' });
  assert.equal(ladder.demote('LIVE').reason, 'not_a_step_down');
  assert.equal(ladder.demote('SIM').stage, 'SIM');
  assert.equal(new CapitalLadder({ caps: {} }).promote({ ownerApproved: true }).reason, 'no_cap_configured');
  assert.throws(() => new CapitalLadder({ stage: 'MAX' }), /Unknown stage/);
});

function setup(stage = 'LIVE') {
  const ladder = new CapitalLadder({ stage, caps: { SCOUT: 500, LIVE: 5000 } });
  const killSwitch = new KillSwitch();
  const guard = createRiskGuard({ limits: { maxPositionPct: 60 }, ladder, killSwitch, fx });
  const portfolio = aggregateHoldings(holdings, { fxRates: fx });
  const liveness = { symbols: { AAA: { status: 'live' }, BBB: { status: 'live' }, NEW: { status: 'live' }, STALE: { status: 'stale' } } };
  return { guard, killSwitch, portfolio, liveness, ladder };
}

test('risk gate allows a sound limit entry and explains every refusal', () => {
  const { guard, portfolio, liveness } = setup();
  const ctx = { portfolio, liveness };
  assert.equal(guard.check({ symbol: 'NEW', side: 'buy', qty: 10, type: 'limit', limitPrice: 20 }, ctx).allowed, true);
  assert.deepEqual(guard.check({ symbol: 'NEW', side: 'buy', qty: 10, type: 'market' }, ctx).reasons, ['limit_order_required']);
  assert.deepEqual(guard.check({ symbol: 'NEW', side: 'buy', qty: 1000, type: 'limit', limitPrice: 20 }, ctx).reasons, ['over_stage_cap', 'over_position_limit']);
  assert.deepEqual(guard.check({ symbol: 'STALE', side: 'buy', qty: 1, type: 'limit', limitPrice: 1 }, ctx).reasons, ['feed_stale']);
  assert.deepEqual(guard.check({ symbol: 'NEW', side: 'buy', qty: 1, type: 'limit', limitPrice: 1 }, { portfolio }).reasons, ['feed_unchecked']);
  assert.deepEqual(guard.check({ symbol: 'NEW', side: 'sell', qty: 1, type: 'limit', limitPrice: 1 }, ctx).reasons, ['sell_exceeds_holding']);
  assert.deepEqual(guard.check({ symbol: '', side: 'buy', qty: 1 }, ctx).reasons, ['invalid_order']);
  assert.deepEqual(guard.check({ symbol: 'NEW', side: 'buy', qty: 1, type: 'limit', limitPrice: 1 }, { ...ctx, orderCurrency: 'ZZZ' }).reasons, ['notional_unknown']);
});

test('SIM stage blocks real entries and SCOUT enforces its smaller cap', () => {
  const sim = setup('SIM');
  assert.deepEqual(sim.guard.check({ symbol: 'NEW', side: 'buy', qty: 1, type: 'limit', limitPrice: 1 }, sim).reasons, ['sim_stage_no_real_orders']);
  const scout = setup('SCOUT');
  assert.equal(scout.guard.check({ symbol: 'NEW', side: 'buy', qty: 10, type: 'limit', limitPrice: 40 }, scout).allowed, true);
  assert.deepEqual(scout.guard.check({ symbol: 'NEW', side: 'buy', qty: 10, type: 'limit', limitPrice: 60 }, scout).reasons, ['over_stage_cap']);
});

test('kill switch blocks entries, and exits always pass in every state', () => {
  const { guard, killSwitch, portfolio, liveness, ladder } = setup();
  const entry = { symbol: 'NEW', side: 'buy', qty: 1, type: 'limit', limitPrice: 1 };
  killSwitch.engage('drawdown');
  assert.deepEqual(guard.check(entry, { portfolio, liveness }).reasons, ['kill_switch_engaged']);
  const exits = [
    { symbol: 'AAA', side: 'sell', qty: 15, type: 'market' },
    { symbol: 'STALE', side: 'buy', qty: 1, reduceOnly: true, type: 'market' }
  ];
  ladder.demote('SIM');
  for (const exit of exits) {
    const r = guard.check(exit, { portfolio, liveness: { symbols: {} } });
    assert.equal(r.allowed, true);
    assert.equal(r.exit, true);
  }
  assert.equal(guard.check({ symbol: 'AAA', side: 'sell', qty: 16, type: 'market' }, { portfolio }).allowed, false);
  killSwitch.release();
  assert.equal(killSwitch.engaged, false);
  assert.throws(() => createRiskGuard({}), /CapitalLadder/);
});
