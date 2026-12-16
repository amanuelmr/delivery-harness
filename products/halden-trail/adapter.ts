// The only file that knows the world's field names and tool argument shapes.
// Source: the Sim Hours Factory contract guide and the Halden world's operations in the World
// Viewer (helpdesk@2.0.0, payments@2.0.0, teamchat@1.0.0). Amounts are US cents.
// Tool names: the guide and the World Viewer disagree on a few (payments_refund vs
// payments_refund_line ...). TOOL_ALIASES lets the world client pick whichever tools/list shows.
// Field names inside records are read tolerantly (pick), since only argument names are published.

import type { World } from '../../engine/world.ts';
import type { Effects } from '../../engine/effects.ts';
import { datePart } from '../../engine/dates.ts';
import type { Order, OrderLine } from './rules.ts';

export const TIME_ZONE = 'America/New_York';

export const TOOL_ALIASES: string[][] = [
  ['payments_refund', 'payments_refund_line'],
  ['payments_get_order', 'payments_get'],
  ['payments_credit', 'payments_credit_line', 'payments_issue_credit'],
  ['helpdesk_set_status', 'helpdesk_set_ticket_status'],
];

const pick = (o: any, ...keys: string[]): any => {
  for (const k of keys) if (o?.[k] !== undefined && o?.[k] !== null && o?.[k] !== '') return o[k];
  return undefined;
};

/** Money is in minor units. Accept {amount: n} objects and numeric strings too. */
function cents(v: any): number {
  if (v === undefined || v === null || v === '') return 0;
  if (typeof v === 'object') return cents(pick(v, 'amount', 'cents', 'value', 'paid'));
  const n = Number(String(v).replace(/[$,]/g, ''));
  return Number.isFinite(n) ? Math.round(n) : 0;
}

const str = (v: any): string => (v === undefined || v === null ? '' : String(v));

export interface Ticket {
  ticket_id: string;
  customer_id: string;
  customer_email: string;
  subject: string;
  body: string; // the customer's message
  order_number: string | null;
  created_at: string | null;
  merged_into: string | null;
}

/** From helpdesk_get_ticket: {ticket_id, ticket, text, replies, merged_into}. The message is the top-level text. */
export function toTicket(raw: any): Ticket {
  const t = raw?.ticket && typeof raw.ticket === 'object' ? raw.ticket : raw;
  const customer = t?.customer && typeof t.customer === 'object' ? t.customer : null;
  const body = str(pick(raw, 'text') ?? pick(t, 'text', 'body', 'message', 'description', 'content'));
  const email = str(pick(t, 'customer_email', 'email', 'requester_email', 'from') ?? pick(customer, 'email')).toLowerCase();
  return {
    ticket_id: str(pick(raw, 'ticket_id') ?? pick(t, 'ticket_id', 'id')),
    customer_id: str(pick(t, 'customer_id') ?? pick(customer, 'customer_id', 'id') ?? (typeof t?.customer === 'string' ? t.customer : '')),
    customer_email: email || (/@/.test(str(t?.customer)) ? str(t.customer).toLowerCase() : ''),
    subject: str(pick(t, 'subject', 'title')),
    body,
    order_number: str(pick(raw, 'order_id') ?? pick(t, 'order_id', 'order_number', 'order')) || null,
    created_at: pick(t, 'created_at', 'opened_at', 'created') ?? null,
    merged_into: str(pick(raw, 'merged_into') ?? pick(t, 'merged_into')) || null,
  };
}

/** Lists may come as arrays or as objects keyed by id ({L1: {...}, L2: {...}}). */
const asList = (v: any): any[] => {
  if (Array.isArray(v)) return v;
  if (v && typeof v === 'object') return Object.entries(v).map(([k, x]) => (x && typeof x === 'object' ? { line_id: k, ...(x as object) } : x));
  return [];
};

const isShipping = (l: any) => /^ship/i.test(str(pick(l, 'line_id', 'id'))) || /ship/i.test(str(pick(l, 'kind', 'type', 'line_type', 'category'))) || /^shipping\b/i.test(str(pick(l, 'name', 'title')));

