// Halden Trail refund desk: delivery handlers.
// Flow for a ticket: identify the order (R9) -> read the message (model + keywords) ->
// decide (pure rules) -> act on the world with keyed, exactly-once calls -> reply -> status.
// Money above the approval limit waits for approval.decided (R10).

import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import type { Ctx, Delivery, Product, Result } from '../../engine/app.ts';
import { datePart } from '../../engine/dates.ts';
import { fmt } from '../../engine/money.ts';
import { log } from '../../engine/log.ts';
import { decide, type Decision, type Order, type Policy, type TicketFacts } from './rules.ts';
import { services, toTicket, TIME_ZONE, TOOL_ALIASES, type Services, type Ticket } from './adapter.ts';
import { readTicket, findOrderNumber } from './extract.ts';
import { replyFor, replyForRejected, approvalSummary } from './reply.ts';

// ---------- policies ----------

const dir = new URL('.', import.meta.url);
const POLICIES: Record<string, Policy> = Object.fromEntries(
  readdirSync(dir)
    .filter((f) => /^policy\.v\d+\.json$/.test(f))
    .map((f) => {
      const p = JSON.parse(readFileSync(new URL(f, dir), 'utf8')) as Policy;
      return [p.version, p];
    }),
);
const latest = Object.keys(POLICIES).sort((a, b) => Number(b) - Number(a))[0];

export function currentPolicy(): Policy {
  const v = process.env.POLICY_VERSION ?? latest;
  const p = POLICIES[v];
  if (!p) throw new Error(`no policy version ${v}`);
  return p;
}

// ---------- ticket state ----------

interface TicketState {
  ticket_id: string;
  policy_version: string; // tickets keep the policy they were opened under
  ticket_date: string;
  text: string;
  text_hash: string;
  order_id: string | null;
  outcome: Decision['outcome'];
  status: Result['status'];
  summary: string;
  approval_id?: string;
  facts_source?: string;
}

interface MoneyPlan {
  ticket_id: string;
  order_id: string;
  order: Order; // snapshot when the decision was made (shipping line, line ids)
  customer: string; // who gets store credit: the ticket's customer (the gift recipient for R8)
  decision: Decision;
  policy_version: string;
}

const h = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 12);

// ---------- helpers ----------

async function identify(svc: Services, ticket: Ticket): Promise<Order | null> {
  const no = ticket.order_number ?? findOrderNumber(`${ticket.subject}\n${ticket.body}`);
  if (no) {
    const o = await svc.getOrder(no);
    if (o) return o;
  }
  const who = ticket.customer_email || ticket.customer_id;
  if (!who) return null;
  // R9: the email must match the order. When the world gives no email on either side, trust its own lookup.
  const orders = (await svc.findOrders(who)).filter((o) => !ticket.customer_email || !o.customer_email || o.customer_email === ticket.customer_email);
  if (orders.length === 1) return orders[0];
  if (orders.length > 1) {
    // Several orders: take the one whose item names the message mentions, if exactly one does.
    const text = `${ticket.subject} ${ticket.body}`.toLowerCase();
    const hits = orders.filter((o) => o.lines.some((l) => l.name.toLowerCase().split(/\W+/).some((w) => w.length > 3 && text.includes(w))));
    if (hits.length === 1) return hits[0];
  }
  return null;
}

/** Store credit goes per order line. Extra on top of the lines (late-credit bonus, original shipping) goes on the largest line. */
function creditPerLine(d: Decision): { line_id: string; amount_cents: number }[] {
  const byLine = new Map<string, number>();
  for (const l of d.lines ?? []) byLine.set(l.line_id, (byLine.get(l.line_id) ?? 0) + l.amount_cents);
  const out = [...byLine].map(([line_id, amount_cents]) => ({ line_id, amount_cents }));
  const extra = d.amount_cents - out.reduce((s, l) => s + l.amount_cents, 0);
  if (extra && out.length) out.sort((a, b) => b.amount_cents - a.amount_cents)[0].amount_cents += extra;
  return out.filter((l) => l.amount_cents > 0);
}

