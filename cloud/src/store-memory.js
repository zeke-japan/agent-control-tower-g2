'use strict';
// In-memory store with DynamoDB-like semantics (single table, pk/sk, conditional writes, atomic transactions).
// Used by automated tests and the local development server. Items are deep-copied on the way in and out.
const { evalConds, applyUpdate, ConditionFailed } = require('./conditions');

const key = (pk, sk) => `${pk}\u0000${sk}`;
const clone = (v) => (v === undefined || v === null ? v : JSON.parse(JSON.stringify(v)));

class MemoryStore {
  constructor() {
    this.items = new Map();
  }
  async get(pk, sk) {
    return clone(this.items.get(key(pk, sk)) || null);
  }
  async put(item, conds) {
    const cur = this.items.get(key(item.pk, item.sk)) || null;
    if (!evalConds(cur, conds)) throw new ConditionFailed(0);
    this.items.set(key(item.pk, item.sk), clone(item));
  }
  async update(pk, sk, spec, conds) {
    const cur = this.items.get(key(pk, sk)) || null;
    if (!evalConds(cur, conds)) throw new ConditionFailed(0);
    const next = applyUpdate(cur || { pk, sk }, spec);
    this.items.set(key(pk, sk), next);
    return clone(next);
  }
  async del(pk, sk, conds) {
    const cur = this.items.get(key(pk, sk)) || null;
    if (!evalConds(cur, conds)) throw new ConditionFailed(0);
    this.items.delete(key(pk, sk));
    return clone(cur);
  }
  async query(pk, prefix = '') {
    const out = [];
    for (const it of this.items.values()) if (it.pk === pk && String(it.sk).startsWith(prefix)) out.push(clone(it));
    return out.sort((a, b) => (a.sk < b.sk ? -1 : a.sk > b.sk ? 1 : 0));
  }
  // ops: [{ type: 'put'|'update'|'del'|'check', pk, sk, item?, spec?, conds? }] — all or nothing
  async transact(ops) {
    ops.forEach((op, i) => {
      const k = key(op.type === 'put' ? op.item.pk : op.pk, op.type === 'put' ? op.item.sk : op.sk);
      if (!evalConds(this.items.get(k) || null, op.conds)) throw new ConditionFailed(i);
    });
    for (const op of ops) {
      if (op.type === 'put') this.items.set(key(op.item.pk, op.item.sk), clone(op.item));
      else if (op.type === 'update') this.items.set(key(op.pk, op.sk), applyUpdate(this.items.get(key(op.pk, op.sk)) || { pk: op.pk, sk: op.sk }, op.spec));
      else if (op.type === 'del') this.items.delete(key(op.pk, op.sk));
    }
  }
  size() {
    return this.items.size;
  }
}
module.exports = { MemoryStore };
