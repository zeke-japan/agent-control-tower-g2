'use strict';
const { call } = require('../api');
const { readCredentials } = require('../credentials');
const { NPX } = require('./constants');
const C = require('./common');
const { CliError, say } = require('./util');

async function pair(ctx) {
  const cr = readCredentials(ctx.p.credentials);
  if (!cr.ok) throw new CliError('E_NO_CREDENTIALS', `No usable credentials (${cr.error}).`, `Run: ${NPX} setup`);
  const creds = cr.creds;
  let st;
  try {
    st = await C.status(ctx, creds);
  } catch (e) {
    if (e && e.status === 401) throw new CliError('E_TOKEN', 'The cloud no longer accepts this PC\'s credentials.', `Run: ${NPX} setup`);
    throw C.netFail(e, 'Checking the credentials');
  }
  let r;
  try {
    r = await call(creds.api, 'POST', '/v1/pc/pairing-code', { token: creds.pc_token, body: {}, timeoutMs: 5000 });
  } catch (e) {
    throw C.netFail(e, 'Getting a pairing code');
  }
  if (st.paired) {
    // The status endpoint only says "paired" (not "paired again"), so a second phone cannot be detected from here.
    C.showCode(ctx, r.pairing_code, r.label || creds.label);
    say(ctx, 'A phone is already paired with this PC. Phones that are already connected keep working until you disconnect them on the phone.');
    say(ctx, 'The code works once and expires in 10 minutes. Enter it on the new phone; I cannot see when it is used.');
    return 0;
  }
  await C.waitForPairing(ctx, creds, r.pairing_code, r.label || creds.label);
  return 0;
}
module.exports = { pair };
