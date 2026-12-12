# Deploying the relay: IAM setup, deploy, narrowing and removal

Account `<ACCOUNT_ID>`, region `ap-northeast-1`, stack `agent-control-tower`.

Who does what:

| Step | Who | Identity |
|---|---|---|
| 1–4 IAM setup in the console | Administrator | An existing administrator (not the developer user) |
| 5 CLI login | Developer | `agent-control-tower-dev` via `aws login` |
| 6 Deploy | Developer | profile `agent-control-tower` |
| 7 Narrow the developer policy | Administrator | console |
| 8–9 Pause or remove | Administrator / developer | |

## Security model

- The administrator creates the Lambda execution role once. The stack creates **no IAM resources** and deploys with `CAPABILITY_AUTO_EXPAND` only, so CloudFormation rejects any IAM resource in the template.
- The developer user has **no IAM write actions**. `iam:PassRole` is limited to `agent-control-tower-relay-lambda` with `iam:PassedToService = lambda.amazonaws.com`.
- CloudFormation service roles are refused (`cloudformation:RoleArn` must be absent), and the developer cannot pass any role to CloudFormation. A stack therefore never runs with more permissions than the developer has.
- Everything is named exactly: function and table `agent-control-tower-relay`, log groups `agent-control-tower-relay-*`, HTTP API `agent-control-tower`, budget `agent-control-tower-monthly`, bucket `agent-control-tower-deploy-<ACCOUNT_ID>-apne1`.
- The HTTP API ID is unknown before the first deploy. The **initial** policy therefore allows HTTP API writes on `/apis/*` and denies API-level change, re-import and delete of any API whose name is not `agent-control-tower`. Right after the first deploy, the administrator replaces it with the **steady** policy, which is limited to the new API ID.

Remaining risks, accepted for this project:

| Risk | Why it remains | Mitigation |
|---|---|---|
| During the initial window, routes, integrations and stages of other HTTP APIs in the region could be changed | HTTP API (V2) child resources cannot be scoped by tag: tag inheritance is documented only for the V1 (REST) API | Keep the initial policy only for the first deploy (minutes); then switch to steady |
| `/tags/*` on API Gateway allows tag changes on any API Gateway resource | Tag resources are addressed by an encoded ARN | Tags only; no configuration |
| `apigateway:TagResource` is accepted although Access Analyzer calls it invalid | Required at runtime by HTTP API CreateStage | Separate statement, stages only, region-pinned; the only accepted INVALID_ACTION |
| `logs:PutResourcePolicy` and the log-delivery actions use `Resource: *` | Required by API Gateway for access logging (AWS docs: "Permissions to activate logging"); no resource-level permissions | Only log-delivery actions; nothing that reads other log groups |
| The developer can update the relay function's code | Needed to deploy | The function's role can only use items in its own table and write its own log group |
| The budget measures the whole account | No cost-allocation tag filter (needs a separate billing setup) | Alerts may include other services' costs |

## 1. Render the JSON documents

On the developer's Mac (no AWS access needed):

```sh
cd cloud
node iam/render.js --account <ACCOUNT_ID>
```

This writes `cloud/iam/out/` (git-ignored):

| File | Use |
|---|---|
| `lambda-trust-policy.json` | Trust policy of the Lambda execution role |
| `lambda-role-policy.json` | Inline permissions of the Lambda execution role |
| `dev-policy-initial.json` | Developer policy for the first deploy |

## 2. Create the Lambda execution role (console, administrator)

1. IAM → **Roles** → **Create role**.
2. Trusted entity type: **Custom trust policy**. Paste `lambda-trust-policy.json`. **Next**.
3. Add permissions: select nothing. **Next**.
4. Role name: `agent-control-tower-relay-lambda`. **Create role**.
5. Open the role → **Add permissions** → **Create inline policy** → **JSON**. Paste `lambda-role-policy.json`.
6. Check the policy editor's findings (IAM Access Analyzer policy validation runs in the editor): no errors, no security warnings. **Next**.
7. Policy name: `agent-control-tower-relay-least-privilege`. **Create policy**.
8. Copy the role ARN: `arn:aws:iam::<ACCOUNT_ID>:role/agent-control-tower-relay-lambda`.

