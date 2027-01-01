/**
 * Investing and Portfolio Risk Guard (optional module, zero dependencies).
 *
 * It does not place orders and does not talk to a broker. It answers one question:
 * "may this order you built go ahead?" Nothing here has a built-in number. Every limit,
 * cap and age comes from your own config, and a check only runs when you configure it.
 * This is a safety tool, not financial advice.
 */

const num = value => (Number.isFinite(Number(value)) ? Number(value) : NaN);
const round = (value, places = 4) => Math.round(value * 10 ** places) / 10 ** places;

/**
 * Geography-agnostic aggregation. Holdings from any number of sources, in any currency,
 * are converted to one base currency with the rates you supply and merged by symbol.
 * holdings: [{ symbol, qty, price, currency, geography?, sector?, source? }]
 * fxRates: units of base currency per one unit of each other currency, for example { USD: 83 } when base is INR.
 */
export function aggregateHoldings(holdings = [], { baseCurrency = 'INR', fxRates = {} } = {}) {
  const merged = new Map();
  const problems = [];
  for (const holding of holdings) {
    const symbol = String(holding?.symbol ?? '').trim().toUpperCase();
    const qty = num(holding?.qty);
    const price = num(holding?.price);
    const currency = String(holding?.currency ?? baseCurrency).toUpperCase();
    const rate = currency === baseCurrency ? 1 : num(fxRates[currency]);
    if (!symbol || !(qty >= 0) || !(price >= 0) || !(rate > 0)) { problems.push({ symbol: symbol || '(missing)', reason: !(rate > 0) ? `no FX rate for ${currency}` : 'invalid holding' }); continue; }
    const value = qty * price * rate;
    const row = merged.get(symbol) ?? { symbol, qty: 0, value: 0, geography: holding.geography ?? 'unspecified', sector: holding.sector ?? 'unspecified', sources: new Set() };
    row.qty += qty;
    row.value += value;
    row.sources.add(holding.source ?? 'default');
    merged.set(symbol, row);
  }
  const total = [...merged.values()].reduce((sum, row) => sum + row.value, 0);
  const positions = [...merged.values()].map(row => ({
    symbol: row.symbol, qty: row.qty, value: round(row.value, 2), geography: row.geography, sector: row.sector,
    sources: [...row.sources].sort(), weightPct: total > 0 ? round(row.value / total * 100, 2) : 0
  })).sort((a, b) => b.value - a.value || a.symbol.localeCompare(b.symbol));
  return { baseCurrency, total: round(total, 2), positions, problems };
}

/**
 * Concentration audit. limits: { maxPositionPct, maxSectorPct, maxGeographyPct }.
 * Only the limits you set are checked. Returns findings, never throws on a breach.
 */
export function concentrationAudit(portfolio, limits = {}) {
  const findings = [];
  const groupWeights = key => {
    const groups = new Map();
    for (const position of portfolio.positions) groups.set(position[key], (groups.get(position[key]) ?? 0) + position.weightPct);
    return groups;
  };
  if (Number.isFinite(limits.maxPositionPct)) {
    for (const p of portfolio.positions) if (p.weightPct > limits.maxPositionPct) findings.push({ kind: 'position', name: p.symbol, weightPct: p.weightPct, limitPct: limits.maxPositionPct });
  }
  for (const [kind, key, limit] of [['sector', 'sector', limits.maxSectorPct], ['geography', 'geography', limits.maxGeographyPct]]) {
    if (!Number.isFinite(limit)) continue;
    for (const [name, weight] of groupWeights(key)) if (name !== 'unspecified' && round(weight, 2) > limit) findings.push({ kind, name, weightPct: round(weight, 2), limitPct: limit });
  }
  return { ok: findings.length === 0, findings };
}

/**
 * Feed-liveness parity check. quotes: { SYMBOL: [{ source, price, at }] } with at as epoch milliseconds.
 * A symbol is live only if at least one quote is fresh. With two or more fresh quotes they must agree
 * within parityTolerancePct. Statuses: live, stale, diverged, missing.
 */
export function feedLiveness(symbols, quotes = {}, { maxAgeSeconds, parityTolerancePct, now = Date.now() } = {}) {
  const report = {};
  for (const raw of symbols) {
    const symbol = String(raw).toUpperCase();
    const list = (quotes[symbol] ?? []).filter(q => num(q?.price) > 0 && Number.isFinite(num(q?.at)));
    if (!list.length) { report[symbol] = { status: 'missing' }; continue; }
    const fresh = Number.isFinite(maxAgeSeconds) ? list.filter(q => now - q.at <= maxAgeSeconds * 1000) : list;
    if (!fresh.length) { report[symbol] = { status: 'stale', ageSeconds: Math.round((now - Math.max(...list.map(q => q.at))) / 1000) }; continue; }
    if (Number.isFinite(parityTolerancePct) && fresh.length > 1) {
      const prices = fresh.map(q => num(q.price));
      const spreadPct = (Math.max(...prices) - Math.min(...prices)) / Math.min(...prices) * 100;
      if (spreadPct > parityTolerancePct) { report[symbol] = { status: 'diverged', spreadPct: round(spreadPct, 2) }; continue; }
    }
    report[symbol] = { status: 'live', sources: fresh.map(q => q.source ?? 'default') };
  }
  return { ok: Object.values(report).every(row => row.status === 'live'), symbols: report };
}