export function toOrder(raw: any): Order | null {
  const o = raw?.order && typeof raw.order === 'object' ? raw.order : raw;
  if (!o || typeof o !== 'object' || !pick(o, 'order_id', 'id', 'order_number')) return null;
  const all: any[] = asList(pick(o, 'lines', 'items', 'line_items'));
  const shipLine = all.find(isShipping);
  const shipping = pick(o, 'shipping', 'shipping_line', 'shipping_fee');
  const lines: OrderLine[] = all
    .filter((l) => !isShipping(l))
    .map((l: any, i: number) => {
      const paid = cents(pick(l, 'paid', 'price_paid', 'amount_paid', 'price'));
      const remaining = pick(l, 'remaining', 'remaining_paid');
      // What is already taken off this line: refunds plus store credit. Prefer the world's own "remaining".
      const taken = remaining !== undefined ? paid - cents(remaining) : cents(pick(l, 'refunded')) + cents(pick(l, 'credited'));
      return {
        line_id: str(pick(l, 'line_id', 'id') ?? `L${i + 1}`),
        name: str(pick(l, 'name', 'product_name', 'title', 'description', 'sku')),
        price_paid_cents: paid,
        final_sale: Boolean(pick(l, 'final_sale', 'is_final_sale')),
        refunded_cents: Math.max(0, taken),
        sku: pick(l, 'sku', 'product_id', 'item_id') !== undefined ? str(pick(l, 'sku', 'product_id', 'item_id')) : undefined,
        kit_parts: (() => { const ps = asList(pick(l, 'kit_parts', 'parts', 'kit', 'components')); return ps.length ? ps : undefined; })()?.map((p: any, j: number) => ({
          part_id: str(pick(p, 'part_id', 'id', 'sku', 'name') ?? `P${j + 1}`),
          name: str(pick(p, 'name', 'title', 'part_id')),
          list_price_cents: cents(pick(p, 'list_price', 'price')),
        })),
      };
    });
  const customer = o.customer && typeof o.customer === 'object' ? o.customer : null;
  const delivered = str(pick(o, 'delivered_on', 'delivered_at', 'delivery_date', 'delivered'));
  return {
    order_id: str(pick(o, 'order_id', 'id', 'order_number')),
    customer_email: str(pick(o, 'customer_email', 'email') ?? pick(customer, 'email') ?? (/@/.test(str(o.customer)) ? o.customer : '')).toLowerCase(),
    customer_id: str(pick(o, 'customer_id') ?? pick(customer, 'customer_id', 'id') ?? (typeof o.customer === 'string' && !/@/.test(o.customer) ? o.customer : '')) || undefined,
    gift: Boolean(pick(o, 'gift', 'is_gift')),
    delivered_on: delivered ? datePart(delivered, TIME_ZONE) : '',
    shipping_fee_cents: shipLine ? cents(pick(shipLine, 'paid', 'price_paid', 'amount')) : cents(shipping),
    shipping_refunded_cents: shipLine
      ? (pick(shipLine, 'remaining') !== undefined ? cents(pick(shipLine, 'paid', 'amount')) - cents(pick(shipLine, 'remaining')) : cents(pick(shipLine, 'refunded')))
      : cents(pick(shipping && typeof shipping === 'object' ? shipping : {}, 'refunded') ?? pick(o, 'shipping_refunded')),
    shipping_line_id: shipLine ? str(pick(shipLine, 'line_id', 'id')) : (shipping && typeof shipping === 'object' ? str(pick(shipping, 'line_id', 'id')) || undefined : undefined),
    open_dispute: Boolean(pick(o, 'dispute_open', 'open_dispute', 'has_open_dispute')),
    lines,
  };
}

const orderIds = (r: any): string[] => {
  const list: any[] = Array.isArray(r) ? r : (pick(r, 'order_ids', 'orders', 'ids', 'results') ?? []);
  return list.map((x) => (typeof x === 'object' ? str(pick(x, 'order_id', 'id')) : str(x))).filter(Boolean);
};

