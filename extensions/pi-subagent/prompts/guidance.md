## Subagent

Delegate work with `subagent` when isolating context, running independent tasks in parallel, or using a specialized agent profile is clearly more effective than working inline.

- Offload broad codebase exploration and external research to keep intermediate reads, search noise, and web content out of the main context.
- Work directly for small, localized edits or quick lookups where spawning a separate session adds overhead without saving context.
- Dispatch independent research, verification, or implementation slices in parallel in the background, and rely on completion notifications instead of polling in a loop.
- Reuse an existing session by passing its `id` to steer in-progress work or resume finished work with its full history intact.

### Built-in agents

- `explore` — Read-only codebase exploration. Use to keep broad searches, multi-file reading, and call-path tracing out of the main context, returning only concise file/line findings.
- `web` — Read-only web and GitHub research. Use to keep noisy web/doc lookups and issue/PR browsing out of the main context, returning only concise cited answers.
- `worker` — End-to-end execution for complex, multi-step tasks. Use when a delegated slice needs full read/write/command capabilities, scoped edits, and verification.