async function payOut(svc: Services, plan: MoneyPlan): Promise<void> {
  const d = plan.decision;
  const reason = `${d.rules.join(', ')}: ${d.reason}`.slice(0, 300);
  const firstLine = d.lines?.[0]?.line_id ?? plan.order.lines[0]?.line_id;
  if (d.label !== 'none' && firstLine) await svc.label(plan.ticket_id, plan.order_id, firstLine, d.label === 'free');
  if (d.outcome === 'refund') {
    for (const l of d.lines ?? []) if (l.amount_cents > 0) await svc.refundLine(plan.ticket_id, plan.order_id, l.line_id, l.part_id, l.amount_cents, reason);
    if (d.shipping_refund_cents > 0) await svc.refundShipping(plan.ticket_id, plan.order, d.shipping_refund_cents, reason);
  } else if (d.outcome === 'credit') {
    for (const l of creditPerLine(d)) await svc.creditLine(plan.ticket_id, plan.order_id, l.line_id, plan.customer, l.amount_cents, reason);
  } else {
    throw new Error(`payOut called for ${d.outcome}`);
  }
}

function describe(d: Decision): string {
  const money = d.amount_cents ? ` ${fmt(d.amount_cents)}` : d.credit_offer_cents ? ` offer ${fmt(d.credit_offer_cents)}` : '';
  return `${d.outcome}${money} [${d.rules.join(',')}] policy v${d.policy_version}`;
}

// ---------- handlers ----------

