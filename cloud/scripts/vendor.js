'use strict';
// Copies the shared policy module into the Lambda package (SAM packages only cloud/). A test checks the copy is identical.
const fs = require('node:fs');
const path = require('node:path');
const src = path.resolve(__dirname, '..', '..', 'tools', 'policy', 'policy.js');
const dst = path.resolve(__dirname, '..', 'src', 'vendor', 'policy.js');
fs.mkdirSync(path.dirname(dst), { recursive: true });
fs.copyFileSync(src, dst);
console.log(`vendored ${path.relative(process.cwd(), src)} -> ${path.relative(process.cwd(), dst)}`);
