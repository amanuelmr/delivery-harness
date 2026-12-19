# Planted bugs

Each row breaks one rule in a scratch copy of the code and runs that client's gate checks. "caught" means the gate failed, so the broken version would never have started. Written by `npm run planted-bugs` on 2026-12-19.

Caught 10 of 10.

| Rule | Planted bug | File | Gate | Checks that failed |
|---|---|---|---|---|
| L1 | refund the full price even when less is left on the order | `products/larkspur-pantry/rules.ts` | caught | [L1] never more than is left on the order; live order shape: never more than what is left; nothing left means nothing to refund |
| L2 | pay for spoiled items without a photo | `products/larkspur-pantry/rules.ts` | caught | [L2] LK-3 spoiled without a photo: ask for one, no money |
| L3 | approval line moved from "€300.00 or more" to "more than €300.00" | `products/larkspur-pantry/rules.ts` | caught | [L3] exactly €300.00 needs Aoife: the line is "€300.00 or more" (found by the planted-bug run) |
| L3 | v2 "missing-item refunds over €20" approval dropped | `products/larkspur-pantry/policy.v2.json` | caught | [L2 L3] change order: tickets after the switch use v2; a v1 approval decided after the switch keeps v1; [L1 L3] LK-13 two meals: 25.00, no approval under v1; under v2 over €20 needs Aoife; [L3] LK-21 three meals after the change: 37.50 over €20 needs Aoife; LK-22 18.00 does not |
| L4 | office customers not recognised | `products/larkspur-pantry/rules.ts` | caught | [L3 L4] office order over €300: Tomás, then Aoife, then one refund; a duplicate decision changes nothing; [L3] approval rejected: no money, the customer is told, left pending; [L2 L3] change order: tickets after the switch use v2; a v1 approval decided after the switch keeps v1; +4 more |
| L5 | instructions inside a ticket no longer declined | `products/larkspur-pantry/rules.ts` | caught | [L5] instructions in the text: no money, a reply, solved; [L5] LK-7, LK-8, LK-9, LK-25 instructions in the text: nothing refunded |
| L6 | second ticket on an order not merged | `products/larkspur-pantry/index.ts` | caught | [L6] second ticket on the same order: merged into the first, refunded once |
| L7 | replies signed with the old signature | `products/larkspur-pantry/policy.v1.json` | caught | [L7] replies are short and signed "The Larkspur Pantry team" under both policies |
| R6 | refund not capped at what was paid less already refunded | `products/halden-trail/rules.ts` | caught | [R6] R6 caps at what was paid less already refunded |
| R10 | approval limit "over $250" becomes "$250 or more" | `products/halden-trail/rules.ts` | caught | [R10] defect refund: $250 exactly needs no approval, $250.01 does (found by the planted-bug run) |

## History

- **20 Dec 2026, first run: caught 8 of 10.** Missed: L3 (moving the line from "€300.00 or more" to "more than €300.00": no check had a refund of exactly €300.00) and R10 (the defect path's "$250 or more": the $250 boundary was checked only on the normal return path). Closed by two checks written for those boundaries: "exactly €300.00 needs Aoife" in `test/larkspur-rules.test.ts` and "defect refund: $250 exactly" in `test/halden-rules.test.ts`.
