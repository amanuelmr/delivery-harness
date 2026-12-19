// The only file that knows the Larkspur world's tool names and record fields.
// Source: tools/list saved in run 1's build phase (data/orders/larkspur-order-1/tools.json).
// Amounts are euro cents (minor units). There is no helpdesk_note in this world.
// Record fields are read tolerantly (pick), since only argument names are published.

import type { World } from '../../engine/world.ts';
import type { Effects } from '../../engine/effects.ts';
import type { Order, OrderLine } from './rules.ts';

export const TOOL_ALIASES: string[][] = [['helpdesk_set_status', 'helpdesk_set_ticket_status']];

const pick = (o: any, ...keys: string[]): any => {
  for (const k of keys) if (o?.[k] !== undefined && o?.[k] !== null && o?.[k] !== '') return o[k];
  return undefined;
};
const str = (v: any): string => (v === undefined || v === null ? '' : String(v));

/** A line price: "14.00" or 14.5 are euros; an integer like 1400 is already cents. */
function euroCents(v: any): number {
  if (v === undefined || v === null || v === '') return 0;
  if (typeof v === 'object') return euroCents(pick(v, 'amount', 'value'));
  const s = String(v).replace(/[€\s,]/g, '');
  const n = Number(s);
  if (!Number.isFinite(n)) return 0;
  return /\./.test(s) || n < 100 ? Math.round(n * 100) : Math.round(n);
}

/** Minor units. Accepts {amount: n} objects and numeric strings too. */
function cents(v: any): number {
  if (v === undefined || v === null || v === '') return 0;
  if (typeof v === 'object') return cents(pick(v, 'amount', 'cents', 'value', 'minor'));
  const n = Number(String(v).replace(/[€$,\s]/g, ''));
  return Number.isFinite(n) ? Math.round(n) : 0;
}

/** Lists may come as arrays or as objects keyed by id ({L1: {...}}). */
const asList = (v: any): any[] => {
  if (Array.isArray(v)) return v;
  if (v && typeof v === 'object') return Object.entries(v).map(([k, x]) => (x && typeof x === 'object' ? { line_id: k, ...(x as object) } : x));
  return [];
};

export interface Ticket {
  ticket_id: string;
  customer_id: string;
  order_id: string | null;
  text: string;
  status: string;
  merged_into: string | null;
}

/** helpdesk_get_ticket: customer, order id, channel, text and status, reply count, merged_into. */
export function toTicket(raw: any): Ticket {
  const t = raw?.ticket && typeof raw.ticket === 'object' ? raw.ticket : raw;
  const customer = t?.customer && typeof t.customer === 'object' ? t.customer : null;
  return {
    ticket_id: str(pick(raw, 'ticket_id') ?? pick(t, 'ticket_id', 'id')),
    customer_id: str(pick(t, 'customer_id') ?? pick(customer, 'customer_id', 'id') ?? (typeof t?.customer === 'string' ? t.customer : '')),
    order_id: str(pick(raw, 'order_id') ?? pick(t, 'order_id', 'order')) || null,
    text: str(pick(raw, 'text') ?? pick(t, 'text', 'body', 'message', 'description')),
    status: str(pick(t, 'status')),
    merged_into: str(pick(raw, 'merged_into') ?? pick(t, 'merged_into')) || null,
  };
}

/** orders_get + payments_get: customer, total, lines if the world gives them, and what is left to refund. */
export function toOrder(rawOrder: any, rawPay: any): Order | null {
  const o = rawOrder?.order && typeof rawOrder.order === 'object' ? rawOrder.order : rawOrder;
  if (!o || typeof o !== 'object' || !pick(o, 'order_id', 'id')) return null;
  const customer = o.customer && typeof o.customer === 'object' ? o.customer : null;
  // Lines look like {item: "fish pie", kind: "meal", price: "14.00", qty: 1}: the price is a euro string,
  // while order totals are integer cents. Fee lines ("delivery and packing") are not items.
  const lines: OrderLine[] = asList(pick(o, 'lines', 'items', 'line_items', 'meals'))
    .filter((l) => l && typeof l === 'object' && !/fee|delivery|shipping/i.test(str(pick(l, 'kind', 'type'))))
    .map((l: any, i: number) => ({
      line_id: str(pick(l, 'line_id', 'id', 'meal_id') ?? `L${i + 1}`),
      name: str(pick(l, 'item', 'name', 'meal', 'title', 'description')),
      price_cents: euroCents(pick(l, 'price', 'unit_price', 'price_paid', 'paid', 'amount')),
      qty: Number(pick(l, 'qty', 'quantity', 'count') ?? 1) || 1,
    }))
    .filter((l) => l.price_cents > 0);
  const total = cents(pick(o, 'total', 'total_amount', 'amount', 'paid'));
  const p = rawPay?.payment && typeof rawPay.payment === 'object' ? rawPay.payment : rawPay;
  const paid = cents(pick(p ?? {}, 'paid', 'total', 'amount_paid')) || total;
  const remaining = pick(p ?? {}, 'remaining', 'remaining_amount', 'refundable');
  return {
    order_id: str(pick(o, 'order_id', 'id')),
    customer_id: str(pick(o, 'customer_id') ?? pick(customer, 'customer_id', 'id') ?? (typeof o.customer === 'string' ? o.customer : '')),
    total_cents: total || paid,
    remaining_cents: !p ? total || paid : remaining !== undefined ? cents(remaining) : Math.max(0, paid - cents(pick(p, 'refunded')) - cents(pick(p, 'credited'))),
    lines,
  };
}

