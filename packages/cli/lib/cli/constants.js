'use strict';
// Cloud relay origin (stack agent-control-tower, ap-northeast-1). `--api <origin>` overrides it for development and tests.
const DEFAULT_API = 'https://k77jpxa7g5.execute-api.ap-northeast-1.amazonaws.com';
const PKG_NAME = 'agent-control-tower-g2';
const NPX = `npx ${PKG_NAME}`;
const MARKER = 'managed-by: agent-control-tower';
const HOOK_NAMES = { permission: 'agent-control-tower-permission', stop: 'agent-control-tower-turn-end' };
let version = 'unknown';
try {
  version = require('../../package.json').version;
} catch {
  /* running from the installed copy, which carries no package.json */
}
module.exports = { DEFAULT_API, PKG_NAME, NPX, MARKER, HOOK_NAMES, VERSION: version };
