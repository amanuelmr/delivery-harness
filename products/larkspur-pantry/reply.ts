// Customer replies: short, plain, say exactly what happened and what happens next.
// Built from the decision only. Nothing from the customer's message is echoed back.

import type { Decision, MoneyAction, Policy } from './rules.ts';

export const eur = (cents: number): string => `€${(cents / 100).toFixed(2)}`;

const what = (a: MoneyAction): string => {
  const item = a.claim === 'not_arrived' ? 'your box that did not arrive' : a.item ? `the ${a.item}` : 'the meal';
  return a.kind === 'refund' ? `refunded ${eur(a.amount_cents)} to your card for ${item}` : `added ${eur(a.amount_cents)} in store credit for ${item}`;
};

const photoAsk = (items: string[]) => `Could you reply with a photo of the spoiled ${items.join(' and ')}? Once we have it we will sort it out the same day.`;

export function replyFor(d: Decision, p: Policy, opts: { approved?: boolean } = {}): string {
  const sign = `\n\n${p.signature}`;
  switch (d.outcome) {
    case 'pay': {
      const done = d.actions.map(what).join(', and ');
      const spoiledCredit = d.actions.some((a) => a.claim === 'spoiled' && a.kind === 'credit');
      const note = spoiledCredit ? ' Spoiled items are covered with store credit for the meal.' : '';
      const ask = d.ask_photo_for.length ? ` ${photoAsk(d.ask_photo_for)}` : '';
      return `Hello, sorry about your box. We have ${done}.${note}${opts.approved ? ' This was approved by our team.' : ''}${ask}${sign}`;
    }
    case 'approval':
      return `Hello, sorry about your box. Your request needs a quick approval from our team before any money moves. We will update you as soon as it is approved.${sign}`;
    case 'ask_photo':
      return `Hello, sorry to hear that. ${photoAsk(d.ask_photo_for)} No money has moved yet.${sign}`;
    case 'ask_details':
      return `Hello, sorry to hear something went wrong. Could you tell us which meal was missing or spoiled (with a photo if it was spoiled)? Then we will sort it out the same day.${sign}`;
    case 'decline':
      if (d.already_paid) return `Hello, thank you for your message. We checked your order and it has already been refunded or credited in full, so there is nothing more to refund. If something else went wrong, please tell us.${sign}`;
      return `Hello, thank you for your message. We can refund or credit a meal that was missing or spoiled, or a box that did not arrive. Your message does not describe a problem like that, so no refund has been made. If something was wrong with your box, please tell us what it was.${sign}`;
    case 'handoff':
      return `Hello, thank you. A member of our team will take care of this for you.${sign}`;
  }
}

export function replyForRejected(p: Policy): string {
  return `Hello, thank you for your patience. Our team could not approve this refund, so no money has moved. A member of our team will look at it personally and get back to you.${p.signature ? `\n\n${p.signature}` : ''}`;
}

export function approvalReason(ticketId: string, orderId: string, d: Decision): string {
  return `Ticket ${ticketId}, order ${orderId}: ${d.actions.map((a) => `${a.kind} ${eur(a.amount_cents)} for ${a.item ?? a.claim}`).join('; ')}. Rules ${d.rules.join(', ')}.`.slice(0, 480);
}
