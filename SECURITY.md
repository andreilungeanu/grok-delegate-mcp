# Security

## What this plugin does

`grok-delegate-mcp` spawns **Grok Build** (`grok`) in your workspace, in Grok Build's **auto
mode**: routine work runs unasked, and Grok Build flags the rest, such as an edit to a settings or
hook file, or a `git push` the brief does not clearly ask for. A flagged action goes to you as a
form when the host runs `delegate` as an MCP task and offers form elicitation. When you decline,
when nobody answers within 10 minutes, or when the call has no way to ask you, it is refused and
Grok Build is told to carry on without it. The result names what was not approved.

What gets flagged is Grok Build's judgement, not a sandbox. Deleting a folder in the workspace,
a `curl` upload and reading a config file in the home folder can all run unasked.

Where auto mode is switched off in Grok Build, a session follows the permission settings Grok Build
loads for you, including those it imports from Claude Code. If these skip approvals, everything
runs unasked.

With `approvals: "always"` on a call, the session opens in Grok Build's always-approve, and the
bridge answers each permission request with the broadest allow option the agent offered
(`allow_always`, else `allow_once`).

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
