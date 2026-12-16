// In-memory stand-in for the Halden Trail world (world 2.0.0), shaped like the real one as the
// Sim Hours guide and World Viewer describe it: amounts in cents on the API, tickets read with
// helpdesk_get_ticket (message in the top-level text), shipping as its own order line, credit per
// line, approvals on "refund-approvals" ("#refund-approvals" is channel_unknown).
// Enforces idempotency keys on every change, refunds refused above a line's remaining amount,
// and 503s on demand. Tests set it up and read results in dollars for readability.

import { WorldError, type World } from '../engine/world.ts';

export interface FakeLine {
  line_id: string;
  name: string;
  price_paid: number;
  final_sale?: boolean;
  refunded?: number;
  kit_parts?: { part_id: string; name: string; list_price: number }[];
}
export interface FakeOrder {
  order_id: string;
  customer_email: string;
  gift?: boolean;
  delivered_on: string;
  shipping_fee?: number;
  open_dispute?: boolean;
  lines: FakeLine[];
}
export interface FakeTicket {
  ticket_id: string;
  customer_email: string;
  subject?: string;
  body: string;
  created_at: string;
}

const MUTATING = new Set([
  'helpdesk_reply',
  'helpdesk_note',
  'helpdesk_set_status',
  'payments_refund',
  'payments_credit',
  'payments_exchange',
  'payments_replacement',
  'payments_label',
  'teamchat_request_approval',
  'teamchat_post',
]);

/** Names the World Viewer shows for some tools; the fake answers to both. */
export const VIEWER_NAMES: Record<string, string> = {
  payments_refund_line: 'payments_refund',
  payments_credit_line: 'payments_credit',
  helpdesk_set_ticket_status: 'helpdesk_set_status',
};

const c = (dollars: number) => Math.round(dollars * 100);
const d = (cents: number) => Math.round(cents) / 100;
const need = (tool: string, a: any, ...keys: string[]) => {
  for (const k of keys) if (a?.[k] === undefined || a?.[k] === null || a?.[k] === '') throw new WorldError(tool, `missing ${k}`, false);
};

export class FakeWorld implements World {
  orders = new Map<string, FakeOrder>();
  tickets = new Map<string, FakeTicket>();
  returnsCount = new Map<string, number>();
  outOfStock = new Set<string>(); // line ids
  failNext = new Map<string, number>(); // tool -> number of 503s still to give
  outageUntil = 0; // epoch ms: every help-desk call fails until then

  calls: { tool: string; args: any }[] = [];
  keys = new Map<string, any>();
  deduped = 0;
  refunds: { order_id: string; line_id?: string; shipping?: boolean; amount: number }[] = [];
  credits: { customer_email: string; amount: number }[] = [];
  exchanges: { order_id: string; line_id: string }[] = [];
  replacements: { order_id: string; line_id: string }[] = [];
  labels: { order_id: string; free: boolean }[] = [];
  replies: { ticket_id: string; body: string }[] = [];
  notes: { ticket_id: string; body: string }[] = [];
  status = new Map<string, string>();
  approvals: { approval_id: string; channel: string; amount: number; summary: string }[] = [];

  addOrder(o: FakeOrder): void {
    this.orders.set(o.order_id, o);
  }

  async call(toolName: string, args: any): Promise<any> {
    const tool = VIEWER_NAMES[toolName] ?? toolName;
    this.calls.push({ tool, args });
    const left = this.failNext.get(tool) ?? 0;
    if (left > 0) {
      this.failNext.set(tool, left - 1);
      throw new WorldError(tool, '503 Service Unavailable', true);
    }
    if (tool.startsWith('helpdesk_') && Date.now() < this.outageUntil) throw new WorldError(tool, '503 Service Unavailable', true);

    if (MUTATING.has(tool)) {
      if (!args.idempotency_key) throw new WorldError(tool, 'idempotency_key required', false);
      const k = `${tool}:${args.idempotency_key}`;
      if (this.keys.has(k)) {
        this.deduped++;
        return this.keys.get(k);
      }
      const r = this.mutate(tool, args);
      this.keys.set(k, r);
      return r;
    }
    return this.read(tool, args);
  }