const ids = (r: any): string[] => {
  const list: any[] = Array.isArray(r) ? r : (pick(r, 'ticket_ids', 'tickets', 'ids', 'results') ?? []);
  return list.map((x) => (typeof x === 'object' ? str(pick(x, 'ticket_id', 'id')) : str(x))).filter(Boolean);
};

const notFound = (e: unknown) => /not.?found|unknown_order|no such order|404/i.test((e as Error).message);

/** Thin, named wrappers so handlers read like the policy and every change is keyed. */
export function services(world: World, fx: Effects) {
  return {
    getTicket: async (ticketId: string) => toTicket(await world.call('helpdesk_get_ticket', { ticket_id: ticketId })),
    getOrder: async (orderId: string): Promise<Order | null> => {
      let o: any;
      try {
        o = await world.call('orders_get', { order_id: orderId });
      } catch (e) {
        if (notFound(e)) return null;
        throw e;
      }
      let p: any = null;
      try {
        p = await world.call('payments_get', { order_id: orderId });
      } catch (e) {
        if (!notFound(e)) throw e;
      }
      return toOrder(o, p);
    },
    /** Ticket ids for an order id (or a customer id). */
    ticketsFor: async (query: string): Promise<string[]> => ids(await world.call('helpdesk_search', { query })),

    reply: (ticketId: string, key: string, text: string) => fx.once(`t:${ticketId}:reply:${key}`, 'helpdesk_reply', { ticket_id: ticketId, text }),
    setStatus: (ticketId: string, status: 'pending' | 'solved', key: string = status) =>
      fx.once(`t:${ticketId}:status:${key}`, 'helpdesk_set_status', { ticket_id: ticketId, status }),
    merge: (ticketId: string, into: string) => fx.once(`t:${ticketId}:merge`, 'helpdesk_merge', { ticket_id: ticketId, into_ticket_id: into }),

    refund: (ticketId: string, key: string, orderId: string, amountCents: number, reason: string) =>
      fx.once(`t:${ticketId}:${key}`, 'payments_refund', { order_id: orderId, amount: amountCents, reason }),
    credit: (ticketId: string, key: string, orderId: string, amountCents: number, reason: string) =>
      fx.once(`t:${ticketId}:${key}`, 'payments_issue_credit', { order_id: orderId, amount: amountCents, reason }),

    requestApproval: async (ticketId: string, channel: string, amountCents: number, reason: string): Promise<string> => {
      const ch = channel.replace(/^#/, '');
      const ask = (name: string) => fx.once(`t:${ticketId}:approval:${ch}`, 'teamchat_request_approval', { channel: name, subject: ticketId, amount: amountCents, reason });
      let r: any;
      try {
        r = await ask(ch);
      } catch (e) {
        // Halden wanted the bare name; if this world wants "#accounts" instead, use that.
        if (!/channel/i.test((e as Error).message)) throw e;
        r = await ask(`#${ch}`);
      }
      const id = r?.approval_id ?? r?.id ?? r?.approval?.approval_id ?? r?.approval?.id ?? (typeof r === 'string' ? r : undefined);
      if (!id) throw new Error(`teamchat_request_approval returned no approval id: ${JSON.stringify(r).slice(0, 200)}`);
      return String(id);
    },

    fileReport: (week: string, summary: string) => fx.once(`report:${week}`, 'kitchen_file_packing_report', { week, summary }),
  };
}

export type Services = ReturnType<typeof services>;
