# Personal Finance Tracker

A standalone, zero-dependency personal finance tracker I built for myself and open-sourced so anyone can run a calm local ledger on their own machine. It defaults to INR (₹) with a built-in UI currency selector (USD, EUR, GBP, SGD, AED, AUD, CAD, JPY), tracks recurring and non-recurring spend month by month, runs deterministic scripts first in the backend, and lets you connect an optional API key for light LLM classification and Q&A.

Live interactive demo: [finance.mohammed-km.in](https://finance.mohammed-km.in/)

![Personal Finance Tracker desktop screenshot](docs/screenshot-desktop.png)

## Why I built this

Most budgeting apps lock automatic transaction tracking behind a paid cloud subscription, ask for banking passwords, or burn API tokens calling an LLM on every single receipt. I wanted a calm personal finance tracker that handles everyday parsing and categorization with fast deterministic scripts first, normalizes quarterly and annual bills into a real monthly baseline, keeps the interface free of clutter (just a clean Refresh button, currency selector, stats, and composer), and optionally uses a light LLM via your own API key only when you want smarter classification on ambiguous merchants or interactive Q&A.

## What is included

- **Built-in UI currency selector (INR default):** Ships with `INR (₹)` and Indian number formatting (`en-IN`) by default, with a clean header dropdown (`INR`, `USD`, `EUR`, `GBP`, `SGD`, `AED`, `AUD`, `CAD`, `JPY`) persisted in browser storage and server settings so any user can track in their own currency without editing code.
- **Month-by-month recurring and non-recurring expenses:** Switch between months to inspect fixed bills with billing-cycle normalization (Monthly, Quarterly divided by 3, Yearly divided by 12), priority tiers (Essential, Temporary, Personal), and automatic debit matching alongside one-off non-recurring spending.
- **Canonical categories and subcategories:** Organize non-recurring spending into six clean categories (`Food`, `Shopping`, `Travel`, `Health`, `Entertainment`, `Miscellaneous`) with keyword subcategories including `Travel` (`Hotel`, `Flight`, `Train`, `Bus`, `Cab`), `Food` (`Online`, `Offline`), `Shopping` (`Online`, `Offline`), and `Health` (`Medical`, `Hygiene`).
- **Month-on-month trends & summary stats:** Open the Stats modal for recurring vs non-recurring share, daily average spend, peak spend day, top category, deterministic classification summary, category donut charts, a 6-month grouped bar chart (`monthly_history`, oldest to newest), and a daily non-recurring spend breakdown (`daily_non_recurring`, day 1..N).
- **Clean Refresh button:** A single circular Refresh button in the header triggers backend sync, deduplication, and classification without cluttering the interface with manual import dialogs.
- **Floating `+` button & pluggable Input Engine:** The floating `+` button above the docked composer opens a preset-dropdown modal to add or edit recurring and non-recurring expenses. The docked Input Engine answers spend and trend questions offline (and logs quick expenses) or plugs into your API key (OpenAI, Gemini), local Ollama, or installed coding CLI (`claude`, `codex`, `gemini`).

## Backend architecture: deterministic scripts first + optional light LLM

All transaction ingestion (bank alert emails and statement/CSV feeds) lives cleanly inside the backend (`src/classifier.mjs`, `src/store.mjs`, `src/ingest-cli.mjs`) and runs on schedule (`npm run ingest`) or when you click **Refresh**.

```mermaid
flowchart LR
  A[Backend Alert / Statement Feed] --> B[Ignore Filter: OTP / Declined / Promo]
  B --> C[Regex Extractor: Amount, Merchant, Account]
  C --> D{Message ID Seen?}
  D -- Yes --> E[Skip Duplicate]
  D -- No --> F{Matches Recurring Bill?}
  F -- Yes --> G[Mark Recurring Item Paid]
  F -- No --> H[Merchant Cache & Keyword Rules]
  H -- Matched --> J[Append to transactions.jsonl]
  H -- Ambiguous --> I[Optional Light LLM via API Key -> Cache Result]
  I --> J
```

1. **Deterministic scripts first (zero LLM calls for the vast majority of transactions):**
   - Regex rules filter out OTPs, promos, and declined alerts, then extract amount, merchant, and account last four digits in under a millisecond.
   - Message-ID deduplication writes to an append-only `transactions.jsonl` log so re-running Refresh or scheduled ingestion never double-counts a debit.
   - Expected recurring bills are matched and marked paid before one-off categorization runs.
   - A local merchant cache (`data/merchant-cache.json`) and canonical keyword/subcategory rules classify known merchants deterministically with zero token cost.
2. **Optional light LLM usage via API key (better classification + Q&A):**
   - Connect an API key (`OPENAI_API_KEY`, `GEMINI_API_KEY`, local `Ollama`, or a coding CLI) in `.env` when you want light LLM assistance on ambiguous merchants that miss keyword rules. Once classified, the merchant is saved to the local merchant cache so future transactions from the same merchant stay deterministic.
   - The same optional backend powers conversational Q&A in the docked Input Engine for deeper trend analysis and spend breakdowns.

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

Copy `config/finance.example.json` to `config/finance.json` (or run `npm run setup`) to customize:

- `currency`, `locale`, and `timezone` (defaults: `INR`, `en-IN`, `Asia/Kolkata`; also switchable live in the UI)
- `accounts` (bank accounts, credit cards, UPI / cash)
- `recurringCategories` and `priorities`
- `nonRecurringCategories` and keyword `subcategories`
- `emailParsers` (regex presets for amount, merchant, account last 4, debit keywords, and OTP/promo ignore keywords)

Set `FINANCE_AGENT_BACKEND` in `.env` to `local`, `openai`, `gemini`, `ollama`, `claude`, or `codex` (with the matching API key if using a hosted model) to enable optional light LLM usage.

## Connected ecosystem

This repository is 100% standalone and requires no other tools. It is part of a broader set of open-source personal tools I built and shared:

| Tool | Live Demo | Repository |
| --- | --- | --- |
| Digital Brain Architecture | [brain.mohammed-km.in](https://brain.mohammed-km.in) | Overview |
| Personal Finance Tracker | [finance.mohammed-km.in](https://finance.mohammed-km.in) | [finance-tracker](https://github.com/mohd-km/finance-tracker) |
| Discord Agent Desk | [discord.mohammed-km.in](https://discord.mohammed-km.in) | [discord-agent](https://github.com/mohd-km/discord-agent) |
| Telegram Agent Control Desk | [telegram.mohammed-km.in](https://telegram.mohammed-km.in) | [telegram-agent](https://github.com/mohd-km/telegram-agent) |
| Health Companion | [fitness.mohammed-km.in](https://fitness.mohammed-km.in) | [health-companion](https://github.com/mohd-km/health-companion) |
| Education Companion | [study.mohammed-km.in](https://study.mohammed-km.in) | [education-companion](https://github.com/mohd-km/education-companion) |

## License

MIT. See [LICENSE](LICENSE).
