'use strict';
// Static checks of the IAM documents and the template: no IAM writes for the developer, PassRole only for the relay
// role to Lambda, no CloudFormation service role, exact resource names, and agreement with what the code uses.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const P = require('../iam/policies');
const { render } = require('../iam/render');

const ACCOUNT = '111122223333';
const API_ID = 'abcd123456';
const template = fs.readFileSync(path.join(__dirname, '..', 'template.yaml'), 'utf8');
const list = (v) => (Array.isArray(v) ? v : [v]);
const allows = (doc) => doc.Statement.filter((s) => s.Effect === 'Allow');
const actionsOf = (doc) => allows(doc).flatMap((s) => list(s.Action));
const stmtsWith = (doc, action) => allows(doc).filter((s) => list(s.Action).includes(action));
const initial = P.devPolicy({ account: ACCOUNT }, 'initial');
const steady = P.devPolicy({ account: ACCOUNT, apiId: API_ID }, 'steady');
const devDocs = { initial, steady };

test('Lambda execution role: trust is Lambda only; permissions are the table items and its own log group', () => {
  const t = P.lambdaTrustPolicy();
  assert.deepEqual(t.Statement, [{ Effect: 'Allow', Principal: { Service: 'lambda.amazonaws.com' }, Action: 'sts:AssumeRole' }]);
  const r = P.lambdaRolePolicy({ account: ACCOUNT });
  for (const s of r.Statement) {
    assert.equal(s.Effect, 'Allow');
    for (const res of list(s.Resource)) assert.doesNotMatch(res, /^\*$|table\/\*|log-group:\*/, `too broad: ${res}`);
  }
  assert.deepEqual(r.Statement[0].Resource, `arn:aws:dynamodb:ap-northeast-1:${ACCOUNT}:table/agent-control-tower-relay`);
  assert.deepEqual(r.Statement[1].Resource, `arn:aws:logs:ap-northeast-1:${ACCOUNT}:log-group:agent-control-tower-relay-function:*`);
  const acts = actionsOf(r);
  for (const bad of ['dynamodb:Scan', 'dynamodb:BatchWriteItem', 'dynamodb:BatchGetItem', 'dynamodb:DeleteTable', 'logs:CreateLogGroup']) assert.ok(!acts.includes(bad), bad);
});

test('Lambda execution role covers exactly the DynamoDB commands the code sends', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'store-dynamo.js'), 'utf8');
  const used = new Set(src.match(/\b[A-Z][A-Za-z]+Command\b/g));
  // TransactWrite is authorized per item operation (Put/Update/Delete/ConditionCheck).
  const map = { GetCommand: ['GetItem'], PutCommand: ['PutItem'], UpdateCommand: ['UpdateItem'], DeleteCommand: ['DeleteItem'], QueryCommand: ['Query'], TransactWriteCommand: ['PutItem', 'UpdateItem', 'DeleteItem', 'ConditionCheckItem'] };
  for (const c of used) assert.ok(map[c], `unmapped DynamoDB command in store-dynamo.js: ${c} (update the role policy and this test)`);
  const needed = new Set([...used].flatMap((c) => map[c]).map((a) => `dynamodb:${a}`));
  const granted = new Set(actionsOf(P.lambdaRolePolicy({ account: ACCOUNT })).filter((a) => a.startsWith('dynamodb:')));
  assert.deepEqual([...granted].sort(), [...needed].sort());
});

