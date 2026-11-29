# Cross-family jobs

Pass the project’s absolute `cwd` to `relay_start`. Use the returned first job ID with `relay_wait` to collect the chain or `relay_cancel` to stop it. Every worker runs under the dispatching leader with the usual per-account limits. Across accounts, Relay reserves at most four Codex worker slots at once.

## Codex writes, Claude reviews, Codex fixes

```json
{
  "cwd": "/work/project",
  "agent": "codex", "scope": ["src"], "task": "Add input validation to the parser.",
  "steps": [
    {"agent": "claude", "task": "Review validation and test coverage."},
    {"agent": "codex", "scope": ["src", "test"], "task": "Address the review and test the parser."}
  ]
}
```

Up to six follow-ups get the original goal (its first 4,000 characters) and the previous job’s compact report, diff stat, changed paths, command results and post-checks. Failure stops the sequence unless the immediately following step specifies `"on":"always"`. The existing `then` shorthand keeps its historical default of `always` and gets only its own task and the compact input, not the first job's task.

## Claude and Codex critique a plan

```json
{
  "cwd": "/work/project",
  "dialogue": {
    "participants": [{"agent":"claude","role":"proposer"},{"agent":"codex","role":"critic"}],
    "task":"Propose and critique a migration plan for the parser.",
    "rounds":3, "stop_when":"agree"
  }
}
```

Each round gives both roles a turn. Each receives the latest reply (8,000 characters) and running summary (2,000 characters). Workers include a SUMMARY line and end with AGREE or DISAGREE followed by a colon and reason. Consecutive agreements end the dialogue early by default. Choose rounds to use the full budget of up to six rounds. A participant that sets read_only to false must supply scope or write_paths.
