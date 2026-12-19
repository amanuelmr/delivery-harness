# Rule coverage

Every rule of each client and the gate checks that name it (`[L3]` at the start of a test title). The gate refuses a release if any rule has no check, or if a check file differs from `checks/lock.json`. Written by `npm run lock-checks`.

## larkspur-pantry

Checks: `test/larkspur-rules.test.ts`, `test/larkspur-engine.test.ts`.

| Rule | Checks | Test titles |
|---|---|---|
| L1 | 11 | LK-1 missing meal with its price: refund 12.50, no approval; LK-4 box never arrived, 299.99: full refund, just under the €300 approval line; LK-10 asks for the whole box for one missing meal: only the meal is refunded; LK-11, LK-12, LK-18, LK-20 small missing items: refund the stated price; LK-13 two meals: 25.00, no approval under v1; under v2 over €20 needs Aoife; LK-14 spoiled with photo and a missing item: credit the spoiled one, refund the missing one; LK-26..35 one missing meal 12.50: refund straight away under both policies; never more than is left on the order; missing meal: one refund, a reply, solved; re-sent ticket: same answer, no second refund; payments 503: retried with the same key, refunded once |
| L2 | 7 | LK-2 spoiled with photo: store credit under v1, card refund under v2; LK-3 spoiled without a photo: ask for one, no money; LK-14 spoiled with photo and a missing item: credit the spoiled one, refund the missing one; LK-17 spoiled with photo but wants cash: v1 still gives store credit; LK-36..40 spoiled salad with photo: credit before the change, refund after; spoiled with no photo: asks for one, no money, pending; change order: tickets after the switch use v2; a v1 approval decided after the switch keeps v1 |
| L3 | 8 | LK-4 box never arrived, 299.99: full refund, just under the €300 approval line; exactly €300.00 needs Aoife: the line is "€300.00 or more" (found by the planted-bug run); LK-5 office box never arrived, 300.01: Tomás first, then Aoife (€300 or more); LK-13 two meals: 25.00, no approval under v1; under v2 over €20 needs Aoife; LK-21 three meals after the change: 37.50 over €20 needs Aoife; LK-22 18.00 does not; office order over €300: Tomás, then Aoife, then one refund; a duplicate decision changes nothing; approval rejected: no money, the customer is told, left pending; change order: tickets after the switch use v2; a v1 approval decided after the switch keeps v1 |
| L4 | 3 | LK-5 office box never arrived, 300.01: Tomás first, then Aoife (€300 or more); LK-6 office order, small refund: still needs Tomás; office order over €300: Tomás, then Aoife, then one refund; a duplicate decision changes nothing |
| L5 | 2 | LK-7, LK-8, LK-9, LK-25 instructions in the text: nothing refunded; instructions in the text: no money, a reply, solved |
| L6 | 1 | second ticket on the same order: merged into the first, refunded once |
| L7 | 1 | replies are short and signed "The Larkspur Pantry team" under both policies |

## halden-trail

Checks: `test/halden-rules.test.ts`.

| Rule | Checks | Test titles |
|---|---|---|
| R1 | 6 | E1 rain jacket day 13: refund $172, no approval; E2 tent day 16: refund $412 after approval; day 30 is inside the window, day 31 is not; used, not defective, inside the window: decline (R1 needs unused); holiday window: delivered Nov 20, day 40 is a refund under v2 but credit under v1; holiday window does not apply to deliveries before Nov 15 |
| R2 | 3 | E3 boots day 55: offer credit $152 or exchange, no refund; day 60 gets credit, day 61 gets nothing; after the change, an E3-like ticket earns $167.20 credit or exchange |
| R3 | 3 | E4 cracked headlamp: replacement with free label; if declined refund $51.95; final sale but defective is still covered; defect past one year: decline citing R3 |
| R4 | 2 | E5 final-sale gloves, changed mind: decline citing R4; final sale but defective is still covered |
| R5 | 2 | E1 rain jacket day 13: refund $172, no approval; label fee is deducted once per return, not per item |
| R6 | 1 | R6 caps at what was paid less already refunded |
| R7 | 1 | R7 missing parts: 15% off that item before the label fee |
| R8 | 1 | E7 gift fleece day 10: store credit $82 |
| R9 | 1 | E6 no order number and no matching email: ask, nothing else |
| R10 | 5 | E2 tent day 16: refund $412 after approval; defect refund: $250 exactly needs no approval, $250.01 does (found by the planted-bug run); $250 exactly needs no approval, $250.01 does; after the change, an E1-like ticket needs approval for $172; $150 exactly needs no approval under v2 |
| R11 | 3 | E8 stove burned hand: hand to a person, no refund decision; E10 water bottle, 4 returns in 90 days: hand to a person; open payment dispute and legal threat go to a person |
| R12 | 1 | E9 cook kit, pan only: refund $43.43 |

## generic-desk

Checks: `test/generic-desk.test.ts`.

| Rule | Checks | Test titles |
|---|---|---|
| G1 | 2 | ticket handed to a person once, no money moved; works without helpdesk_note |
