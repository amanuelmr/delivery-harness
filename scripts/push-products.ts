// Push every product repo in data/repos to the harness's GitHub App repository (or PRODUCT_GIT_REMOTE):
// one branch per product, a tag per release. Safe to run again. Usage: node --env-file-if-exists=.env scripts/push-products.ts [product_id ...]
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../src/config.ts';
import { initProductGit, pushProductHistory } from '../src/pipeline.ts';

await initProductGit();
const ids = process.argv.slice(2).length ? process.argv.slice(2) : readdirSync(join(config.dataDir, 'repos')).sort();
let failed = 0;
for (const id of ids) {
  const r = await pushProductHistory(id);
  if (!r.pushed) failed++;
  console.log(`${r.pushed ? 'pushed' : 'FAILED'}  ${id}  ${r.tags.join(' ')}  ${r.url ?? ''}${r.error ? `  ${r.error}` : ''}`);
}
process.exit(failed ? 1 : 0);