## 3. Create the initial developer policy (console, administrator)

1. IAM → **Policies** → **Create policy** → **JSON**. Paste `dev-policy-initial.json`.
2. Check the findings: no errors and no security warnings, except the single accepted `apigateway:TagResource` INVALID_ACTION error (below). Suggestions about `Resource: *` on list and log-delivery actions are expected. If the console refuses to save because of that error, use the CloudShell steps in "Updating a developer policy".
3. **Next**. Name: `AgentControlTowerDeployInitial`. **Create policy**.

## 4. Create the developer user (console, administrator)

1. IAM → **Users** → **Create user**. User name: `agent-control-tower-dev`.
2. Turn on **Provide user access to the AWS Management Console** → **I want to create an IAM user** → custom password. **Next**.
3. **Attach policies directly**: `AgentControlTowerDeployInitial` and the AWS managed policy `SignInLocalDevelopmentAccess` (needed by `aws login`). **Next** → **Create user**.
4. Open the user → **Security credentials** → **Assign MFA device**. Register an authenticator app.
5. Do **not** create access keys.

Leave every other IAM user unchanged.

## 5. CLI login (developer)

Requires AWS CLI 2.32.0 or newer (`aws --version`).

1. In a private browser window, sign in at `https://<ACCOUNT_ID>.signin.aws.amazon.com/console` as `agent-control-tower-dev` (not root, not another IAM user).
2. In Terminal:

   ```sh
   aws login --profile agent-control-tower
   ```

   Region: `ap-northeast-1`. In the browser, choose the `agent-control-tower-dev` session.
3. Check the identity:

   ```sh
   aws sts get-caller-identity --profile agent-control-tower
   ```

   The `Arn` must be `arn:aws:iam::<ACCOUNT_ID>:user/agent-control-tower-dev`. If it shows `root` or another user, run `aws logout --profile agent-control-tower` and repeat.

Credentials are temporary and refreshed for up to 12 hours.

## 6. Deploy (developer, after approval)

Every command uses `--profile agent-control-tower --region ap-northeast-1`.

Checks before creating anything:

```sh
aws cloudformation list-stacks --query "StackSummaries[?StackName=='agent-control-tower'].[StackName,StackStatus]" --profile agent-control-tower --region ap-northeast-1
aws dynamodb list-tables --profile agent-control-tower --region ap-northeast-1
aws apigatewayv2 get-apis --query 'Items[].[Name,ApiId]' --profile agent-control-tower --region ap-northeast-1
aws logs describe-log-groups --log-group-name-prefix agent-control-tower-relay --profile agent-control-tower --region ap-northeast-1
aws s3api head-bucket --bucket agent-control-tower-deploy-<ACCOUNT_ID>-apne1 --profile agent-control-tower --region ap-northeast-1
aws lambda get-account-settings --profile agent-control-tower --region ap-northeast-1
```

Stop if a stack, table, API, log group or bucket with our name already exists.

IAM Access Analyzer policy validation of every document (read-only). Stop on any `ERROR` or `SECURITY_WARNING`, with one recorded exception:
`ERROR INVALID_ACTION "The action apigateway:TagResource does not exist."` in the developer policies. HTTP API CreateStage authorizes
`apigateway:TagResource` on `/apis/{id}/stages` even though Access Analyzer does not know the action (see "Accepted Access Analyzer exception" below).
No other INVALID_ACTION is accepted.

