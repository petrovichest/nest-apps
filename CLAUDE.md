# Claude repository guidance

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
