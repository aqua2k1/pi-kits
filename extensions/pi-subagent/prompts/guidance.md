Delegate work with `subagent` when isolating context, running independent tasks in parallel, or using a specialized agent profile is clearly more effective than working inline.

- Work directly for small, localized edits or quick lookups where spawning a separate session adds overhead without saving context.
- Dispatch independent research, verification, or implementation slices in parallel in the background, and rely on completion notifications instead of polling in a loop.
- Reuse an existing session by passing its `id` to steer in-progress work or resume finished work with its full history intact.

## Built-in agents

- `explore` — Read-only codebase exploration. Use for searching across files, tracing architecture or call paths, and gathering structured file/line references without editing anything.
- `web` — Read-only web and GitHub research. Use for checking up-to-date external documentation, issues, PRs, or upstream repositories with cited source URLs.
- `worker` — End-to-end execution for complex, multi-step tasks. Use when a delegated slice needs full read/write/command capabilities, scoped edits, and verification.
