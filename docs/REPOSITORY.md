# KYRO repository guide

## Where to make a change

| Work | Start here | Check with |
|---|---|---|
| Desktop window, local runtime bridge and desktop workflow | `desktop/start.ts`, `desktop/main.cjs`, `desktop/preload.cjs`, `desktop/worker.ts`, `desktop/controller.ts`, `desktop/chats.ts`, `desktop/questions.ts`, `desktop/preview.ts`, `desktop/serve.cjs`, `desktop/site-view.cjs`, `desktop/routes.ts`, `desktop/provider-check.ts`, `desktop/vault.cjs`, `desktop/index.html`, `desktop/ui.js`, `desktop/style.css` | `npm.cmd run test:desktop`, `npm.cmd run test:window`, [guide](DESKTOP.md) |
| Private Telegram task monitoring, operator pause and CLI goal mode | `modes/task-view.ts`, `modes/task-pause.ts`, `modes/telegram.ts`, `modes/cli.ts`, `index.ts`, `modes/planner/planner.ts` | `modes/test-interfaces.ts`, `modes/test-telegram.ts` |
| Startup and command routing | `index.ts`, `tui/wakeup.ts`, `modes/cli.ts`, `modes/telegram.ts` | `modes/test-telegram.ts` and local CLI |
| Task profiles, adaptive ranking and spending | `ai/model-pool.ts`, `ai/task-routing.ts`, `ai/model-gateway.ts`, `modes/task-store.ts` | `ai/test-task-routing.ts`, `ai/test-providers.ts`, `modes/test-recovery.ts` |
| Provider selection and retries | `ai/model-gateway.ts`, `ai/providers.ts`, `ai/context.ts` | `ai/test-routing.ts`, `ai/test-providers.ts` |
| Plans, approval and execution | `modes/planner/planner.ts`, `modes/agent/agent.ts`, `modes/agent/tool-executor.ts` | `modes/planner/test-execution.ts`, `modes/agent/test-runtime.ts` |
| Browser verification | `modes/browser/site.ts`, `modes/browser/inspect.ts`, `modes/browser/verify.ts`, `modes/browser/demo.ts`, `examples/bouquet/` | `modes/browser/test-site.ts`, `modes/test-telegram.ts`, `npm.cmd run test:browser` |
| Git and task review | `modes/git/repository.ts`, `modes/git/review.ts`, `modes/git/cli.ts`, `modes/git/checkpoints.ts` | `modes/git/test-git.ts`, `modes/test-telegram.ts` |
| Feature specifications | `modes/spec/generate.ts`, `modes/spec/specification.ts`, `modes/spec/execute.ts` | `modes/spec/test-specification.ts` |
| Project memory | `modes/memory/store.ts`, `modes/memory/commands.ts`, `modes/task-store.ts` | `modes/memory/test-memory.ts`, `ai/test-providers.ts` |
| Skills, plugins and local MCP | `modes/extensions/catalog.ts`, `modes/extensions/mcp.ts`, `modes/extensions/cli.ts`, `modes/agent/agent-tools.ts`, `modes/agent/tool-executor.ts` | `modes/extensions/test-extensions.ts` and [extension guide](EXTENSIONS.md) |
| Coder and reviewer workflow | `modes/team/contract.ts`, `modes/team/delegate.ts`, `modes/team/coordinator.ts`, `modes/team/verify.ts`, `modes/team/cli.ts` | `modes/team/test-team.ts`, `npm.cmd run benchmark:team` |
| Scheduling, workers and workspace locks | `modes/queue/store.ts`, `modes/queue/worker.ts`, `modes/queue/commands.ts`, `modes/task-store.ts`, `index.ts` | `modes/queue/test-queue.ts`, `modes/test-telegram.ts` |
| Task recovery | `modes/task-store.ts` | `modes/test-recovery.ts` |
| Application scaffolding | `modes/project/create.ts`, `modes/project/template.ts` | `modes/project/test-project.ts` |
| Diagnosis and retesting | `modes/repair/repair.ts`, `modes/repair/checks.ts`, `modes/repair/diagnose.ts` | `modes/repair/test-repair.ts` |
| Repository queries | `modes/repository/commands.ts`, `index.ts`, `syntax.ts` and `retrieve.ts` in the same directory | `modes/repository/test-repository.ts` |

Agent skill reads can share paths and reference text with the selected provider. A granted workflow can send declared file contents to a local server after approval, and the Agent can share its observations with the provider. Keep credentials out of both. Protect the user grant file at `~/.kyro/extensions.json`.

## Follow a request

At the CLI mode prompt try `/repo Change how repairProject verifies corrections`. Inspect the suggested files with `/repo refs repairProject` or `/repo search verify`. Use `repo` by itself to switch directories. The map reports counts of files, test files and relative import edges, plus external imports and widely referenced source modules.

