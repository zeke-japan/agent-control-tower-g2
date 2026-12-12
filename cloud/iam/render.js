'use strict';
// Writes the IAM JSON documents for one AWS account into cloud/iam/out/ (git-ignored: it contains the account ID).
//   node iam/render.js --account 123456789012              # trust, role permissions, initial developer policy
//   node iam/render.js --account 123456789012 --api-id abcd123456   # also the steady developer policy
const fs = require('node:fs');
const path = require('node:path');
const P = require('./policies');

function parse(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--account') o.account = argv[++i];
    else if (argv[i] === '--api-id') o.apiId = argv[++i];
    else if (argv[i] === '--out') o.out = argv[++i];
    else throw new Error(`unknown argument: ${argv[i]}`);
  }
  return o;
}
function render({ account, apiId, out = path.join(__dirname, 'out') }) {
  const docs = {
    'lambda-trust-policy.json': P.lambdaTrustPolicy(),
    'lambda-role-policy.json': P.lambdaRolePolicy({ account }),
    'dev-policy-initial.json': P.devPolicy({ account }, 'initial'),
  };
  if (apiId) docs['dev-policy-steady.json'] = P.devPolicy({ account, apiId }, 'steady');
  fs.mkdirSync(out, { recursive: true });
  for (const [f, d] of Object.entries(docs)) fs.writeFileSync(path.join(out, f), `${JSON.stringify(d, null, 2)}\n`);
  return Object.keys(docs).map((f) => path.join(out, f));
}
module.exports = { render };
if (require.main === module) {
  try {
    for (const f of render(parse(process.argv.slice(2)))) console.log(f);
  } catch (e) {
    console.error(`render: ${e.message}`);
    process.exit(1);
  }
}
