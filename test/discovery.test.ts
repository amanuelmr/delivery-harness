import { test } from 'node:test';
import assert from 'node:assert/strict';
process.env.DATA_DIR ??= `${process.env.TMPDIR ?? '/tmp'}/harness-discovery-test`;
const { followUps } = await import('../src/pipeline.ts');

const people = [
  { id: 'rosa', role: 'head-of-customer-operations' },
  { id: 'tomas', role: 'finance-lead' },
  { id: 'ivy', role: 'support-team-lead' },
];
// Answers in the shape the real people gave (Halden attempt 2).
const answers = [
  { persona_id: 'ivy', answer: { reply: 'R2 Late returns. Unused items returned on day 31 to day 60 get store credit. After day 60, no return unless R3 applies.' } },
  { persona_id: 'ivy', answer: { reply: 'The day of delivery is day 0. R1 Return window. Unused items within 30 days get a full refund.' } },
  { persona_id: 'tomas', answer: { reply: 'R10 Approval. Any single refund above $250 waits for approval.' } },
  { persona_id: 'tomas', answer: { reply: "Ask me about approvals, limits, fees or repeat refunds and I'll give you the exact rule." } },
  { persona_id: 'ivy', answer: { reply: 'I can walk you through any return rule. Ask me about a specific one.' } },
];

test('asks the rule explainer about rules that were only mentioned or never named, up to the policy page', () => {
  const f = followUps(people, answers, '{"text":"Returns policy\\nR1 ...\\nR5 ...\\nR12 ..."}');
  const rules = f.filter((q) => q.persona_id === 'ivy').map((q) => q.question.match(/R\d+/)?.[0]);
  assert.deepEqual(rules, ['R3', 'R4', 'R5', 'R6', 'R7', 'R8', 'R9', 'R11', 'R12']);
});

test('without a policy page it probes two past the highest rule heard', () => {
  const rules = followUps(people, answers, '').filter((q) => /rule R\d+/.test(q.question)).map((q) => q.question.match(/R\d+/)?.[0]);
  assert.ok(rules.includes('R11') && rules.includes('R12') && !rules.includes('R13'), String(rules));
});

test('follows "ask me about" hints, one question per topic, and ignores "a specific one"', () => {
  const topics = followUps(people, answers, '').filter((q) => /exact rule for/.test(q.question)).map((q) => `${q.persona_id}:${q.question.match(/for (.+?), with/)?.[1]}`);
  assert.deepEqual(topics, ['tomas:approvals', 'tomas:limits', 'tomas:fees', 'tomas:repeat refunds']);
});

test('no answers, no follow-ups', () => {
  assert.deepEqual(followUps(people, [], ''), []);
});
