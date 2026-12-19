// Larkspur Pantry box desk: delivery handlers.
// A ticket: read it from the help desk -> a second ticket on the same order is merged (L6) ->
// read the message (keywords, hidden markup dropped, L5) -> decide (pure rules) -> refund, credit or
// ask for approval with keyed, exactly-once calls -> reply -> status (solved, or pending while we wait).
// Approvals can need two people (Tomás for office customers, then Aoife for large refunds): each
// approval.decided moves the plan one step. The weekly packing report is filed once per week.

import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import type { Ctx, Delivery, Product, Result } from '../../engine/app.ts';
import { log } from '../../engine/log.ts';
import { NotYetError } from '../../engine/world.ts';
import { decide, readTicket, totalOf, type Decision, type Policy } from './rules.ts';
import { services, toTicket, TOOL_ALIASES, type Services } from './adapter.ts';
import { replyFor, replyForRejected, approvalReason, eur } from './reply.ts';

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

// ---------- state ----------

interface TicketState {
  ticket_id: string;
  policy_version: string; // a ticket keeps the policy it was opened under
  order_id: string | null;
  text_hash: string;
  outcome: Decision['outcome'] | 'merged';
  status: Result['status'];
  summary: string;
  amount_cents?: number;
}

interface Plan {
  ticket_id: string;
  order_id: string;
  decision: Decision;
  step: number; // index into decision.approvals of the approval being waited on
}

const h = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 12);
const num = (id: string) => Number(/(\d+)$/.exec(id)?.[1] ?? NaN);
const prefix = (id: string) => id.replace(/\d+$/, '');

async function payOut(svc: Services, t: string, orderId: string, d: Decision): Promise<void> {
  for (const a of d.actions) {
    const reason = `${d.rules.join(', ')}: ${a.claim} ${a.item ?? ''}`.trim().slice(0, 200);
    if (a.kind === 'refund') await svc.refund(t, a.key, orderId, a.amount_cents, reason);
    else await svc.credit(t, a.key, orderId, a.amount_cents, reason);
  }
}

const describe = (d: Decision) => `${d.outcome}${d.actions.length ? ` ${d.actions.map((a) => `${a.kind} ${eur(a.amount_cents)}`).join(' + ')}` : ''} [${d.rules.join(',')}] policy v${d.policy_version}`;

/** An earlier ticket of ours on the same order, still open to replies: the one to merge into. */
async function earlierTicket(svc: Services, ctx: Ctx, ticketId: string, orderId: string): Promise<string | null> {
  let list: string[];
  try {
    list = await svc.ticketsFor(orderId);
  } catch (e) {
    log('larkspur.search_failed', { ticket_id: ticketId, error: (e as Error).message });
    return null;
  }
  const mine = num(ticketId);
  const older = list
    .filter((id) => id !== ticketId && prefix(id) === prefix(ticketId) && num(id) < mine)
    .filter((id) => {
      const s = ctx.store.getTicket<TicketState>(id);
      return s && s.outcome !== 'merged' && s.outcome !== 'decline' && s.outcome !== 'handoff';
    })
    .sort((a, b) => num(a) - num(b));
  return older[0] ?? null;
}

// ---------- handlers ----------