for (const [phase, doc] of Object.entries(devDocs)) {
  test(`developer policy (${phase}): no IAM writes, no wildcard actions, no data access, unique Sids`, () => {
    const acts = actionsOf(doc);
    for (const a of acts) {
      assert.match(a, /^[a-z0-9-]+:[A-Za-z]+$/, `action must be explicit: ${a}`);
      assert.ok(!a.includes('*'), `wildcard action: ${a}`);
    }
    assert.deepEqual(acts.filter((a) => a.startsWith('iam:')), ['iam:PassRole']);
    assert.ok(!acts.some((a) => a.startsWith('sts:')));
    for (const bad of ['dynamodb:Scan', 'dynamodb:Query', 'dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:DeleteItem', 'dynamodb:BatchWriteItem', 'dynamodb:PutResourcePolicy',
      'lambda:ListFunctions', 'lambda:CreateFunctionUrlConfig', 'lambda:InvokeFunction', 's3:PutBucketPolicy', 's3:PutBucketAcl', 's3:PutObjectAcl', 's3:PutBucketPublicAccessBlock']) {
      assert.ok(!acts.includes(bad), `must not grant ${bad}`);
    }
    const sids = doc.Statement.map((s) => s.Sid);
    assert.equal(new Set(sids).size, sids.length);
  });

  test(`developer policy (${phase}): PassRole only for the relay role, only to Lambda`, () => {
    const ps = stmtsWith(doc, 'iam:PassRole');
    assert.equal(ps.length, 1);
    assert.deepEqual(list(ps[0].Action), ['iam:PassRole']);
    assert.equal(ps[0].Resource, `arn:aws:iam::${ACCOUNT}:role/agent-control-tower-relay-lambda`);
    assert.deepEqual(ps[0].Condition, { StringEquals: { 'iam:PassedToService': 'lambda.amazonaws.com' } });
  });

  test(`developer policy (${phase}): CloudFormation only on our stack and the SAM transform, never with a service role`, () => {
    for (const s of allows(doc)) {
      const cfn = list(s.Action).filter((a) => a.startsWith('cloudformation:'));
      if (!cfn.length) continue;
      const roleCapable = cfn.filter((a) => ['cloudformation:CreateStack', 'cloudformation:UpdateStack', 'cloudformation:DeleteStack', 'cloudformation:CreateChangeSet'].includes(a));
      if (roleCapable.length) assert.deepEqual(s.Condition, { Null: { 'cloudformation:RoleArn': 'true' } }, `${s.Sid} must refuse service roles`);
      if (s.Resource !== '*') {
        for (const r of list(s.Resource)) {
          assert.ok([`arn:aws:cloudformation:ap-northeast-1:${ACCOUNT}:stack/agent-control-tower/*`, 'arn:aws:cloudformation:ap-northeast-1:aws:transform/Serverless-2016-10-31'].includes(r), r);
        }
      } else {
        assert.deepEqual(cfn.sort(), ['cloudformation:GetTemplateSummary', 'cloudformation:ListStacks', 'cloudformation:ValidateTemplate'], 'only read-only CloudFormation actions may use *');
      }
    }
  });

  test(`developer policy (${phase}): only read-only or documented-unscopable actions use Resource *`, () => {
    const starOk = new Set([
      'cloudformation:ListStacks', 'cloudformation:ValidateTemplate', 'cloudformation:GetTemplateSummary', 'lambda:GetAccountSettings', 'dynamodb:ListTables', 's3:ListAllMyBuckets',
      'cloudwatch:GetMetricData', 'cloudwatch:GetMetricStatistics', 'cloudwatch:ListMetrics', 'logs:DescribeResourcePolicies', 'logs:DescribeIndexPolicies', 'access-analyzer:ValidatePolicy',
      // API Gateway access-log delivery (AWS documentation: required, no resource-level permissions)
      'logs:CreateLogDelivery', 'logs:GetLogDelivery', 'logs:UpdateLogDelivery', 'logs:DeleteLogDelivery', 'logs:ListLogDeliveries', 'logs:PutResourcePolicy',
    ]);
    for (const s of allows(doc)) if (list(s.Resource).includes('*')) for (const a of list(s.Action)) assert.ok(starOk.has(a), `${a} must not use Resource *`);
    for (const s of allows(doc)) for (const r of list(s.Resource)) if (r !== '*') assert.ok(r.includes(ACCOUNT) || r.startsWith('arn:aws:apigateway:') || r.includes(':aws:transform/'), `foreign resource: ${r}`);
  });

  test(`developer policy (${phase}): Lambda, table, log groups, bucket and budget are named exactly`, () => {
    const res = (a) => stmtsWith(doc, a).flatMap((s) => list(s.Resource));
    assert.deepEqual(res('lambda:UpdateFunctionCode'), [`arn:aws:lambda:ap-northeast-1:${ACCOUNT}:function:agent-control-tower-relay`]);
    assert.deepEqual(res('dynamodb:DeleteTable'), [`arn:aws:dynamodb:ap-northeast-1:${ACCOUNT}:table/agent-control-tower-relay`]);
    assert.deepEqual(res('logs:DeleteLogGroup'), [`arn:aws:logs:ap-northeast-1:${ACCOUNT}:log-group:agent-control-tower-relay-*`]);
    assert.deepEqual(res('s3:DeleteBucket'), [`arn:aws:s3:::agent-control-tower-deploy-${ACCOUNT}-apne1`]);
    assert.deepEqual(res('budgets:ModifyBudget'), [`arn:aws:budgets::${ACCOUNT}:budget/agent-control-tower-monthly`]);
    const ap = stmtsWith(doc, 'lambda:AddPermission');
    assert.equal(ap.length, 1);
    assert.deepEqual(ap[0].Condition, { StringEquals: { 'lambda:Principal': 'apigateway.amazonaws.com' } });
  });
}

