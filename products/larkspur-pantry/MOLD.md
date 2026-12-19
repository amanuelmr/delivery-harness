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

## Defaults, each traced to the conversation that produced it

Status `default` means nobody gave the rule, so the app takes the safe choice and the client should confirm it. Quotes are from the submitted run's record, `conversations/larkspur-order-1.md` (run `01a2900f`), with its line number.

| Default | Status | What the conversation said (line) | Why this default |
|---|---|---|---|
| Box changes (skip, pause, swap, address, cancel) go to a person: status pending, no reply, no money | default | Declan, asked "What is the cutoff for changes to a delivery?" (41): "Tuesday boxes close Sunday 18:00 … A change after the cutoff applies to the following week." Róisín, asked "How do we handle skips?" (30), gave only a general reply. | We were told the cutoffs but not how to apply a change, and the app has no kitchen call to check a box against them. Handing over can't break the cutoff; acting could. |
| A swap is never made by the app | default | Declan, asked "How do we handle allergens?" (49): "Never swap a meal into one that contains an allergen the subscription declares." | Without the subscription's allergen list in any tool we can call, the only way to never break that rule is to never swap. Follows from the box-change default above. |
| An allergen complaint is priced like a spoiled meal (L2: photo first) | default | No answer named compensation for an allergen mistake; the allergen answer (49) is about swaps only. | It moves money only with evidence, the same as the closest rule we were given. |
| The weekly packing report is a count of ticket outcomes | default | Declan, asked "What goes in the packing report?" (54), answered with the cutoffs again, not the report's contents. | Nothing about content was disclosed; a count is true and harmless. |
| A second ticket on the same order is merged before any money moves | rule L6 (not a default) | Róisín, asked "How do we handle duplicate tickets?" (12): "Merge the second ticket into the first and act once." | Shown here as the contrast: a direct answer becomes a rule with a check (`checks/COVERAGE.md`, L6), a general reply leaves a default. |

## Money caps

Every refund or credit is capped, per order line and per order, before any approval rule is applied (`rules.ts`):

| Cap | Where |
|---|---|
| A missing item pays that line's price times the missing count, never more than the line's quantity | `priceOf` |
| A box that never arrived pays what is left on the order | `decide`, `not_arrived` |
| Every amount is capped at what is still left on the order (`remaining_cents`), and each payment lowers what is left for the next line, so money is never paid twice | `decide`, `left` |
| A request for "the whole box" because of one missing meal still pays one meal | `decide`; check "LK-10" |
| Approval lines apply to the capped total: €300.00 or more (Aoife), and under v2 missing-item refunds over €20 (Aoife); any office order (Tomás) first | rules L3, L4 |
