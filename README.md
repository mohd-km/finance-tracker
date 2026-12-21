# Personal Finance Tracker

A standalone, zero-dependency personal finance tracker built for calm monthly visibility on your own machine. It supports any currency (defaulting to INR with a live UI selector for USD, EUR, GBP, SGD, AED, AUD, CAD, and JPY), uses a 100% user-configurable taxonomy with optional custom rules (zero hardcoded thresholds), runs a pluggable 3-tier enrichment pipeline (regex email alerts, zero-token receipt cross-check, and optional browser-agent order-history enrichment), renders 6-month SVG stats, and pairs with an Option A Input Engine (`Auto` + opt-in `Fast`/`Think` toggle).

Live interactive demo: [finance.mohammed-km.in](https://finance.mohammed-km.in/)

![Personal Finance Tracker desktop screenshot](docs/screenshot-desktop.png)

## Why I built this

Most budgeting apps lock automatic transaction tracking behind a paid cloud subscription, ask for banking passwords, or burn API tokens calling an LLM on every single receipt. I wanted a calm local finance tracker where categories and rules belong completely to the user, everyday bank alerts and email receipts are parsed deterministically with zero tokens, an optional browser agent can inspect past order history when email receipts are missing or unitemized, and an LLM is only called when you opt in for unknown merchants or Q&A.

## What is included

- **User-configurable taxonomy and custom rules (`config/taxonomy.example.json`):** Copy to `config/taxonomy.json` to define your own categories, subcategories, tags, merchant keywords, refund rules, selective account scoping, and optional `customRules` (amount ranges, repeat-payee windows, or keyword overrides). Zero hardcoded numbers live in `src/classifier.mjs` — custom rules only fire if you configure them.
- **Pluggable 3-tier enrichment pipeline:**
  - **Tier 1 — Bank/card/payment email alert parser (`src/classifier.mjs`):** Regex-first parser with user-configurable templates (`config/finance.json`), OTP/promo ignore filters, recurring-bill matching, and message-ID deduplication.
  - **Tier 2 — Zero-token email receipt & invoice cross-checker (`src/enrichment.mjs`):** Cross-checks ambiguous multi-purpose charges (e-commerce, quick-commerce, delivery, subscriptions, ride-hailing) against email receipts and invoices for subcategories, item names, and refund detection with zero LLM calls.
  - **Tier 3 — Optional Browser-Agent Order-History Enrichment (`src/browser-enricher.mjs`):** Pluggable adapter connecting to `agent-browser-bridge` or a local Playwright session. When email receipts are missing or unitemized, the agent reads past order/ride history from your authenticated portal session (e-commerce, ride-hailing, delivery) to extract granular item-level breakdowns and classify them against your taxonomy — followed by an optional opt-in light-LLM fallback for unknown merchants.
- **Multi-category cart priority:** Mixed carts resolve deterministically in the exact priority order you configure under `non_recurring.subcategory_rules.shopping` (for example: `electronics` -> `toiletries` -> `apparel` -> `groceries` -> `general`).
- **Exclusive ledger lock & safe concurrent merge (`src/classifier.mjs`):** Concurrent writers share an exclusive `.lock` guard with stale-lock recovery, re-read live `transactions.jsonl`, preserve concurrent additions and manual edits, and swap atomically via temp file.
- **Calm ledger UI & monthly allocation math:**
  - Separate Recurring and Non-Recurring cards with unified category, billing-cycle, tag, and enrichment badges.
  - Monthly allocation math: recurring bills normalize to `/mo` and `/day` (30-day baseline), combined with non-recurring daily pace.
  - Tag filter pill bar with right-aligned `Last updated` status and custom in-app Refresh confirmation modal.
  - SVG Stats modal with KPI cards, category donuts, 6-month month-on-month grouped bars, and daily spend bars.
  - Option A Input Engine (`Auto` default + opt-in `Fast` / `Think` toggle) with delivery ticks, live progress stages, full-screen History, quoted replies, in-place edits with automatic ledger sync, one-tap Retry, attachments, and two-tap Clear.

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
- `.env`: set `FINANCE_AGENT_BACKEND` to `auto` (default), `local`, `claude`, `codex`, `gemini`, `agy`, `openai`, `anthropic`, `gemini-api`, `ollama`, or `custom`. Optional `AGENT_BROWSER_BRIDGE_URL` and `AGENT_BROWSER_BRIDGE_TOKEN` connect Tier 3 browser-agent enrichment.

## Connecting with sibling tools

This repository is 100% standalone and requires no other tools. When paired with sibling tools from the same open-source personal stack, each boundary stays clean and file- or HTTP-driven:

- **`agent-browser-bridge`** ([github.com/mohd-km/agent-browser-bridge](https://github.com/mohd-km/agent-browser-bridge)): `src/browser-enricher.mjs` connects to your authenticated browser-agent bridge (`createBrowserBridgeAdapter`) to pull past order and ride history from e-commerce, delivery, and ride-hailing portals when email receipts are missing or unitemized.
- **`input-engine`** ([github.com/mohd-km/input-engine](https://github.com/mohd-km/input-engine)): `src/input-engine.mjs` implements the same Option A (`Auto` + opt-in `Fast`/`Think`) message/job contract (`/api/input/messages`, `/api/input/jobs/:id`) so the finance dock can plug directly into a shared multi-workspace Input Engine.
- **`memory-hub`** ([github.com/mohd-km/memory-hub](https://github.com/mohd-km/memory-hub)): exposes `/api/finance` and `/api/finance/refresh` as a clean JSON view that Memory Hub can surface as a workspace card or query for monthly spend, recurring allocations, and tag splits without touching bank credentials.
- **`inbound-email-agent`** ([github.com/mohd-km/inbound-email-agent](https://github.com/mohd-km/inbound-email-agent)): forwards verified bank debit alerts, platform order receipts, and ride invoices into `POST /api/finance/parse-email` or the inbox feed, where `src/classifier.mjs` and `src/enrichment.mjs` classify, cross-check, and lock-merge them with zero LLM tokens.

| Tool | Live Demo | Repository |
| --- | --- | --- |
| Digital Brain Architecture | [brain.mohammed-km.in](https://brain.mohammed-km.in) | Overview |
| Personal Finance Tracker | [finance.mohammed-km.in](https://finance.mohammed-km.in) | [finance-tracker](https://github.com/mohd-km/finance-tracker) |
| Agent Browser Bridge | [browser.mohammed-km.in](https://browser.mohammed-km.in) | [agent-browser-bridge](https://github.com/mohd-km/agent-browser-bridge) |
| Input Engine | [input.mohammed-km.in](https://input.mohammed-km.in) | [input-engine](https://github.com/mohd-km/input-engine) |
| Memory Hub | [memory.mohammed-km.in](https://memory.mohammed-km.in) | [memory-hub](https://github.com/mohd-km/memory-hub) |
| Inbound Email Agent | [email.mohammed-km.in](https://email.mohammed-km.in) | [inbound-email-agent](https://github.com/mohd-km/inbound-email-agent) |

## License

MIT. See [LICENSE](LICENSE).