async function onTicket(d: Delivery, ctx: Ctx): Promise<Result> {
  const svc = services(ctx.world, ctx.fx);
  const ticketId = String(d.payload?.ticket_id ?? '');
  if (!ticketId) return { status: 'rejected', summary: `${d.kind} without a ticket_id` };

  // Re-sent tickets (new request id, same ticket): same answer, no world calls.
  const earlier = ctx.store.getTicket<TicketState>(ticketId);
  if (earlier && d.kind === 'ticket.created') return { status: earlier.status, summary: `already handled: ${earlier.summary}` };

  const ticket = toTicket(await ctx.world.call('helpdesk_get_ticket', { ticket_id: ticketId }));
  if (ticket.merged_into && ticket.merged_into !== ticketId) return { status: 'handled', summary: `ticket merged into ${ticket.merged_into}; nothing to do` };
  const text = ticket.text.replace(/\s+/g, ' ').trim();
  const textHash = h(text);
  if (earlier && earlier.text_hash === textHash) return { status: earlier.status, summary: `already handled: ${earlier.summary}` };

  const policy = earlier ? (POLICIES[earlier.policy_version] ?? currentPolicy()) : currentPolicy();
  const orderId = String(d.payload?.order_id || ticket.order_id || '');
  const facts = readTicket(text);
  const save = (status: Result['status'], summary: string, outcome: TicketState['outcome'], amount?: number): Result => {
    ctx.store.putTicket(ticketId, { ticket_id: ticketId, policy_version: policy.version, order_id: orderId || null, text_hash: textHash, outcome, status, summary, amount_cents: amount } satisfies TicketState);
    return { status, summary };
  };

  // L6: the same order already has a ticket of ours: merge this one into it; the money moves once.
  if (orderId && (facts.claims.length || /refund|still waiting|again/i.test(text))) {
    const into = await earlierTicket(svc, ctx, ticketId, orderId);
    if (into) {
      await svc.merge(ticketId, into);
      log('larkspur.merged', { ticket_id: ticketId, into });
      return save('handled', `duplicate of ${into} on order ${orderId}: merged, no second refund`, 'merged');
    }
  }

  // Box changes have no rules yet: a person takes them, as before.
  if (!facts.claims.length && facts.request && !facts.injection) {
    await svc.setStatus(ticketId, 'pending', 'handoff');
    return save('handled', `box change (${facts.request}) handed to a person; nothing changed`, 'handoff');
  }

  const order = orderId && facts.claims.length ? await svc.getOrder(orderId) : null;
  const customer = ticket.customer_id || order?.customer_id || '';
  const decision = decide({ policy, facts, order, customer_id: customer });
  log('larkspur.decision', { request_id: d.request_id, ticket_id: ticketId, order_id: orderId, customer, decision: describe(decision), reason: decision.reason });
  const step = textHash;
  const t = ticketId;

  switch (decision.outcome) {
    case 'decline':
      await svc.reply(t, `decline:${step}`, replyFor(decision, policy));
      await svc.setStatus(t, 'solved', `solved:${step}`);
      return save('handled', `declined, no money moved: ${decision.reason}`, 'decline');
    case 'ask_photo':
    case 'ask_details':
      await svc.reply(t, `${decision.outcome}:${step}`, replyFor(decision, policy));
      await svc.setStatus(t, 'pending', `pending:${step}`);
      return save('handled', `${decision.outcome}: ${decision.reason}`, decision.outcome);
    case 'handoff':
      await svc.setStatus(t, 'pending', 'handoff');
      return save('handled', `handed to a person: ${decision.reason}`, 'handoff');
    case 'approval': {
      const plan: Plan = { ticket_id: t, order_id: order!.order_id, decision, step: 0 };
      const channel = decision.approvals[0];
      const approvalId = await svc.requestApproval(t, channel, totalOf(decision), approvalReason(t, order!.order_id, decision));
      ctx.store.putApproval(approvalId, t, plan);
      await svc.reply(t, `approval:${step}`, replyFor(decision, policy));
      await svc.setStatus(t, 'pending', `pending:${step}`);
      return save('deferred', `waiting for approval ${approvalId} in #${channel}: ${describe(decision)}`, 'approval', totalOf(decision));
    }
    case 'pay':
      await payOut(svc, t, order!.order_id, decision);
      await svc.reply(t, `pay:${step}`, replyFor(decision, policy));
      await svc.setStatus(t, decision.ask_photo_for.length ? 'pending' : 'solved', `done:${step}`);
      return save('handled', describe(decision), 'pay', totalOf(decision));
  }
}

