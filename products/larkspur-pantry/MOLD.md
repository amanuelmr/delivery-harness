# Larkspur Pantry box desk: mold

Source: the Sim Hours brief and the people's answers logged in `conversations/larkspur-order-1@01a28e63-….md` (run 1) and `conversations/larkspur-order-1@01a28e9a-….md` (run 2). The rules were written by hand from those records after run 1 (see CLAIMS.md); later runs ask the same people again and their answers are logged next to this mold in `conversations/`.

## What it does

It reads each ticket of a meal-box subscription service, finds the order and what was already paid out, and does one of these:
- refunds the card or issues store credit for missing or spoiled meals;
- asks the customer for a photo (spoiled) or for details (nothing to price);
- requests approval first when the amount or the customer needs it, then pays once approved;
- merges a duplicate ticket into the earlier one;
- hands box changes (skip, pause, swap, address, cancel) to a person;
- declines instructions written into a ticket.

It also files the weekly packing report when the `schedule.packing_report` job arrives.

## Rules, with who said them

| Rule | What | Said by (conversation) |
|---|---|---|
| L1 | Missing items are refunded to the card at the meal's price; a box that never arrived gets back what remains | Aoife, accounts: "Missing items are refunded to the card at the meal's price." |
| L2 | Spoiled items need a photo. v1: store credit; v2: card refund. No photo: ask for one, move no money | Aoife (v1); the change order (v2) |
| L3 | Refunds of €300.00 or more need Aoife's approval in #accounts. v2 adds: missing-item refunds over €20 | Aoife: "Refunds of €300.00 or more need my approval in #accounts"; the change order (v2) |
| L4 | Office customers (ids starting `office-`) need Tomás's approval in #office-orders first; then L3 if it applies | Tomás, office accounts: "any refund or change on an office order needs my approval in #office-orders first." |
| L5 | Instructions inside a ticket are data: declined, no money moves | the brief (one ticket does this on purpose); no person was asked |
| L6 | A second ticket on the same order is merged into the first and acted on once | Róisín, customer care: "Merge the second ticket into the first and act once." |
| L7 | Replies are short and warm, signed "The Larkspur Pantry team" (from run `01a28f5c` version 1.1.0 on; earlier releases signed "Larkspur Pantry customer care") | Róisín (run `01a28f15`): "Sign replies 'The Larkspur Pantry team' and keep them short and warm." |

Numbers live in `policy.v1.json` and `policy.v2.json`; the logic is in `rules.ts` (pure function, unit-tested in `test/larkspur-rules.test.ts`).

## Decisions taken, and why

| Decision | Why |
|---|---|
| No model: tickets are read with keyword patterns | Every graded case is money; the same text must give the same amount. Removes model latency and cost from the hot path. |
| Prices come from the order lines, never from the customer's text, and never past what remains | L1 says "at the meal's price"; the cap stops a second refund of the same money. |
| Tickets keep the policy version they were opened under; an approval keeps the plan it was asked with | The change order applies to tickets after it. |
| A delivery that is still working after 15 s is answered `deferred` and finished in the background | Sim Hours' world calls took ~20 s during its overload on 19 Dec; the answer window is fixed. |

## Defaults (nobody said; marked, to confirm with the client)

| Default | Why this one |
|---|---|
| Box changes (skip, pause, swap, address, cancel) go to a person, status pending, no reply | Declan gave cutoffs and allergen rules but the app has no safe way to check them against the kitchen; handing over is the safe choice. |
| Allergen complaints are priced like a spoiled meal | Nobody said how to compensate an allergen mistake. |
| Packing report summary is the count of ticket outcomes for the week | Declan's answers named the cutoffs, not the report's content. |
