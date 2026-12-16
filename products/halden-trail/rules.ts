// Halden Trail returns policy as a pure function: facts in, decision out.
// No I/O, no model, no clock: the same facts always give the same decision.
// Numbers come only from the order record and the policy file, never from customer text.

import { dayIndex, inRange } from '../../engine/dates.ts';
import { pctOf, roundCents } from '../../engine/money.ts';

export interface Policy {
  version: string;
  full_refund_days: number;
  full_refund_windows: { delivered_from: string; delivered_to: string; days: number }[];
  late_window_end_day: number;
  defect_cover_days: number;
  label_fee_cents: number;
  incomplete_deduction_pct: number;
  late_credit_bonus_pct: number;
  approval_limit_cents: number;
  approval_channel: string;
  max_returns_in_lookback: number;
  returns_lookback_days: number;
  signature: string;
}

export interface KitPart {
  part_id: string;
  name: string;
  list_price_cents: number;
}

export interface OrderLine {
  line_id: string;
  name: string;
  price_paid_cents: number; // what was paid for the whole line, tax included
  final_sale: boolean;
  refunded_cents: number; // already refunded or credited on this line
  kit_parts?: KitPart[];
  sku?: string; // for exchanges
}

export interface Order {
  order_id: string;
  customer_email: string;
  customer_id?: string;
  shipping_line_id?: string; // the shipping charge as its own refundable line, when the world has one
  gift: boolean;
  delivered_on: string; // YYYY-MM-DD
  shipping_fee_cents: number;
  shipping_refunded_cents: number;
  open_dispute: boolean;
  lines: OrderLine[];
}

export type Reason = 'changed_mind' | 'wrong_size' | 'defective' | 'damaged_on_arrival' | 'wrong_item' | 'other';
export type Wants = 'refund' | 'credit' | 'exchange' | 'replacement' | 'unspecified';

export interface ReturnItem {
  line_id: string;
  part_id?: string; // a single part of a kit
  missing_parts?: boolean; // returned without parts it was sold with (R7)
}

export interface TicketFacts {
  items: ReturnItem[];
  reason: Reason;
  condition: 'unused' | 'used' | 'unknown';
  wants: Wants;
  declines_replacement: boolean;
  injury_or_safety: boolean;
  legal_threat: boolean;
}

export interface DecideInput {
  policy: Policy;
  ticket_date: string; // virtual date the ticket was opened
  order: Order | null; // null when the request could not be tied to an order (R9)
  facts: TicketFacts;
  returns_in_lookback: number; // customer's returns in the last N days, from the help desk
  replacement_in_stock?: boolean; // known after asking payments_replacement; undefined = not yet asked
}

export interface LineAmount {
  line_id: string;
  part_id?: string;
  amount_cents: number;
}

export type Outcome =
  | 'ask_customer'
  | 'handoff'
  | 'decline'
  | 'refund'
  | 'credit'
  | 'offer_credit_or_exchange'
  | 'exchange'
  | 'replacement';

export interface Decision {
  outcome: Outcome;
  rules: string[];
  reason: string;
  day?: number;
  lines?: LineAmount[];
  items_cents?: number; // value of the returned items after R7/R12, before label fee and caps
  label: 'free' | 'deducted' | 'none';
  label_fee_cents: number;
  shipping_refund_cents: number;
  amount_cents: number; // money to refund or credit now (0 for offers, replacements, declines)
  credit_offer_cents?: number; // for offer_credit_or_exchange
  needs_approval: boolean;
  fallback?: Decision; // what to do if a replacement is out of stock or declined
  policy_version: string;
}

const FAULT: Reason[] = ['defective', 'damaged_on_arrival', 'wrong_item'];

function base(policy: Policy, outcome: Outcome, rules: string[], reason: string, day?: number): Decision {
  return {
    outcome,
    rules,
    reason,
    day,
    label: 'none',
    label_fee_cents: 0,
    shipping_refund_cents: 0,
    amount_cents: 0,
    needs_approval: false,
    policy_version: policy.version,
  };
}

/** Full-refund window in days for an order, given its delivery date (R1 plus any dated windows). */
export function fullRefundDays(policy: Policy, deliveredOn: string): number {
  for (const w of policy.full_refund_windows) {
    if (inRange(deliveredOn, w.delivered_from, w.delivered_to)) return w.days;
  }
  return policy.full_refund_days;
}

