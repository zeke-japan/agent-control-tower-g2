'use strict';
// IAM documents for deploying the relay. Single source of truth; `node iam/render.js` writes them as JSON.
//
// Model (no privilege escalation through IAM):
//  - An administrator creates the Lambda execution role once (trust + permissions below). The stack creates no IAM
//    resources at all, so it deploys without CAPABILITY_IAM.
//  - The developer user has no IAM write actions. iam:PassRole is allowed for that one role, to Lambda only.
//  - CloudFormation service roles are refused (cloudformation:RoleArn must be absent), and the developer cannot pass
//    any role to CloudFormation, so a stack can never run with more permissions than the developer has.
//  - Resources have fixed names so every statement names exact ARNs. The HTTP API ID is only known after the first
//    deploy, so there are two developer policies: "initial" (first deploy, short-lived) and "steady" (scoped to the ID).
const NAMES = Object.freeze({
  stack: 'agent-control-tower',
  apiName: 'agent-control-tower',
  table: 'agent-control-tower-relay',
  fn: 'agent-control-tower-relay',
  fnLogGroup: 'agent-control-tower-relay-function',
  apiLogGroup: 'agent-control-tower-relay-api-access',
  role: 'agent-control-tower-relay-lambda',
  rolePolicy: 'agent-control-tower-relay-least-privilege',
  user: 'agent-control-tower-dev',
  devPolicyInitial: 'AgentControlTowerDeployInitial',
  devPolicySteady: 'AgentControlTowerDeploySteady',
  budget: 'agent-control-tower-monthly',
  transform: 'Serverless-2016-10-31',
});
const REGION = 'ap-northeast-1';

function check({ account, region = REGION, apiId }) {
  if (!/^\d{12}$/.test(String(account || ''))) throw new Error('account must be a 12-digit AWS account ID');
  if (!/^[a-z]{2}(-[a-z]+)+-\d$/.test(region)) throw new Error('region is not valid');
  if (apiId !== undefined && !/^[a-z0-9]{10}$/.test(apiId)) throw new Error('apiId must be the 10-character HTTP API ID');
}
const arns = (account, region = REGION) => ({
  bucket: `arn:aws:s3:::agent-control-tower-deploy-${account}-apne1`,
  stack: `arn:aws:cloudformation:${region}:${account}:stack/${NAMES.stack}/*`,
  transform: `arn:aws:cloudformation:${region}:aws:transform/${NAMES.transform}`,
  fn: `arn:aws:lambda:${region}:${account}:function:${NAMES.fn}`,
  role: `arn:aws:iam::${account}:role/${NAMES.role}`,
  table: `arn:aws:dynamodb:${region}:${account}:table/${NAMES.table}`,
  logGroup: (name) => `arn:aws:logs:${region}:${account}:log-group:${name}`,
  logGroups: `arn:aws:logs:${region}:${account}:log-group:agent-control-tower-relay-*`,
  budget: `arn:aws:budgets::${account}:budget/${NAMES.budget}`,
  apis: `arn:aws:apigateway:${region}::/apis`,
  tags: `arn:aws:apigateway:${region}::/tags/*`,
});
const bucketName = (account) => `agent-control-tower-deploy-${account}-apne1`;

// --- Lambda execution role (created by the administrator) ---
function lambdaTrustPolicy() {
  return {
    Version: '2012-10-17',
    Statement: [{ Effect: 'Allow', Principal: { Service: 'lambda.amazonaws.com' }, Action: 'sts:AssumeRole' }],
  };
}
function lambdaRolePolicy(opts) {
  check(opts);
  const a = arns(opts.account, opts.region);
  return {
    Version: '2012-10-17',
    Statement: [
      {
        Sid: 'RelayTableItemsOnly',
        Effect: 'Allow',
        // Exactly the item operations the code uses. No Scan, no batch, no table administration.
        Action: ['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:DeleteItem', 'dynamodb:Query', 'dynamodb:ConditionCheckItem'],
        Resource: a.table,
      },
      {
        Sid: 'OwnFunctionLogGroupOnly',
        Effect: 'Allow',
        Action: ['logs:CreateLogStream', 'logs:PutLogEvents'],
        Resource: `${a.logGroup(NAMES.fnLogGroup)}:*`,
      },
    ],
  };
}