/** Thin, named wrappers so handlers read like the policy and every change is keyed. */
export function services(world: World, fx: Effects) {
  const getOrder = async (orderId: string) => {
    try {
      return toOrder(await world.call('payments_get_order', { order_id: orderId }));
    } catch (e) {
      if (/not.?found|unknown|no such|404|invalid/i.test((e as Error).message)) return null;
      throw e;
    }
  };
  return {
    getTicket: async (ticketId: string) => toTicket(await world.call('helpdesk_get_ticket', { ticket_id: ticketId })),
    getOrder,
    /** Orders of a customer id or email address. */
    findOrders: async (query: string): Promise<Order[]> => {
      const r = await world.call('payments_find_orders', { query });
      const out: Order[] = [];
      for (const id of orderIds(r).slice(0, 10)) {
        const o = await getOrder(id);
        if (o) out.push(o);
      }
      // Some worlds return full orders instead of ids.
      if (!out.length && Array.isArray(r?.orders)) for (const x of r.orders) if (typeof x === 'object') { const o = toOrder(x); if (o) out.push(o); }
      return out;
    },
    customerReturns: async (customer: string, days: number): Promise<number> => {
      const r = await world.call('helpdesk_customer_returns', { customer, days });
      if (typeof r === 'number') return r;
      if (Array.isArray(r)) return r.length;
      const n = pick(r, 'count', 'total', 'returns_count');
      if (n !== undefined) return Number(n);
      const list = pick(r, 'returns', 'items', 'results');
      return Array.isArray(list) ? list.length : 0;
    },

    reply: (ticketId: string, key: string, text: string) => fx.once(`t:${ticketId}:reply:${key}`, 'helpdesk_reply', { ticket_id: ticketId, text }),
    note: (ticketId: string, key: string, text: string) => fx.once(`t:${ticketId}:note:${key}`, 'helpdesk_note', { ticket_id: ticketId, text }),
    setStatus: (ticketId: string, status: 'waiting_on_customer' | 'with_person' | 'solved', key: string = status) =>
      fx.once(`t:${ticketId}:status:${key}`, 'helpdesk_set_status', { ticket_id: ticketId, status }),

    refundLine: (ticketId: string, orderId: string, lineId: string, partId: string | undefined, amountCents: number, reason: string) =>
      fx.once(`t:${ticketId}:refund:${lineId}${partId ? `:${partId}` : ''}`, 'payments_refund', {
        order_id: orderId,
        line_id: lineId,
        amount: amountCents,
        reason,
      }),
    refundShipping: (ticketId: string, order: Order, amountCents: number, reason: string) =>
      fx.once(`t:${ticketId}:refund:shipping`, 'payments_refund', {
        order_id: order.order_id,
        line_id: order.shipping_line_id ?? 'shipping',
        amount: amountCents,
        reason,
      }),
    creditLine: (ticketId: string, orderId: string, lineId: string, customer: string, amountCents: number, reason: string) =>
      fx.once(`t:${ticketId}:credit:${lineId}`, 'payments_credit', { order_id: orderId, line_id: lineId, customer, amount: amountCents, reason }),
    exchange: (ticketId: string, orderId: string, line: OrderLine) =>
      fx.once(`t:${ticketId}:exchange:${line.line_id}`, 'payments_exchange', { order_id: orderId, line_id: line.line_id, sku: line.sku ?? line.line_id }),
    replacement: async (ticketId: string, orderId: string, lineId: string): Promise<{ in_stock: boolean; raw: any }> => {
      let r: any;
      try {
        r = await fx.once(`t:${ticketId}:replacement:${lineId}`, 'payments_replacement', { order_id: orderId, line_id: lineId });
      } catch (e) {
        if (/out.?of.?stock|no stock/i.test((e as Error).message)) return { in_stock: false, raw: (e as Error).message };
        throw e;
      }
      const text = JSON.stringify(r ?? '');
      const out = r?.out_of_stock === true || r?.in_stock === false || /out.?of.?stock/i.test(text);
      return { in_stock: !out, raw: r };
    },
    /** One label per return, on the first returned line. */
    label: (ticketId: string, orderId: string, lineId: string, free: boolean) =>
      fx.once(`t:${ticketId}:label`, 'payments_label', { order_id: orderId, line_id: lineId, free }),
    requestApproval: async (ticketId: string, channel: string, amountCents: number, reason: string): Promise<string> => {
      const r = await fx.once(`t:${ticketId}:approval`, 'teamchat_request_approval', {
        channel: channel.replace(/^#/, ''),
        amount: amountCents,
        subject: ticketId,
        reason,
      });
      const id = r?.approval_id ?? r?.id ?? r?.approval?.approval_id ?? r?.approval?.id ?? (typeof r === 'string' ? r : undefined);
      if (!id) throw new Error(`teamchat_request_approval returned no approval id: ${JSON.stringify(r).slice(0, 200)}`);
      return String(id);
    },
    getApproval: (approvalId: string) => world.call('teamchat_get_approval', { approval_id: approvalId }),
  };
}

export type Services = ReturnType<typeof services>;
