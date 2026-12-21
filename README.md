# Personal Finance Tracker

A standalone, zero-dependency personal finance tracker built for calm monthly visibility on your own machine. It defaults to INR (₹) with a live UI currency selector (USD, EUR, GBP, SGD, AED, AUD, CAD, JPY), uses a canonical 9-category taxonomy with deterministic P2P UPI cab heuristics and multi-category cart priority, enriches ambiguous platform and ride receipts with zero LLM tokens, and pairs with an Option A Input Engine (`Auto` + opt-in `Fast`/`Think` toggle).

Live interactive demo: [finance.mohammed-km.in](https://finance.mohammed-km.in/)

![Personal Finance Tracker desktop screenshot](docs/screenshot-desktop.png)

## Why I built this

Most budgeting apps lock automatic transaction tracking behind a paid cloud subscription, ask for banking passwords, or burn API tokens calling an LLM on every single receipt. I wanted a calm personal finance tracker that handles everyday parsing, P2P heuristics, cart prioritization, and receipt enrichment with fast deterministic scripts first, normalizes quarterly and annual bills into a real monthly allocation baseline, keeps the interface free of clutter, and optionally uses an LLM only when you want deeper Q&A.

## What is included

- **Canonical 9-category taxonomy (`config/taxonomy.json`):** Organizes non-recurring spending into `digital`, `shopping`, `food`, `travel`, `health`, `house`, `education`, `entertainment`, and `transfer` with standardized subcategories (`shopping`: `electronics`, `toiletries`, `apparel`, `groceries`, `general`; `food`: `online`, `offline`; `travel`: `cab`, `train`, `bus`, `flight`, `hotel`; `health`: `medical`, `salon`; `transfer`: `family`, `unclassified`), refund target rules, and selective account scoping.
- **Deterministic P2P UPI cab heuristic + repeat-payee guard:** Unidentified personal UPI debits under ₹45 map to `food / offline`, debits in the configurable ₹45-₹600 band map to `travel / cab`, and debits above ₹600 map to `transfer / unclassified`. A food-keyword guard and a repeat-payee guard (3 or more payments to the same individual within 7 days) re-route frequent local meal/tea vendors to `food / offline`.
- **Multi-category cart priority:** Mixed carts on quick-commerce or e-commerce platforms resolve deterministically in strict priority order: `electronics` -> `toiletries` -> `apparel` -> `groceries` -> `general`.
- **Zero-token email receipt & ride-invoice enrichment (`src/enrichment.mjs`):** Cross-checks ambiguous platforms (Swiggy Food vs Instamart, Amazon orders with exact debit-amount matching, Google Play refunds vs subscriptions, Vercel Pro vs usage, Google Cloud) and ride-hailing invoices (Uber, Rapido) against receipt emails with zero LLM calls.
- **Exclusive ledger lock & safe concurrent merge (`src/classifier.mjs`):** Concurrent writers share an exclusive `.lock` guard with stale-lock recovery, re-read live `transactions.jsonl`, preserve concurrent additions and manual edits, and swap atomically via temp file.
- **Calm ledger UI & monthly allocation math:**
  - Unified category, billing-cycle, tag (`personal` / `family`), and enrichment badges across Recurring and Non-Recurring cards.
  - Monthly allocation math: recurring bills normalize to `/mo` and `/day` (30-day baseline), combined with non-recurring daily pace.
  - Personal / Family tag filter pill bar with right-aligned `Last updated` status.
  - Custom in-app Refresh confirmation modal (zero native browser `alert`/`confirm`).
  - Refreshed SVG Stats modal with KPI cards, 9-category donuts, 6-month MoM grouped bars with gridlines, and daily spend bars.
  - Option A Input Engine (`Auto` default + opt-in `Fast` / `Think` toggle) with delivery ticks, live progress stages, full-screen History, quoted replies, in-place edits with automatic ledger sync, one-tap Retry, attachments, and two-tap Clear.

## Backend architecture: deterministic scripts first + optional LLM

All transaction ingestion lives in `src/classifier.mjs`, `src/enrichment.mjs`, `src/store.mjs`, and `src/ingest-cli.mjs` and runs on schedule (`npm run ingest`) or when you confirm **Refresh**.

```mermaid
flowchart LR
  A[Bank Alert / Statement Feed] --> B[Ignore Filter: OTP / Declined / Promo]
  B --> C[Regex Extractor + Selective Account Scope]
  C --> D{Message ID Seen?}
  D -- Yes --> E[Skip Duplicate]
  D -- No --> F{Matches Recurring Bill?}
  F -- Yes --> G[Mark Recurring Item Paid]
  F -- No --> H[9-Category Rules + P2P Heuristic & Repeat-Payee Guard]
  H --> I[Zero-Token Receipt & Ride-Invoice Enrichment]
  I --> J[Lock-Guarded Safe Merge into transactions.jsonl]
```

## Quick start

```bash
git clone https://github.com/mohd-km/finance-tracker.git
cd finance-tracker
npm run demo
```

Open `http://127.0.0.1:4310` to explore the app with 6 months of sample INR data.

To configure your own default currency, timezone, accounts, and optional API key backend:

```bash
npm run setup
npm start
```

To run the test suite (zero external dependencies):

```bash
npm test
```

## Configuration

- `config/taxonomy.json`: canonical 9-category taxonomy, subcategories, P2P UPI cab band (`min_cab_amount_inr`, `max_cab_amount_inr`, `repeat_payee_min_count`, `repeat_payee_window_days`), shopping cart priority rules, refund target rules, and selective account scoping.
- `config/finance.example.json` (copy to `config/finance.json` or run `npm run setup`): currency, locale, timezone, accounts, monthly budgets, recurring categories, priorities, and email parser regexes.
- `.env`: set `FINANCE_AGENT_BACKEND` to `auto` (default), `local`, `claude`, `codex`, `gemini`, `agy`, `openai`, `anthropic`, `gemini-api`, `ollama`, or `custom`. Optional tier models (`OPENAI_FAST_MODEL` / `OPENAI_THINK_MODEL`, `ANTHROPIC_FAST_MODEL` / `ANTHROPIC_THINK_MODEL`, `GEMINI_FAST_MODEL` / `GEMINI_THINK_MODEL`) power the opt-in Fast/Think toggle.

## Connecting with sibling tools

This repository is 100% standalone and requires no other tools. When paired with sibling tools from the same open-source personal stack, each boundary stays clean and file- or HTTP-driven:

- **`input-engine`** ([github.com/mohd-km/input-engine](https://github.com/mohd-km/input-engine)): `src/input-engine.mjs` implements the same Option A (`Auto` + opt-in `Fast`/`Think`) message/job contract (`/api/input/messages`, `/api/input/jobs/:id`) so the finance dock can plug directly into a shared multi-workspace Input Engine.
- **`memory-hub`** ([github.com/mohd-km/memory-hub](https://github.com/mohd-km/memory-hub)): exposes `/api/finance` and `/api/finance/refresh` as a clean JSON view that Memory Hub can surface as a workspace card or query for monthly spend, recurring allocations, and personal/family splits without touching bank credentials.
- **`inbound-email-agent`** ([github.com/mohd-km/inbound-email-agent](https://github.com/mohd-km/inbound-email-agent)): forwards verified bank debit alerts, platform order receipts, and Uber/Rapido ride invoices into `POST /api/finance/parse-email` or the inbox feed, where `src/classifier.mjs` and `src/enrichment.mjs` classify, enrich, and lock-merge them with zero LLM tokens.

| Tool | Live Demo | Repository |
| --- | --- | --- |
| Digital Brain Architecture | [brain.mohammed-km.in](https://brain.mohammed-km.in) | Overview |
| Personal Finance Tracker | [finance.mohammed-km.in](https://finance.mohammed-km.in) | [finance-tracker](https://github.com/mohd-km/finance-tracker) |
| Input Engine | [input.mohammed-km.in](https://input.mohammed-km.in) | [input-engine](https://github.com/mohd-km/input-engine) |
| Memory Hub | [memory.mohammed-km.in](https://memory.mohammed-km.in) | [memory-hub](https://github.com/mohd-km/memory-hub) |
| Inbound Email Agent | [email.mohammed-km.in](https://email.mohammed-km.in) | [inbound-email-agent](https://github.com/mohd-km/inbound-email-agent) |

## License

MIT. See [LICENSE](LICENSE).
