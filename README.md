# Personal Finance Tracker

A standalone, zero-dependency personal finance tracker built for calm monthly visibility on your own machine. It supports any currency (defaulting to INR with a live UI selector for USD, EUR, GBP, SGD, AED, AUD, CAD, and JPY), uses a 100% user-configurable taxonomy with optional custom rules (zero hardcoded thresholds), runs a pluggable 3-tier enrichment pipeline (regex email alerts, zero-token receipt cross-check, and optional browser-agent order-history enrichment), renders 6-month SVG stats, and pairs with an adaptive Input Engine (`Auto` + opt-in `Fast`/`Think` toggle).

Live interactive demo: [finance.mohammed-km.in](https://finance.mohammed-km.in/)

![Personal Finance Tracker desktop screenshot](docs/screenshot-desktop.png)

## Why I built this

Most budgeting apps lock automatic transaction tracking behind a paid cloud subscription, ask for banking passwords, or burn API tokens calling an LLM on every single receipt. I wanted a calm local finance tracker where categories and rules belong completely to the user, everyday bank alerts and email receipts are parsed deterministically with zero tokens, an optional browser agent can inspect past order history when email receipts are missing or unitemized, and an LLM is only called when you opt in for unknown merchants or Q&A.

## What is included

- **User-configurable taxonomy and custom rules (`config/taxonomy.example.json`):** Copy to `config/taxonomy.json` to define your own categories, subcategories, tags, merchant keywords, refund rules, selective account scoping, and optional `customRules` (amount ranges, repeat-payee windows, or keyword overrides). Zero hardcoded numbers live in `src/classifier.mjs`. Custom rules only fire if you configure them.
- **Pluggable 3-tier enrichment pipeline:**
  - **Tier 1: Bank/card/payment email alert parser (`src/classifier.mjs`):** Regex-first parser with user-configurable templates (`config/finance.json`), OTP/promo ignore filters, recurring-bill matching, and message-ID deduplication.
  - **Tier 2: Zero-token email receipt & invoice cross-checker (`src/enrichment.mjs`):** Cross-checks ambiguous multi-purpose charges (e-commerce, quick-commerce, delivery, subscriptions, ride-hailing) against email receipts and invoices for subcategories, item names, and refund detection with zero LLM calls.
  - **Tier 3: Optional Browser-Agent Order-History Enrichment (`src/browser-enricher.mjs`):** Pluggable adapter connecting to `agent-browser-bridge` or a local Playwright session. When email receipts are missing or unitemized, the agent reads past order/ride history from your authenticated portal session (e-commerce, ride-hailing, delivery) to extract granular item-level breakdowns and classify them against your taxonomy, followed by an optional opt-in light-LLM fallback for unknown merchants.
- **Multi-category cart priority:** Mixed carts resolve deterministically in the exact priority order you configure under `non_recurring.subcategory_rules.shopping` (for example: `electronics` -> `toiletries` -> `apparel` -> `groceries` -> `general`).
- **Exclusive ledger lock & safe concurrent merge (`src/classifier.mjs`):** Concurrent writers share an exclusive `.lock` guard with stale-lock recovery, re-read live `transactions.jsonl`, preserve concurrent additions and manual edits, and swap atomically via temp file.
- **Calm ledger UI & monthly allocation math:**
  - Separate Recurring and Non-Recurring cards with unified category, billing-cycle, tag, and enrichment badges.
  - Monthly allocation math: recurring bills normalize to `/mo` and `/day` (30-day baseline), combined with non-recurring daily pace.
  - Tag filter pill bar with right-aligned `Last updated` status and custom in-app Refresh confirmation modal.
  - SVG Stats modal with KPI cards, category donuts, 6-month month-on-month grouped bars, and daily spend bars.
  - Adaptive Input Engine (`Auto` default + opt-in `Fast` / `Think` toggle) with delivery ticks, live progress stages, full-screen History, quoted replies, in-place edits with automatic ledger sync, one-tap Retry, attachments, and two-tap Clear.

## 3-tier enrichment architecture

All transaction ingestion lives in `src/classifier.mjs`, `src/enrichment.mjs`, `src/browser-enricher.mjs`, `src/store.mjs`, and `src/ingest-cli.mjs`, running on schedule (`npm run ingest`) or when you confirm **Refresh**.

```mermaid
flowchart LR
  A[Tier 1: Bank / Card Email Alerts] --> B[Ignore OTP / Declined + Regex Parser]
  B --> C{Recurring Bill Match?}
  C -- Yes --> D[Mark Recurring Item Paid]
  C -- No --> E[User Taxonomy + Optional customRules]
  E --> F[Tier 2: Zero-Token Email Receipt & Invoice Cross-Check]
  F --> G{Still Unitemized or Unknown?}
  G -- Yes --> H[Tier 3: Optional Browser-Agent Portal Order History + Light-LLM Fallback]
  G -- No --> I[Lock-Guarded Safe Merge into transactions.jsonl]
  H --> I
```

## Quick start

```bash
git clone https://github.com/mohd-km/finance-tracker.git
cd finance-tracker
npm run demo
```

Open `http://127.0.0.1:4310` to explore the app with 6 months of sample data.

To configure your own currency, timezone, accounts, taxonomy, and optional backend:

```bash
cp config/taxonomy.example.json config/taxonomy.json
npm run setup
npm start
```

To run the test suite (zero external dependencies):

```bash
npm test
```

## Configuration

- `config/taxonomy.example.json` (copy to `config/taxonomy.json`): categories, labels, subcategories, tags, merchant keywords, shopping cart priority order, refund target rules, selective account scoping, `browser_enrichment.portals`, and optional `customRules` (empty by default).
- `config/finance.example.json` (copy to `config/finance.json` or run `npm run setup`): currency, locale, timezone, accounts, monthly budgets, recurring categories, priorities, and Tier 1 email parser regex templates.
- `config/portfolio.example.json` (copy to `config/portfolio.json`, optional): base currency, FX rates, concentration limits, feed age and parity tolerance, and capital ladder caps and requirements. Only used by the portfolio risk guard.
- `.env`: set `FINANCE_AGENT_BACKEND` to `auto` (default), `local`, `claude`, `codex`, `gemini`, `agy`, `openai`, `anthropic`, `gemini-api`, `ollama`, or `custom`. Optional `AGENT_BROWSER_BRIDGE_URL` and `AGENT_BROWSER_BRIDGE_TOKEN` connect Tier 3 browser-agent enrichment.

## Investing and portfolio risk guard (optional)

`src/portfolio-guard.mjs` is a separate module. The expense tracker works fully without it. It never places an order and never talks to a broker. It answers one question: may this order you built go ahead? It is a safety tool, not financial advice.

- **Holdings from anywhere:** `aggregateHoldings` merges positions from any number of sources and currencies into one base currency, using the FX rates you supply. Rows it cannot price are listed as problems and never guessed.
- **Concentration audit:** `concentrationAudit` flags any position, sector or geography above the limit you set. A limit you do not set is not checked.
- **Feed liveness and parity:** `feedLiveness` marks each symbol live, stale, diverged or missing. Two fresh quotes from different feeds must agree within your tolerance.
- **Capital ladder:** `CapitalLadder` moves SIM to SCOUT to LIVE one step at a time. Each climb needs your approval and the number of sessions you require. Each stage has its own per-order cap. Stepping down is always allowed.
- **Limit-only risk gate:** `createRiskGuard` refuses an entry unless it is a limit order, fits the stage cap and position limit, and has a live feed. It explains every refusal by name.
- **Exits always pass:** a sell that reduces an existing position, or any order marked `reduceOnly`, is allowed in every state, including when the kill switch is on, a feed is stale, or the stage is SIM. You can always get out.

```js
import { aggregateHoldings, concentrationAudit, feedLiveness, CapitalLadder, KillSwitch, createRiskGuard } from './src/portfolio-guard.mjs';

const portfolio = aggregateHoldings(myHoldings, { baseCurrency: 'INR', fxRates: { USD: 83 } });
const audit = concentrationAudit(portfolio, { maxPositionPct: 25 });
const liveness = feedLiveness(['AAA'], myQuotes, { maxAgeSeconds: 300, parityTolerancePct: 1 });
const ladder = new CapitalLadder({ caps: { SCOUT: 5000, LIVE: 50000 } });
const guard = createRiskGuard({ limits: { maxPositionPct: 25 }, ladder, killSwitch: new KillSwitch(), fx: { USD: 83 } });
guard.check({ symbol: 'AAA', side: 'buy', qty: 10, type: 'limit', limitPrice: 100 }, { portfolio, liveness });
```

Copy `config/portfolio.example.json` to `config/portfolio.json` to keep your limits, FX rates, feed ages and ladder caps in one place. Run `npm run portfolio -- holdings.json` to print an audit for a holdings file.

## Connecting with sibling tools

This repository is 100% standalone and requires no other tools. Every pairing below is optional. Paired with Inbound Email Agent it parses receipts and alerts, with Agent Browser Bridge it enriches order history, with Input Engine it gets a shared message box, and with Memory Hub it shows up as a workspace card. When paired with sibling tools from the same open-source personal stack, each boundary stays clean and file- or HTTP-driven:

- **`agent-browser-bridge`** ([github.com/mohd-km/agent-browser-bridge](https://github.com/mohd-km/agent-browser-bridge)): `src/browser-enricher.mjs` connects to your authenticated browser-agent bridge (`createBrowserBridgeAdapter`) to pull past order and ride history from e-commerce, delivery, and ride-hailing portals when email receipts are missing or unitemized.
- **`input-engine`** ([github.com/mohd-km/input-engine](https://github.com/mohd-km/input-engine)): `src/input-engine.mjs` implements the same adaptive (`Auto` + opt-in `Fast`/`Think`) message/job contract (`/api/input/messages`, `/api/input/jobs/:id`) so the finance dock can plug directly into a shared multi-workspace Input Engine.
- **`memory-hub`** ([github.com/mohd-km/memory-hub](https://github.com/mohd-km/memory-hub)): exposes `/api/finance` and `/api/finance/refresh` as a clean JSON view that Memory Hub can surface as a workspace card or query for monthly spend, recurring allocations, and tag splits without touching bank credentials.
- **`inbound-email-agent`** ([github.com/mohd-km/inbound-email-agent](https://github.com/mohd-km/inbound-email-agent)): forwards verified bank debit alerts, platform order receipts, and ride invoices into `POST /api/finance/parse-email` or the inbox feed, where `src/classifier.mjs` and `src/enrichment.mjs` classify, cross-check, and lock-merge them with zero LLM tokens.

| Tool | Live Demo | Repository |
| --- | --- | --- |
| Digital Brain Architecture | [brain.mohammed-km.in](https://brain.mohammed-km.in) | Overview |
| Personal Finance Tracker | [finance.mohammed-km.in](https://finance.mohammed-km.in) | [finance-tracker](https://github.com/mohd-km/finance-tracker) |
| Agent Browser Bridge | [browser.mohammed-km.in](https://browser.mohammed-km.in) | [agent-browser-bridge](https://github.com/mohd-km/agent-browser-bridge) |
| Input Engine | [input.mohammed-km.in](https://input.mohammed-km.in) | [input-engine](https://github.com/mohd-km/input-engine) |
| Memory Hub | [hub.mohammed-km.in](https://hub.mohammed-km.in) | [memory-hub](https://github.com/mohd-km/memory-hub) |
| Inbound Email Agent | [mail.mohammed-km.in](https://mail.mohammed-km.in) | [inbound-email-agent](https://github.com/mohd-km/inbound-email-agent) |

## License

MIT. See [LICENSE](LICENSE).
