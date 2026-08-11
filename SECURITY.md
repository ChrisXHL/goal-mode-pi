# Security policy

## Supported versions

| Version | Security updates |
|---|---|
| 0.1.x | Supported |
| Earlier snapshots | Not supported |

## Report a vulnerability privately

Please use [GitHub private vulnerability reporting](https://github.com/ChrisXHL/goal-mode-pi/security/advisories/new). Do not open a public issue for a suspected vulnerability.

Include, when possible:

- the affected version or commit;
- a concise impact statement;
- reproducible steps or a minimal proof of concept;
- relevant operating-system and Node.js details;
- suggested mitigations, if known.

Maintainers aim to acknowledge a report within five business days and provide an initial status within ten business days. Timelines may vary with severity and reproducibility.

## Priority security boundaries

The project launches local agent processes, reads selected workspaces, handles session state, and can execute a user-declared test command. High-value reports include:

- command or argument injection;
- path traversal or access outside the selected workspace;
- unintended network or local-service exposure;
- credential or session-data disclosure;
- unsafe Electron renderer/main-process boundaries;
- queue or session confusion that causes work in the wrong repository;
- dependency or release-chain compromise.

Please test only against systems and repositories you own or are authorized to assess.