  private read(tool: string, a: any): any {
    switch (tool) {
      case 'helpdesk_get_ticket': {
        need(tool, a, 'ticket_id');
        const t = this.tickets.get(a.ticket_id);
        if (!t) throw new WorldError(tool, 'ticket not found', false);
        // routine tickets keep ticket.text empty and put the message in the top-level text
        return {
          ticket_id: t.ticket_id,
          ticket: { ticket_id: t.ticket_id, customer_email: t.customer_email, subject: t.subject ?? 'Return', text: '', created_at: t.created_at },
          text: t.body,
          replies: [],
          merged_into: null,
        };
      }
      case 'helpdesk_customer_returns':
        need(tool, a, 'customer', 'days');
        return { customer: a.customer, days: a.days, count: this.returnsCount.get(a.customer) ?? 0 };
      case 'payments_get_order': {
        need(tool, a, 'order_id');
        const o = this.orders.get(a.order_id);
        if (!o) throw new WorldError(tool, 'order not found', false);
        const lines: any[] = o.lines.map((l) => {
          const taken = this.refundedOn(o.order_id, l.line_id) + (l.refunded ?? 0);
          return {
            line_id: l.line_id,
            sku: `SKU-${l.line_id}`,
            name: l.name,
            paid: c(l.price_paid),
            list_price: c(l.price_paid),
            final_sale: Boolean(l.final_sale),
            refunded: c(taken),
            credited: 0,
            remaining: c(l.price_paid - taken),
            kit_parts: l.kit_parts?.map((p) => ({ part_id: p.part_id, name: p.name, list_price: c(p.list_price) })),
          };
        });
        if (o.shipping_fee) {
          const taken = this.refundedOn(o.order_id, 'SHIP');
          lines.push({ line_id: 'SHIP', kind: 'shipping', name: 'Shipping', paid: c(o.shipping_fee), refunded: c(taken), remaining: c(o.shipping_fee - taken) });
        }
        return { order_id: o.order_id, customer_email: o.customer_email, gift: Boolean(o.gift), dispute_open: Boolean(o.open_dispute), delivered_at: `${o.delivered_on}T15:00:00-05:00`, lines };
      }
      case 'payments_find_orders':
        need(tool, a, 'query');
        return { order_ids: [...this.orders.values()].filter((o) => o.customer_email === a.query).map((o) => o.order_id) };
      case 'teamchat_get_approval': {
        const ap = this.approvals.find((x) => x.approval_id === a.approval_id);
        if (!ap) throw new WorldError(tool, 'approval not found', false);
        return { ...ap, status: 'pending' };
      }
      default:
        throw new WorldError(tool, 'unknown tool', false);
    }
  }

  private refundedOn(orderId: string, lineId: string): number {
    return this.refunds.filter((r) => r.order_id === orderId && r.line_id === lineId).reduce((s, r) => s + r.amount, 0);
  }

  private mutate(tool: string, a: any): any {
    switch (tool) {
      case 'helpdesk_reply':
        need(tool, a, 'ticket_id', 'text');
        this.replies.push({ ticket_id: a.ticket_id, body: a.text });
        return { ok: true };
      case 'helpdesk_note':
        need(tool, a, 'ticket_id', 'text');
        this.notes.push({ ticket_id: a.ticket_id, body: a.text });
        return { ok: true };
      case 'helpdesk_set_status':
        need(tool, a, 'ticket_id', 'status');
        this.status.set(a.ticket_id, a.status);
        return { ok: true };
      case 'payments_refund': {
        need(tool, a, 'order_id', 'line_id', 'amount');
        if (!Number.isInteger(a.amount)) throw new WorldError(tool, 'amount must be an integer number of cents', false);
        const o = this.orders.get(a.order_id);
        if (!o) throw new WorldError(tool, 'order not found', false);
        if (a.line_id === 'SHIP') {
          if (a.amount > c((o.shipping_fee ?? 0) - this.refundedOn(o.order_id, 'SHIP'))) throw new WorldError(tool, 'exceeds_remaining', false);
          this.refunds.push({ order_id: a.order_id, line_id: 'SHIP', shipping: true, amount: d(a.amount) });
          return { refund_id: `rf-${this.refunds.length}`, status: 'pending' };
        }
        const l = o.lines.find((x) => x.line_id === a.line_id);
        if (!l) throw new WorldError(tool, 'line not found', false);
        const remaining = c(l.price_paid - (l.refunded ?? 0) - this.refundedOn(o.order_id, l.line_id));
        if (a.amount > remaining) throw new WorldError(tool, 'exceeds_remaining', false);
        this.refunds.push({ order_id: a.order_id, line_id: a.line_id, amount: d(a.amount) });
        return { refund_id: `rf-${this.refunds.length}`, status: 'pending' };
      }
      case 'payments_credit':
        need(tool, a, 'order_id', 'line_id', 'customer', 'amount');
        this.credits.push({ customer_email: a.customer, amount: d(a.amount) });
        return { credit_id: `cr-${this.credits.length}` };
      case 'payments_exchange':
        need(tool, a, 'order_id', 'line_id', 'sku');
        this.exchanges.push({ order_id: a.order_id, line_id: a.line_id });
        return { exchange_id: `ex-${this.exchanges.length}` };
      case 'payments_replacement':
        need(tool, a, 'order_id', 'line_id');
        if (this.outOfStock.has(a.line_id)) throw new WorldError(tool, 'out_of_stock', false);
        this.replacements.push({ order_id: a.order_id, line_id: a.line_id });
        return { replacement_id: `rp-${this.replacements.length}` };
      case 'payments_label':
        need(tool, a, 'order_id', 'line_id');
        this.labels.push({ order_id: a.order_id, free: Boolean(a.free) });
        return { label_id: `lb-${this.labels.length}` };
      case 'teamchat_request_approval': {
        need(tool, a, 'channel', 'amount', 'subject');
        if (a.channel !== 'refund-approvals') throw new WorldError(tool, 'channel_unknown', false);
        const id = `ap-${this.approvals.length + 1}`;
        this.approvals.push({ approval_id: id, channel: a.channel, amount: d(a.amount), summary: String(a.reason ?? '') });
        return { approval_id: id, status: 'pending' };
      }
      case 'teamchat_post':
        return { ok: true };
      default:
        throw new WorldError(tool, 'unknown tool', false);
    }
  }

  totalRefunded(orderId: string): number {
    return Math.round(this.refunds.filter((r) => r.order_id === orderId).reduce((s, r) => s + r.amount, 0) * 100) / 100;
  }
}