/**
 * Capital ladder: SIM, then SCOUT, then LIVE. One step up at a time, never skipping, and only with
 * owner approval and the evidence you require. Stepping down is always allowed and needs nothing.
 * caps: { SIM: null, SCOUT: 5000, LIVE: 50000 } maximum notional per order in base currency (null means no real money).
 * requirements: { SCOUT: { sessions: 20 }, LIVE: { sessions: 40 } } sessions needed in the stage below.
 */
export const STAGES = Object.freeze(['SIM', 'SCOUT', 'LIVE']);

export class CapitalLadder {
  constructor({ caps = {}, requirements = {}, stage = 'SIM' } = {}) {
    if (!STAGES.includes(stage)) throw new Error(`Unknown stage '${stage}'`);
    this.caps = caps;
    this.requirements = requirements;
    this.stage = stage;
  }

  capFor(stage = this.stage) { return stage === 'SIM' ? 0 : num(this.caps[stage]); }

  promote({ ownerApproved = false, sessions = 0 } = {}) {
    const next = STAGES[STAGES.indexOf(this.stage) + 1];
    if (!next) return { ok: false, reason: 'already_at_top', stage: this.stage };
    if (ownerApproved !== true) return { ok: false, reason: 'owner_approval_required', stage: this.stage };
    const needed = num(this.requirements[next]?.sessions);
    if (Number.isFinite(needed) && sessions < needed) return { ok: false, reason: 'not_enough_sessions', needed, stage: this.stage };
    if (!(this.capFor(next) > 0)) return { ok: false, reason: 'no_cap_configured', stage: this.stage };
    this.stage = next;
    return { ok: true, stage: next };
  }

  demote(to) {
    const target = to ?? STAGES[Math.max(0, STAGES.indexOf(this.stage) - 1)];
    if (!STAGES.includes(target) || STAGES.indexOf(target) > STAGES.indexOf(this.stage)) return { ok: false, reason: 'not_a_step_down', stage: this.stage };
    this.stage = target;
    return { ok: true, stage: target };
  }
}

export class KillSwitch {
  constructor() { this.engaged = false; this.reason = null; }
  engage(reason = 'manual') { this.engaged = true; this.reason = reason; return { engaged: true, reason }; }
  release() { this.engaged = false; this.reason = null; return { engaged: false }; }
}

/**
 * Limit-only risk gate. order: { symbol, side: 'buy'|'sell', qty, type: 'limit'|'market', limitPrice, reduceOnly? }
 * Exits always pass: a sell that reduces an existing position (or reduceOnly) is allowed in every state,
 * including kill switch, stale feeds, market type and SIM. Entries must be limit orders, inside the stage cap,
 * inside the position limit after the trade, on a live feed, and with the kill switch released.
 */
export function createRiskGuard({ limits = {}, ladder, killSwitch = new KillSwitch(), fx = {}, baseCurrency = 'INR' } = {}) {
  if (!ladder) throw new Error('createRiskGuard needs a CapitalLadder');
  return {
    check(order, { portfolio, liveness, orderCurrency } = {}) {
      const symbol = String(order?.symbol ?? '').toUpperCase();
      const side = String(order?.side ?? '').toLowerCase();
      const qty = num(order?.qty);
      const held = portfolio?.positions?.find(p => p.symbol === symbol)?.qty ?? 0;
      if (!symbol || !['buy', 'sell'].includes(side) || !(qty > 0)) return { allowed: false, reasons: ['invalid_order'], exit: false };
      const exit = order.reduceOnly === true || (side === 'sell' && held > 0 && qty <= held);
      if (exit) return { allowed: true, reasons: [], exit: true, stage: ladder.stage };

      const reasons = [];
      if (killSwitch.engaged) reasons.push('kill_switch_engaged');
      if (side === 'sell') reasons.push('sell_exceeds_holding');
      if (order.type !== 'limit' || !(num(order.limitPrice) > 0)) reasons.push('limit_order_required');
      if (ladder.stage === 'SIM') reasons.push('sim_stage_no_real_orders');
      const status = liveness?.symbols?.[symbol]?.status;
      if (status !== 'live') reasons.push(`feed_${status ?? 'unchecked'}`);
      const currency = String(orderCurrency ?? baseCurrency).toUpperCase();
      const rate = currency === baseCurrency ? 1 : num(fx[currency]);
      const notional = qty * num(order.limitPrice) * rate;
      if (!(num(order.limitPrice) > 0)) { /* already refused above */ }
      else if (!(rate > 0) || !Number.isFinite(notional)) reasons.push('notional_unknown');
      else {
        const cap = ladder.capFor();
        if (ladder.stage !== 'SIM' && !(notional <= cap)) reasons.push('over_stage_cap');
        if (Number.isFinite(limits.maxPositionPct) && portfolio?.total > 0) {
          const current = portfolio.positions.find(p => p.symbol === symbol)?.value ?? 0;
          const after = (current + notional) / (portfolio.total + notional) * 100;
          if (after > limits.maxPositionPct) reasons.push('over_position_limit');
        }
      }
      return { allowed: reasons.length === 0, reasons, exit: false, stage: ladder.stage, notional: Number.isFinite(notional) ? round(notional, 2) : null };
    }
  };
}
