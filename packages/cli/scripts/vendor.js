'use strict';
// Copies the shared policy modules into the npm package (the package must be self-contained). A test checks they are identical.
const fs = require('node:fs');
const path = require('node:path');
for (const f of ['policy.js', 'config.js']) {
  const src = path.resolve(__dirname, '..', '..', '..', 'tools', 'policy', f);
  const dst = path.resolve(__dirname, '..', 'lib', 'vendor', f);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
}
console.log('vendored tools/policy/{policy,config}.js -> packages/cli/lib/vendor/');
