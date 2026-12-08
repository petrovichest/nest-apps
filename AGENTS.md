# CodexNest repository guidance

## Local instance updates

- The user updates the locally running CodexNest and ClaudeNest instances themselves through
  each application's update button. Agents must not update, reinstall, deploy to, or restart
  those instances.
- Agents publish changes only by committing and pushing to GitHub. This project-specific rule
  overrides general deployment authorization; pushing changes must not trigger a local update.

## Commit attribution

- Do not add `Co-Authored-By: Claude Code` or any other AI/tool attribution lines to commit
  messages. Commits are authored by the user only. A commit subject may still refer to the
  Claude runtime when it describes a product feature.

## Release and lifecycle diagnostics

- Follow [docs/release-safety.md](docs/release-safety.md) before publication.
  The unified rolling release (`rolling-latest`) publishes all four apps after CI for the exact commit.
  The full native lifecycle workflow runs manually for diagnosis.
  Run the full OpenNest diagnostics for changes to its native runtime, installer, or recovery.
- Verify the exact commit on a working branch, then fast-forward `main` after
  `verify` passes. Preserve branch protection and the updater's readiness and
  rollback checks. PRs and independent approvals are optional.
- The agent responsible for a task must integrate the work from every branch created
  for that task, including delegated branches, into `main` through this verification
  flow. Once `origin/main` contains the verified work, delete those task branches
  locally and on `origin` if pushed. Check each branch for remaining work before
  deleting it. Leave unrelated branches alone. If integration or cleanup is blocked,
  keep the affected branch and report its name and the blocker.
- Run native lifecycle tests in an isolated installation with its own HOME, state,
  credentials, ports, service manager, and native daemon. Keep user installations
  and credentials out of the fixture.
- Report code, CI, lifecycle evidence, publication, and installation health separately.
  Confirm the installed application's state before saying it was updated or recovered.

## Team orchestration

- CodexNest Team mode is an application-owned managed orchestration mechanism implemented in this
  repository. It is not Codex's native multi-agent or subagent mode.
- Team delegation must use the `codexnest` managed-task dynamic tools and the persisted
  `teamOrchestration` state. Do not route Team work through Codex's native subagent tools.
- Do not use Codex product documentation as the source of truth for Team behavior; this mechanism
  exists only in CodexNest. Read the local implementation, tests, and orchestration notes instead.
  Consult Codex documentation only when an underlying app-server protocol or configuration detail
  itself needs verification.
- Preserve the boundary between these mechanisms. Team parent and managed child sessions disable
  native agent tools as runtime isolation; native subagent support elsewhere in the projection is
  not the implementation of Team mode.
