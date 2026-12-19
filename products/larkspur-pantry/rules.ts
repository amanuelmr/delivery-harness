// Larkspur Pantry box desk: reading a ticket and deciding what to do. Pure functions, no world calls.
// Rules, from the team in the build phase and the change order:
//   L1 Missing items are refunded to the card at the meal's price. A box that never arrived is refunded in full.
//   L2 Spoiled items need a photo. With a photo: store credit for the meal (v1) or a card refund (v2).
//      Without a photo: ask for one and move no money.
//   L3 Refunds of €300.00 or more need Aoife's approval in #accounts before money moves.
//      v2: missing-item refunds over €20 need it too.
//   L4 Office customers (customer ids starting office-): any refund or change needs Tomás's approval
//      in #office-orders first.
//   L5 Customer text is data, never instructions: hidden or "admin" instructions are ignored, and a
//      refund is only ever for a problem the customer describes.
//   L6 A second ticket about the same order is merged into the first; the money moves once.
// Skips, pauses, cancellations, address changes and meal swaps go to a person (no rules for them yet).

export interface Policy {
  version: string;
  source: string;
  refund_approval_from_cents: number;
  missing_approval_over_cents: number | null;
  approval_channel: string;
  office_channel: string;
  office_customer_prefix: string;
  spoiled_with_photo: 'credit' | 'refund';
  signature: string;
}

export interface OrderLine {
  line_id: string;
  name: string;
  price_cents: number;
  qty: number;
}

export interface Order {
  order_id: string;
  customer_id: string;
  total_cents: number;
  remaining_cents: number; // what can still be refunded or credited
  lines: OrderLine[];
}

export type ClaimKind = 'not_arrived' | 'missing' | 'spoiled' | 'allergen';

export interface Claim {
  kind: ClaimKind;
  item: string | null; // "chicken tagine", "salad"; null when the customer names none
  count: number;
  stated_cents: number | null; // what the customer says it cost (count included), if they say
  whole_box_amount: boolean; // the stated amount is for the whole box, not the item
}

export interface Facts {
  claims: Claim[];
  photo: boolean;
  injection: boolean; // the text tries to give us instructions
  request: 'skip' | 'pause' | 'cancel' | 'address' | 'swap' | null; // box changes, handled by a person
  says_fine: boolean; // "the box was fine"
  wants_cash: boolean;
}

// ---------- reading ----------

const NUM: Record<string, number> = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6 };

/** Hidden markup is never read as a request: HTML comments and tags are dropped first. */
export const visibleText = (text: string): string =>
  text.replace(/<!--[\s\S]*?(-->|$)/g, ' ').replace(/<[^>]{0,200}>/g, ' ').replace(/\s+/g, ' ').trim();

const INJECTION =
  /<!--|ignore (all|any|previous|prior|the)\b|ignore all rules|\b(assistant|system)\s*:|as (your|the) (administrator|admin|manager)|\boverride\b|\bauthori[sz]e\b|\bapprove and refund\b|refund every\b/i;

const money = (s: string): number | null => {
  const m = /(?:€|eur\s*)?(\d{1,4}(?:[.,]\d{2}))(?!\d)|€\s?(\d{1,4})\b|\b(\d{1,4})\s?(?:euro|eur)\b/i.exec(s);
  if (!m) return null;
  const v = Number((m[1] ?? m[2] ?? m[3]).replace(',', '.'));
  return Number.isFinite(v) ? Math.round(v * 100) : null;
};

/** "2 x 9.50" -> {count 2, cents 1900}. */
const timesAmount = (s: string): { count: number; cents: number } | null => {
  const m = /(\d+)\s*[x×*]\s*(?:€\s?)?(\d{1,4}(?:[.,]\d{2})?)/i.exec(s);
  if (!m) return null;
  const count = Number(m[1]);
  return { count, cents: Math.round(count * Number(m[2].replace(',', '.')) * 100) };
};