```sh
for f in iam/out/lambda-role-policy.json iam/out/dev-policy-*.json; do
  echo "== $f"
  aws accessanalyzer validate-policy --policy-type IDENTITY_POLICY --policy-document "file://$f" \
    --query 'findings[].[findingType,issueCode,findingDetails]' --output text --profile agent-control-tower --region ap-northeast-1
done
aws accessanalyzer validate-policy --policy-type RESOURCE_POLICY --validate-policy-resource-type AWS::IAM::AssumeRolePolicyDocument \
  --policy-document file://iam/out/lambda-trust-policy.json --query 'findings[].[findingType,issueCode]' --output text \
  --profile agent-control-tower --region ap-northeast-1
```

Deploy bucket (new buckets have Block Public Access, SSE-S3 and owner-enforced ownership by default; check them):

```sh
aws s3api create-bucket --bucket agent-control-tower-deploy-<ACCOUNT_ID>-apne1 \
  --create-bucket-configuration LocationConstraint=ap-northeast-1 --profile agent-control-tower --region ap-northeast-1
aws s3api get-public-access-block --bucket agent-control-tower-deploy-<ACCOUNT_ID>-apne1 --profile agent-control-tower --region ap-northeast-1
aws s3api get-bucket-encryption --bucket agent-control-tower-deploy-<ACCOUNT_ID>-apne1 --profile agent-control-tower --region ap-northeast-1
aws s3api get-bucket-ownership-controls --bucket agent-control-tower-deploy-<ACCOUNT_ID>-apne1 --profile agent-control-tower --region ap-northeast-1
```

Expected: all four public-access settings `true`, `AES256`, `BucketOwnerEnforced`.

Package and deploy:

```sh
cd cloud && node scripts/vendor.js
aws cloudformation package --template-file template.yaml --s3-bucket agent-control-tower-deploy-<ACCOUNT_ID>-apne1 \
  --output-template-file packaged.yaml --profile agent-control-tower --region ap-northeast-1
aws cloudformation validate-template --template-body file://packaged.yaml --profile agent-control-tower --region ap-northeast-1
aws cloudformation deploy --template-file packaged.yaml --stack-name agent-control-tower \
  --capabilities CAPABILITY_AUTO_EXPAND \
  --parameter-overrides RelayRoleArn=arn:aws:iam::<ACCOUNT_ID>:role/agent-control-tower-relay-lambda BudgetEmail=<EMAIL> \
  --profile agent-control-tower --region ap-northeast-1
aws cloudformation describe-stacks --stack-name agent-control-tower --query 'Stacks[0].Outputs' --profile agent-control-tower --region ap-northeast-1
```

`ApiUrl` is `https://<API_ID>.execute-api.ap-northeast-1.amazonaws.com`. Note the `<API_ID>`.

If the deploy fails: read the first `CREATE_FAILED` event, which usually names the missing permission:

```sh
aws cloudformation describe-stack-events --stack-name agent-control-tower --max-items 30 \
  --query "StackEvents[?contains(ResourceStatus,'FAILED')].[LogicalResourceId,ResourceStatusReason]" --profile agent-control-tower --region ap-northeast-1
```

A stack in `ROLLBACK_COMPLETE` must be deleted (`aws cloudformation delete-stack ...`) before the next attempt. Do not widen permissions without the owner's approval; never switch to root.

## Accepted Access Analyzer exception

| Item | Value |
|---|---|
| Finding | `ERROR INVALID_ACTION: The action apigateway:TagResource does not exist.` |
| Statement | `HttpApiStageTagOnCreate`: only `apigateway:TagResource`, only `arn:aws:apigateway:ap-northeast-1::/apis/*/stages` (initial) or `/apis/<API_ID>/stages` (steady), `aws:RequestedRegion = ap-northeast-1` |
| Evidence | First deploy (2026-12-11) failed: `not authorized to perform: apigateway:TagResource on resource: arn:aws:apigateway:ap-northeast-1::/apis/w2iywe1da7/stages`. SAM always tags the `$default` stage (`httpapi:createdBy: SAM`). AWS re:Post question QUMw9zvPe8RQ6SiE7YDEKmRQ reports the same behavior |
| Not granted | `apigateway:UntagResource`: no error required it; the stage resource schema lists it only for updates. Add it only if an update fails on it |

