import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fitEnum } from '../engine/world.ts';

const REAL = ['open', 'pending', 'solved', 'closed']; // ticket status list in the factory-contract-check world

test('our status words map onto the world list', () => {
  assert.equal(fitEnum('with_person', REAL), 'pending');
  assert.equal(fitEnum('waiting_on_customer', REAL), 'pending');
  assert.equal(fitEnum('solved', REAL), 'solved');
});

test('values already allowed, unknown words and no list pass through', () => {
  assert.equal(fitEnum('closed', REAL), 'closed');
  assert.equal(fitEnum('whatever', REAL), 'whatever');
  assert.equal(fitEnum('with_person', undefined), 'with_person');
  assert.equal(fitEnum('with_person', ['with_person', 'pending']), 'with_person');
});

import { unwrap, WorldError } from '../engine/world.ts';

const env = (status: string, response: unknown) => ({ ok: true, data: { status, replayed: false, response, tool: 't' }, error: null, grade: null });

test('envelope ok returns the response', () => {
  assert.deepEqual(unwrap('t', env('ok', { a: 1 })), { a: 1 });
});

test('envelope unavailable (injected 503) throws a retryable error', () => {
  assert.throws(() => unwrap('helpdesk_reply', env('unavailable', { error: 'service_unavailable', status: 503 })), (e: unknown) => e instanceof WorldError && e.retryable);
});

test('a 5xx error body throws even without the unavailable status', () => {
  assert.throws(() => unwrap('t', env('ok', { error: 'service_unavailable', status: 503 })), (e: unknown) => e instanceof WorldError && e.retryable);
});

test('business errors such as out_of_stock are returned for the app to read', () => {
  assert.deepEqual(unwrap('payments_replacement', env('error', { error: 'out_of_stock', sku: 'x' })), { error: 'out_of_stock', sku: 'x' });
});

test('ok false is a non-retryable error unless it says unavailable', () => {
  assert.throws(() => unwrap('t', { ok: false, data: null, error: { code: 'invalid_args' }, grade: null }), (e: unknown) => e instanceof WorldError && !e.retryable);
});

test('a bare MCP error 0 or an internal "try again" error is retried; a business refusal is not', async () => {
  const { isTransient } = await import('../engine/world.ts');
  assert.ok(isTransient('helpdesk_get_ticket: MCP error 0: '));
  assert.ok(isTransient('{"code":"internal","message":"the call failed; try again or ask an operator"}'));
  assert.ok(!isTransient('{"code":"exceeds_remaining"}'));
  assert.ok(!isTransient('{"code":"ticket_merged"}'));
});
