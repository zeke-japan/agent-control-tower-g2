#!/usr/bin/env node
'use strict';
const { run } = require('../lib/cli');
const ac = new AbortController();
let hits = 0;
process.on('SIGINT', () => {
  if (++hits > 1) process.exit(130);
  ac.abort(); // waits notice this, clean up and return 130
});
run(process.argv.slice(2), { signal: ac.signal }).then(
  (code) => {
    process.exitCode = code;
    process.stdin.pause();
  },
  (e) => {
    console.error(`✖ Unexpected error: ${e && e.message}`);
    process.exit(1);
  },
);