## Updating a developer policy (console, or CloudShell if the console refuses to save)

Console: IAM → **Policies** → open the policy → **Edit** → **JSON** → replace the whole text with the new file → **Next** → **Save changes**. IAM keeps up to 5 versions; the new one becomes the default.

CloudShell (as the administrator, in the same account):

1. Open CloudShell (icon in the console's top bar). Region does not matter for IAM.
2. **Actions** → **Upload file** → choose the local file, for example `cloud/iam/out/dev-policy-initial.json`. It is uploaded to the home folder.
3. Check it arrived unchanged: `ls -l ~/dev-policy-initial.json && sha256sum ~/dev-policy-initial.json` and compare with `shasum -a 256 cloud/iam/out/dev-policy-initial.json` on the Mac.
4. If the policy already has 5 versions, delete the oldest non-default one first:
   `aws iam list-policy-versions --policy-arn arn:aws:iam::<ACCOUNT_ID>:policy/AgentControlTowerDeployInitial`
   `aws iam delete-policy-version --policy-arn arn:aws:iam::<ACCOUNT_ID>:policy/AgentControlTowerDeployInitial --version-id v1`
5. Create the new default version:
   `aws iam create-policy-version --policy-arn arn:aws:iam::<ACCOUNT_ID>:policy/AgentControlTowerDeployInitial --policy-document file://dev-policy-initial.json --set-as-default`
6. Confirm: `aws iam get-policy --policy-arn arn:aws:iam::<ACCOUNT_ID>:policy/AgentControlTowerDeployInitial --query Policy.DefaultVersionId`
7. Delete the uploaded file: `rm ~/dev-policy-initial.json`

## 7. Narrow the developer policy right after the first deploy (administrator)

```sh
node iam/render.js --account <ACCOUNT_ID> --api-id <API_ID>
```

1. IAM → **Policies** → **Create policy** → **JSON**. Paste `cloud/iam/out/dev-policy-steady.json`. Check the findings (only the accepted `apigateway:TagResource` exception). Name: `AgentControlTowerDeploySteady`. If the console refuses to save, use CloudShell: upload the file, then `aws iam create-policy --policy-name AgentControlTowerDeploySteady --policy-document file://dev-policy-steady.json`.
2. User `agent-control-tower-dev` → **Permissions** → **Add permissions** → attach `AgentControlTowerDeploySteady`.
3. Remove `AgentControlTowerDeployInitial` from the user, then delete that policy.

Steady drops bucket, function, table and log-group creation and all HTTP API writes outside `<API_ID>`. Updates and stack deletion still work.

## 8. Pause: no deploys planned (administrator)

- Remove `AgentControlTowerDeploySteady` from the user (keep the policy for later).
- Optionally remove the console password and `SignInLocalDevelopmentAccess`.
- Developer: `aws logout --profile agent-control-tower`.

The relay keeps running; it does not need the developer user.

## 9. Remove everything

Developer, with the steady policy attached:

```sh
aws cloudformation delete-stack --stack-name agent-control-tower --profile agent-control-tower --region ap-northeast-1
aws cloudformation wait stack-delete-complete --stack-name agent-control-tower --profile agent-control-tower --region ap-northeast-1
aws s3 rb s3://agent-control-tower-deploy-<ACCOUNT_ID>-apne1 --force --profile agent-control-tower --region ap-northeast-1
aws logout --profile agent-control-tower
```

The stack deletes the API, function, table (with all data), log groups and budget.

Administrator, in the console afterwards:

1. Role `agent-control-tower-relay-lambda`: delete it (the inline policy goes with it).
2. User `agent-control-tower-dev`: remove the MFA device, then delete the user.
3. Policies `AgentControlTowerDeploySteady` and `AgentControlTowerDeployInitial` (if still present): delete.
4. Check that nothing named `agent-control-tower*` remains in CloudFormation, Lambda, DynamoDB, API Gateway, CloudWatch Logs, S3 and Budgets.
