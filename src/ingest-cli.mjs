import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FinanceStore } from './store.mjs';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const store = new FinanceStore(rootDir);
const res = store.refreshFromInbox();
console.log(JSON.stringify({
  added: res.added.length,
  matchedRecurring: res.matchedRecurring.length,
  skipped: res.skipped.length,
  details: res,
}, null, 2));
