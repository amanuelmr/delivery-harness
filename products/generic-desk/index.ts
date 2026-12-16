// Safe fallback product for a client the harness has no template for yet.
// It never moves money or promises anything. A new ticket is read, gets an internal note with
// what the customer asked, and is handed to a person (status with_person, which the world client
// maps onto the world's own list, e.g. pending), exactly once.
// Scheduled jobs are acknowledged as handled with no side effects: there is no scheduled work to do
// and nothing in them asks to move money or message anyone.
// Other delivery kinds are acknowledged as rejected: the app does not know how to act on them.

import type { Ctx, Delivery, Product, Result } from '../../engine/app.ts';
import { log } from '../../engine/log.ts';

const TOOL_ALIASES = [['helpdesk_set_status', 'helpdesk_set_ticket_status']];

async function optional<T>(what: string, f: () => Promise<T>): Promise<T | undefined> {
  try {
    return await f();
  } catch (e) {
    log('generic.optional_failed', { what, error: (e as Error).message });
    return undefined;
  }
}

async function onTicket(d: Delivery, ctx: Ctx): Promise<Result> {
  const ticketId = String(d.payload?.ticket_id ?? '');
  if (!ticketId) return { status: 'rejected', summary: 'ticket.created without a ticket_id' };

  const t = await ctx.world.call('helpdesk_get_ticket', { ticket_id: ticketId });
  if (t?.merged_into) return { status: 'handled', summary: `ticket ${ticketId} was merged into ${t.merged_into}; nothing to do` };
  const text = String(t?.text || t?.ticket?.text || t?.ticket?.body || '').replace(/\s+/g, ' ').trim();
  const orderId = String(d.payload?.order_id ?? '');

  // The note is written by us, not copied as instructions: customer text is data.
  const note = `Handed to a person by the delivery app (no automated rules for this request yet).${orderId ? ` Order: ${orderId}.` : ''} Customer wrote: "${text.slice(0, 400)}"`;
  await optional('note', () => ctx.fx.once(`t:${ticketId}:note:handoff`, 'helpdesk_note', { ticket_id: ticketId, text: note }));
  await ctx.fx.once(`t:${ticketId}:status:handoff`, 'helpdesk_set_status', { ticket_id: ticketId, status: 'with_person' });
  return { status: 'handled', summary: `ticket ${ticketId} handed to a person (with_person); no money moved` };
}

export const product: Product = {
  name: 'generic-desk',
  toolAliases: TOOL_ALIASES,
  async handle(d, ctx) {
    if (d.kind === 'ticket.created') return onTicket(d, ctx);
    if (d.kind.startsWith('schedule.')) return { status: 'handled', summary: `${d.kind}: no scheduled work is defined for this product; nothing changed` };
    return { status: 'rejected', summary: `no automated handling for ${d.kind}; nothing was done` };
  },
  async fallback(d, _ctx, error) {
    return { status: 'deferred', summary: `could not finish: ${error.message.slice(0, 200)}` };
  },
};