// --- Developer user (agent-control-tower-dev) ---
function devPolicy(opts, phase) {
  check(opts);
  if (phase !== 'initial' && phase !== 'steady') throw new Error('phase must be initial or steady');
  if (phase === 'steady' && !opts.apiId) throw new Error('the steady policy needs apiId');
  const a = arns(opts.account, opts.region);
  const st = [
    {
      Sid: 'ReadOnlyInventory',
      Effect: 'Allow',
      // Names and numbers only. lambda:ListFunctions is left out on purpose: it returns other functions' environment variables.
      Action: [
        'cloudformation:ListStacks',
        'cloudformation:ValidateTemplate',
        'cloudformation:GetTemplateSummary',
        'lambda:GetAccountSettings',
        'dynamodb:ListTables',
        's3:ListAllMyBuckets',
        'cloudwatch:GetMetricData',
        'cloudwatch:GetMetricStatistics',
        'cloudwatch:ListMetrics',
        'logs:DescribeResourcePolicies',
        'logs:DescribeIndexPolicies',
        'access-analyzer:ValidatePolicy',
      ],
      Resource: '*',
    },
    {
      Sid: 'ListLogGroupNames',
      Effect: 'Allow',
      Action: 'logs:DescribeLogGroups',
      Resource: `arn:aws:logs:${opts.region || REGION}:${opts.account}:log-group:*`,
    },
    {
      Sid: 'ListHttpApis',
      Effect: 'Allow',
      Action: 'apigateway:GET',
      Resource: a.apis,
    },
    {
      Sid: 'DeployBucket',
      Effect: 'Allow',
      // Read-only checks of the defaults (public access block, SSE-S3, owner enforced). No bucket policy or ACL writes.
      Action: [
        ...(phase === 'initial' ? ['s3:CreateBucket'] : []),
        's3:DeleteBucket',
        's3:ListBucket',
        's3:GetBucketLocation',
        's3:GetBucketPublicAccessBlock',
        's3:GetEncryptionConfiguration',
        's3:GetBucketOwnershipControls',
        's3:GetBucketPolicyStatus',
      ],
      Resource: a.bucket,
    },
    {
      Sid: 'DeployBucketObjects',
      Effect: 'Allow',
      Action: ['s3:PutObject', 's3:GetObject', 's3:GetObjectVersion', 's3:DeleteObject'],
      Resource: `${a.bucket}/*`,
    },
    {
      Sid: 'OwnStackNoServiceRole',
      Effect: 'Allow',
      Action: ['cloudformation:CreateStack', 'cloudformation:UpdateStack', 'cloudformation:DeleteStack', 'cloudformation:CreateChangeSet'],
      Resource: a.stack,
      Condition: { Null: { 'cloudformation:RoleArn': 'true' } },
    },
    {
      Sid: 'OwnStackRead',
      Effect: 'Allow',
      Action: [
        'cloudformation:DescribeStacks',
        'cloudformation:DescribeStackEvents',
        'cloudformation:DescribeStackResource',
        'cloudformation:DescribeStackResources',
        'cloudformation:ListStackResources',
        'cloudformation:GetTemplate',
        'cloudformation:DescribeChangeSet',
        'cloudformation:ExecuteChangeSet',
        'cloudformation:DeleteChangeSet',
        'cloudformation:ListChangeSets',
      ],
      Resource: a.stack,
    },
    {
      Sid: 'SamTransformOnly',
      Effect: 'Allow',
      Action: 'cloudformation:CreateChangeSet',
      Resource: a.transform,
      Condition: { Null: { 'cloudformation:RoleArn': 'true' } },
    },
    {
      Sid: 'PassRelayRoleToLambdaOnly',
      Effect: 'Allow',
      Action: 'iam:PassRole',
      Resource: a.role,
      Condition: { StringEquals: { 'iam:PassedToService': 'lambda.amazonaws.com' } },
    },
    {
      Sid: 'RelayFunction',
      Effect: 'Allow',
      Action: [
        ...(phase === 'initial' ? ['lambda:CreateFunction'] : []),
        'lambda:DeleteFunction',
        'lambda:GetFunction',
        'lambda:GetFunctionConfiguration',
        'lambda:GetFunctionCodeSigningConfig',
        'lambda:GetFunctionRecursionConfig',
        'lambda:GetRuntimeManagementConfig',
        'lambda:UpdateFunctionCode',
        'lambda:UpdateFunctionConfiguration',
        'lambda:TagResource',
        'lambda:UntagResource',
        'lambda:ListTags',
        'lambda:GetPolicy',
        'lambda:RemovePermission',
      ],
      Resource: a.fn,
    },
    {
      Sid: 'RelayFunctionInvokeOnlyFromApiGateway',
      Effect: 'Allow',
      Action: 'lambda:AddPermission',
      Resource: a.fn,
      Condition: { StringEquals: { 'lambda:Principal': 'apigateway.amazonaws.com' } },
    },
    {
      Sid: 'RelayTableAdminNoData',
      Effect: 'Allow',
      // Table administration only. No item reads or writes: tests go through the public API.
      Action: [
        ...(phase === 'initial' ? ['dynamodb:CreateTable'] : []),
        'dynamodb:DeleteTable',
        'dynamodb:DescribeTable',
        'dynamodb:UpdateTable',
        'dynamodb:UpdateTimeToLive',
        'dynamodb:DescribeTimeToLive',
        'dynamodb:DescribeContinuousBackups',
        'dynamodb:DescribeContributorInsights',
        'dynamodb:DescribeKinesisStreamingDestination',
        'dynamodb:GetResourcePolicy',
        'dynamodb:TagResource',
        'dynamodb:UntagResource',
        'dynamodb:ListTagsOfResource',
      ],
      Resource: a.table,
    },
    {
      Sid: 'RelayLogGroups',
      Effect: 'Allow',
      Action: [
        ...(phase === 'initial' ? ['logs:CreateLogGroup'] : []),
        'logs:DeleteLogGroup',
        'logs:PutRetentionPolicy',
        'logs:DeleteRetentionPolicy',
        'logs:TagResource',
        'logs:UntagResource',
        'logs:ListTagsForResource',
        'logs:GetDataProtectionPolicy',
        'logs:DescribeLogStreams',
        'logs:GetLogEvents',
        'logs:FilterLogEvents',
      ],
      Resource: a.logGroups, // the trailing * also covers ':*' (streams)
    },
    {
      Sid: 'ApiGatewayAccessLogDelivery',
      Effect: 'Allow',
      // Required by API Gateway to turn on HTTP API access logging (AWS documentation, "Permissions to activate logging").
      // These actions do not support resource-level permissions.
      Action: [
        'logs:CreateLogDelivery',
        'logs:GetLogDelivery',
        'logs:UpdateLogDelivery',
        'logs:DeleteLogDelivery',
        'logs:ListLogDeliveries',
        'logs:PutResourcePolicy',
      ],
      Resource: '*',
    },
    {
      Sid: 'OwnBudgetOnly',
      Effect: 'Allow',
      Action: ['budgets:ModifyBudget', 'budgets:ViewBudget'],
      Resource: a.budget,
    },
  ];
  const writes = ['apigateway:GET', 'apigateway:POST', 'apigateway:PUT', 'apigateway:PATCH', 'apigateway:DELETE'];
  // SAM always tags the $default stage ("httpapi:createdBy": "SAM"). CreateStage then authorizes apigateway:TagResource
  // on /apis/{id}/stages (first deploy, 2026-12-11: AccessDenied on exactly that resource). IAM Access Analyzer reports
  // this action as INVALID_ACTION; that single finding is an accepted exception (cloud/DEPLOY.md, "Accepted Access Analyzer exception").
  // UntagResource is not granted: no error required it and the stage create handler does not list it.
  st.push({
    Sid: 'HttpApiStageTagOnCreate',
    Effect: 'Allow',
    Action: 'apigateway:TagResource',
    Resource: phase === 'initial' ? `${a.apis}/*/stages` : `${a.apis}/${opts.apiId}/stages`,
    Condition: { StringEquals: { 'aws:RequestedRegion': opts.region || REGION } },
  });
  if (phase === 'initial') {
    st.push(
      {
        Sid: 'HttpApiFirstDeploy',
        Effect: 'Allow',
        // The new API's ID is unknown before the first deploy. Replace this policy with "steady" right after it.
        Action: writes,
        Resource: [a.apis, `${a.apis}/*`],
      },
      {
        Sid: 'ProtectOtherHttpApis',
        Effect: 'Deny',
        // Defense in depth for the short initial window: API-level change, re-import or delete of any API whose name is
        // not ours. Applies only to requests that carry the API name (API-level requests).
        Action: ['apigateway:PUT', 'apigateway:PATCH', 'apigateway:DELETE'],
        Resource: `${a.apis}/*`,
        Condition: {
          Null: { 'apigateway:Resource/ApiName': 'false' },
          StringNotEquals: { 'apigateway:Resource/ApiName': NAMES.apiName },
        },
      },
    );
  } else {
    st.push({
      Sid: 'OwnHttpApiOnly',
      Effect: 'Allow',
      Action: writes,
      Resource: [`${a.apis}/${opts.apiId}`, `${a.apis}/${opts.apiId}/*`],
    });
  }
  st.push({
    Sid: 'HttpApiStageTags',
    Effect: 'Allow',
    // V2 TagResource = POST/PUT/PATCH and UntagResource = DELETE/PATCH on /tags/{encoded resource ARN}.
    // The encoded ARN cannot be narrowed reliably, so this allows tag changes only (no API configuration).
    Action: ['apigateway:GET', 'apigateway:POST', 'apigateway:PUT', 'apigateway:PATCH', 'apigateway:DELETE'],
    Resource: a.tags,
  });
  return { Version: '2012-10-17', Statement: st };
}

module.exports = { NAMES, REGION, arns, bucketName, lambdaTrustPolicy, lambdaRolePolicy, devPolicy };
