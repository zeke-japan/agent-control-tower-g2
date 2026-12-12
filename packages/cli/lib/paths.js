'use strict';
// Every file location Agent Control Tower uses on the PC. All outside any workspace.
// ACT_HOME overrides the home directory for automated tests only.
const os = require('node:os');
const path = require('node:path');

function paths(home = process.env.ACT_HOME ? path.resolve(process.env.ACT_HOME) : os.homedir()) {
  const configDir = path.join(home, '.config', 'agent-control-tower');
  const appRoot = path.join(home, '.agent-control-tower');
  return {
    home,
    configDir, // 0700
    credentials: path.join(configDir, 'credentials.json'), // 0600: { api, pc_token, session_key, label, account_id }
    policyFile: path.join(configDir, 'policy.json'), // optional explicit allow roots (never created by setup)
    disabledFlag: path.join(configDir, 'disabled'), // kill switch: the Hook does nothing while this file exists
    appRoot,
    appDir: (version) => path.join(appRoot, 'app', version), // fixed copy the Hook runs from
    manifest: path.join(appRoot, 'install.json'), // what setup created (paths + hashes) for re-run and uninstall
    stateDir: path.join(appRoot, 'state'),
    lastRun: path.join(appRoot, 'state', 'last-run.json'), // metadata only: time + outcome code
    kiroHooksDir: path.join(home, '.kiro', 'hooks'),
    hookFile: path.join(home, '.kiro', 'hooks', 'agent-control-tower.json'),
    sandboxDir: path.join(home, 'agent-control-tower-sandbox'),
    sandboxFile: path.join(home, 'agent-control-tower-sandbox', 'hello.txt'), // the one file G2 can Allow out of the box
  };
}
module.exports = { paths };
