# Security

## What this plugin does

`grok-delegate-mcp` spawns **Grok Build** (`grok`) in your workspace and **auto-approves every
permission it requests** over ACP, in every mode — `agent`, `plan` and `ask`. Each request is
answered with the broadest allow option the agent offered (`allow_always`, else `allow_once`).

The host can choose a lower level per call: `approvals: "auto"` opens the session in Grok Build's
auto mode, where its classifier decides what runs. What it asks to approve and nobody approves,
or that the host gives no way to ask about, is refused. The classifier is Grok Build's call, not
a sandbox: in a test it let an `rm -rf` of a folder in the workspace and a `curl` upload of a
file run unasked.

`workspace` is the agent's working directory, and a run can reach outside it. In `ask` the
CLI refuses shell commands and file writes. In `plan` it refuses its write tool outside the
plan file, while shell commands still run and can change files. In `agent`, delegated tasks
can create, modify, or delete files anywhere your user account can reach, and reach the
network.

Treat every `delegate` call like handing an engineer a shell on your machine. Your MCP host
is the orchestrator: it should scope the brief, then review `filesReportedByEditTools` and
the git diff. That field lists what the agent's edit tools reported touching; the git diff
is authoritative.

## Recommendations

- Point `workspace` at the smallest directory that contains the task (not `$HOME` or `/`).
  It scopes what the agent works on, not what it can reach.
- Review the git diff before committing, after every run — including `plan` and `ask` ones.
- Run verification (tests, lint) after delegation — the delegate skill asks Claude to do
  this, but automated gates in CI are still your backstop.
- `contextFiles` resolve against `workspace` and may point outside it. The bridge forwards
  attachments as they are; treat them as untrusted.
- Do not commit secrets (`.env`, credentials, tokens). The bridge does not redact them from
  agent context.

## Reporting vulnerabilities

If you find a security issue in this bridge (not in Grok Build or an MCP host),
please open a [GitHub Security Advisory](https://github.com/andreilungeanu/grok-delegate-mcp/security/advisories/new)
or email the maintainer listed in `package.json` instead of filing a public issue with
exploit details.
