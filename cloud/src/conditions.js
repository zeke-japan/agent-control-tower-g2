'use strict';
// Declarative conditions shared by the in-memory store (tests, local server) and the DynamoDB store (AWS).
// A condition list is ANDed: [[attr, op, value], ...]
//   ops: exists | not_exists | = | <> | < | <= | > | >= | in (value: array) | begins (value: string prefix)
// Keeping both stores on one declarative form means the first-come rules tested locally are the ones sent to DynamoDB.
const OPS = new Set(['exists', 'not_exists', '=', '<>', '<', '<=', '>', '>=', 'in', 'begins']);

function check(conds) {
  for (const c of conds || []) {
    if (!Array.isArray(c) || typeof c[0] !== 'string' || !OPS.has(c[1])) throw new Error(`bad condition: ${JSON.stringify(c)}`);
    if (c[1] === 'in' && !Array.isArray(c[2])) throw new Error('in needs array');
  }
}

function evalConds(item, conds) {
  check(conds);
  for (const [a, op, v] of conds || []) {
    const has = item !== null && item !== undefined && Object.prototype.hasOwnProperty.call(item, a);
    const x = has ? item[a] : undefined;
    switch (op) {
      case 'exists': if (!has) return false; break;
      case 'not_exists': if (has) return false; break;
      case '=': if (!has || x !== v) return false; break;
      case '<>': if (has && x === v) return false; break; // DynamoDB: <> is true when the attribute is absent
      case '<': if (!has || !(x < v)) return false; break;
      case '<=': if (!has || !(x <= v)) return false; break;
      case '>': if (!has || !(x > v)) return false; break;
      case '>=': if (!has || !(x >= v)) return false; break;
      case 'in': if (!has || !v.includes(x)) return false; break;
      case 'begins': if (!has || typeof x !== 'string' || !x.startsWith(v)) return false; break;
      default: return false;
    }
  }
  return true;
}

// DynamoDB ConditionExpression builder. names/values are filled in place; prefix keeps placeholders unique.
function toExpression(conds, names, values, prefix = 'c') {
  check(conds);
  const parts = [];
  (conds || []).forEach(([a, op, v], i) => {
    const n = `#${prefix}${i}`;
    names[n] = a;
    const val = (j = '') => {
      const k = `:${prefix}${i}${j}`;
      return k;
    };
    switch (op) {
      case 'exists': parts.push(`attribute_exists(${n})`); break;
      case 'not_exists': parts.push(`attribute_not_exists(${n})`); break;
      case 'begins': values[val()] = v; parts.push(`begins_with(${n}, ${val()})`); break;
      case 'in': {
        const ks = v.map((x, j) => {
          values[val(`_${j}`)] = x;
          return val(`_${j}`);
        });
        parts.push(`${n} IN (${ks.join(', ')})`);
        break;
      }
      default: values[val()] = v; parts.push(`${n} ${op} ${val()}`);
    }
  });
  return parts.join(' AND ');
}

// Update spec: { set: {a: v}, setIfNotExists: {a: v}, add: {a: number}, remove: [a] }
function applyUpdate(item, spec) {
  const out = { ...item };
  for (const [k, v] of Object.entries(spec.set || {})) out[k] = v;
  for (const [k, v] of Object.entries(spec.setIfNotExists || {})) if (!(k in out)) out[k] = v;
  for (const [k, v] of Object.entries(spec.add || {})) out[k] = (typeof out[k] === 'number' ? out[k] : 0) + v;
  for (const k of spec.remove || []) delete out[k];
  return out;
}
function toUpdateExpression(spec, names, values, prefix = 'u') {
  const sets = [];
  const adds = [];
  const rems = [];
  let i = 0;
  for (const [k, v] of Object.entries(spec.set || {})) {
    names[`#${prefix}${i}`] = k;
    values[`:${prefix}${i}`] = v;
    sets.push(`#${prefix}${i} = :${prefix}${i}`);
    i++;
  }
  for (const [k, v] of Object.entries(spec.setIfNotExists || {})) {
    names[`#${prefix}${i}`] = k;
    values[`:${prefix}${i}`] = v;
    sets.push(`#${prefix}${i} = if_not_exists(#${prefix}${i}, :${prefix}${i})`);
    i++;
  }
  for (const [k, v] of Object.entries(spec.add || {})) {
    names[`#${prefix}${i}`] = k;
    values[`:${prefix}${i}`] = v;
    adds.push(`#${prefix}${i} :${prefix}${i}`);
    i++;
  }
  for (const k of spec.remove || []) {
    names[`#${prefix}${i}`] = k;
    rems.push(`#${prefix}${i}`);
    i++;
  }
  return [sets.length ? `SET ${sets.join(', ')}` : '', adds.length ? `ADD ${adds.join(', ')}` : '', rems.length ? `REMOVE ${rems.join(', ')}` : '']
    .filter(Boolean)
    .join(' ');
}

class ConditionFailed extends Error {
  constructor(index = 0) {
    super('condition_failed');
    this.name = 'ConditionFailed';
    this.index = index; // which operation of a transaction failed
  }
}
module.exports = { evalConds, toExpression, applyUpdate, toUpdateExpression, ConditionFailed };
