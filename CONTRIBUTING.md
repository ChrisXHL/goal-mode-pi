# Contributing to goal-mode-pi

Thanks for helping make coding-agent workflows more reliable and reviewable.

## Before you start

- Use an issue for bugs, focused improvements, and design discussion.
- Keep pull requests small enough to review and verify independently.
- Do not open a public issue for a suspected vulnerability; follow [SECURITY.md](SECURITY.md).
- Never include credentials, local session data, `.goal-mode-pi/`, or unrelated generated output.

## Development setup

Requirements:

- Node.js 22.19 or newer
- npm 10 or newer

```bash
git clone https://github.com/ChrisXHL/goal-mode-pi.git
cd goal-mode-pi
npm ci --ignore-scripts
npm rebuild node-pty
npm run typecheck
npm test
```

Some interactive and Electron paths require a compatible local `pi` installation. Most repository tests run without provider credentials or model calls.

## Pull-request expectations

A useful pull request explains:

1. the user or maintainer problem;
2. the smallest behavior change that solves it;
3. the evidence used to verify it;
4. any security, compatibility, or migration consequences.

Add or update tests when behavior changes. The required baseline is:

```bash
npm run typecheck
npm test
```

Changes to terminal execution, paths, session persistence, command handling, or dependencies should include an explicit security-boundary review in the pull-request description.

## Reporting real-world usage

External usage reports are valuable even when no code change is needed. Include the operating system, Node version, workflow shape, result, and any limitation you observed. Remove private repository names, prompts, paths, and credentials before posting.
