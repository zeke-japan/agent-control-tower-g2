# Security policy

Agent Control Tower (ACT) lets a person approve Kiro permission prompts from Even G2 glasses or a phone. Problems that could lead to an approval nobody made, to one user seeing another user's data, or to leaked credentials are taken seriously.

## Reporting a vulnerability

Please report privately. Do not open a public issue.

- Preferred: GitHub private vulnerability reporting: <https://github.com/zeke-japan/agent-control-tower-g2/security/advisories/new>
- Or email: zeke.labs.contact@gmail.com (subject starting with `[ACT security]`)

Include what you found, the steps to reproduce, the versions (Even Hub app, `npx agent-control-tower-g2 --version`) and the impact you expect. Do not include real tokens, pairing codes or file contents; describe them instead.

This is a project maintained by one person. Reports are acknowledged as soon as possible, usually within a few days. Please give reasonable time for a fix before public disclosure.

## Supported versions

Only the latest release of the Even Hub app and of the npm package `agent-control-tower-g2` receives fixes.

## Scope

In scope:

- The npm package `agent-control-tower-g2` (setup CLI and Kiro Hook)
- The Even Hub app Agent Control Tower
- The relay API used by both (`cloud/` in this repository)

Out of scope: Kiro itself, the Even Realities app and glasses firmware, denial of service by volume, and social engineering. Please test only with your own accounts and do not access other users' data.

## Design notes

How approvals are protected (two-step Allow, single-use confirmation, server-side checks, re-check on the PC before Allow takes effect) is described in [README.md](README.md#security) and [cloud/README.md](cloud/README.md).
