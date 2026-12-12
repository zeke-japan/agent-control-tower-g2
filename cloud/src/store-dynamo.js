'use strict';
// DynamoDB store (same interface as MemoryStore). Uses the AWS SDK v3 bundled with the Lambda Node.js runtime,
// so the deployment package has no dependencies. Not exercised by local tests except the request builders below.
const { toExpression, toUpdateExpression, ConditionFailed } = require('./conditions');

function condParams(conds, names = {}, values = {}, prefix = 'c') {
  if (!conds || conds.length === 0) return {};
  const ConditionExpression = toExpression(conds, names, values, prefix);
  return { ConditionExpression };
}
function finish(params, names, values) {
  if (Object.keys(names).length) params.ExpressionAttributeNames = names;
  if (Object.keys(values).length) params.ExpressionAttributeValues = values;
  return params;
}
// Pure builders (unit-tested): turn store calls into DynamoDB DocumentClient parameters.
const build = {
  put(table, item, conds) {
    const names = {};
    const values = {};
    return finish({ TableName: table, Item: item, ...condParams(conds, names, values) }, names, values);
  },
  update(table, pk, sk, spec, conds) {
    const names = {};
    const values = {};
    const UpdateExpression = toUpdateExpression(spec, names, values);
    return finish({ TableName: table, Key: { pk, sk }, UpdateExpression, ...condParams(conds, names, values), ReturnValues: 'ALL_NEW' }, names, values);
  },
  del(table, pk, sk, conds) {
    const names = {};
    const values = {};
    return finish({ TableName: table, Key: { pk, sk }, ...condParams(conds, names, values), ReturnValues: 'ALL_OLD' }, names, values);
  },
  transact(table, ops) {
    return {
      TransactItems: ops.map((op, i) => {
        const names = {};
        const values = {};
        const p = `t${i}`;
        if (op.type === 'put') return { Put: finish({ TableName: table, Item: op.item, ...condParams(op.conds, names, values, p) }, names, values) };
        if (op.type === 'update') {
          const UpdateExpression = toUpdateExpression(op.spec, names, values, `${p}u`);
          return { Update: finish({ TableName: table, Key: { pk: op.pk, sk: op.sk }, UpdateExpression, ...condParams(op.conds, names, values, p) }, names, values) };
        }
        if (op.type === 'del') return { Delete: finish({ TableName: table, Key: { pk: op.pk, sk: op.sk }, ...condParams(op.conds, names, values, p) }, names, values) };
        return { ConditionCheck: finish({ TableName: table, Key: { pk: op.pk, sk: op.sk }, ...condParams(op.conds, names, values, p) }, names, values) };
      }),
    };
  },
};

class DynamoStore {
  constructor({ table, client, commands, retries = 3, backoffMs = 25 }) {
    this.table = table;
    this.retries = retries;
    this.backoffMs = backoffMs;
    if (client) this.doc = client;
    else {
      const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
      const { DynamoDBDocumentClient } = require('@aws-sdk/lib-dynamodb');
      this.doc = DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } });
    }
    this.cmd = commands || require('@aws-sdk/lib-dynamodb'); // injectable for tests
  }
  // Transient write conflicts (a plain write meeting an in-flight transaction on the same item, or two transactions
  // colliding) are retried a few times with jitter. A conflicting write was not applied, and every write here is
  // conditional, so a retry re-evaluates the same conditions. Condition failures are never retried.
  async send(Cmd, params, attempt = 0) {
    try {
      return await this.doc.send(new Cmd(params));
    } catch (e) {
      if (e && e.name === 'ConditionalCheckFailedException') throw new ConditionFailed(0);
      const reasons = (e && e.name === 'TransactionCanceledException' && e.CancellationReasons) || [];
      const idx = reasons.findIndex((r) => r && r.Code === 'ConditionalCheckFailed');
      if (e && e.name === 'TransactionCanceledException' && idx >= 0) throw new ConditionFailed(idx);
      const conflict = e && (e.name === 'TransactionConflictException' || (e.name === 'TransactionCanceledException' && reasons.some((r) => r && r.Code === 'TransactionConflict')));
      if (conflict && attempt < this.retries) {
        await new Promise((r) => setTimeout(r, this.backoffMs * (attempt + 1) + Math.floor(Math.random() * this.backoffMs)));
        return this.send(Cmd, params, attempt + 1);
      }
      if (e && e.name === 'TransactionCanceledException' && !conflict) throw new ConditionFailed(0);
      throw e;
    }
  }
  async get(pk, sk) {
    const r = await this.send(this.cmd.GetCommand, { TableName: this.table, Key: { pk, sk }, ConsistentRead: true });
    return r.Item || null;
  }
  async put(item, conds) {
    await this.send(this.cmd.PutCommand, build.put(this.table, item, conds));
  }
  async update(pk, sk, spec, conds) {
    const r = await this.send(this.cmd.UpdateCommand, build.update(this.table, pk, sk, spec, conds));
    return r.Attributes || null;
  }
  async del(pk, sk, conds) {
    const r = await this.send(this.cmd.DeleteCommand, build.del(this.table, pk, sk, conds));
    return r.Attributes || null;
  }
  async query(pk, prefix = '') {
    const out = [];
    let ExclusiveStartKey;
    do {
      const r = await this.send(this.cmd.QueryCommand, {
        TableName: this.table,
        ConsistentRead: true,
        KeyConditionExpression: prefix ? '#pk = :pk AND begins_with(#sk, :p)' : '#pk = :pk',
        ExpressionAttributeNames: prefix ? { '#pk': 'pk', '#sk': 'sk' } : { '#pk': 'pk' },
        ExpressionAttributeValues: prefix ? { ':pk': pk, ':p': prefix } : { ':pk': pk },
        ExclusiveStartKey,
      });
      out.push(...(r.Items || []));
      ExclusiveStartKey = r.LastEvaluatedKey;
    } while (ExclusiveStartKey && out.length < 1000);
    return out;
  }
  async transact(ops) {
    await this.send(this.cmd.TransactWriteCommand, build.transact(this.table, ops));
  }
}
module.exports = { DynamoStore, build };