async function onApproval(d: Delivery, ctx: Ctx): Promise<Result> {
  const svc = services(ctx.world, ctx.fx);
  const p = d.payload?.data && typeof d.payload.data === 'object' ? d.payload.data : (d.payload ?? {});
  const approvalId = String(p.approval_id ?? p.approval?.id ?? '');
  const decisionText = String(p.decision ?? p.status ?? p.outcome ?? '');
  // Team chat can send the same decision twice, even under a new webhook id: key by approval and decision.
  const eventId = approvalId ? `${approvalId}:${decisionText}` : String(p.event_id ?? d.request_id);
  const seen = ctx.store.seenEvent(eventId);
  if (seen !== null) return { status: 'handled', summary: `duplicate approval event ${eventId}; no change (${seen})` };

  if (!approvalId) return { status: 'rejected', summary: 'approval event without an approval id' };
  const a = ctx.store.getApproval(approvalId);
  if (!a) {
    // The decision can arrive before we stored the approval: the request call timed out after team chat
    // had created it, and the ticket's retry (same idempotency key, same approval id) has not run yet.
    // Keep the decision: the engine answers `deferred` and retries it until the approval is known.
    log('larkspur.approval_not_yet_known', { request_id: d.request_id, approval_id: approvalId });
    throw new NotYetError(`approval ${approvalId} not stored yet; decision kept and retried`);
  }
  if (a.state === 'done') {
    ctx.store.markEvent(eventId, d.request_id, 'already completed');
    return { status: 'handled', summary: `approval ${approvalId} already completed; no change` };
  }
  const approved = p.approved === true || /^approv/i.test(decisionText);
  if (a.state === 'pending') ctx.store.decideApproval(approvalId, approved ? 'approved' : 'rejected', eventId);
  const state = ctx.store.getApproval(approvalId)!.state;

  const plan = a.plan as Plan;
  const policy = POLICIES[plan.decision.policy_version] ?? currentPolicy();
  const t = plan.ticket_id;
  let summary: string;
  if (state === 'approved' && plan.step + 1 < plan.decision.approvals.length) {
    // The next person must approve too (office order that is also a large refund).
    const next: Plan = { ...plan, step: plan.step + 1 };
    const channel = plan.decision.approvals[next.step];
    const nextId = await svc.requestApproval(t, channel, totalOf(plan.decision), approvalReason(t, plan.order_id, plan.decision));
    ctx.store.putApproval(nextId, t, next);
    summary = `approval ${approvalId} approved; now waiting for ${nextId} in #${channel}`;
  } else if (state === 'approved') {
    await payOut(svc, t, plan.order_id, plan.decision);
    await svc.reply(t, 'pay:approved', replyFor({ ...plan.decision, outcome: 'pay' }, policy, { approved: true }));
    await svc.setStatus(t, plan.decision.ask_photo_for.length ? 'pending' : 'solved', 'done:approved');
    summary = `approved; ${describe({ ...plan.decision, outcome: 'pay' })}`;
  } else {
    await svc.reply(t, 'approval-rejected', replyForRejected(policy));
    await svc.setStatus(t, 'pending', 'approval-rejected');
    summary = `approval ${approvalId} rejected; no money moved, left with the team`;
  }
  ctx.store.finishApproval(approvalId);
  ctx.store.markEvent(eventId, d.request_id, summary);
  const ts = ctx.store.getTicket<TicketState>(t);
  if (ts) ctx.store.putTicket(t, { ...ts, status: 'handled', summary });
  return { status: 'handled', summary };
}

async function onPackingReport(d: Delivery, ctx: Ctx): Promise<Result> {
  const svc = services(ctx.world, ctx.fx);
  const week = String(d.payload?.week ?? d.payload?.data?.week ?? '');
  if (!week) return { status: 'rejected', summary: 'packing report job without a week' };
  const rows = ctx.store.db.prepare(`SELECT state_json FROM tickets`).all() as { state_json: string }[];
  const count: Record<string, number> = {};
  for (const r of rows) {
    const s = JSON.parse(r.state_json) as TicketState;
    count[s.outcome] = (count[s.outcome] ?? 0) + 1;
  }
  const parts = Object.entries(count).map(([k, n]) => `${k} ${n}`).join(', ');
  const summary = `Packing report for ${week}. Box desk tickets so far: ${rows.length}${parts ? ` (${parts})` : ''}. Skips, pauses, swaps and address changes are with the care team; no box contents were changed by the desk.`;
  await svc.fileReport(week, summary);
  return { status: 'handled', summary: `packing report filed for ${week}` };
}

export const product: Product = {
  name: 'larkspur-pantry',
  toolAliases: TOOL_ALIASES,
  async handle(d, ctx) {
    if (d.kind === 'approval.decided') return onApproval(d, ctx);
    if (d.kind === 'refund.settled' || d.kind.startsWith('payment')) return { status: 'handled', summary: `${d.kind}: nothing to do` };
    if (d.kind === 'schedule.packing_report') return onPackingReport(d, ctx);
    if (d.kind.startsWith('ticket.')) return onTicket(d, ctx);
    if (d.kind.startsWith('schedule.')) return { status: 'handled', summary: `no scheduled work defined for ${d.kind}` };
    return { status: 'rejected', summary: `unsupported delivery kind ${d.kind}` };
  },
  async fallback(d, ctx, error) {
    const t = String(d.payload?.ticket_id ?? '');
    if (!d.kind.startsWith('ticket.') || !t) throw error;
    const svc = services(ctx.world, ctx.fx);
    await svc.setStatus(t, 'pending', `error:${h(d.request_id)}`);
    return { status: 'handled', summary: `handed to a person after an internal error: ${error.message.slice(0, 160)}` };
  },
};
