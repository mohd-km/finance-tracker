import { readFileSync } from 'node:fs';
import { aggregateHoldings, concentrationAudit } from './portfolio-guard.mjs';

// Usage: npm run portfolio -- holdings.json [config/portfolio.json]
const [holdingsFile, configFile = 'config/portfolio.json'] = process.argv.slice(2);
if (!holdingsFile) {
  console.error('Usage: npm run portfolio -- holdings.json [config/portfolio.json]');
  process.exit(2);
}
let config;
try { config = JSON.parse(readFileSync(configFile, 'utf8')); }
catch { config = JSON.parse(readFileSync('config/portfolio.example.json', 'utf8')); }
const portfolio = aggregateHoldings(JSON.parse(readFileSync(holdingsFile, 'utf8')), config);
const audit = concentrationAudit(portfolio, config.limits);
console.log(JSON.stringify({ portfolio, audit }, null, 2));
process.exitCode = audit.ok && portfolio.problems.length === 0 ? 0 : 1;