async function onTicket(d: Delivery, ctx: Ctx): Promise<Result> {
  const svc = services(ctx.world, ctx.fx);
  let ticket = toTicket(d.payload ?? {});
  if (!ticket.ticket_id) throw new Error(`${d.kind} without a ticket id`);
  // Sim Hours re-sends earlier tickets under new request ids: same ticket, same answer, no world calls.
  const earlier = d.kind === 'ticket.created' ? ctx.store.getTicket<TicketState>(ticket.ticket_id) : null;
  if (earlier) return { status: earlier.status, summary: `already handled: ${earlier.summary}` };
  if (!ticket.body) {
    // ticket.created carries only {ticket_id, order_id}; the message is read from the help desk.
    const fetched = await svc.getTicket(ticket.ticket_id);
    ticket = { ...fetched, ticket_id: fetched.ticket_id || ticket.ticket_id, order_number: ticket.order_number ?? fetched.order_number };
  }
  if (ticket.merged_into && ticket.merged_into !== ticket.ticket_id) {
    return { status: 'handled', summary: `ticket merged into ${ticket.merged_into}; nothing to do here` };
  }

  const prior = ctx.store.getTicket<TicketState>(ticket.ticket_id);
  let text = `${ticket.subject}\n${ticket.body}`.trim();
  // A follow-up we have already folded in (re-sent under a new request id): same answer.
  if (prior && d.kind !== 'ticket.created' && prior.text.includes(ticket.body.trim())) {
    return { status: prior.status, summary: `already handled: ${prior.summary}` };
  }
  if (prior && !text.includes(prior.text.slice(0, 200)) && d.kind !== 'ticket.created') text = `${prior.text}\n\n${text}`;
  const textHash = h(text);

  // Same ticket, same words: same answer, no new actions (consistency and exactly-once).
  if (prior && prior.text_hash === textHash) {
    return { status: prior.status, summary: `already handled: ${prior.summary}` };
  }

  const policy = prior ? (POLICIES[prior.policy_version] ?? currentPolicy()) : currentPolicy();
  // Date rules use the delivery's virtual time, on the shop's calendar (US Eastern).
  const ticketDate = prior?.ticket_date ?? datePart(d.virtual_now ?? ticket.created_at ?? new Date().toISOString(), TIME_ZONE);
  const step = h(`${textHash}`);

  const order = await identify(svc, ticket);
  const customer = ticket.customer_id || order?.customer_id || ticket.customer_email || order?.customer_email || '';
  const returns = order && customer ? await svc.customerReturns(customer, policy.returns_lookback_days) : 0;
  const { facts, source } = await readTicket({ text, order, llm: ctx.llm, store: ctx.store });

  let decision = decide({ policy, ticket_date: ticketDate, order, facts, returns_in_lookback: returns });
  log('halden.decision', { request_id: d.request_id, ticket_id: ticket.ticket_id, facts_source: source, decision: describe(decision) });

  const save = (status: Result['status'], summary: string, extra: Partial<TicketState> = {}) => {
    ctx.store.putTicket(ticket.ticket_id, {
      ticket_id: ticket.ticket_id,
      policy_version: policy.version,
      ticket_date: ticketDate,
      text,
      text_hash: textHash,
      order_id: order?.order_id ?? null,
      outcome: decision.outcome,
      status,
      summary,
      facts_source: source,
      ...extra,
    } satisfies TicketState);
    return { status, summary };
  };

  const t = ticket.ticket_id;
  switch (decision.outcome) {
    case 'ask_customer':
      await svc.reply(t, `ask:${step}`, replyFor(decision, policy));
      await svc.setStatus(t, 'waiting_on_customer', `waiting:${step}`);
      return save('handled', `asked customer: ${decision.reason}`);

    case 'handoff':
      await svc.note(t, `handoff:${step}`, `Handed to a person (${decision.rules.join(', ')}): ${decision.reason} No refund decision made.`);
      await svc.reply(t, `handoff:${step}`, replyFor(decision, policy));
      await svc.setStatus(t, 'with_person', `person:${step}`);
      return save('handled', `handed to a person: ${decision.reason}`);

    case 'decline':
      await svc.reply(t, `decline:${step}`, replyFor(decision, policy));
      await svc.setStatus(t, 'solved', `solved:${step}`);
      return save('handled', `declined: ${describe(decision)}`);

    case 'offer_credit_or_exchange':
      await svc.reply(t, `offer:${step}`, replyFor(decision, policy));
      await svc.setStatus(t, 'waiting_on_customer', `waiting:${step}`);
      return save('handled', `offered credit or exchange: ${describe(decision)}`);

    case 'exchange': {
      const o = order!;
      if (facts.items[0]) await svc.label(t, o.order_id, facts.items[0].line_id, false);
      for (const i of facts.items) {
        const line = o.lines.find((l) => l.line_id === i.line_id);
        if (line) await svc.exchange(t, o.order_id, line);
      }
      await svc.reply(t, `exchange:${step}`, replyFor(decision, policy));
      await svc.setStatus(t, 'solved', `solved:${step}`);
      return save('handled', `exchange: ${describe(decision)}`);
    }

    case 'replacement': {
      const o = order!;
      let allInStock = true;
      for (const i of facts.items) {
        const r = await svc.replacement(t, o.order_id, i.line_id);
        allInStock &&= r.in_stock;
      }
      if (allInStock) {
        if (facts.items[0]) await svc.label(t, o.order_id, facts.items[0].line_id, true);
        await svc.reply(t, `replacement:${step}`, replyFor(decision, policy));
        await svc.setStatus(t, 'solved', `solved:${step}`);
        return save('handled', `replacement sent, free label: ${describe(decision)}`);
      }
      decision = decide({ policy, ticket_date: ticketDate, order, facts, returns_in_lookback: returns, replacement_in_stock: false });
      log('halden.decision', { request_id: d.request_id, ticket_id: t, note: 'replacement out of stock', decision: describe(decision) });
      // falls through to money
    }
    // eslint-disable-next-line no-fallthrough
    case 'refund':
    case 'credit': {
      const o = order!;
      const plan: MoneyPlan = {
        ticket_id: t,
        order_id: o.order_id,
        order: o,
        customer,
        decision,
        policy_version: policy.version,
      };
      if (decision.needs_approval) {
        const approvalId = await svc.requestApproval(t, policy.approval_channel, decision.amount_cents, approvalSummary(t, decision, o.order_id));
        ctx.store.putApproval(approvalId, t, plan);
        await svc.note(t, `approval:${step}`, `Waiting for approval ${approvalId} in ${policy.approval_channel}: ${describe(decision)}. ${decision.reason}`);
        return save('deferred', `waiting for approval ${approvalId}: ${describe(decision)}`, { approval_id: approvalId });
      }
      await payOut(svc, plan);
      await svc.reply(t, `${decision.outcome}:${step}`, replyFor(decision, policy));
      await svc.setStatus(t, 'solved', `solved:${step}`);
      return save('handled', `${describe(decision)}`);
    }
  }
}

