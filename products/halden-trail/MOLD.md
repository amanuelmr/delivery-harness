# Halden Trail refund desk: mold (draft)

Source: the Week 2 brief's worked example. The people's answers there are the ones Sim Hours' personas are expected to give. This draft gets replaced by a mold built from the logged `ask_person` conversation when the run starts.

## What it does

It reads each return or refund ticket, checks the order, applies the returns policy, and then does one of these:
- refunds, credits, exchanges or sends a replacement;
- asks the customer for missing information;
- hands the ticket to a person.

Money above the approval limit waits for approval in #refund-approvals. Every reply names the clause it rests on.

**Success (Rosa):** at least 70% of routine tickets closed without a person, and zero policy breaches.

## Rules

`policy.v1.json` (R1–R12), and `policy.v2.json` for the holiday change order. The logic is in `rules.ts`. Numbers are data in the policy files, and the code reads them from there.

## Services

- **Help desk:** get_ticket, reply, note, set_status, customer_returns.
- **Payments:** get_order, find_orders, refund, credit, exchange, replacement, label.
- **Team chat:** request_approval, post.

Every changing call carries an idempotency key derived from ticket, action and line.

## Decisions taken, and why

| Decision | Why |
|---|---|
| Rules are a pure function; a model only reads the message | Same facts give the same decision. Amounts never come from customer text (prompt-injection safe). |
| Keyword safety net for injury and legal threats, OR'd with the model | A missed R11 case is worse than an extra handoff. |
| Tickets keep the policy version they were opened under | The brief: "Tickets opened after the change follow it." |
| An approval stores the full money plan | The approved amount is what was asked, even if the decision lands on a newer version. |
| State is shared across versions (one SQLite file) | An approval asked by v1 can be decided after the switch to v2. |

## Defaults (nobody said; confirm with the client)

| Default | Ask |
|---|---|
| Day count uses the UTC date of the ticket's `created_at`, or `virtual_now` if it has none | Ivy or Sam: which time zone counts for "day of delivery"? |
| Condition not stated means unused (E7 implies this) | Ivy |
| Damaged on arrival and wrong item take the defect path: replacement first, then a full refund plus shipping | Ivy |
| A defective gift gets a replacement first, then store credit instead of a refund (R8 plus R3) | Tomás |
| A return label is created for every return of goods: free when it's our error, otherwise the $8 fee is deducted | Ivy or Sam |
| Handoffs also send the customer a short acknowledgement | Rosa |
| A rejected approval goes to a person, with no money moved | Tomás |
| The R10 limit applies to the total of one ticket's refund or credit | Tomás |
| The holiday window uses delivery dates Nov 15 – Dec 31 of the scenario year (2026) | Rosa |
| World field names in `adapter.ts` are guesses from the brief | Check against the world's `view` output |