1. A session keeps one index in memory. Each refresh walks the selected directory in sorted order and applies nested `.gitignore` rules. File identities, sizes and nanosecond change and modification timestamps determine reuse. New or changed files are parsed again. The term index and relative import graph are rebuilt on changes or deletions. Switching workspaces replaces the session index.
2. KYRO redacts known credentials before parsing. It splits compound names, normalizes simple plurals and indexes terms. The TypeScript scanner supplies declaration and reference lines and literal imports for JS and TS. Relative imports can map JavaScript output to TypeScript, including directory index files and the project's conventional `dist` to `src` layout. Other supported text formats use paths and content.
3. Queries favor rare terms, path matches, declarations and test descriptions. A diagnostic can name the file and line directly. Scores spread one import hop in either direction. A relevant counterpart gets the second slot, favoring directly connected tests and implementations. The engine then looks for up to three applicable instruction files and fills remaining space from the ranked list.
4. Excerpts center on a diagnostic line or a line matching query terms. A byte count includes the UTF-8 JSON array, paths, labels, line numbers, separators and escaping. The default is 8,192 bytes. The internal function accepts 128 to 65,536 bytes. Search returns up to 30 literal matches, references up to 50 locations. Command display is capped at 10,000 UTF-16 code units.

## What leaves the workspace

- [Team tasks](../README.md#verify-a-change-with-a-coder-and-reviewer) share the selected module, goal and development examples after confirmation. The reviewer also sees the proposed replacement. The coordinator keeps acceptance data out of model prompts, compares outputs locally and handles the approved write and rollback history.
- [Queued tasks](../README.md#schedule-background-agent-tasks) persist goals, workspace identity, model restrictions and progress in the local task database. Jobs run through the existing Agent with the submitting owner's permissions. No provider keys or standing approvals are stored in the queue.
- [Browser verification](../README.md#verify-a-browser-flow) serves only the listed site snapshot on loopback. Screenshots and reports stay in the task store directory. Private Telegram reviews include the flow, proposed CSS change and diagnostic summaries. No model receives the site.
- CLI inspection uses no inference. The private Telegram command sends results to Telegram. Project instructions in `AGENTS.md`, `CLAUDE.md`, `CONTRIBUTING.md` and `.github/copilot-instructions.md` are untrusted content. Directory rules are selected for matching paths. They grant no permissions.
- [Project memory](../README.md#remember-project-decisions) is stored separately from the in-memory file index. Planner and Agent prompts may include up to five user-saved notes matching the current owner and workspace. The notes have their own 1,500-byte budget. Indexing never saves repository contents as notes.
- Agent steps refresh the workspace and append up to 1,200 bytes of paths and symbol locations to a copy of the user prompt when space permits. Explicit file tool results follow the existing context rules. The same behavior applies to Agent steps in a plan.
- Model-assisted repairs rank only captured project inputs against diagnostics. The 12,000-byte section limit excludes diagnostics, repair history and SDK formatting. The model receives selected editable source and test excerpts. The proposed target must match a supplied source excerpt and a unique location in the original file. Approval and a fresh retest still apply.
- The index skips hidden paths except `.github`, common build and dependency directories, selected sensitive names, linked files and directories, binary input, invalid UTF-8 and private key headers. Redaction is best effort. Review which directories you expose. Git global excludes and custom ignore systems are outside this implementation.

## Limits and implementation choices

A traversal visits at most 20,000 entries across 24 nested directory levels, indexes up to 2,000 files and allows 256 KiB per file and 8 MiB in aggregate. A partial map indicates a traversal or aggregate limit. Large individual files are skipped. Work runs synchronously, so a slow filesystem can delay a bot response. Identifier references are lexical. Aliases, overloaded names and computed imports may need manual inspection.

| Option | Decision and trade-off |
|---|---|
| TypeScript compiler scanner | Reuse the installed compiler. Keep its unstable scanner API in one adapter and run scanner tests on upgrades. This avoids loading a full language service for each workspace. |
| ripgrep | Cached lines support bounded literal searches and the same redaction as retrieval. Revisit an external executable if larger repositories require it. |
| ts-morph | Defer the additional project model and compiler compatibility work until a task needs typed transformations. |
| Tree-sitter | Additional language grammars and distribution costs could be worthwhile for broader symbol support. |
| Language Server Protocol | Semantic references would improve scope resolution. A server needs lifecycle management, workspace synchronization and timeouts. |
| SQLite full-text search | An option for larger indexes. Persisting source terms would require cleanup and explicit isolation between projects. |
| Embeddings | The prepared tasks give no evidence of incremental benefit. Keep retrieval deterministic and collect harder examples before adding model calls or vector storage. |

The only added package is `ignore@7.0.18`. The existing project walker has no nested ignore semantics. Hand-written glob matching would need to handle negation, directory scope and precedence. Calling Git for every workspace adds a process and assumes Git configuration. The pinned library adds a dependency to review on updates and rule matching per visited path. Tests exercise nested negation and removal after rule changes.

## Reproduce the retrieval check

```powershell
node --import tsx --test modes/repository/test-repository.ts
```

The fixture creates six modules and six tests with numbered filenames, misleading matches in code and documentation, an unrelated test and a project instruction file. Each request has two expected paths. Recall at two counts how many expected paths occur in the first two sections divided by twelve. Complete pairs counts requests with both expected paths. The test checks repeatability, the matching symbol and a 1,200-byte budget per request. This is a small synthetic evaluation. See [progress](PROGRESS.md#phase-5--repository-intelligence) for results and remaining risks.
