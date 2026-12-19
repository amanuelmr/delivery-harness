# Ledger

Every stage run for every product, one JSON line per stage, one file per product. Exported by `node scripts/records.ts` from `data/harness.sqlite` and `data/harness.log`.

Fields: `product_id`, `order_id`, `run_id`, `kind`, `stage` (discover, build, gate, deploy, report), `harness`, `model`, `tokens`, `cost_usd`, `started_at`, `ended_at`, `duration_ms`, `outcome`, `commit`, and the source of the times. No stage calls a model, so `model` is `none` and `tokens` and `cost_usd` are 0 (see CLAIMS.md, gap 2). The discover stage runs beside build, gate and deploy; it ends at the log's `order.discovered` event, when the last question is answered. The build line also names the commit's author (`commit_author`: the App's bot for live runs, `trp2-harness` for earlier ones), its issue and the product repository. Where the harness log for a run was not kept, per-stage times are null and the deploy stage uses the version's created and live times from the database (CLAIMS.md, gap 7).

Each release commit in RELEASES.md appears here on its order's build, gate and deploy lines.
