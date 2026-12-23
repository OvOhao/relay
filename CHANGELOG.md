# Changelog

## Unreleased

### New

- **Sealed jobs** (`sealed`): a read-only job that sees only the files in its folder, without MCP servers or network for
  its commands. `web: true` adds public web search. Paper reviews now run this way.
- **ssh for Codex jobs that write code** (`codexSsh`, off by default). It opens `~/.ssh` and the network to the job: read
  [the security note](docs/settings.md#codexssh-file-only-default-off) before you turn it on.
- **Default effort for each account**, Claude and Codex.
- **Weekly pacing can be switched off** for an account that should run at full speed until its limit.
- **A clearer overview**: `relay_overview` groups work by project and lists open decisions, which you can mark as
  resolved. The panel shows the same as **Task overview** cards.
- `RELAY_ALL_TOOLS=1` lists the review tools in any session.

### Changed

- A job for a named account waits for that account instead of moving to another one. `account_fallback: true` allows the
  move. The chosen account and model also survive handoffs, wakes and follow-ups.
- Waiting jobs need no process. One leader can have 40 of them (`maxQueuedPerLeader`).
- Claude workers start without Claude Code's git snapshot, which saves time and tokens (`workerGitSnapshot`).
- Relay tidies its own folder: finished jobs become a summary after 30 days (`jobRetentionDays`), and old task-document
  history is trimmed (`taskDocHistoryKeep`).
- Relay uses the newest Codex CLI installed, not the first on `PATH`. `codexPath` picks one.

### Fixed

- Usage works with the new format of Claude Code's `/usage`.
- Isolated jobs no longer fail with `spawn E2BIG` when Relay knows many projects.
- A parked job that may change files keeps that right when it wakes.
- Resumed Codex jobs are checked only for their own turns.
- Account cards show the current trust state of a folder.
- A tool call whose window has gone away stops and frees its locks instead of hanging.

### Documentation

- Both READMEs rewritten. New pages: [Tools and job options](docs/tools.md) and [Settings](docs/settings.md).