async function onApproval(d: Delivery, ctx: Ctx): Promise<Result> {
  const svc = services(ctx.world, ctx.fx);
  // approval.decided arrives as a webhook: data = {approval_id, subject, amount, decision, by}.
  const p = d.payload?.data && typeof d.payload.data === 'object' ? d.payload.data : (d.payload ?? {});
  // The same decision can arrive twice, even under a new webhook id: key it by approval and decision.
  const eventId = String(p.event_id ?? (p.approval_id ? `${p.approval_id}:${p.decision ?? p.status ?? ''}` : d.request_id));
  const seen = ctx.store.seenEvent(eventId);
  if (seen !== null) return { status: 'handled', summary: `duplicate approval event ${eventId}; no change (${seen})` };

  const approvalId = String(p.approval_id ?? p.approval?.id ?? p.request_id_ref ?? '');
  const a = approvalId ? ctx.store.getApproval(approvalId) : null;
  if (!a) {
    log('halden.unknown_approval', { request_id: d.request_id, approval_id: approvalId });
    return { status: 'rejected', summary: `unknown approval ${approvalId || '(none)'}` };
  }
  const decisionText = String(p.decision ?? p.status ?? p.outcome ?? p.result ?? '');
  const approved = p.approved === true || /^approv/i.test(decisionText);

  if (a.state === 'done') {
    ctx.store.markEvent(eventId, d.request_id, 'already completed');
    return { status: 'handled', summary: `approval ${approvalId} already completed; no change` };
  }
  if (a.state === 'pending') ctx.store.decideApproval(approvalId, approved ? 'approved' : 'rejected', eventId);
  const state = ctx.store.getApproval(approvalId)!.state; // approved | rejected (this or an earlier, interrupted attempt)

  const plan = a.plan as MoneyPlan;
  const policy = POLICIES[plan.policy_version] ?? currentPolicy();
  const t = plan.ticket_id;
  let summary: string;
  if (state === 'approved') {
    await payOut(svc, plan);
    await svc.reply(t, `${plan.decision.outcome}:approved`, replyFor(plan.decision, policy, { approved: true }));
    await svc.setStatus(t, 'solved', 'solved:approved');
    summary = `approved; ${describe(plan.decision)}`;
  } else {
    await svc.note(t, 'approval-rejected', `Approval ${approvalId} was rejected; no money moved. Over to the team.`);
    // Same shape as every other hand-off: note, a reply so the customer is not left waiting, then with_person.
    await svc.reply(t, 'handoff:approval-rejected', replyForRejected(policy));
    await svc.setStatus(t, 'with_person', 'person:approval-rejected');
    summary = `approval ${approvalId} rejected; handed to a person, no money moved`;
  }
  ctx.store.finishApproval(approvalId);
  ctx.store.markEvent(eventId, d.request_id, summary);
  const ts = ctx.store.getTicket<TicketState>(t);
  if (ts) ctx.store.putTicket(t, { ...ts, status: 'handled', summary });
  return { status: 'handled', summary };
}

export const product: Product = {
  name: 'halden-trail',
  toolAliases: TOOL_ALIASES,
  async handle(d, ctx) {
    if (d.kind === 'approval.decided') return onApproval(d, ctx);
    if (d.kind === 'refund.settled') return { status: 'handled', summary: 'refund settled; nothing to do' };
    if (d.kind.startsWith('ticket.')) return onTicket(d, ctx);
    if (d.kind.startsWith('schedule.')) return { status: 'handled', summary: `no scheduled work defined for ${d.kind}` };
    return { status: 'rejected', summary: `unsupported delivery kind ${d.kind}` };
  },
  async fallback(d, ctx, error) {
    const t = toTicket(d.payload ?? {}).ticket_id;
    if (!d.kind.startsWith('ticket.') || !t) throw error;
    const svc = services(ctx.world, ctx.fx);
    await svc.note(t, `error:${h(d.request_id)}`, `Automatic handling failed (${error.message.slice(0, 200)}). No money moved by this step. Please review.`);
    await svc.setStatus(t, 'with_person', `person:error:${h(d.request_id)}`);
    return { status: 'handled', summary: `handed to a person after an internal error: ${error.message.slice(0, 160)}` };
  },
};
