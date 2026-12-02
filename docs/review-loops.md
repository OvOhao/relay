# External review leaders

Antigravity owns the project folder, writes the documents and code, and runs the experiments. Register its Relay identity and generate the stdio configuration:

```sh
relay leader add antigravity --provider google --role review
relay leader mcp-config antigravity --app antigravity
```

Install the emitted entry in Antigravity's MCP configuration, including its RELAY_LEADER environment variable. Configure a Claude worker account that takes jobs. The review identity has review tools, collection of its own jobs, leader messaging and help.

1. Call `relay_review_start` with the absolute project `cwd`, UTF-8 `doc_paths`, `title`, and `kind` (idea, experiment, paper or other). Include an optional focus. For a paper, give your written self-review in `self_review` on the first round.
2. Collect the returned job with `relay_wait` or `relay_poll`. Each round uses one fresh isolated Claude thread with read-only permissions, model alias opus and effort xhigh.
3. Revise the document and call `relay_review_respond` with `loop_id`, the round number, a summary, and one response per numbered point. Each response gives the integer point number, decision (accept, partial or reject), your explanation and an optional description of the change.
4. To continue, pass the loop ID to the next start. The reviewer sees the new snapshot, unified diff, previous review and responses. Use `close: true` on a response to finish early. The third response closes the loop automatically. Call `relay_review_status` for progress.

Relay writes round reviews, responses and the closing final-summary.md under `.relay-reviews/<loop-id>/` in the project. Its private archive under `<RELAY_HOME>/reviews/<project-key>/<loop-id>/` also holds loop.json and numbered snapshot files with SHA-256 hashes in the round manifest. The task document for the loop thread indexes the archive.
