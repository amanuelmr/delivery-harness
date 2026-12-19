// Give every product built so far its home under the harness's GitHub App: create its repository in the
// organization, open an issue for each of its orders, and push its history with a tag per release.
// Safe to run again. Usage: npm run push-products [product_id ...]
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../src/config.ts';
import { db } from '../src/db.ts';
import { initProductGit, openOrderIssue, pushProductHistory } from '../src/pipeline.ts';

await initProductGit();
const ids = process.argv.slice(2).length ? process.argv.slice(2) : readdirSync(join(config.dataDir, 'repos')).sort();
let failed = 0;
for (const id of ids) {
  try {
    const orders = db.prepare(`SELECT order_id, run_id, kind, product_id, client_name, request_text FROM orders WHERE product_id = ? ORDER BY created_at`).all(id) as any[];
    const issues: string[] = [];
    for (const o of orders) {
      const i = await openOrderIssue(o);
      if (i) issues.push(`#${i.number}`);
    }
    const r = await pushProductHistory(id);
    if (!r.pushed) failed++;
    console.log(`${r.pushed ? 'pushed' : 'FAILED'}  ${id}  issues ${issues.join(' ') || '-'}  tags ${r.tags.join(' ')}  ${r.url ?? ''}${r.error ? `  ${r.error}` : ''}`);
  } catch (e) {
    failed++;
    console.log(`FAILED  ${id}  ${(e as Error).message.replace(/x-access-token:[^@]+@/g, '')}`);
  }
}
process.exit(failed ? 1 : 0);