test('initial vs steady: creation rights and the API-wide wildcard exist only in the initial policy', () => {
  const ia = actionsOf(initial);
  const sa = actionsOf(steady);
  for (const a of ['s3:CreateBucket', 'lambda:CreateFunction', 'dynamodb:CreateTable', 'logs:CreateLogGroup']) {
    assert.ok(ia.includes(a), `initial needs ${a}`);
    assert.ok(!sa.includes(a), `steady must not have ${a}`);
  }
  const apiRes = (doc) => allows(doc).filter((s) => list(s.Action).some((a) => a.startsWith('apigateway:'))).flatMap((s) => list(s.Resource));
  assert.ok(apiRes(initial).includes('arn:aws:apigateway:ap-northeast-1::/apis/*'));
  const sr = apiRes(steady);
  assert.ok(!sr.includes('arn:aws:apigateway:ap-northeast-1::/apis/*'));
  for (const r of sr) {
    assert.ok(
      r === 'arn:aws:apigateway:ap-northeast-1::/apis' || r === 'arn:aws:apigateway:ap-northeast-1::/tags/*' || r === `arn:aws:apigateway:ap-northeast-1::/apis/${API_ID}` || r === `arn:aws:apigateway:ap-northeast-1::/apis/${API_ID}/*` || r === `arn:aws:apigateway:ap-northeast-1::/apis/${API_ID}/stages`,
      `steady API Gateway resource out of scope: ${r}`,
    );
  }
  // Stage tagging (SAM's stage tag): a separate statement, stages only, region-pinned; never UntagResource.
  for (const [doc, res] of [[initial, 'arn:aws:apigateway:ap-northeast-1::/apis/*/stages'], [steady, `arn:aws:apigateway:ap-northeast-1::/apis/${API_ID}/stages`]]) {
    const ts = stmtsWith(doc, 'apigateway:TagResource');
    assert.equal(ts.length, 1);
    assert.equal(ts[0].Action, 'apigateway:TagResource');
    assert.equal(ts[0].Resource, res);
    assert.deepEqual(ts[0].Condition, { StringEquals: { 'aws:RequestedRegion': 'ap-northeast-1' } });
    assert.ok(!actionsOf(doc).includes('apigateway:UntagResource'));
  }
  // The collection (/apis) is list-only in steady: no new APIs.
  const coll = allows(steady).filter((s) => list(s.Resource).includes('arn:aws:apigateway:ap-northeast-1::/apis'));
  assert.deepEqual(coll.flatMap((s) => list(s.Action)), ['apigateway:GET']);
  // The initial window protects other APIs from API-level change, re-import and delete.
  const deny = initial.Statement.find((s) => s.Effect === 'Deny');
  assert.deepEqual(list(deny.Action).sort(), ['apigateway:DELETE', 'apigateway:PATCH', 'apigateway:PUT']);
  assert.deepEqual(deny.Condition.StringNotEquals, { 'apigateway:Resource/ApiName': 'agent-control-tower' });
  assert.ok(!steady.Statement.some((s) => s.Effect === 'Deny'));
});

test('input validation: account, API ID and phase', () => {
  assert.throws(() => P.devPolicy({ account: '123' }, 'initial'), /account/);
  assert.throws(() => P.devPolicy({ account: ACCOUNT }, 'steady'), /apiId/);
  assert.throws(() => P.devPolicy({ account: ACCOUNT, apiId: 'abc/../x' }, 'steady'), /apiId/);
  assert.throws(() => P.devPolicy({ account: ACCOUNT }, 'admin'), /phase/);
  assert.throws(() => P.lambdaRolePolicy({ account: '*' }), /account/);
});

