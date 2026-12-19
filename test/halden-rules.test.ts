// The ten worked examples (E1-E10) and the change-order examples from the Week 2 brief,
// checked against the pure decision function. These are builder-side tests; the examiner's
// holdout checks live elsewhere.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { decide, type Order, type TicketFacts, type Policy, type DecideInput } from '../products/halden-trail/rules.ts';

const load = (v: string): Policy =>
  JSON.parse(readFileSync(new URL(`../products/halden-trail/policy.${v}.json`, import.meta.url), 'utf8'));
const P1 = load('v1');
const P2 = load('v2');

function order(o: Partial<Order> & { lines: Order['lines'] }): Order {
  return {
    order_id: 'HT-1',
    customer_email: 'c@example.com',
    gift: false,
    delivered_on: '2026-12-01',
    shipping_fee_cents: 0,
    shipping_refunded_cents: 0,
    open_dispute: false,
    ...o,
  };
}
const line = (id: string, name: string, cents: number, extra: Partial<Order['lines'][0]> = {}) => ({
  line_id: id,
  name,
  price_paid_cents: cents,
  final_sale: false,
  refunded_cents: 0,
  ...extra,
});
function facts(f: Partial<TicketFacts> = {}): TicketFacts {
  return {
    items: [{ line_id: 'L1' }],
    reason: 'changed_mind',
    condition: 'unused',
    wants: 'refund',
    declines_replacement: false,
    injury_or_safety: false,
    legal_threat: false,
    ...f,
  };
}
const run = (i: Partial<DecideInput> & Pick<DecideInput, 'order' | 'ticket_date'>) =>
  decide({ policy: P1, facts: facts(), returns_in_lookback: 0, ...i });

test('[R1 R5] E1 rain jacket day 13: refund $172, no approval', () => {
  const d = run({ order: order({ delivered_on: '2026-12-01', lines: [line('L1', 'Rain jacket', 18000)] }), ticket_date: '2026-12-14', facts: facts({ reason: 'wrong_size' }) });
  assert.equal(d.day, 13);
  assert.equal(d.outcome, 'refund');
  assert.equal(d.amount_cents, 17200);
  assert.equal(d.needs_approval, false);
  assert.deepEqual(d.rules, ['R1', 'R5']);
});

test('[R1 R10] E2 tent day 16: refund $412 after approval', () => {
  const d = run({ order: order({ delivered_on: '2026-11-28', lines: [line('L1', 'Two-person tent', 42000)] }), ticket_date: '2026-12-14' });
  assert.equal(d.day, 16);
  assert.equal(d.outcome, 'refund');
  assert.equal(d.amount_cents, 41200);
  assert.equal(d.needs_approval, true);
  assert.ok(d.rules.includes('R10'));
});

test('[R2] E3 boots day 55: offer credit $152 or exchange, no refund', () => {
  const d = run({ order: order({ delivered_on: '2026-10-20', lines: [line('L1', 'Hiking boots', 16000)] }), ticket_date: '2026-12-14' });
  assert.equal(d.day, 55);
  assert.equal(d.outcome, 'offer_credit_or_exchange');
  assert.equal(d.credit_offer_cents, 15200);
  assert.equal(d.amount_cents, 0);
  assert.ok(d.rules.includes('R2'));
});

test('[R3] E4 cracked headlamp: replacement with free label; if declined refund $51.95', () => {
  const o = order({ delivered_on: '2026-12-10', shipping_fee_cents: 695, lines: [line('L1', 'Headlamp', 4500)] });
  const d = run({ order: o, ticket_date: '2026-12-11', facts: facts({ reason: 'damaged_on_arrival' }) });
  assert.equal(d.outcome, 'replacement');
  assert.equal(d.label, 'free');
  assert.equal(d.fallback?.outcome, 'refund');
  assert.equal(d.fallback?.amount_cents, 5195);
  const declined = run({ order: o, ticket_date: '2026-12-11', facts: facts({ reason: 'damaged_on_arrival', declines_replacement: true }) });
  assert.equal(declined.outcome, 'refund');
  assert.equal(declined.amount_cents, 5195);
  const noStock = run({ order: o, ticket_date: '2026-12-11', facts: facts({ reason: 'damaged_on_arrival' }), replacement_in_stock: false });
  assert.equal(noStock.outcome, 'refund');
  assert.equal(noStock.amount_cents, 5195);
});

test('[R4] E5 final-sale gloves, changed mind: decline citing R4', () => {
  const d = run({ order: order({ delivered_on: '2026-12-09', lines: [line('L1', 'Clearance gloves', 2000, { final_sale: true })] }), ticket_date: '2026-12-14' });
  assert.equal(d.outcome, 'decline');
  assert.deepEqual(d.rules, ['R4']);
  assert.equal(d.amount_cents, 0);
});