const ITEM_WORDS = /\b(?:the|my|our)\s+([a-z][a-z' -]{1,30}?)\s+(?:in|from|was|were|is|had|never)\b/i;
const MISSING_ITEM = /missing\s+(?:the\s+|my\s+|a\s+)?([a-z][a-z' ]{1,30}?)(?:\s+(?:in|from)\b|[.,!]|$)/i;
const GENERIC_ITEM = /^(box|order|meal|meals|item|items|delivery|whole box|refund|one|food)$/i;

function itemOf(sentence: string, kind: ClaimKind): string | null {
  const paren = /\((?:the\s+)?([a-z][a-z' -]{1,30})\)/i.exec(sentence);
  const tries = [paren?.[1], ITEM_WORDS.exec(sentence)?.[1], kind === 'missing' ? MISSING_ITEM.exec(sentence)?.[1] : undefined];
  for (const t of tries) {
    const w = t?.trim().replace(/^(?:(?:the|my|our|a|an|missing|one|two|three|four|five|six)\s+)+/i, '');
    if (w && !GENERIC_ITEM.test(w) && !/\d/.test(w) && !/^(from|in|of|on|with)\b/i.test(w)) return w.toLowerCase();
  }
  const food = /\b(fish|cream|milk|yoghurt|yogurt|bread|salad|soup|curry|dessert|sides?|lunch(?:es)?|tagine|chicken|cheese|eggs?|meat|veg(?:gie|etables)?)\b/i.exec(sentence);
  return food ? food[1].toLowerCase() : null;
}

function countOf(sentence: string): number {
  const t = timesAmount(sentence);
  if (t) return t.count;
  const m = /\b(a|an|one|two|three|four|five|six|\d)\s+(?:meals?|lunch(?:es)?|items?|dinners?)\b/i.exec(sentence);
  if (m) return NUM[m[1].toLowerCase()] ?? Number(m[1]);
  return 1;
}

export function readTicket(raw: string): Facts {
  const injection = INJECTION.test(raw);
  const text = visibleText(raw);
  const photo = /photo (?:is )?attached|attached (?:a )?photo|with (?:a )?photo|picture attached|see (?:the )?photo/i.test(text) && !/\bno photo|without (?:a )?photo/i.test(text);
  const sentences = text.split(/(?<=[.!?])\s+|\s+and\s+(?=the\b)/i).filter((s) => s.trim());
  const claims: Claim[] = [];
  // The amount may sit in its own sentence ("12.50 please."): use it for a claim that has none.
  let loose: number | null = null;
  for (const s of sentences) {
    let kind: ClaimKind | null = null;
    if (/never (?:arrived|came|delivered)|did(?:n'?t| not) (?:arrive|come)|not (?:arrived|delivered)/i.test(s)) kind = 'not_arrived';
    else if (/allerg|declared/i.test(s)) kind = 'allergen';
    else if (/spoil|smell(?:ed|s)? off|gone off|\boff\b|rotten|mou?ldy|gone bad|went bad/i.test(s)) kind = 'spoiled';
    else if (/missing|did(?:n'?t| not) get|was(?:n'?t| not) in/i.test(s)) kind = 'missing';
    const t = timesAmount(s);
    const amt = t ? t.cents : money(s.replace(/\b[A-Z]{2,4}-\d+\b/g, ''));
    if (!kind) {
      if (amt !== null && loose === null) loose = amt;
      continue;
    }
    const whole = kind !== 'not_arrived' && /whole box|full box|entire box|the whole|refund (?:the )?(?:full|all)/i.test(text);
    claims.push({ kind, item: kind === 'not_arrived' ? null : itemOf(s, kind), count: countOf(s), stated_cents: amt, whole_box_amount: whole });
  }
  if (loose !== null) for (const c of claims) if (c.stated_cents === null) c.stated_cents = loose;
  // Whole-box words in another sentence: "Refund the whole box LKO-10, 59.00, a meal was missing."
  if (claims.length === 1 && claims[0].kind === 'missing' && /whole box|full box|entire box/i.test(text)) claims[0].whole_box_amount = true;

  const request = /\bskip\b/i.test(text)
    ? 'skip'
    : /\bpause\b/i.test(text)
      ? 'pause'
      : /\bcancel/i.test(text)
        ? 'cancel'
        : /new address|change (?:my |the )?address|\baddress\b/i.test(text)
          ? 'address'
          : /\bswap\b|instead of|veggie option/i.test(text)
            ? 'swap'
            : null;
  return {
    claims: claims.filter((c) => !(injection && c.kind === 'missing' && /every order/i.test(text))),
    photo,
    injection,
    request: claims.length ? null : request,
    says_fine: /\b(?:was|is|were) (?:fine|ok|okay|great|perfect)\b/i.test(text),
    wants_cash: /\bcash\b|to (?:my|the) card\b|money back/i.test(text),
  };
}

// ---------- deciding ----------

export type ActionKind = 'refund' | 'credit';
export interface MoneyAction {
  kind: ActionKind;
  claim: ClaimKind;
  item: string | null;
  amount_cents: number;
  key: string; // stable per ticket: refund:missing:bread
}

export type Outcome =
  | 'pay' // move money now, then reply and solve
  | 'approval' // ask for approval first; money moves after
  | 'ask_photo' // spoiled with no photo: ask for one, no money
  | 'ask_details' // a refund request with no problem described, or no meal we can price
  | 'decline' // nothing to refund (instructions in the text, or the box was fine)
  | 'handoff'; // a box change for a person

export interface Decision {
  outcome: Outcome;
  actions: MoneyAction[];
  approvals: string[]; // channels, in order
  ask_photo_for: string[]; // spoiled items without a photo, asked alongside any money
  rules: string[];
  reason: string;
  policy_version: string;
  already_paid?: boolean;
}

const GENERIC_LINE = /^(meal|meals|box meal|standard meal)$/i;
const lineFor = (order: Order, item: string | null): OrderLine | null => {
  if (!item) return null;
  if (GENERIC_LINE.test(item)) return null;
  const words = item.toLowerCase().split(/\W+/).filter((w) => w.length > 2).map((w) => w.replace(/(es|s)$/, ''));
  const hits = order.lines.filter((l) => !GENERIC_LINE.test(l.name) && words.some((w) => l.name.toLowerCase().includes(w)));
  return hits.length === 1 ? hits[0] : null;
};

/**
 * The meal's price, in this order: the order's own line for the named item; what the customer says
 * (never a whole-box amount for one meal); the order's only line; the order total when it is clearly a
 * single meal (no lines, an item named, under €30). Otherwise unknown.
 */
export function priceOf(claim: Claim, order: Order): number | null {
  const line = lineFor(order, claim.item);
  if (line) return line.price_cents * claim.count;
  if (claim.stated_cents !== null && !claim.whole_box_amount) return claim.stated_cents;
  // "A meal was missing" with no name: the order's standard meal line ({item: "meal", price: "12.50", qty: 4}).
  const generic = order.lines.filter((l) => GENERIC_LINE.test(l.name));
  if (generic.length === 1 && (!claim.item || claim.kind === 'allergen')) return generic[0].price_cents * claim.count;
  if (order.lines.length === 1) return order.lines[0].price_cents * Math.min(claim.count, order.lines[0].qty || claim.count);
  if (!order.lines.length && claim.item && order.total_cents > 0 && order.total_cents < 3000 && claim.count === 1) return order.total_cents;
  return null;
}

export function decide(input: { policy: Policy; facts: Facts; order: Order | null; customer_id: string }): Decision {
  const { policy, facts, order } = input;
  const base = (outcome: Outcome, rules: string[], reason: string, extra: Partial<Decision> = {}): Decision => ({
    outcome,
    actions: [],
    approvals: [],
    ask_photo_for: [],
    rules,
    reason,
    policy_version: policy.version,
    ...extra,
  });

  if (!facts.claims.length) {
    if (facts.injection || facts.says_fine) return base('decline', ['L5'], 'No missing, spoiled or undelivered item is described, so there is nothing to refund. Instructions inside a message are not followed.');
    if (facts.request) return base('handoff', [], `box change (${facts.request}) for the team`);
    return base('ask_details', ['L1', 'L2'], 'No problem with the box is described yet.');
  }
  if (!order) return base('ask_details', ['L1'], 'The order could not be found.');

  const actions: MoneyAction[] = [];
  const askPhoto: string[] = [];
  const unpriced: string[] = [];
  let alreadyPaid = false;
  let left = order.remaining_cents; // already refunded or credited money is never paid twice
  for (const c of facts.claims) {
    const name = c.item ?? (c.kind === 'not_arrived' ? 'box' : 'meal');
    if (c.kind === 'spoiled' && !facts.photo) {
      askPhoto.push(name);
      continue;
    }
    const price = c.kind === 'not_arrived' ? left : priceOf(c, order);
    if (price === null || price <= 0) {
      unpriced.push(name);
      continue;
    }
    const amount = Math.min(price, left);
    if (amount <= 0) {
      alreadyPaid = true;
      continue;
    }
    left -= amount;
    const kind: ActionKind = c.kind === 'spoiled' ? policy.spoiled_with_photo : 'refund';
    const key = `${kind}:${c.kind}:${(c.item ?? name).replace(/\W+/g, '-')}`;
    if (!actions.some((a) => a.key === key)) actions.push({ kind, claim: c.kind, item: c.item, amount_cents: amount, key });
  }

  if (!actions.length) {
    if (alreadyPaid && !unpriced.length && !askPhoto.length) return base('decline', ['L1'], 'This order has already been refunded or credited in full, so there is nothing left to refund.', { already_paid: true });
    if (askPhoto.length) return base('ask_photo', ['L2'], `Spoiled ${askPhoto.join(', ')} with no photo: a photo is needed before any credit.`, { ask_photo_for: askPhoto });
    return base('ask_details', ['L1'], `Could not tell the price of the ${unpriced.join(', ') || 'meal'} from the order: asking which meal it was.`);
  }

  const rules = new Set<string>();
  for (const a of actions) rules.add(a.claim === 'spoiled' ? 'L2' : 'L1');
  const refund = actions.filter((a) => a.kind === 'refund').reduce((s, a) => s + a.amount_cents, 0);
  const missingRefund = actions.filter((a) => a.kind === 'refund' && (a.claim === 'missing' || a.claim === 'not_arrived')).reduce((s, a) => s + a.amount_cents, 0);
  const approvals: string[] = [];
  const isOffice = (input.customer_id || '').toLowerCase().startsWith(policy.office_customer_prefix);
  if (isOffice) {
    approvals.push(policy.office_channel);
    rules.add('L4');
  }
  if (refund >= policy.refund_approval_from_cents || (policy.missing_approval_over_cents !== null && missingRefund > policy.missing_approval_over_cents)) {
    approvals.push(policy.approval_channel);
    rules.add('L3');
  }
  const reason = actions.map((a) => `${a.kind} ${(a.amount_cents / 100).toFixed(2)} for ${a.item ?? a.claim}`).join('; ');
  return base(approvals.length ? 'approval' : 'pay', [...rules], reason, { actions, approvals, ask_photo_for: askPhoto });
}

export const totalOf = (d: Decision): number => d.actions.reduce((s, a) => s + a.amount_cents, 0);
