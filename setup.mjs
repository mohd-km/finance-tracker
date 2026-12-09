import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { fileURLToPath } from 'node:url';

const rootDir = path.dirname(fileURLToPath(import.meta.url));
const rl = readline.createInterface({ input, output });

try {
  console.log('\nPersonal Finance Tracker Setup\n');
  const currency = (await rl.question('Default currency code [INR]: ')).trim().toUpperCase() || 'INR';
  const timezone = (await rl.question('Timezone [Asia/Kolkata]: ')).trim() || 'Asia/Kolkata';
  const accountsRaw = (await rl.question('Accounts (comma-separated) [Savings Bank *4012, Credit Card *7821, UPI / Cash]: ')).trim();
  console.log('\nInput Engine: auto picks an API key if you add one, then an installed CLI (claude, codex, gemini, agy), then the local engine.');
  const backend = (await rl.question('Input Engine backend (auto / local / claude / codex / gemini / agy / openai / anthropic / gemini-api / ollama) [auto]: ')).trim().toLowerCase() || 'auto';
  const keyName = { openai: 'OPENAI_API_KEY', anthropic: 'ANTHROPIC_API_KEY', 'gemini-api': 'GEMINI_API_KEY' }[backend];
  const apiKey = keyName ? (await rl.question(`${keyName} (stored only in .env): `)).trim() : '';

  const exampleCfg = JSON.parse(fs.readFileSync(path.join(rootDir, 'config', 'finance.example.json'), 'utf8'));
  exampleCfg.currency = currency;
  exampleCfg.locale = currency === 'INR' ? 'en-IN' : 'en-US';
  exampleCfg.timezone = timezone;
  if (accountsRaw) {
    exampleCfg.accounts = accountsRaw.split(',').map((s) => s.trim()).filter(Boolean);
  }

  fs.writeFileSync(path.join(rootDir, 'config', 'finance.json'), JSON.stringify(exampleCfg, null, 2), 'utf8');

  const envPath = path.join(rootDir, '.env');
  const envContent = [
    'PORT=4310',
    'HOST=127.0.0.1',
    `FINANCE_CURRENCY=${currency}`,
    `FINANCE_TIMEZONE=${timezone}`,
    `FINANCE_AGENT_BACKEND=${backend}`,
    ...(keyName && apiKey ? [`${keyName}=${apiKey}`] : []),
    '',
  ].join('\n');
  fs.writeFileSync(envPath, envContent, 'utf8');

  console.log('\nSaved config/finance.json and .env.');
  console.log('Run `npm start` for your local ledger or `npm run demo` for sample mode.\n');
} finally {
  rl.close();
}
