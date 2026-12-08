# Personal Finance Tracker

A standalone, zero-dependency personal finance tracker I built for myself and open-sourced so anyone can run a calm local ledger on their own machine with configurable currency (INR by default, or USD, EUR, GBP), categories, and accounts.

Live interactive demo: [finance.mohammed-km.in](https://finance.mohammed-km.in/)

![Personal Finance Tracker desktop screenshot](docs/screenshot-desktop.png)

## Why I built this

Most budgeting apps lock bank alert parsing behind a paid cloud subscription or ask for banking passwords. I wanted a personal finance tracker that reads bank debit emails automatically, normalizes quarterly and annual bills into a real monthly baseline, classifies everyday spending without calling a language model on every email, and still lets me ask deeper questions about my numbers when I want to.

## What is included

- **Month-by-month recurring and non-recurring expenses:** Switch between months to inspect fixed bills with billing-cycle normalization (Monthly, Quarterly divided by 3, Yearly divided by 12), priority tiers (Essential, Temporary, Personal), and debit matching against incoming payment alerts alongside one-off non-recurring spending.
- **Canonical categories and subcategories:** Organize non-recurring spending into six clean categories (`Food`, `Shopping`, `Travel`, `Health`, `Entertainment`, `Miscellaneous`) with keyword subcategories including `Travel` (`Hotel`, `Flight`, `Train`, `Bus`, `Cab`), `Food` (`Online`, `Offline`), `Shopping` (`Online`, `Offline`), and `Health` (`Medical`, `Hygiene`).
- **Visual stats and 6-month trends:** Inspect category donut charts, a 6-month grouped bar chart (`monthly_history`, oldest to newest) comparing recurring and non-recurring spend, and a daily non-recurring spend breakdown (`daily_non_recurring`, day 1..N) for the selected month.
- **Automated email-to-ledger ingestion:** Deterministic regex-first parser reads bank debit and subscription alerts into an append-only `transactions.jsonl` store keyed by message ID so re-running sync never double-counts a transaction. Includes configurable bank/merchant parser presets and bulk CSV import.
- **Zero-LLM classification mechanism:** Every incoming alert runs through a fast three-stage pipeline: local merchant cache lookup, deterministic keyword rules with subcategory resolution, and recurring-bill debit matching. Unknown merchants fall back cleanly to `Miscellaneous` unless you enable an optional classifier hook.
- **On-demand Refresh button:** Trigger an immediate inbox sync and ledger reclassification straight from the header bar alongside scheduled ingestion (`npm run ingest`).
- **Floating `+` button & pluggable Input Engine:** Floating `+` button above the docked composer opens a preset-dropdown modal to add or edit recurring and non-recurring expenses. The docked Input Engine answers questions about spend, trends, or statement breakdowns (and logs quick expenses offline) or plugs into your installed coding CLI (`claude`, `codex`, `gemini`), OpenAI API, or local Ollama.
- **INR default, configurable anywhere:** Ships with `INR` (`₹`) and `en-IN` number formatting by default; switch currency (`INR`, `USD`, `EUR`, `GBP`), timezone, accounts, categories, and regex presets in `config/finance.json` without editing code.

## How the email and classification pipeline works

```mermaid
flowchart LR
  A[Bank Email Alert or CSV] --> B[Ignore Filter: OTP / Declined / Promo]
  B --> C[Regex Extractor: Amount, Merchant, Account]
  C --> D{Message ID Seen?}
  D -- Yes --> E[Skip Duplicate]
  D -- No --> F{Matches Recurring Bill?}
  F -- Yes --> G[Mark Recurring Item Paid]
  F -- No --> H[Merchant Cache -> Keyword Rules -> Subcategory]
  H --> I[Append to transactions.jsonl & Update Stats]
```

## Quick start

```bash
git clone https://github.com/mohd-km/finance-tracker.git
cd finance-tracker
npm run demo
```

Open `http://127.0.0.1:4310` to explore the app with 6 months of sample INR data.

To configure your own currency, timezone, accounts, and Input Engine backend:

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

- `currency`, `locale`, and `timezone` (defaults: `INR`, `en-IN`, `Asia/Kolkata`)
- `accounts` (bank accounts, credit cards, UPI / cash)
- `recurringCategories` and `priorities`
- `nonRecurringCategories` and keyword `subcategories`
- `emailParsers` (regex presets for amount, merchant, account last 4, debit keywords, and OTP/promo ignore keywords)

Set `FINANCE_AGENT_BACKEND` in `.env` to `local`, `claude`, `codex`, `gemini`, `openai`, or `ollama` to choose how the docked Input Engine answers questions.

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
