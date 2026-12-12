'use strict';
// DynamoStore error mapping with a fake client: condition failures map to ConditionFailed (never retried);
// transient write conflicts are retried and then surface as errors (never as a condition failure).
const test = require('node:test');
const assert = require('node:assert/strict');
const { DynamoStore } = require('../src/store-dynamo');
const { ConditionFailed } = require('../src/conditions');

const err = (name, extra = {}) => Object.assign(new Error(name), { name }, extra);
function store(script) {
  const calls = [];
  const client = { send: async (cmd) => { calls.push(cmd.constructor.name); const next = script.shift(); if (next instanceof Error) throw next; return next || {}; } };
  const commands = Object.fromEntries(['GetCommand', 'PutCommand', 'UpdateCommand', 'DeleteCommand', 'QueryCommand', 'TransactWriteCommand'].map((n) => [n, { [n]: class { constructor(p) { this.params = p; } } }[n]]));
  return { s: new DynamoStore({ table: 't', client, commands, retries: 3, backoffMs: 1 }), calls };
}
test('TransactionConflictException on a plain update is retried, then succeeds', async () => {
  const { s, calls } = store([err('TransactionConflictException'), err('TransactionConflictException'), { Attributes: { ok: 1 } }]);
  assert.deepEqual(await s.update('p', 's', { set: { a: 1 } }, [['a', 'exists']]), { ok: 1 });
  assert.equal(calls.length, 3);
});
test('a transaction cancelled only by TransactionConflict is retried; persistent conflict is an error, not a condition failure', async () => {
  const conflict = () => err('TransactionCanceledException', { CancellationReasons: [{ Code: 'None' }, { Code: 'TransactionConflict' }] });
  const ok = store([conflict(), {}]);
  await ok.s.transact([{ type: 'update', pk: 'p', sk: 's', spec: { set: { a: 1 } }, conds: [] }]);
  assert.equal(ok.calls.length, 2);
  const bad = store([conflict(), conflict(), conflict(), conflict()]);
  await assert.rejects(bad.s.transact([{ type: 'update', pk: 'p', sk: 's', spec: { set: { a: 1 } }, conds: [] }]), (e) => !(e instanceof ConditionFailed) && e.name === 'TransactionCanceledException');
  assert.equal(bad.calls.length, 4);
});
test('condition failures are mapped with their index and never retried', async () => {
  const a = store([err('ConditionalCheckFailedException')]);
  await assert.rejects(a.s.update('p', 's', { set: { a: 1 } }, [['a', 'exists']]), (e) => e instanceof ConditionFailed && e.index === 0);
  assert.equal(a.calls.length, 1);
  const b = store([err('TransactionCanceledException', { CancellationReasons: [{ Code: 'None' }, { Code: 'ConditionalCheckFailed' }] })]);
  await assert.rejects(b.s.transact([]), (e) => e instanceof ConditionFailed && e.index === 1);
  assert.equal(b.calls.length, 1);
  const c = store([err('ProvisionedThroughputExceededException')]);
  await assert.rejects(c.s.get('p', 's'), (e) => e.name === 'ProvisionedThroughputExceededException');
  assert.equal(c.calls.length, 1);
});
