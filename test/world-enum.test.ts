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
