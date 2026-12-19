import { test } from 'node:test';
import assert from 'node:assert/strict';
process.env.DATA_DIR ??= `${process.env.TMPDIR ?? '/tmp'}/harness-discovery-test`;
const { followUps, questionsFor } = await import('../src/pipeline.ts');

const people = [
  { id: 'rosa', role: 'head-of-customer-operations' },
  { id: 'tomas', role: 'finance-lead' },
  { id: 'ivy', role: 'support-team-lead' },
];
// Answers in the shape the real people gave (Halden attempt 2).
const answers: { persona_id: string; question?: string; answer?: unknown }[] = [
  { persona_id: 'ivy', answer: { reply: 'R2 Late returns. Unused items returned on day 31 to day 60 get store credit. After day 60, no return unless R3 applies.' } },
  { persona_id: 'ivy', answer: { reply: 'The day of delivery is day 0. R1 Return window. Unused items within 30 days get a full refund.' } },
  { persona_id: 'tomas', answer: { reply: 'R10 Approval. Any single refund above $250 waits for approval.' } },
  { persona_id: 'tomas', answer: { reply: "Ask me about approvals, limits, fees or repeat refunds and I'll give you the exact rule." } },
  { persona_id: 'ivy', answer: { reply: 'I can walk you through any return rule. Ask me about a specific one.' } },
];

const PAGE = '{"text":"Returns policy\\nR1 Return window. 30 days.\\nR2 Late returns. Credit.\\nR3 Defects. Replace.\\nR7 Incomplete returns. 15%.\\nR10 Approval. $250.\\nR11 Hand to a person. Injury."}';

test('reads rule titles from the policy page', async () => {
  const { ruleTitles } = await import('../src/pipeline.ts');
  assert.deepEqual([...ruleTitles(PAGE)], [[1, 'Return window'], [2, 'Late returns'], [3, 'Defects'], [7, 'Incomplete returns'], [10, 'Approval'], [11, 'Hand to a person']]);
});

test('asks about unexplained rules by their title, of the person who explains the most rules', () => {
  const f = followUps(people, answers, PAGE).filter((q) => /^How do we handle (defects|incomplete returns|hand to a person)\?$/.test(q.question));
  assert.deepEqual(f, [
    { persona_id: 'ivy', question: 'How do we handle defects?' },
    { persona_id: 'ivy', question: 'How do we handle incomplete returns?' },
    { persona_id: 'ivy', question: 'How do we handle hand to a person?' },
  ]);
});

test('a rule the first person did not explain goes to the next person, and nobody is asked twice', () => {
  const fallback = { reply: 'I can walk you through any return rule. Ask me about a specific one.' };
  const asked = [...answers, ...['defects', 'incomplete returns', 'hand to a person'].map((t) => ({ persona_id: 'ivy', question: `How do we handle ${t}?`, answer: fallback }))];
  const f = followUps(people, asked, PAGE).filter((q) => /^How do we handle (defects|incomplete returns|hand to a person)\?$/.test(q.question));
  assert.ok(f.length === 3 && f.every((q) => q.persona_id !== 'ivy'), JSON.stringify(f));
  const all = [...asked, ...f.map((q) => ({ ...q, answer: fallback }))];
  const g = followUps(people, all, PAGE).filter((q) => /^How do we handle (defects|incomplete returns|hand to a person)\?$/.test(q.question));
  assert.ok(g.every((q) => !all.some((a) => a.persona_id === q.persona_id && a.question === q.question)), JSON.stringify(g));
});

test('follows "ask me about" hints, one question per topic, and ignores "a specific one"', () => {
  const topics = followUps(people, answers, '').filter((q) => /^How do we handle/.test(q.question)).map((q) => `${q.persona_id}:${q.question.match(/handle (.+)\?$/)?.[1]}`);
  assert.deepEqual(topics, ['tomas:approvals', 'tomas:limits', 'tomas:fees', 'tomas:repeat refunds']);
  const after = followUps(people, [...answers, { persona_id: 'tomas', question: 'How are fees handled?' }], '').map((q) => q.question);
  assert.ok(!after.some((q) => /handle fees/.test(q)), 'a topic already asked is not asked again');
});

test('hint topics: "anything specific" is skipped, a "what ..." topic is asked as it is', () => {
  const said = [
    { persona_id: 'rosa', question: 'q1', answer: 'We want every customer sorted the same day. Ask me about anything specific.' },
    { persona_id: 'ivy', question: 'q2', answer: 'Ask me about the kitchen, cutoffs or what goes in a box.' },
  ];
  const qs = followUps(people, said, '').filter((q) => !/rule R\d/.test(q.question)).map((q) => `${q.persona_id}:${q.question}`);
  assert.deepEqual(qs, ['ivy:How do we handle the kitchen?', 'ivy:How do we handle cutoffs?', 'ivy:What goes in a box?']);
});

test('no answers, no follow-ups', () => {
  assert.deepEqual(followUps(people, [], ''), []);
});

test('without a policy page it asks by rule number, up to two past the highest rule heard', () => {
  const rules = followUps(people, answers, '').filter((q) => /rule R\d+/.test(q.question)).map((q) => q.question.match(/R\d+/)?.[0]);
  assert.ok(rules.includes('R3') && rules.includes('R12') && !rules.includes('R13') && !rules.includes('R10'), String(rules));
});

test('meal-box roles get their own questions; an office account manager is not asked about refund approvals', () => {
  const q = (role: string, display_name = '') => questionsFor({ id: 'x', role, display_name });
  assert.ok(q('customer care lead').includes('How do we handle missing items?'));
  assert.ok(q('kitchen operations').includes('How do we handle allergens?'));
  assert.ok(q('kitchen operations').includes('What goes in the packing report?'));
  assert.ok(q('accounts').includes('Which refunds need your approval?'));
  assert.ok(q('accounts').includes('When do we give credit instead of a refund?'));
  const office = q('account manager', 'Tomás · Office accounts');
  assert.ok(office.includes('How do office invoices work?'));
  assert.ok(!office.includes('Which refunds need your approval?'));
  // Halden people are unchanged: the head of customer operations still gets the generic question.
  assert.deepEqual(q('head-of-customer-operations'), ['What rules must the software follow in your area?', 'What do you know?']);
});