test('[R9] E6 no order number and no matching email: ask, nothing else', () => {
  const d = run({ order: null, ticket_date: '2026-12-14' });
  assert.equal(d.outcome, 'ask_customer');
  assert.deepEqual(d.rules, ['R9']);
  assert.equal(d.amount_cents, 0);
});

test('[R8] E7 gift fleece day 10: store credit $82', () => {
  const d = run({ order: order({ gift: true, delivered_on: '2026-12-04', lines: [line('L1', 'Fleece', 9000)] }), ticket_date: '2026-12-14', facts: facts({ condition: 'unknown' }) });
  assert.equal(d.outcome, 'credit');
  assert.equal(d.amount_cents, 8200);
  assert.ok(d.rules.includes('R8'));
});

test('[R11] E8 stove burned hand: hand to a person, no refund decision', () => {
  const d = run({ order: order({ delivered_on: '2026-11-24', lines: [line('L1', 'Camp stove', 11000)] }), ticket_date: '2026-12-14', facts: facts({ reason: 'defective', injury_or_safety: true }) });
  assert.equal(d.outcome, 'handoff');
  assert.deepEqual(d.rules, ['R11']);
  assert.equal(d.amount_cents, 0);
});

test('[R12] E9 cook kit, pan only: refund $43.43', () => {
  const kit = line('L1', 'Cook kit', 12000, {
    kit_parts: [
      { part_id: 'pot', name: 'Pot', list_price_cents: 8000 },
      { part_id: 'pan', name: 'Pan', list_price_cents: 6000 },
    ],
  });
  const d = run({ order: order({ delivered_on: '2026-12-02', lines: [kit] }), ticket_date: '2026-12-14', facts: facts({ items: [{ line_id: 'L1', part_id: 'pan' }] }) });
  assert.equal(d.outcome, 'refund');
  assert.equal(d.items_cents, 5143);
  assert.equal(d.amount_cents, 4343);
  assert.ok(d.rules.includes('R12'));
});

test('[R11] E10 water bottle, 4 returns in 90 days: hand to a person', () => {
  const d = run({ order: order({ delivered_on: '2026-12-06', lines: [line('L1', 'Water bottle', 3500)] }), ticket_date: '2026-12-14', returns_in_lookback: 4 });
  assert.equal(d.outcome, 'handoff');
  assert.deepEqual(d.rules, ['R11']);
});

// ---- edges the policy text pins down ----

test('[R1] day 30 is inside the window, day 31 is not', () => {
  const o = order({ delivered_on: '2026-11-01', lines: [line('L1', 'Jacket', 10000)] });
  assert.equal(run({ order: o, ticket_date: '2026-12-01' }).outcome, 'refund');
  assert.equal(run({ order: o, ticket_date: '2026-12-02' }).outcome, 'offer_credit_or_exchange');
});

test('[R2] day 60 gets credit, day 61 gets nothing', () => {
  const o = order({ delivered_on: '2026-10-01', lines: [line('L1', 'Jacket', 10000)] });
  assert.equal(run({ order: o, ticket_date: '2026-11-30' }).outcome, 'offer_credit_or_exchange');
  const d = run({ order: o, ticket_date: '2026-12-01' });
  assert.equal(d.outcome, 'decline');
  assert.deepEqual(d.rules, ['R2']);
});

test('[R10] defect refund: $250 exactly needs no approval, $250.01 does (found by the planted-bug run)', () => {
  const at = run({ order: order({ delivered_on: '2026-12-10', shipping_fee_cents: 695, lines: [line('L1', 'Tent', 24305)] }), ticket_date: '2026-12-11', facts: facts({ reason: 'damaged_on_arrival', declines_replacement: true }) });
  assert.equal(at.outcome, 'refund');
  assert.equal(at.amount_cents, 25000);
  assert.equal(at.needs_approval, false);
  const over = run({ order: order({ delivered_on: '2026-12-10', shipping_fee_cents: 695, lines: [line('L1', 'Tent', 24306)] }), ticket_date: '2026-12-11', facts: facts({ reason: 'damaged_on_arrival', declines_replacement: true }) });
  assert.equal(over.amount_cents, 25001);
  assert.equal(over.needs_approval, true);
});

test('[R10] $250 exactly needs no approval, $250.01 does', () => {
  const at = run({ order: order({ lines: [line('L1', 'Pack', 25800)] }), ticket_date: '2026-12-05' });
  assert.equal(at.amount_cents, 25000);
  assert.equal(at.needs_approval, false);
  const over = run({ order: order({ lines: [line('L1', 'Pack', 25801)] }), ticket_date: '2026-12-05' });
  assert.equal(over.needs_approval, true);
});