test('template: creates no IAM resources and uses the pre-created role and the fixed names', () => {
  assert.doesNotMatch(template, /AWS::IAM::/);
  assert.doesNotMatch(template, /^\s*Policies:/m, 'SAM Policies would create a role');
  assert.doesNotMatch(template, /RelayRole:/);
  assert.match(template, /^\s*Role: !Ref RelayRoleArn\b/m);
  const pattern = template.match(/AllowedPattern: '([^']+)'/)[1];
  assert.ok(new RegExp(pattern).test(`arn:aws:iam::${ACCOUNT}:role/${P.NAMES.role}`));
  assert.ok(!new RegExp(pattern).test(`arn:aws:iam::${ACCOUNT}:role/Admin`));
  const val = (key) => [...template.matchAll(new RegExp(`^\\s*${key}: (\\S+)`, 'gm'))].map((m) => m[1]);
  assert.deepEqual(val('TableName'), [P.NAMES.table]);
  assert.deepEqual(val('FunctionName'), [P.NAMES.fn]);
  assert.deepEqual(val('LogGroupName').sort(), [P.NAMES.apiLogGroup, P.NAMES.fnLogGroup].sort());
  assert.deepEqual(val('BudgetName'), [P.NAMES.budget]);
  assert.match(template, new RegExp(`^\\s*Name: ${P.NAMES.apiName}$`, 'm'));
  // the role policy names the same log group the function writes to
  assert.match(template, /FunctionLogs:\n\s+Type: AWS::Logs::LogGroup\n\s+Properties:\n\s+LogGroupName: agent-control-tower-relay-function\n/);
  assert.match(template, /LogGroup: !Ref FunctionLogs/);
  // every log group and the table match the developer policy patterns
  for (const n of [P.NAMES.apiLogGroup, P.NAMES.fnLogGroup]) assert.match(n, /^agent-control-tower-relay-/);
});

test('docs: deploy commands use the new profile, no CAPABILITY_IAM, and the role parameter', () => {
  const deploy = fs.readFileSync(path.join(__dirname, '..', 'DEPLOY.md'), 'utf8');
  assert.match(deploy, /--profile agent-control-tower\b/);
  assert.match(deploy, /--capabilities CAPABILITY_AUTO_EXPAND\b/);
  assert.doesNotMatch(deploy, /CAPABILITY_IAM|CAPABILITY_NAMED_IAM/);
  assert.match(deploy, /RelayRoleArn=arn:aws:iam::/);
  assert.doesNotMatch(deploy, /--role-arn/);
  for (const m of deploy.matchAll(/--profile ([A-Za-z0-9_-]+)/g)) assert.equal(m[1], 'agent-control-tower', 'every command uses the dedicated profile');
});

test('render writes valid JSON files and the steady policy only with an API ID', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'act-iam-'));
  const a = render({ account: ACCOUNT, out: dir });
  assert.deepEqual(a.map((f) => path.basename(f)).sort(), ['dev-policy-initial.json', 'lambda-role-policy.json', 'lambda-trust-policy.json']);
  const b = render({ account: ACCOUNT, apiId: API_ID, out: dir });
  assert.ok(b.some((f) => f.endsWith('dev-policy-steady.json')));
  for (const f of b) {
    const d = JSON.parse(fs.readFileSync(f, 'utf8'));
    assert.equal(d.Version, '2012-10-17');
    // IAM managed policy size limit is 6,144 characters excluding whitespace
    assert.ok(JSON.stringify(d).length < 6144, `${path.basename(f)} too large`);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Lambda package: only src/ is uploaded, and src/ is self-contained runtime code', () => {
  assert.match(template, /^\s*CodeUri: src\/(\s|$)/m);
  assert.match(template, /^\s*Handler: handler\.handler$/m);
  const src = path.join(__dirname, '..', 'src');
  const files = [];
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) e.isDirectory() ? walk(path.join(d, e.name)) : files.push(path.relative(src, path.join(d, e.name))); };
  walk(src);
  for (const f of files) {
    assert.match(f, /\.js$/, `non-code file in the Lambda package: ${f}`);
    assert.doesNotMatch(f, /(^|\/)test|\.test\.js$/, `test file in the Lambda package: ${f}`);
    const code = fs.readFileSync(path.join(src, f), 'utf8');
    assert.doesNotMatch(code, /\b\d{12}\b/, `12-digit number (account ID?) in ${f}`);
    for (const m of code.matchAll(/require\('([^']+)'\)/g)) {
      const r = m[1];
      if (r.startsWith('node:') || r.startsWith('@aws-sdk/')) continue;
      assert.ok(r.startsWith('./'), `${f} requires outside src/: ${r}`);
      assert.ok(fs.existsSync(path.join(src, path.dirname(f), `${r}.js`)), `${f}: missing ${r}`);
    }
  }
  assert.ok(files.includes('handler.js'));
});
