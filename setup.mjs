import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { fileURLToPath } from 'node:url';

const rootDir = path.dirname(fileURLToPath(import.meta.url));
const rl = readline.createInterface({ input, output });

try {
  console.log('\nPersonal Finance Tracker (v1) Setup\n');
  const currency = (await rl.question('Default currency code [USD]: ')).trim().toUpperCase() || 'USD';
  const timezone = (await rl.question('Timezone [UTC]: ')).trim() || 'UTC';
  const accountsRaw = (await rl.question('Accounts (comma-separated) [Checking *1042, Travel Card *8814, Cash]: ')).trim();
  const backend = (await rl.question('Input Engine backend (local / claude / codex / gemini / openai / ollama) [local]: ')).trim().toLowerCase() || 'local';

  const exampleCfg = JSON.parse(fs.readFileSync(path.join(rootDir, 'config', 'finance.example.json'), 'utf8'));
  exampleCfg.currency = currency;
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
    '',
  ].join('\n');
  fs.writeFileSync(envPath, envContent, 'utf8');

  console.log('\nSaved config/finance.json and .env.');
  console.log('Run `npm start` for your local ledger or `npm run demo` for sample mode.\n');
} finally {
  rl.close();
}