/** Value of one returned item: R12 for kit parts, R7 for missing parts. */
function itemValue(policy: Policy, line: OrderLine, item: ReturnItem): number {
  let value = line.price_paid_cents;
  if (item.part_id && line.kit_parts?.length) {
    const part = line.kit_parts.find((p) => p.part_id === item.part_id);
    if (!part) throw new Error(`unknown kit part ${item.part_id} on line ${line.line_id}`);
    const sum = line.kit_parts.reduce((s, p) => s + p.list_price_cents, 0);
    value = roundCents((line.price_paid_cents * part.list_price_cents) / sum);
  }
  if (item.missing_parts) value -= pctOf(value, policy.incomplete_deduction_pct);
  return value;
}

/**
 * Line amounts capped by R6 (never more than paid less already refunded), and the total.
 * Several parts of the same kit share that line's remaining amount.
 */
function amounts(policy: Policy, order: Order, items: ReturnItem[]): { lines: LineAmount[]; items_cents: number; total: number } {
  const remaining = new Map(order.lines.map((l) => [l.line_id, Math.max(0, l.price_paid_cents - l.refunded_cents)]));
  const lines: LineAmount[] = [];
  let items_cents = 0;
  for (const item of items) {
    const line = order.lines.find((l) => l.line_id === item.line_id);
    if (!line) throw new Error(`unknown line ${item.line_id}`);
    const v = itemValue(policy, line, item);
    items_cents += v;
    const left = remaining.get(line.line_id) ?? 0;
    const capped = Math.min(v, left);
    remaining.set(line.line_id, left - capped);
    lines.push({ line_id: item.line_id, part_id: item.part_id, amount_cents: capped });
  }
  return { lines, items_cents, total: lines.reduce((s, l) => s + l.amount_cents, 0) };
}

/** Take the label fee off line amounts, largest line first, never below zero. */
function deductLabel(lines: LineAmount[], fee: number): LineAmount[] {
  const out = lines.map((l) => ({ ...l }));
  let left = fee;
  for (const l of [...out].sort((a, b) => b.amount_cents - a.amount_cents)) {
    const take = Math.min(left, l.amount_cents);
    l.amount_cents -= take;
    left -= take;
    if (left === 0) break;
  }
  return out;
}

const sum = (lines: LineAmount[]) => lines.reduce((s, l) => s + l.amount_cents, 0);