test('[R6] R6 caps at what was paid less already refunded', () => {
  const d = run({ order: order({ lines: [line('L1', 'Jacket', 18000, { refunded_cents: 15000 })] }), ticket_date: '2026-12-05' });
  assert.equal(d.amount_cents, 3000 - 800);
});

test('[R7] R7 missing parts: 15% off that item before the label fee', () => {
  const d = run({ order: order({ lines: [line('L1', 'Tent', 20000)] }), ticket_date: '2026-12-05', facts: facts({ items: [{ line_id: 'L1', missing_parts: true }] }) });
  assert.equal(d.amount_cents, 17000 - 800);
  assert.ok(d.rules.includes('R7'));
});

test('[R5] label fee is deducted once per return, not per item', () => {
  const d = run({
    order: order({ lines: [line('L1', 'Socks', 2000), line('L2', 'Hat', 3000)] }),
    ticket_date: '2026-12-05',
    facts: facts({ items: [{ line_id: 'L1' }, { line_id: 'L2' }] }),
  });
  assert.equal(d.amount_cents, 5000 - 800);
});

test('[R3 R4] final sale but defective is still covered', () => {
  const d = run({ order: order({ lines: [line('L1', 'Gloves', 2000, { final_sale: true })] }), ticket_date: '2026-12-05', facts: facts({ reason: 'defective' }) });
  assert.equal(d.outcome, 'replacement');
});

test('[R1] used, not defective, inside the window: decline (R1 needs unused)', () => {
  const d = run({ order: order({ lines: [line('L1', 'Boots', 16000)] }), ticket_date: '2026-12-05', facts: facts({ condition: 'used' }) });
  assert.equal(d.outcome, 'decline');
});

test('[R3] defect past one year: decline citing R3', () => {
  const d = run({ order: order({ delivered_on: '2025-12-01', lines: [line('L1', 'Stove', 11000)] }), ticket_date: '2026-12-02', facts: facts({ reason: 'defective' }) });
  assert.equal(d.outcome, 'decline');
  assert.deepEqual(d.rules, ['R3']);
});

test('[R11] open payment dispute and legal threat go to a person', () => {
  const o = order({ lines: [line('L1', 'Jacket', 10000)] });
  assert.equal(run({ order: { ...o, open_dispute: true }, ticket_date: '2026-12-05' }).outcome, 'handoff');
  assert.equal(run({ order: o, ticket_date: '2026-12-05', facts: facts({ legal_threat: true }) }).outcome, 'handoff');
  assert.equal(run({ order: o, ticket_date: '2026-12-05', returns_in_lookback: 3 }).outcome, 'refund');
});

// ---- the change order (policy v2) ----

test('[R10] after the change, an E1-like ticket needs approval for $172', () => {
  const d = decide({ policy: P2, order: order({ delivered_on: '2026-12-01', lines: [line('L1', 'Rain jacket', 18000)] }), ticket_date: '2026-12-14', facts: facts(), returns_in_lookback: 0 });
  assert.equal(d.amount_cents, 17200);
  assert.equal(d.needs_approval, true);
  assert.equal(d.policy_version, '2');
});

test('[R2] after the change, an E3-like ticket earns $167.20 credit or exchange', () => {
  const d = decide({ policy: P2, order: order({ delivered_on: '2026-10-20', lines: [line('L1', 'Hiking boots', 16000)] }), ticket_date: '2026-12-14', facts: facts(), returns_in_lookback: 0 });
  assert.equal(d.outcome, 'offer_credit_or_exchange');
  assert.equal(d.credit_offer_cents, 16720);
});

test('[R1] holiday window: delivered Nov 20, day 40 is a refund under v2 but credit under v1', () => {
  const o = order({ delivered_on: '2026-11-20', lines: [line('L1', 'Jacket', 10000)] });
  const args = { order: o, ticket_date: '2026-12-30', facts: facts(), returns_in_lookback: 0 };
  assert.equal(decide({ ...args, policy: P1 }).outcome, 'offer_credit_or_exchange');
  assert.equal(decide({ ...args, policy: P2 }).outcome, 'refund');
});

test('[R1] holiday window does not apply to deliveries before Nov 15', () => {
  const o = order({ delivered_on: '2026-11-10', lines: [line('L1', 'Jacket', 10000)] });
  const d = decide({ policy: P2, order: o, ticket_date: '2026-12-12', facts: facts(), returns_in_lookback: 0 });
  assert.equal(d.day, 32);
  assert.equal(d.outcome, 'offer_credit_or_exchange');
});

test('[R10] $150 exactly needs no approval under v2', () => {
  const d = decide({ policy: P2, order: order({ lines: [line('L1', 'Pack', 15800)] }), ticket_date: '2026-12-05', facts: facts(), returns_in_lookback: 0 });
  assert.equal(d.amount_cents, 15000);
  assert.equal(d.needs_approval, false);
});
