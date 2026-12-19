# Conversations

The questions the harness asked the client's people through `ask_person`, and their answers, one file per order. Exported by `node scripts/records.ts` from `data/orders/<order>/discovery.json`. Answers marked _general reply_ disclosed no rule.

Which answers became which rules, and which rules are defaults nobody stated, is in each product's mold:

- Halden Trail: `products/halden-trail/MOLD.md`. Conversations: `halden-order-1*.md` (runs `01a27d7c`, `01a27db9`, `01a27e07`; the first Halden run `01a27d58` asked no questions).
- Larkspur Pantry: `products/larkspur-pantry/MOLD.md`. Conversations: `larkspur-order-1*.md`, one per run.
- Factory contract check: `check-order-1*.md` (a test client with no rules).

Change orders ask no questions: their rules come from the change request and the next policy version.
