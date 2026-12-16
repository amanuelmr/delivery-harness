// Customer replies: plain, short, name the clause, sign "Halden Trail Support" (Ivy's style rules).
// Built from the decision only. Nothing from the customer's message is echoed back.

import { fmt } from '../../engine/money.ts';
import type { Decision, Policy } from './rules.ts';

const CLAUSE: Record<string, (p: Policy) => string> = {
  R1: (p) => `R1, our ${p.full_refund_windows.length ? 'return window' : `${p.full_refund_days}-day return window`}`,
  R2: (p) => `R2, late returns (day ${p.full_refund_days + 1} to day ${p.late_window_end_day})`,
  R3: () => 'R3, defects',
  R4: () => 'R4, final sale',
  R5: () => 'R5, return shipping',
  R6: () => 'R6, refund cap',
  R7: (p) => `R7, incomplete returns (${p.incomplete_deduction_pct}% deduction)`,
  R8: () => 'R8, gifts',
  R9: () => 'R9, identification',
  R10: () => 'R10, approval',
  R11: () => 'R11',
  R12: () => 'R12, kit parts',
};

const cite = (d: Decision, p: Policy) => d.rules.map((r) => CLAUSE[r]?.(p) ?? r).join('; ');

/** A refund our team did not approve: no money moved, a person takes over. */
export function replyForRejected(p: Policy): string {
  return `Hello, thank you for your patience. A member of our team will look at this personally and get back to you. (Policy R10, approval.)\n\n${p.signature}`;
}

export function replyFor(d: Decision, p: Policy, opts: { approved?: boolean } = {}): string {
  const sign = `\n\n${p.signature}`;
  const label = d.label === 'free' ? ' Your return label is free.' : d.label_fee_cents ? ` A ${fmt(d.label_fee_cents)} return label fee is deducted.` : '';
  switch (d.outcome) {
    case 'ask_customer':
      return d.rules.includes('R9')
        ? `Hello, we could not find your order. Please reply with your order number or the email address used on the order, and we will take it from there. (Policy ${cite(d, p)}.)${sign}`
        : `Hello, we found your order but need to know which item you want to return. Please reply with the item name.${sign}`;
    case 'handoff':
      return `Hello, thank you for letting us know. A member of our team will look at this personally and get back to you. (Policy R11.)${sign}`;
    case 'decline':
      return `Hello, we are sorry, but we cannot accept this return. ${d.reason} (Policy ${cite(d, p)}.)${sign}`;
    case 'refund': {
      const ship = d.shipping_refund_cents ? `, including ${fmt(d.shipping_refund_cents)} original shipping` : '';
      return `Hello, we have refunded ${fmt(d.amount_cents)}${ship} to your original payment method.${label}${opts.approved ? ' The refund was approved by our team.' : ''} (Policy ${cite(d, p)}.)${sign}`;
    }
    case 'credit':
      return `Hello, we have added ${fmt(d.amount_cents)} in store credit to your account.${label} (Policy ${cite(d, p)}.)${sign}`;
    case 'offer_credit_or_exchange':
      return `Hello, this return is past the refund window, so we cannot refund it, but we can offer ${fmt(d.credit_offer_cents ?? 0)} in store credit or an exchange.${label} Please reply with which you prefer. (Policy ${cite(d, p)}.)${sign}`;
    case 'exchange':
      return `Hello, we have set up your exchange.${label} (Policy ${cite(d, p)}.)${sign}`;
    case 'replacement':
      return `Hello, we are sorry the item was faulty. We are sending a replacement, and your return label is free. If you would rather have a refund instead, just reply and tell us. (Policy ${cite(d, p)}.)${sign}`;
  }
}

export function approvalSummary(ticketId: string, d: Decision, orderId: string): string {
  return `Ticket ${ticketId}, order ${orderId}: ${d.outcome} of ${fmt(d.amount_cents)} (over the ${'approval limit'}). Rules ${d.rules.join(', ')}. ${d.reason}`.slice(0, 480);
}