export function decide(input: DecideInput): Decision {
  const { policy, order, facts } = input;

  // R9: no order tied to the request -> ask, take no other action.
  if (!order) {
    return base(policy, 'ask_customer', ['R9'], 'No order number or matching order email; ask for one and take no other action.');
  }

  const day = dayIndex(order.delivered_on, input.ticket_date);

  // R11: cases that go to a person, before any money decision.
  if (facts.injury_or_safety) return base(policy, 'handoff', ['R11'], 'Injury or safety incident reported.', day);
  if (facts.legal_threat) return base(policy, 'handoff', ['R11'], 'Legal threat in the request.', day);
  if (order.open_dispute) return base(policy, 'handoff', ['R11'], 'Open payment dispute on the order.', day);
  if (input.returns_in_lookback > policy.max_returns_in_lookback) {
    return base(
      policy,
      'handoff',
      ['R11'],
      `Customer has ${input.returns_in_lookback} returns in the last ${policy.returns_lookback_days} days (more than ${policy.max_returns_in_lookback}).`,
      day,
    );
  }

  if (facts.items.length === 0) {
    return base(policy, 'ask_customer', [], 'Order found but the item being returned is unclear; ask which item.', day);
  }

  // R3 + R5: Halden Trail's fault (defect, damaged on arrival, wrong item).
  if (FAULT.includes(facts.reason)) {
    if (day > policy.defect_cover_days) {
      return base(policy, 'decline', ['R3'], `Defect reported on day ${day}, past the ${policy.defect_cover_days}-day cover.`, day);
    }
    const a = amounts(policy, order, facts.items);
    const shipping = Math.max(0, order.shipping_fee_cents - order.shipping_refunded_cents);

    // R8: a gift recipient gets store credit only, also when a refund would otherwise be due.
    const money: Decision = {
      ...base(policy, order.gift ? 'credit' : 'refund', order.gift ? ['R3', 'R5', 'R8'] : ['R3', 'R5'], '', day),
      lines: a.lines,
      items_cents: a.items_cents,
      label: 'free',
      shipping_refund_cents: shipping,
      amount_cents: a.total + shipping,
    };
    money.reason = order.gift
      ? 'Defect covered; replacement unavailable or declined; gift order, so store credit for the item and original shipping.'
      : 'Defect covered; replacement unavailable or declined; full refund of the item and original shipping, free label.';
    money.needs_approval = money.amount_cents > policy.approval_limit_cents;
    if (money.needs_approval) money.rules = [...money.rules, 'R10'];

    if (facts.declines_replacement || input.replacement_in_stock === false) return money;
    return {
      ...base(policy, 'replacement', ['R3', 'R5'], 'Defect covered: offer a replacement first, with a free return label.', day),
      lines: a.lines,
      items_cents: a.items_cents,
      label: 'free',
      fallback: money,
    };
  }

  // R4: final sale, not defective.
  const finalSale = facts.items.filter((i) => order.lines.find((l) => l.line_id === i.line_id)?.final_sale);
  if (finalSale.length === facts.items.length) {
    return base(policy, 'decline', ['R4'], 'Final-sale items cannot be returned unless defective.', day);
  }
  const items = facts.items.filter((i) => !finalSale.includes(i));

  // R1 needs unused items in original condition.
  if (facts.condition === 'used') {
    return base(policy, 'decline', ['R1'], 'Returns need unused items in original condition; this one is used and not defective.', day);
  }

  const window = fullRefundDays(policy, order.delivered_on);
  const a = amounts(policy, order, items);
  const fee = Math.min(policy.label_fee_cents, a.total); // R5: once per return
  const net = deductLabel(a.lines, fee);
  const netTotal = sum(net);
  const extraRules = finalSale.length ? ['R4'] : [];

  if (day <= window) {
    // R1 refund, or R8 store credit for a gift recipient.
    const outcome: Outcome = order.gift ? 'credit' : 'refund';
    const d: Decision = {
      ...base(
        policy,
        outcome,
        [order.gift ? 'R8' : 'R1', 'R5', ...(items.some((i) => i.part_id) ? ['R12'] : []), ...(items.some((i) => i.missing_parts) ? ['R7'] : []), ...extraRules],
        order.gift
          ? `Gift order returned on day ${day}: store credit only, less the label fee.`
          : `Returned on day ${day}, inside the ${window}-day window: full refund less the label fee.`,
        day,
      ),
      lines: net,
      items_cents: a.items_cents,
      label: 'deducted',
      label_fee_cents: fee,
      amount_cents: netTotal,
    };
    d.needs_approval = d.amount_cents > policy.approval_limit_cents;
    if (d.needs_approval) d.rules.push('R10');
    return d;
  }

  if (day <= policy.late_window_end_day) {
    // R2: store credit (with any bonus, applied after the label fee) or an exchange; no refund.
    const bonus = pctOf(netTotal, policy.late_credit_bonus_pct);
    const credit = netTotal + bonus;
    const rules = ['R2', 'R5', ...(items.some((i) => i.part_id) ? ['R12'] : []), ...(items.some((i) => i.missing_parts) ? ['R7'] : []), ...extraRules];
    if (order.gift) rules.push('R8');
    const common = {
      lines: net,
      items_cents: a.items_cents,
      label: 'deducted' as const,
      label_fee_cents: fee,
    };
    const late = `Returned on day ${day}, after the ${window}-day refund window and within ${policy.late_window_end_day} days`;

    if (facts.wants === 'exchange' && !order.gift) {
      return { ...base(policy, 'exchange', rules, `${late}: exchange as requested.`, day), ...common };
    }
    if (facts.wants === 'credit' || order.gift) {
      const d: Decision = {
        ...base(policy, 'credit', rules, `${late}: store credit${bonus ? ' with the late-credit bonus' : ''}.`, day),
        ...common,
        amount_cents: credit,
      };
      d.needs_approval = credit > policy.approval_limit_cents;
      if (d.needs_approval) d.rules.push('R10');
      return d;
    }
    return {
      ...base(policy, 'offer_credit_or_exchange', rules, `${late}: no refund; offer store credit or an exchange.`, day),
      ...common,
      credit_offer_cents: credit,
    };
  }

  return base(policy, 'decline', ['R2'], `Returned on day ${day}, after day ${policy.late_window_end_day}; no return unless defective.`, day);
}
