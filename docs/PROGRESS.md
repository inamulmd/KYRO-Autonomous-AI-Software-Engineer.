# KYRO engineering progress

The latest milestone is [Phase 15](#phase-15--desktop-application). Phases 1B and 1C were pushed together as [1ba7296](https://github.com/inamulmd/KYRO-Autonomous-AI-Software-Engineer./commit/1ba72961e7d9b8c904ed9861c11d9af27acb1974). The GitHub main branch hash matched the local commit.

## Milestone and objective

Phase 1A | VERIFIED against the offline acceptance fixtures on Windows, 20 December 2026. The [Phase 0 audit](PHASE-0-AUDIT.md) records the older implementation and its original name. Its pending test integration is now complete.

## Problem and product value

A text response could complete a write with no file. The original Telegram regression produced two plan starts for two concurrent approvals of one plan. A failed shell command remained approved. The CLI had a separate, shorter approval loop. Developers now get an ordered record of operations and failures across both interfaces.

## Architecture and implementation

The SDK receives tool schemas. The runtime waits for a complete turn, validates every argument, collects proposals and asks for a decision on frozen action records. Reads return immediately. Approved changes execute in proposal order. The runtime checks the resulting file bytes, deletion, directory existence or shell exit status before sending a matching observation to the next turn. A failed operation stops the batch. The next step can only run after the preceding step returns verified observations.

The single-use Telegram decision is claimed synchronously before awaiting network I/O. The bot checks the configured owner and originating chat. Random IDs identify plans, requests and actions. The per-plan controller drives cancellation. Turn, tool and time budgets span Planner steps. No new dependencies were installed.

## Files changed

| Files | Responsibility |
|---|---|
| `modes/agent/agent.ts`, `modes/agent/agent-tools.ts` | Shared TaskRun, provider stream handling, strict schema validation, approval loop, deadlines and evidence checks |
| `modes/agent/types.ts`, `modes/agent/action-tracker.ts` | Task and workspace identity, action transitions, decisions and results |
| `modes/agent/tool-executor.ts` | Workspace checks, exclusive writes, prior contents checks, async shell execution and postconditions |
| `modes/planner/agent-step-executor.ts`, `modes/planner/planner.ts` | Shared step execution, approval adapter, error propagation and keyless injected scheduling |
| `modes/planner/plan-manager.ts`, `modes/planner/types.ts`, `modes/planner/plan-generator.ts` | Unique plan IDs, action histories and generation deadline |
| `modes/cli.ts`, `modes/telegram.ts` | Approval UI, cancellation, chat binding and duplicate callback handling |
| `modes/agent/test-runtime.ts`, `modes/test-telegram.ts` | Temporary workspaces, local shell cases, SDK and bot simulations |
| `index.ts`, `tui/wakeup.ts`, `ai/chat.ts` | KYRO product identity |
| `package.json`, `package-lock.json`, `README.md`, `docs/PROGRESS.md` | Package name, test commands, setup and milestone record |

## Verification and acceptance

`npm.cmd run typecheck` passed. `npm.cmd test` passed 23 tests with zero failures. The baseline and full suite ran with dotenv disabled and without live credentials. The SDK and Telegraf tests use dummy configuration and replace their network transports. No provider credits were used.

| Required case | Result | Evidence |
|---|---|---|
| 01 Read-only | PASS | Actual fixture contents returned with matching call ID, zero writes |
| 02 Approved create | PASS | Exact bytes verified and replay refused |
| 03 Rejection | PASS | No file, rejected action cannot be approved again |
| 04 Duplicate approval | PASS | Concurrent plan and action callbacks, one run and one file |
| 05 Expiry | PASS | Delayed approval ignored after deadline |
| 06 Shell failure | PASS | Exit 7 recorded, later write cancelled |
| 07 File failure | PASS | Conflicting create preserves user data. Text-only Planner success rejected |
| 08 Multiple rounds | PASS | Three decisions, four verified effects, shell sees preceding write |
| 09 Cancellation | PASS | Abort during approval prevents further inference and writes |
| 10 CLI and Telegram parity | PASS | Direct Agent and Planner accept/reject fixtures agree. Simulated Telegram matches direct bytes and refuses foreign chat and owner IDs |
| 11 Malformed arguments | PASS | Invalid second input blocks the whole turn. Incomplete SDK stream has zero approvals |
| 12 Provider timeout | PASS | Stalled injected adapter fails within its configured deadline |

Additional fixtures cover Windows junction replacement, changed target contents, unrelated evidence, sensitive paths, limits, SDK streaming and existing Planner dependency and shell guard tests.

## Remaining risks

- Live OpenRouter, live Telegram, interactive terminal prompts and large Telegram attachments were not exercised. The suite uses actual Telegraf handlers with mocked transport and the direct runtime with scripted decisions.
- Evidence applies to individual tool effects. Natural language matching covers a subset of explicit file and command requests. It cannot establish general program correctness. The low-level scheduler trusts its injected step implementation.
- Approvals and history are process-local. There is no durable recovery or transaction across a batch. A timed-out shell may have launched descendants or changed external state. Investigate before retrying.
- File checks reduce accidental escapes and stale writes. They cannot fully isolate hostile concurrent filesystem changes or an approved host command. Avoid sensitive directories and untrusted shell commands.
- The initial implementation uses conservative duplicate detection. Repeating an identical mutation or command within one task is blocked, even when intentional.

## Engineering effort and next step

Estimated effort for manual implementation and review is several developer days. This is an estimate, with no tracked labor hours.

Suggested commit is `feat: verify KYRO agent actions and consume approvals once`.

Phase 1A was pushed to KYRO main as `494dff1` and the remote branch hash was verified.

## Phase 1B | Model routing and recovery

**Status** | VERIFIED for in-process offline fixtures. Restart recovery is BLOCKED on durable storage.

### Problem and product value

A transient inference error previously ended a task after approved work may already have run. The shared gateway now retries only the model decision. The runtime owns the task, tool effects, permissions, verification and the original deadline throughout a switch.

### Architecture and files

| Files | Responsibility |
|---|---|
| `ai/model-pool.ts`, `ai/client.ts` | Validated model pool, catalog discovery, adapter lookup and free-only enforcement |
| `ai/model-gateway.ts`, `ai/model-errors.ts`, `ai/timeout.ts` | Per-task routing history, global queue, cooldowns, error normalization, usage and deadlines |
| `ai/context.ts`, `modes/agent/agent.ts` | Fit a copy of the message history to each attempt, validate before staging, verify prior file effects on resume |
| `modes/planner/plan-generator.ts`, `modes/planner/planner.ts`, `modes/planner/types.ts` | Shared session across generation and execution, plan validation, pause status and retained evidence |
| `ai/model-commands.ts`, `modes/cli.ts`, `modes/telegram.ts` | Model controls, switch notices and operator-directed in-process resume |
| `ai/test-routing.ts`, `modes/agent/test-runtime.ts`, `modes/test-telegram.ts`, `package.json` | New routing tests, isolated configuration and test registration |
| `README.md`, `docs/PROGRESS.md` | Configuration, operator controls and verification record |

The default request ceiling is 80 across the plan. Each decision has up to four attempts before pausing. Two attempts can run concurrently across tasks. Unavailable routes open a cooldown with exponential backoff, jitter and Retry-After protection. The next request checks eligibility again. The gateway keeps the last successful compatible model for the same purpose. A failed route loses that preference. Reported tokens count toward the next-request cutoff. The zero-dollar rule is enforced separately from usage reporting.

### Verification and acceptance

`npm.cmd run typecheck` passed. `npm.cmd test` passed 46 tests, zero failures and zero skips. Fixtures use the installed SDK with mocked HTTP, injected clocks, a local temporary workspace and no live keys. The numbered criteria below refer to the Phase 1B brief.

| Cases | Result | Evidence |
|---|---|---|
| 1-4 | PASS | Primary success, scoped 429, secondary success and third-model recovery after two failures |
| 5-7 | PASS | Exhaustion pauses, authorized resume, stalled provider timeout, malformed structured plan recovery and bounded attempts |
| 8-9 | PASS | Capability and authorization filtering excludes disabled, paid and unknown-price entries |
| 10-12 | PASS | A wrote answer.txt and appended a line through the shell. A then returned 429 and B returned 503. C received matching history. One approval, one file creation, one shell effect and a verified completed plan. Stale files block resume. |
| 13-15 | PASS | Retry-After, HTTP date, increasing backoff, re-entry after cooldown and provider/account pause |
| 16 | PASS | Cancellation stops the chain and removes queued work |
| 17 | BLOCKED | Restart recovery is explicitly conditional on persistence. No restart test is counted as passing. |
| 18 | PASS | Request and reported-token ceilings prevent additional inference |

The first recovery test failed because the last failed model remained preferred. The selection rule was corrected and rerun. No new dependency was installed.

### Limits and next step

No live rate-limit, catalog or Telegram experiment was run. Eligibility times are local estimates unless the provider gives a reset. Context fit uses a conservative byte estimate. Compaction preserves original messages locally and can omit large file bodies or shell output from the transmitted copy. Unreported tokens remain unknown. Quality and suitability depend on configuration. These fixtures do not measure real model quality.

Process exit loses the in-memory session. The CLI and Telegram wait for operator-directed resume during execution, within the original deadline. Headless callers supply a pause hook to retain the waiting call. Without a hook they receive a controlled routing error. Phase 1C needs independent authorized adapters and workspace policies. Bring forward safe checkpoints before claiming restart recovery.

Estimated manual implementation and review effort is several developer days. Suggested commit is `feat: route KYRO model requests with free-only fallback and safe pause`.

## Phase 1C | Cross-provider failover

**Status** | VERIFIED in offline Windows fixtures on 20 December 2026. Live services remain untested.

### Objective, problem and value

Switching models on one service cannot resolve a shared quota or a service outage. A developer can now authorize several independent destinations for a project. After a failure KYRO can finish the same task with a different provider while retaining the original approvals, deadlines and verified work.

### Architecture and files

| Files | Implementation |
|---|---|
| `ai/providers.ts`, `ai/client.ts`, `config/env.ts` | Registry, direct SDK clients, credential lookup, fixed endpoints, workspace authorization, local capability preflight, redaction and quota headers |
| `ai/model-pool.ts`, `ai/model-errors.ts`, `ai/model-gateway.ts` | Validated policy, scoped failures, independent provider queues, shared budgets, affinity, cooldowns and optional automatic resume |
| `ai/chat.ts`, `ai/model-commands.ts` | Line streaming, bounded calculator follow-ups and provider dashboard |
| `ai/checkpoint.ts`, `modes/agent/agent.ts`, `modes/agent/action-tracker.ts`, `modes/agent/tool-executor.ts` | Local pause records, execution evidence, sensitive operation checks and redacted observations |
| `modes/planner/plan-generator.ts`, `modes/planner/planner.ts`, `modes/planner/agent-step-executor.ts` | Bound planning session, retained step history, pending work, prior evidence and paused state |
| `modes/cli.ts`, `modes/telegram.ts` | Owner controls, switch notices, pause record delivery and in-process resume |
| `ai/test-providers.ts`, `modes/test-telegram.ts`, `package.json` | Deterministic SDK, policy, quota, recovery, concurrency and credential tests |
| `README.md`, `docs/model-pool.example.json`, `docs/PROGRESS.md` | Operator instructions, opt-in configuration and evidence |

The runtime keeps one task, workspace and action log across attempts. Each adapter returns an AI SDK language model. The SDK translates the same messages and tools for each destination. The gateway checks authorization before dispatch and again at the HTTP boundary. It can try a second model for a model-specific error. A shared limit opens a cooldown for the whole provider. Authentication, permission and billing errors stop retries. The gateway uses reported usage, [Groq reset headers](https://console.groq.com/docs/rate-limits) and local backoff when reset information is missing. The dashboard distinguishes untested providers from successful ones.

### Verification and acceptance

`npm.cmd run typecheck` passed. `npm.cmd test` passed 63 tests, zero failures, skips or cancellations. `node --import tsx index.ts --help` started with cloud keys cleared. Loading the Windows example through the gateway with keys cleared left only Ollama eligible and its health unchecked. No dependencies were added.

The end-to-end fixture used a real temporary directory and a local shell. OpenRouter proposed writing `KYRO` to `done.txt` and appending one line to `count.txt`. One approval covered both actions. OpenRouter then returned a simulated account-wide 429. Gemini returned a simulated 503. Groq received the same goal, prior tool results, byte verification and shell exit code. The plan completed with two recorded actions and exactly one appended line. The test inspected all four URLs, model IDs and authorization headers, both switch destinations, the OpenRouter cooldown and Groq's reported quota. All inference traffic was intercepted locally.

| Phase 1C cases | Result | Evidence |
|---|---|---|
| 1-2 | PASS | Successful primary turn and a separate model-specific 429 that stayed within OpenRouter |
| 3-6 | PASS | Account-wide limit skipped the second OpenRouter model. Gemini outage led to Groq completion. |
| 7-11 | PASS | Capability, provider disable, missing credentials, paid or unknown pricing and unauthorized workspaces excluded |
| 12-15 | PASS | Context and action IDs retained. One file write, one shell append, one task-bound approval. Duplicate Telegram callbacks consumed once. |
| 16-17 | PASS | Three cloud outages reached local Ollama after capability checks. Remote-backed Ollama refused. |
| 18-20 | PASS | Exhaustion saved a redacted record. Recovery retained requests and rechecked evidence. Manual and opt-in automatic resume covered. |
| 21-24 | PASS | Cancellation, secret filtering, invalid credentials and request limits stopped unsafe retries or disclosure in the fixtures |
| 25 | PASS | Truncated tool stream produced no actions. Only the complete replacement turn reached approval. |

An earlier recovery run spent seven requests instead of six. After an unsuccessful chain the gateway now restores configured priority. The concurrent queue fixture initially disabled the first provider before its request began. It now waits for the in-flight operation before changing policy. The complete suite passed after both fixes.

### Risks, effort and progress

Live authentication, real model quality, billing, provider quotas, Telegram delivery and Ollama on the target laptop are **NOT TESTED**. Direct cloud billing protection depends on accurate operator confirmation. Redaction cannot identify every possible secret. Quota and cost displays reflect local policy and available headers. Only OpenRouter has live catalog discovery. Provider adapters beyond the first four remain future work.

Pause records contain paths and execution metadata. The running process retains the executable conversation. Restart recovery remains **BLOCKED** pending Phase 2 persistence. Do not replay approvals from a pause record. After an interruption inspect the workspace and reconcile uncertain shell effects.

Estimated implementation and review effort is several developer days. Phases 1B and 1C share one routing implementation. Suggested commit for this milestone is `feat: add workspace-aware cross-provider failover to KYRO`.

The next step is Phase 2. Persist task and step state with a versioned action journal, then test process interruption between an approved operation and evidence recording.

## Phase 2 | Persistent tasks and recovery

**Status** | VERIFIED against the offline Windows recovery fixtures on 21 December 2026.

### Objective, problem and value

A terminated process previously lost its executable state. A retry could repeat work or use a stale approval. KYRO now records an approved task and each action transition, then reconstructs the remaining work on explicit resume. A shell command with an unknown outcome blocks recovery.

### Architecture and implementation

The installed Node 22.14 runtime includes SQLite. Its synchronous API lets KYRO commit a small snapshot before an external effect starts without introducing a server or a dependency. One SQLite statement replaces a versioned task record under full synchronization. A revision check prevents an outdated reader from claiming a task after another process has resumed or cancelled it. The original PID distinguishes live owners from interrupted tasks. The database is local to one machine.

| Files | Responsibility |
|---|---|
| `modes/task-store.ts`, `.gitignore` | SQLite schema, owner-scoped history, validated snapshots, interruption detection, revision checks, cancellation and local state exclusion |
| `modes/agent/action-tracker.ts`, `modes/agent/types.ts`, `modes/agent/tool-executor.ts`, `modes/agent/agent.ts` | Action lifecycle checkpoints, file and operation fingerprints, restored evidence, approval expiry and duplicate checks |
| `ai/model-gateway.ts` | Persist request and token counts, preserve provider eligibility restrictions and restore cooldowns |
| `modes/planner/plan-manager.ts`, `modes/planner/planner.ts` | Recreate plans, skip completed steps, retain limits and coordinate checkpoints |
| `modes/cli.ts`, `modes/telegram.ts` | Task commands, original owner and chat binding, CLI Agent as a one-step plan, cancellation and restart recovery |
| `modes/crash-fixture.ts`, `modes/test-recovery.ts`, `modes/test-telegram.ts`, `package.json` | Child process interruption, replay checks, isolated SQLite and Telegram fixtures, test registration |
| `README.md`, `docs/PROGRESS.md` | Recovery instructions and acceptance evidence |

The original plan, step results, action metadata, counters and deadlines are retained. Raw tool payloads are excluded. On restart the runtime rebuilds a concise execution context, verifies the current workspace and compares file bytes with stored SHA-256 digests. A matching in-flight file result can be reconciled without rewriting it. Approvals for unstarted actions expire. Identical verified actions stay blocked even with new model call IDs.

### Verification and acceptance

`npm.cmd run typecheck` passed. `npm.cmd test` passed 70 tests with no failures, skips or cancellations. The suite used mocked model responses, temporary SQLite databases, local child processes and real file and shell effects in temporary directories.

| Criterion | Result | Evidence |
|---|---|---|
| Phase 2 restart acceptance and Phase 1B case 17 | PASS | A child exited during the second step. A new runtime reopened the task, preserved the first step, retained the original budgets and wrote only the remaining file. The shell append produced exactly one line. |
| History, session, plan, action and approval persistence | PASS | Reopened records retained original IDs, goal, steps, counters, approvals and verification evidence. Telegram history was isolated by owner and chat. |
| Interrupted writes and stale approvals | PASS | A child exited after file creation before the evidence update. Matching bytes passed verification. Unused approvals expired and a fresh refusal left the workspace unchanged. |
| Unknown shell result and duplicate command | PASS | A child exited after a shell effect before the evidence update. Recovery was blocked. A separate test rejected an identical completed command under a new call ID. |
| Drift, cancellation and stale claim | PASS | A changed file blocked inference. A cancelled record rejected a competing stale resume. |
| Provider pause | PASS | A simulated 429 survived process exit. The restored session retained the reset time, issued no early request and persisted owner cancellation. |

### Risks, effort and next step

Power loss, disk failure, live provider traffic and live Telegram delivery are **NOT TESTED**. The SQLite API emits an experimental warning on this runtime. Plaintext goals and summaries can contain private data. PID reuse can conservatively delay recovery. Shell reconciliation requires inspection when completion evidence is missing. Exact fingerprints cannot detect every semantically equivalent command. The original deadline can expire while KYRO is offline. Task sessions are recoverable from execution onward. Chat transcripts and unapproved plan drafts are outside this checkpoint.

Estimated implementation and review effort is several developer days. Phase 2 was pushed to KYRO main as [f8c9d9c](https://github.com/inamulmd/KYRO-Autonomous-AI-Software-Engineer./commit/f8c9d9c17f04fc09b392ec441930b0dc4eb56341). The remote hash was verified. Suggested commit is `feat: persist KYRO tasks and reconcile interrupted execution with SQLite`.

The next roadmap item is Phase 3, project creation. Start with destination validation and protection for existing directories.

## Phase 3 | Project creation

**Status** | VERIFIED for the first supported stack on Windows, 21 December 2026.

### Objective, problem and value

An approved plan could create files without proving that the resulting application would start. The new project workflow takes a stack, name and external destination. It produces a runnable TypeScript service and verifies real HTTP responses before reporting success. It works without model access.

### Architecture and implementation

The first stack, `node-ts`, uses the built-in Node.js HTTP server. Its only direct development dependencies are the compiler and Node.js types already pinned by KYRO. The compiler builds strict TypeScript and the types check HTTP interfaces. Lock entries include the required native compiler and transitive types. KYRO gained no package dependencies.

The owner reviews a single immutable proposal covering the destination, six files, installation, build and temporary launch. The engine rechecks the directory after approval and verifies the generated files between stages. It launches fixed executables directly, restricts inherited environment variables, disables npm package scripts and applies time limits. A local child process reports its assigned loopback port over IPC. KYRO validates JSON and HTTP status, then waits for the child to close. The SQLite journal records decisions and outcomes. Interrupted setup requires review to avoid replaying an installation or writing over partial work.

| Files | Responsibility |
|---|---|
| `modes/project/template.ts` | Command parsing, supported stack, source, scripts, configuration and reproducible dependency lock |
| `modes/project/destination.ts` | Absolute path checks, protected locations, ancestor identity, empty destination check and file verification |
| `modes/project/create.ts` | Approval, action tracking, four execution stages, cancellation and failure handling |
| `modes/project/runtime.ts` | npm installation, local compiler, executable fingerprints, HTTP checks and process cleanup |
| `modes/cli.ts`, `modes/telegram.ts` | Guided setup, shared project command, owner-scoped decisions and progress |
| `modes/task-store.ts` | Project history, operation counts and interrupted setup protection |
| `modes/project/test-project.ts`, `modes/test-telegram.ts`, `package.json` | Offline application lifecycle, destination protection and Telegram regression tests |
| `README.md`, `docs/PROGRESS.md` | Usage, verification and limitations |

### Verification and acceptance

`npm.cmd run typecheck` passed. `npm.cmd test` passed 76 tests, zero failures, skips or cancellations. The end-to-end test created a temporary external workspace containing spaces. It used a real npm cache, compiler and Node.js process with no provider requests.

| Criterion | Result | Evidence |
|---|---|---|
| Create a separate TypeScript application | PASS | Six generated files verified in a new external directory. Nonempty, linked, relative and internal destinations refused. |
| Install approved dependencies | PASS | One approval covered ten actions. Offline npm installation matched the locked development versions. Rejection and cancellation left the target untouched. |
| Build and launch | PASS | Local compiler produced a nonempty dist/server.js. The child started on a loopback port. A changed build fingerprint blocked launch. |
| Verify defined response | PASS | GET /health returned HTTP 200 and the expected name and status. GET / returned the expected greeting and /missing returned 404. An incorrect HTTP 200 body was rejected. |
| Server lifecycle | PASS | The verification port stopped accepting connections after completion. |
| Operator controls | PASS | A mocked Telegram owner could reject the document proposal. A different user or chat could not consume it. The rejected request created no directory. |

### Remaining risks and next step

Live Telegram delivery, a cold registry download and other operating systems are **NOT TESTED**. The workflow uses the local Node.js installation, npm and a TypeScript 7 native compiler. It checks paths and fingerprints but cannot isolate arbitrary concurrent host changes. Partial work is preserved on failure. Additional stacks remain future work. Phase 3 was pushed and verified on KYRO main as [25e15ee](https://github.com/inamulmd/KYRO-Autonomous-AI-Software-Engineer./commit/25e15ee483a81fbd7b8ba76a0afe401456487397).

Estimated manual implementation and review effort is several developer days. Suggested commit is `feat: create and verify approved Node.js TypeScript projects`.

The next roadmap milestone is Phase 4. Start with a bounded repair attempt for a reproducible compiler failure, then rebuild and verify the original response.

## Phase 4 | Autonomous debugging and repair

### Objective, problem and value

Phase 3 could report a failed build or HTTP check. A developer still had to diagnose the failure and repeat the verification steps. The new `/repair` workflow captures a baseline, proposes a focused change for review and reruns the original checks with fresh build output. It targets the first supported stack, single-project Node.js and TypeScript applications.

### Architecture and files

| Files | Implementation |
|---|---|
| `modes/repair/workspace.ts`, `modes/project/destination.ts` | Validate the external workspace, identify implementation and test files, compare inputs and prepare temporary build copies |
| `modes/repair/checks.ts`, `modes/project/runtime.ts` | Execute the pinned TypeScript compiler, collect Node test results, classify errors, capture startup diagnostics and verify HTTP behavior |
| `modes/repair/diagnose.ts`, `ai/model-gateway.ts` | Local diagnoses and structured proposals from eligible models, with one exact source replacement per proposal |
| `modes/repair/repair.ts`, `modes/task-store.ts` | Agent action staging, approval and verification, SQLite evidence, retry limits, cycle and regression checks |
| `modes/cli.ts`, `modes/telegram.ts` | Shared repair command, progress notices, cancellation and owner-bound approvals |
| `modes/repair/test-repair.ts`, `modes/test-telegram.ts`, `package.json` | Reproducible failure fixtures and regression suite registration |
| `README.md`, `docs/PROGRESS.md` | Operator instructions, acceptance evidence and limitations |

The approval covers an exact source edit and its retest. The baseline run also requires approval. The model cannot issue shell commands or select test files. The only automatic configuration proposal aligns CommonJS with NodeNext resolution after TS5110. Dependency installation requires a separate approval, unchanged KYRO manifest and lockfile, and an absent dependency directory. No new dependencies were added to KYRO.

A run stops after three corrections or 15 minutes. The free-only gateway permits up to six requests and checks a 32,000 reported-token threshold before each request. Stricter settings take priority. Changed inputs, repeated diagnostics, source cycles and loss of passing checks stop the run. Interrupted repairs require fresh checks.

### Acceptance demonstration

The fixture in `modes/repair/test-repair.ts` defines a function that evaluates `a + b` without returning the result. The original assertion expects `add(3, 4)` to equal 7. A second assertion expects `twice(6)` to equal 12. KYRO captures the undefined result, finds the discarded expression, stages the return statement and waits for approval. The subsequent build and both original tests pass. The fixture compares the entire test file with its original bytes and verifies zero model requests.

### Verification record

**Status** | VERIFIED on Windows, 21 December 2026. `npm.cmd run typecheck` passed. `npm.cmd test` passed 92 tests, with zero failures, cancellations or skips. An earlier combined run exposed a network mock shared between two retry cases. The cases now use independent test contexts. The HTTP fixture then passed in the full run.

| Criterion | Result | Evidence |
|---|---|---|
| Diagnose, modify implementation, rerun original failing test | PASS | Real failed assertion, approved missing-return fix, original tests unchanged, two passing checks |
| TypeScript, build and configuration | PASS | Real TS2322 and TS5110 failures repaired and rebuilt. The type-error test used a mocked SDK proposal. The local module correction retained strict checking. |
| Unit failures and runtime exceptions | PASS | Real failing assertion and thrown TypeError reproduced. Both tests passed after the reviewed changes. |
| Missing dependencies | PASS | Offline npm installation restored the original locked packages after approval. The compiled server passed three loopback HTTP checks. |
| Preserve expectations and detect regressions | PASS | Test targets and suppression directives rejected. A new failure of the previously passing double test stopped the loop. Skipped tests prevented success. |
| Bound execution | PASS | Repeated failure, repair ceiling, reported-token exhaustion, stale inputs, rejection and owner cancellation exercised |
| Healthy baseline | PASS | Existing source and stale dist contents remained unchanged. Freshly compiled tests passed with zero corrections. |

### Risks, effort and next step

Live model quality, live Telegram delivery and unsupported test runners are **NOT TESTED**. Model responses were simulated. The temporary copy is for reproducibility and does not isolate untrusted code from the host. Use trusted projects. The workflow checks JavaScript Node tests and the KYRO HTTP contract. It excludes custom test scripts, monorepo builds and inherited compiler configurations. Failed retests leave approved edits available for inspection. A successful check leaves the original build directory untouched.

Estimated manual implementation and review effort is several developer days. Suggested commit is `feat: diagnose and repair TypeScript failures with approved retests`.

Phase 4 was pushed to [7e13a67](https://github.com/inamulmd/KYRO-Autonomous-AI-Software-Engineer./commit/7e13a678c56d6151ddbbb9d51dda06b5ff3241ee). The local commit and GitHub main branch matched.

## Phase 5 - Repository intelligence

### Milestone, problem and product value

Build a deterministic context engine for an unfamiliar project. Previously an Agent had to discover paths through individual tools, and model-assisted repairs included every eligible source and test until a size check stopped the request. Developers can now inspect likely implementation and test locations before asking for a change. A large unrelated file can stay out of a repair request.

### Architecture and implementation

The in-memory index belongs to a workspace. It reuses unchanged file records and rebuilds term and import relationships after changes. The ranker combines paths, declarations, test descriptions, text and direct dependencies. It selects excerpts within a serialized byte budget. Agent hints are optional and contain locations. Repair proposals must match a supplied excerpt. See the [repository guide](REPOSITORY.md) for data flow, dependency choices and limitations.

### Files changed

| Path | Responsibility |
|---|---|
| `modes/repository/index.ts` | Directory policy, scoped ignore rules, incremental records, search, references and reverse imports |
| `modes/repository/syntax.ts` | TypeScript scanner, symbol positions, literal imports, module resolution and scanner progress guard |
| `modes/repository/retrieve.ts` | Ranking, instructions, byte budgets, excerpts, hints and architecture summary |
| `modes/repository/commands.ts` | Query parsing, workspace selection and bounded display |
| `modes/cli.ts`, `modes/telegram.ts` | Local commands and private owner access |
| `modes/agent/agent.ts` | Add location hints to a fitted request without changing stored history |
| `modes/repair/diagnose.ts` | Select snapshot excerpts and constrain model proposals |
| `modes/repository/test-repository.ts` | Prepared tasks, scanner regression, refresh, isolation and budgets |
| `ai/test-providers.ts`, `modes/repair/test-repair.ts`, `modes/test-telegram.ts` | Outgoing hint and repair payloads, proposal rejection and chat access |
| `package.json`, `package-lock.json` | Test integration and pinned ignore matcher |
| `README.md`, `docs/REPOSITORY.md`, `docs/PROGRESS.md` | Operator instructions, project guide and milestone evidence |

### Verification and acceptance

**Local verification on Windows, 21 December 2026.** `npm.cmd run typecheck` passed. `npm.cmd test` passed 101 tests with zero failures, cancellations or skips. The run used offline fixtures, real local compilers, a loopback service and mocked remote endpoints.

| Criterion | Result | Evidence |
|---|---|---|
| Retrieve implementation and test for prepared change requests | PASS | First two sections contained both expected paths on 6 of 6 requests in a temporary 16-file repository. Recall at two was 12/12. |
| Stay within the defined retrieval budget | PASS | Peak 1,192 of 1,200 UTF-8 bytes including serialized metadata. Separate checks covered escaped and multibyte text and long lines. |
| Refresh and isolate project data | PASS | Reuse, modification, deletion, nested ignore rules, links, scoped instructions and workspace switching exercised |
| Find references and trace imports | PASS | Relative imports, require calls, declaration lines and identifier uses checked. A scanner stall on a standalone hash during a KYRO scan was fixed and covered by regression tests. |
| Bound model context and preserve approval | PASS | A compiler failure sent the relevant pair without an unrelated 100 KB source. A proposed edit outside the supplied excerpts was rejected. Provider retries retained one set of hints with no source body. |
| Limit Telegram inspection | PASS | Mocked private owner command succeeded. Another user and a group could not retrieve repository data. |
| Live provider and Telegram behavior | NOT TESTED | Offline verification only |

A local probe on KYRO before the documentation changes indexed 66 files and reused all 66 on refresh. Seven manual queries covered shell checks, repair, routing, recovery, project templates, indexing and Telegram. Two initially missed the expected test. Giving test descriptions and direct import links more weight produced seven complete pairs within 2,400 bytes each. These examples informed tuning and are separate from the synthetic benchmark.

### Remaining risks, effort and progress

Coverage on large or unrelated real projects is **NOT TESTED**. Lexical references can confuse scopes. Synchronous walks can delay responses, and size limits can omit relevant files. Redaction cannot guarantee secrecy. Model-assisted repairs still depend on the original repair workspace limits. Use the local CLI for private inspection.

Estimated manual engineering and review effort is three to five developer days. Phase 5 was pushed to [5679d97](https://github.com/inamulmd/KYRO-Autonomous-AI-Software-Engineer./commit/5679d9711d8d85298f4ac61cde5daee697b64aa5). The GitHub main branch and local commit matched. Suggested commit is `feat: rank repository context for agent tasks and repairs`.

The next roadmap item is Phase 6, persistent project memory. Start with a workspace-scoped architecture decision carrying source, time and validity, then verify retrieval after restart and isolation in a second workspace.

## Phase 6 - Persistent project memory

**Status** | VERIFIED locally on Windows against the restart and isolation criteria.

### Milestone, problem and product value

Retain relevant user decisions across KYRO restarts. Task history previously supported recovery, but a new goal could lose the reasoning behind a project convention. Developers can now explicitly record decisions, inspect their origin, correct outdated advice and retrieve relevant notes during planning and execution.

### Architecture and implementation

The existing SQLite connection stores durable notes in a separate table. A temporary table in memory holds session notes. No new dependency was required. Every read and mutation uses a scope derived from the owner, canonical project path, device, directory identifier and creation time. A Telegram scope includes both user and chat. An unrelated project with the same folder name cannot inherit the original notes.

Notes have a category, ID, source, creation time, update time and validity. Failures expire after 14 days and other durable entries after 90 days. Users can expire entries immediately or edit them to renew validity. Stale entries remain inspectable. Each scope permits 200 durable notes and 200 session notes. Add and edit reject recognized credentials. Reads recheck saved content against current credentials.

The Planner and Agent include up to five active notes within a 1,500-byte UTF-8 budget. Ranking uses shared terms, with workspace-wide eligibility for instructions and preferences. Notes are presented as untrusted data. The original goal and approval requirements remain intact. The [command guide](../README.md#remember-project-decisions) explains inspection, editing and deletion.

### Files changed

| Path | Responsibility |
|---|---|
| `modes/memory/store.ts` | Scoped SQLite tables, input checks, expiry, updates, deletion, ranking and model context |
| `modes/memory/commands.ts` | Shared command parsing, paginated previews and detailed inspection |
| `modes/task-store.ts` | Memory lifecycle on the existing SQLite connection |
| `modes/cli.ts` | Memory commands and optional project directory for Agent and Planner |
| `modes/telegram.ts` | Private owner command with an explicit workspace |
| `modes/planner/planner.ts`, `modes/planner/plan-generator.ts` | Workspace-bound retrieval at planning time and during execution |
| `modes/agent/agent.ts` | Bounded context in a fitted copy of the model request |
| `modes/memory/test-memory.ts` | Process restart, lifecycle, isolation, expiry, credential rejection and limits |
| `ai/test-providers.ts`, `modes/test-telegram.ts` | SDK payloads, approval behavior and Telegram access |
| `package.json` | Include memory tests in normal regression checks |
| `README.md`, `docs/REPOSITORY.md`, `docs/PROGRESS.md` | Commands, data flow and verification record |

### Verification and acceptance

- `npm.cmd run typecheck` passed.
- `node --import tsx --test modes/memory/test-memory.ts ai/test-providers.ts modes/test-telegram.ts` passed 29 tests. An earlier focused run caught a save response returning the category in place of the ID. The response now returns the UUID.
- `npm.cmd test` passed 109 tests with zero failures, skips or cancellations.
- Three offline launches of `index.ts wakeup` with an isolated user profile exercised the CLI in two temporary workspaces.

| Criterion | Result | Observation |
|---|---|---|
| Retrieve a relevant project decision after restart | PASS | Saved an invoice outbox decision in alpha. A new CLI process found the decision with `/memory find invoice`. |
| Prevent cross-project disclosure | PASS | The same search in beta returned no matches. Tests also covered a directory replacement, a junction alias and different projects named app. |
| Inspect and change all categories | PASS | Session, project, preference, decision, failure, solution and instruction notes exercised through add, show, edit, expire and delete |
| Detect stale memory | PASS | Clock-controlled 14-day and 90-day boundaries, explicit expiration, renewal and temporary session lifetime |
| Keep credentials out of notes | PASS | Tested configured dummy secrets and common credential formats were rejected on creation and update. Checks included database bytes and withheld content after configuration changes. |
| Use memory with appropriate trust | PASS | Mocked Planner and Agent requests contained one relevant decision and excluded unrelated, stale and other-owner entries. Approval still occurred. |
| Telegram isolation | PASS | Mocked owner, other user, group and distinct private chats exercised |
| Live Telegram and cloud inference | NOT TESTED | No live credentials or external inference used |

### Remaining risks, effort and progress

The local database is unencrypted. Secret detection is heuristic and cannot identify arbitrary unlabeled credentials. Word overlap can miss paraphrases. Expiry is time-based or manual. Code changes do not invalidate notes automatically. A solution is marked verified by its author. Moving a directory can leave old records inaccessible. Deleting a note cannot remove copies already sent to models or Telegram.

Estimated manual implementation and review effort is two to four developer days. Phase 6 was pushed as [68f26b7](https://github.com/inamulmd/KYRO-Autonomous-AI-Software-Engineer./commit/68f26b767e69f4faf71565a0a6987b0521cb8d2b) with the message `feat: persist and retrieve owner-scoped project memory`.

Phase 7 is specification-driven development. Begin with a reviewable feature specification and acceptance criteria linked to planned steps while retaining the lightweight path for simple requests.

## Phase 7 - Specification-driven development

**Status** | VERIFIED locally on Windows, 21 December 2026.

### Milestone, problem and product value

Turn a feature request into a reviewable product specification, technical design and dependency graph. The basic planner recorded step completion without a direct link from an acceptance criterion to a file and an observed check. Developers can now review that link before execution, request revisions and inspect evidence later.

### Architecture and implementation

The explicit `spec` workflow uses the existing routing session, scoped memory, repository hints, Agent file tools, approval flow and SQLite task journal. Standard Agent and Planner requests retain their existing paths. No additional package was required.

The schema rejects missing requirement coverage, unknown dependencies, cycles, duplicate targets and unsupported test paths. A draft can be revised up to version six. Approval starts execution. The optional CLI document batch creates three new Markdown files. Implementation tasks run when their dependencies finish. Agent changes are limited to reviewed targets. A dedicated step writes acceptance tests and a final, separately approved command runs them with the Node TAP reporter.

The report must contain a passing top-level test for every requirement and no skips, cancellations, failures or pending tests. KYRO checks the expected files before and after the run. Replanning uses observed failures and user feedback to generate a new draft with a new approval ID. Once the approved tests have run, a correction retains the original criteria, test path and content hash. The original failed task remains available. Saved provider restrictions still apply.

### Files changed

| Path | Responsibility |
|---|---|
| `modes/spec/specification.ts` | Schemas, graph validation, review text, Markdown artifacts, task mapping, test results and trace |
| `modes/spec/generate.ts` | Structured generation, repository and memory hints, prior observations and user feedback |
| `modes/spec/execute.ts` | Approved document creation, scoped implementation, test preparation, input checks and Node verification |
| `modes/planner/types.ts`, `modes/planner/planner.ts` | Optional specification, revision lifecycle, execution and recovery |
| `modes/planner/agent-step-executor.ts`, `modes/agent/agent.ts` | Step context, permitted targets and fixed actions using normal approval and tool limits |
| `modes/task-store.ts` | Checkpoint compatibility, graph consistency, provider restrictions and saved evidence |
| `modes/cli.ts`, `modes/telegram.ts` | Feature requests, review, revision, cancellation and failure follow-up |
| `modes/spec/test-specification.ts`, `modes/test-telegram.ts` | Checkout fixture, interruption, real Node verification, failure recovery and owner callbacks |
| `package.json` | Regression coverage and a three-file concurrency limit |
| `README.md`, `docs/REPOSITORY.md`, `docs/PROGRESS.md` | Usage, implementation map and milestone evidence |

### Verification and acceptance

`npm.cmd run typecheck` passed. `node --import tsx --test modes/spec/test-specification.ts` passed all seven focused cases. An initial full run passed 116 of 117 tests. A recovery subprocess exceeded its 20-second limit with the suite running concurrently. `node --import tsx --test modes/test-recovery.ts` passed all seven recovery tests, including the affected case in 2.1 seconds. The suite now runs at most three test files at once. Specification generation and execution load on demand. Existing timeouts are unchanged. The final `npm.cmd test` run passed all 117 tests in 101.3 seconds, with no failures, skips or cancellations.

| Criterion | Status | Evidence |
|---|---|---|
| Convert a realistic request to a reviewable specification | PASS | The checkout fixture specified a ten percent discount, negative-price validation, integer pricing and two dependent implementation files. Review and feedback preceded all writes. |
| Trace each requirement through execution and verification | PASS | R1 linked T1 and pricing.mjs to the discount check. R2 linked T2 and checkout.mjs to the negative-price check. Both labeled tests passed in a real Node process. |
| Adapt after a failed check | PASS | A deliberately incorrect rate failed R1. The revised plan changed only pricing.mjs and passed both original tests. The test file stayed byte-identical. |
| Approval and scope | PASS | Rejected document writes, cancellation, unexpected shell calls, unrelated file changes and changed inputs during test approval were blocked. |
| Resume | PASS | A child process exited after the pricing step. A new Planner restored the approved graph, skipped the completed write and finished the two checks. |
| Telegram review | PASS | A private owner could revise the draft and cancel its replacement. Old approval callbacks did not start execution. |
| Live model quality and Telegram delivery | NOT TESTED | Provider responses, generated tool calls and Telegram transport used offline fixtures. |

### Remaining risks, effort and next step

The first runner accepts one directly runnable Node test file. A matching test name and passing report cannot guarantee adequate assertions. Review the test code before approval. Projects and tests run on the host with the user's permissions. A failed run can leave approved edits on disk. Drafts before execution are held in memory. An interruption with uncertain shell effects requires review.

Estimated manual engineering and review effort is four to six developer days. Phase 7 was pushed as [410ffd9](https://github.com/inamulmd/KYRO-Autonomous-AI-Software-Engineer./commit/410ffd91bee3fdd54f0edffd68b972e1052d69c5). GitHub main matched the local commit after all 117 tests passed.

Phase 8 is Git integration and code review. Begin with a read-only Git status view and per-file diffs tied to the selected workspace.

## Phase 8 - Git integration and code review

**Status** | VERIFIED locally on Windows, 21 December 2026.

### Milestone, problem and product value

Give developers per-file review and an approved way to reverse KYRO edits without losing work that existed before the task. A repository diff alone cannot distinguish a developer's unstaged lines from changes KYRO made later in the same file. The task journal retained fingerprints but lacked the prior text needed for restoration.

### Architecture and implementation

The repository view invokes the installed Git executable with separate arguments and literal path handling. Status uses NUL-delimited records. Per-file diffs separate staged and working-tree edits. The existing `diff` dependency renders untracked files, file proposals and reverse patches. Filename-based commit suggestions are local. Branch and worktree creation require approval of the proposed name and base revision. No new package was added.

A separate SQLite table stores the prior text and mode for approved file edits and deletions. The review pairs checkpoints with recorded, executed actions for one owner and task. It combines consecutive writes to a path only when their contents form a consistent history. It rejects unexpected workspace identities, links and changed contents. The existing file executor applies approved inverse operations, preserving Git's index. Completed reversals clear the prior text for the restored file.

### Files changed

| Path | Responsibility |
|---|---|
| `modes/git/repository.ts` | Git status, staged and working-tree diffs, branch list and approved branch or worktree creation |
| `modes/git/review.ts` | Unified diffs, display filtering, file checks and suggested commit messages |
| `modes/git/checkpoints.ts` | SQLite file history, integrity checks, task summaries, inverse previews and selective rollback |
| `modes/git/cli.ts`, `modes/cli.ts` | Repository selection, per-file review, change inspection and rollback confirmation |
| `modes/agent/action-tracker.ts`, `modes/agent/agent.ts` | Block sensitive or binary input and handle exact per-file approvals |
| `modes/planner/agent-step-executor.ts` | CLI diff previews and selection for distinct file-only batches |
| `modes/task-store.ts` | Capture before execution and scope review to finished tasks |
| `modes/telegram.ts` | Private Git inspection, individual file approval, task diffs and single-file rollback |
| `modes/git/test-git.ts`, `modes/test-telegram.ts`, `package.json` | Disposable Git repositories, worktree isolation, persistence, rollback, Telegram callbacks and test registration |
| `README.md`, `docs/REPOSITORY.md`, `docs/PROGRESS.md` | Operator commands, source map, evidence and limitations |

### Verification and acceptance

`npm.cmd run typecheck` passed. `node --import tsx --test --test-concurrency=2 modes/git/test-git.ts modes/test-telegram.ts` passed 13 tests. A Windows worktree case initially rejected an unused sibling directory. Both parent paths now use the canonical workspace resolver. A read-only probe on KYRO found the new Git module in status and displayed its untracked diff.

The first full run passed 122 of 124 tests. The offline npm install and provider recovery subprocesses timed out after a prolonged delay. The cause was not confirmed. With unchanged limits, the second `npm.cmd test` run passed all 124 tests in 32 seconds with zero skips, failures or cancellations.

| Criterion | Status | Evidence |
|---|---|---|
| Show changes and distinguish existing edits | PASS | A temporary repository had staged and unstaged lines in the same file. The Git view showed both, while the task diff isolated KYRO's addition. |
| Roll back a multi-file change | PASS | After reopening SQLite, rollback restored a modified file byte for byte, recreated a deletion and removed a KYRO creation. The prior untracked draft, porcelain status and staged index entries were unchanged. |
| Select files and reject stale approvals | PASS | Only selected actions ran. A change during approval blocked the whole selection before writing. A separate safe file could then be restored. |
| Preserve intervening edits | PASS | Continuous edits combined correctly. A human change between writes blocked automatic restoration. Hard-linked files were refused. |
| Branch and worktree isolation | PASS | Real local branches and a separate worktree were created in a disposable repository. The new checkout used committed content while the original branch retained local edits. |
| Telegram owner and chat | PASS | A mocked private chat displayed the reverse patch. Other users and chats could not approve it. |
| Live Telegram delivery and non-Windows platforms | NOT TESTED | Local Windows checks and mocked Telegram transport only |

### Remaining risks, effort and next step

Checkpoints store prior text in plaintext. Protect the local database. Secret filtering is heuristic. File rollback cannot undo shell effects or dependency installation. A late filesystem error can leave a partially restored selection. Review the remaining changes before retrying. Git operations require a trusted repository. The current branch controls cover listing and local creation. Switching and deleting existing branches are outside this workflow.

Estimated manual engineering and review effort is four to six developer days. Phase 8 was pushed to [KYRO main at dee84f3](https://github.com/inamulmd/KYRO-Autonomous-AI-Software-Engineer./commit/dee84f37a33a4454d8dfd2c14b6cacef98593884). The local commit matched `git ls-remote kyro refs/heads/main`.

## Phase 9 - Browser automation and visual verification

Verified locally on Windows, 21 December 2026. The objective was to reproduce a visible defect, repair it after review and verify the original user flow at both viewport sizes.

### Problem and product value

An HTTP check can succeed while the price is off screen and the order form is clipped. Developers can now see the affected element, review the proposed CSS diff and compare screenshots from the same interaction before and after the edit.

### Architecture and implementation

1. Build a snapshot from a strict manifest in a trusted static site outside KYRO. Limit the manifest to 32 KiB, the flow to 24 steps and the assets to 80 files, 2 MiB each and 12 MiB total. Check file identities and compare approved bytes before use. Only the listed assets enter the preview.
2. Review the planned execution, then start a temporary HTTP server on 127.0.0.1. Each request requires a per-run header. Use fresh Chromium contexts at 1280 by 800 and 390 by 844. Restrict browser requests to local GETs, block service workers and WebSockets, and close the browser and server on exit.
3. Navigate, measure the card, fill the form, click and verify visible confirmation text. Collect errors and inspect horizontal overflow after each step. Store JSON and masked screenshots locally. A completed interaction can still fail the layout check.
4. For isolated mobile overflow, match the rendered border box to a simple ID rule in a linked stylesheet. Offer one width correction when the declaration is unambiguous. Approval covers the displayed diff and another run of both viewports. Recheck inputs after approval. Store the previous text for Phase 8 rollback. Keep the original flow unchanged. Stop if the second round fails.

**Dependency decision.** The existing HTTP client lacks a rendering engine and DOM. A separate WebDriver service would add driver setup. Playwright 1.66.0 provides Chromium control, request interception, selectors and PNG capture through the existing Node process. The lockfile pins Playwright and its core package. The matching browser binary takes additional disk space and needs updating with Playwright. Browser startup adds time and memory use. KYRO imports it on demand and keeps real rendering checks in a separate test command. This workstation already had the matching browser in its cache.

### Files changed

| Paths | Responsibility |
|---|---|
| `modes/browser/site.ts` | Asset and flow validation, snapshot comparison and loopback preview |
| `modes/browser/inspect.ts` | Chromium lifecycle, actions, geometry, errors and local evidence |
| `modes/browser/verify.ts` | Task journal, two approvals, CSS selection, execution and retest |
| `modes/browser/demo.ts` | Introduce the reproducible defect in a temporary copy |
| `examples/bouquet/index.html`, `examples/bouquet/style.css`, `examples/bouquet/order.js`, `examples/bouquet/kyro.browser.json` | Responsive order form, illustration, reservation behavior and five-step flow |
| `modes/cli.ts`, `modes/telegram.ts`, `modes/task-store.ts` | Commands, private chat ownership, cancellation, browser task history and interrupted-run guidance |
| `modes/browser/test-site.ts`, `modes/browser/test-browser.ts`, `modes/test-telegram.ts` | Offline validation, real browser checks and mocked bot access controls |
| `package.json`, `package-lock.json` | Runtime dependency and test commands |
| `README.md`, `docs/REPOSITORY.md`, `docs/PROGRESS.md` | Setup, commands, data handling, source map and observed results |

### Verification and acceptance

`npm.cmd run typecheck` passed. `npm.cmd test` passed 129 tests. `npm.cmd run test:browser` passed three real Chromium integration tests. Both suites had zero skips, failures and cancellations. `node --import tsx --test modes/test-telegram.ts` also passed all eight tests in isolation.

A separate `node --import tsx --input-type=module` smoke run called `createBrowserDemo` and `verifyBrowser` with an isolated store and scripted approvals for the disposable copy. Visual inspection confirmed that the missing price and clipped form became fully visible. The final screenshot showed the requested confirmation.

| Criterion | Status | Evidence |
|---|---|---|
| Create a reproducible UI defect | PASS | Each new demo sets a 640px card in a container with 350px available on mobile. The responsive source remains unchanged. |
| Start a preview and detect the defect | PASS | Both sessions completed five steps. Desktop passed. Mobile measured 270px of horizontal overflow and identified `#order`. |
| Correct the cause after review | PASS | A separate approval changed only `style.css` to use `min(100%, 640px)`. Declining preserved the original bytes. Rollback restored them after an accepted change. |
| Verify the repaired flow | PASS | The card measured 350px on mobile and 640px on desktop. Both sessions reported zero overflow and displayed `All set, Mira!`. A subsequent run proposed no changes. |
| Detect independent failures | PASS | A console error, a missing asset with HTTP 404 and incorrect expected text were reported for both viewports. |
| Protect approval and cancellation | PASS | Changed inputs blocked launch. Mock Telegram tests denied group and other-user requests and cancelled before any evidence was written. |
| Live Telegram delivery, other operating systems and physical mobile devices | NOT TESTED | Windows, mocked Telegram transport and Chromium viewport emulation only |

### Remaining risks, effort and progress

Use trusted static sites with synthetic data. These controls do not isolate hostile code. Screenshots may retain visible information outside masked elements. Diagnostics and review contents can reach Telegram. Evidence and demo copies require manual cleanup. The server has no application backend and runs no framework scripts. Checks cover declared steps and horizontal overflow at two widths. They can miss visual defects such as overlapping text and delayed page changes. Inspect the workspace after an interrupted retest because an approved patch may already be on disk.

Estimated manual engineering and review effort is four to six developer days. Phase 9 meets the local demo acceptance criteria. Phase 9 was pushed to [KYRO main at f2671e1](https://github.com/inamulmd/KYRO-Autonomous-AI-Software-Engineer./commit/f2671e1599affda018cfa7c32d50c9edb08abada). The GitHub branch and local commit matched.

Phase 10 covers the intelligent model gateway. Start by mapping the existing Phase 1B and 1C routing tests to the gateway criteria. Replay one prepared tool workflow against two compatible provider fixtures and verify that a rate limit respects the workspace's provider permissions.

## Phase 10 - Intelligent model gateway

Local implementation on Windows, 26 December 2026. The objective was to run a prepared workflow across compatible providers, control failover and give each task a bounded choice of models.

### Problem and product value

Phases 1B and 1C already covered four provider adapters, user-supplied credentials, structured generation, tool streaming, quota cooldowns and workspace rules. A global model pin affected unrelated tasks. A waiting request could also pass the budget check before an earlier request consumed the remaining allowance. Developers can now choose a profile for one task and inspect its own limits, execution history and spending estimates.

### Architecture and implementation

1. Validate named profiles against the existing model pool. Each specifies exact model IDs, a strategy, a complexity preference and optional lower request and token thresholds. Keep the default pool free. A task profile narrows the pool and cannot override workspace authorization, local-only restrictions, disabled providers or model capabilities.
2. Filter by permissions, tool or structured response needs, vision support, context, estimated cost and cooldown. Use the provider order first. Adaptive ranking within that order accounts for task complexity, fit of the conversation, observed reliability and latency, declared suitability, quality and reasoning support, and estimated cost. A simple local structured repair only needs completion support from the Ollama metadata check.
3. Check request and reported-token ceilings again after a queue wait. Reserve estimated cost before invoking a paid adapter. Use a single SQLite debit with a UTC date and integer millionths of a dollar so competing CLI processes sharing the database cannot spend the same balance. Use configured per-token rates and the most expensive input/output split within declared limits. Reconcile one complete report per attempt. Preserve the reservation if usage is absent or incomplete. Late callbacks cannot authorize a request or change the accounting.
4. Require a positive daily and task estimate limit, explicit workspace authorization, a separate named OpenRouter profile and confirmation in the CLI for paid inference. A free task never falls back to a paid model. Profile selection in Telegram is limited to private owner requests using free models. Recovery checks the original provider and model pairs and tighter limits. A saved task cannot reinstate paid authorization.

The implementation reuses the installed AI SDK adapters, Zod and Node SQLite. The OpenAI-compatible chat transport still restricts each provider to its registered endpoint and isolated key. No new dependency or external service is required for the test suite.

### Files changed

| Paths | Responsibility |
|---|---|
| `ai/model-pool.ts`, `docs/model-pool.example.json` | Profile schema, pricing validation and free examples |
| `ai/task-routing.ts` | Complexity classification, adaptive scoring, cost estimation and shared daily ledger |
| `ai/model-gateway.ts`, `ai/client.ts` | Task selection, permissions, capability checks, dispatch, retry budgets and usage settlement |
| `ai/model-commands.ts`, `ai/checkpoint.ts` | Profile discovery, budget reporting, route explanations and pause metadata |
| `modes/cli.ts`, `modes/telegram.ts` | Per-task selection and approval boundaries |
| `modes/agent/agent.ts`, `modes/planner/planner.ts`, `modes/task-store.ts` | Context estimates, task summaries, persistent counters and recovery restrictions |
| `ai/test-task-routing.ts`, `ai/test-providers.ts`, `package.json` | Regression suite, SDK workflow replay and quota, policy and cost fixtures |
| `modes/crash-fixture.ts`, `modes/test-recovery.ts`, `modes/test-telegram.ts` | Process restart, private profile selection and approval tests |
| `README.md`, `docs/REPOSITORY.md`, `docs/PROGRESS.md` | Usage, implementation guide and milestone evidence |

### Verification and acceptance

Final checks passed on Windows. `npm.cmd run typecheck` completed without errors, `npm.cmd test` passed 141 regression tests and `npm.cmd run test:browser` passed three real Chromium tests. Both suites reported zero failures, skips or cancellations. The sample profile test verified the default zero spending limit and both example routes. A separate daily budget test selected a smaller authorized model when the preferred one would exceed the remaining balance, then blocked another attempt.

The first Windows replay completed its assertions but cleanup tried to remove an open SQLite database. A separate fixture directory now closes the database before removal. A mock structured response also omitted the required plan title. The fixture now matches the existing schema. All provider credentials and HTTP responses in the gateway tests were fixtures. No paid network calls were made.

| Criterion | Status | Evidence |
|---|---|---|
| Same prepared workflow through multiple compatible providers | PASS | Real SDK serialization with mocked HTTP completed a file write, shell check and verification independently through OpenRouter and Gemini. Each run produced the same file bytes and one shell marker with one approval. |
| Controlled provider failure | PASS | A simulated OpenRouter account 429 sent the next attempt to authorized Gemini. The workflow completed once. Removing Gemini from availability caused a pause even though Groq was available outside the profile. |
| Complexity, capability and context routing | PASS | Fixtures covered short chat, debugging, large histories, tool and structured output selection, observed latency and degraded reliability. |
| Cost and token accounting | PASS | A simulated plan reported 100 input and 10 output tokens, settling to 130 millionths of a dollar. Tests covered competing database connections, cancellation, unknown reports, repeated reports, daily rollover and queued ceilings. |
| Workspace permissions, recovery and Telegram | PASS | A restarted task retained a four-request ceiling under a new nine-request configuration. Group requests and unknown profiles were denied. Restoring a wider model set or a paid authorization was blocked. |
| Live provider billing, live Telegram and other platforms | NOT TESTED | Offline SDK fixtures, temporary SQLite databases and Windows only. |

### Risks, effort and next step

Budget estimates rely on configured rates, model limits and provider reports. A provider can bill differently. Keep provider-side controls in place. A final response can exceed a reported-token threshold. Missing usage can consume an entire reservation. The daily ledger applies to processes using the same local database. Adaptive scores are heuristics and do not establish a production quality ranking. Only registered adapters are supported.

Estimated manual implementation and review effort is four to six developer days. Phase 10 was pushed to [KYRO main at ffe37a9](https://github.com/inamulmd/KYRO-Autonomous-AI-Software-Engineer./commit/ffe37a9f654c18d868c1feaf0795a45c75bcd8f0). The published branch matched the local commit.

Phase 11 covers background and parallel execution. Start with an atomic SQLite queue claim and workspace lock, then test independent directories and conflicting parent and child workspaces.

## Phase 11 - Background and parallel execution

Verified locally on Windows, 26 December 2026. The objective was to run independent jobs concurrently and prevent a third job from overwriting either workspace.

### Problem and product value

KYRO could resume interrupted work but lacked a durable waiting list and coordination across processes. A provider concurrency limit cannot prevent two independent plans from editing the same directory. Developers can now enqueue a goal, schedule a UTC start time, set a priority and review each task while a second independent job progresses.

### Architecture and implementation

1. Store a job, canonical workspace, directory fingerprint, priority, earliest start time, free model restrictions and first event in SQLite. Each interface owns its jobs. Capture permitted model and provider pairs, request and token limits, and switching policy at submission. Recheck permissions at dispatch.
2. Claim the highest-priority due job that fits under the two-job database limit and has no conflicting directory. Use a short `BEGIN IMMEDIATE` transaction for selection and lock insertion. Release the database transaction before awaiting network, tool or human work. Keep the workspace lock through review, execution and verification. Foreground operations use the same lock table.
3. Run a single-step plan through the existing Agent. Record its task ID and progress events. Keep file and shell approvals mandatory. Serialize CLI review prompts and use the existing private Telegram callbacks. Recheck pause, cancellation and directory identity at execution boundaries. Stop active work on a worker shutdown and preserve queued jobs.
4. A worker that disappears leaves a claimed job in `needs_review` with its workspace reserved. The owner must inspect any effects before cancelling that job to unlock. Existing task recovery rules govern the linked plan. No automatic replay occurs.

The implementation reuses Node SQLite, Commander, the Agent, the model gateway and existing approval handlers. A single-machine queue avoids another server dependency. Workers poll while explicitly running. The default limits are 100 waiting jobs and two active background jobs per task database. Foreground tasks share workspace exclusion but do not consume background slots.

### Files changed

| Paths | Responsibility |
|---|---|
| `modes/queue/store.ts` | Queue schema, transactions, ordering, state transitions, events, locks and dead worker detection |
| `modes/queue/worker.ts` | Submission policy, concurrent dispatch, task linkage, checkpoints and shutdown |
| `modes/queue/commands.ts`, `index.ts`, `modes/cli.ts` | CLI scheduling, controls, interactive approval serialization and worker lifecycle |
| `modes/telegram.ts` | Owner-only private queue commands, reviews, progress and worker lifecycle |
| `ai/model-gateway.ts`, `modes/agent/agent.ts` | Restricted model set, provider and tool checkpoints and restoration |
| `modes/task-store.ts`, `modes/planner/planner.ts` | Shared queue connection, task persistence and workspace lock ownership |
| `modes/project/create.ts`, `modes/repair/repair.ts`, `modes/browser/verify.ts`, `modes/git/checkpoints.ts` | Lock foreground creation, repair, browser checks and rollback |
| `modes/queue/test-queue.ts`, `modes/test-telegram.ts`, `package.json` | Concurrent jobs, process interruption, CLI integration, Telegram controls and default test registration |
| `README.md`, `docs/REPOSITORY.md`, `docs/PROGRESS.md` | Worker instructions, implementation guide and milestone evidence |

### Verification and acceptance

`node --import tsx index.ts queue --help` displayed the queue options. The initial CLI subprocess fixture supplied an extra program name in Node evaluation mode. Removing it let Commander receive the same arguments as the normal CLI. `npm.cmd run typecheck` passed. `npm.cmd test` passed 152 tests and `npm.cmd run test:browser` passed three Chromium integration tests. Both suites had zero failures, skips or cancellations.

| Criterion | Status | Evidence |
|---|---|---|
| Execute independent tasks concurrently | PASS | Two Agent tasks reached separate pending approvals before either review was released. Both wrote and verified their own `ready.txt` files. |
| Block conflicting work | PASS | A nested job waited while its parent ran. Another foreground Planner targeting that subtree was refused. The child ran after release. A separate test also held the child first and blocked the parent. |
| Persist jobs, schedule and prioritize | PASS | A second connection and a separate worker process saw previously submitted jobs. Tests checked priority, UTC eligibility, the two-worker limit and scheduling around conflicts. |
| Monitor, pause, resume and cancel | PASS | Events linked the job to the persisted plan. Pausing during inference prevented approval until resume. Cancelling during approval prevented a write and released the lock. |
| Recover safely from worker loss | PASS | A real subprocess exited with an active claim. The next process retained the lock, rejected automatic resume and allowed the waiting child only after explicit cancellation. |
| Preserve workspace and provider restrictions | PASS | Replaced directories, unavailable model pairs and wider fallback settings prevented inference. Private Telegram fixtures rejected group and cross-chat controls. |
| CLI integration | PASS | Two separate CLI subprocesses submitted and drained a job in an isolated home. Real SDK serialization with mocked responses led to a file read and verified task record. |
| Live provider and Telegram delivery, non-Windows systems | NOT TESTED | Local Windows testing with simulated providers and Telegram transport. |

### Remaining risks, effort and next step

Workers require a running terminal or bot. Running jobs pause cooperatively and keep their deadline, slot and lock. Locks coordinate KYRO processes sharing one local database. They cannot constrain independent editors, another database or external effects of shell commands. A reused process ID may delay crash detection. Inspect surviving child processes after a crash. Keep plaintext goals and events private.

Estimated manual engineering and review effort is four to six developer days. Phase 11 was pushed to [KYRO main at 4adcfb8](https://github.com/inamulmd/KYRO-Autonomous-AI-Software-Engineer./commit/4adcfb89ddeb2aa43cc23e32ce34917a7aa15509). The published branch matched the local commit.

Phase 12 covers multi-agent engineering. Begin by measuring a repeatable single-Agent workflow for quality, elapsed time, estimated inference cost and failures before evaluating specialist roles.

## Phase 12 - Multi-agent engineering system

Verified locally on Windows, 27 December 2026. The objective was to measure the value and cost of a second role on a prepared development task. Phase 11 passed all 155 regression and browser tests before work began.

### Problem and product value

A coder can pass visible examples while missing a boundary condition. A separate reviewer can propose an executable counterexample before the user accepts a file change. The coordinated mode remains optional because its additional calls and approvals are worthwhile only when they catch meaningful defects.

### Architecture and implementation

1. The coordinator locks the workspace and validates an operator-authored contract for one existing JavaScript module. It separates public requirements and examples from local acceptance checks. A free model destination list requires confirmation before any live inference.
2. The coder can propose a replacement for exactly one file. The reviewer receives a separate structured assignment with shared source context and the draft. It may propose up to four scalar test cases. Conflicting expectations, changed inputs, invalid outputs and attempts to write other files stop the run.
3. Provider retries share the task's existing routing policy. The coder gets up to four requests and a 32,000 reported-token threshold. Review gets two requests and 16,000 reported tokens. Lower task limits apply. Both roles have no model tools. The coordinator alone can request execution and file changes.
4. After approval, run the candidate in a fresh permission-restricted Node process with a separate JavaScript context. The parent compares returned values to expected results. One failed development run permits one revision. A fresh process checks the final candidate against the immutable acceptance inputs. Require a separate final diff approval and verify the exact bytes. Existing task history and rollback retain the evidence.
5. Compare these steps to the identical solo coder path with the reviewer disabled. The existing AI SDK, SQLite, Zod and Node runtime cover this workflow without an additional dependency.

### Files changed

| Paths | Responsibility |
|---|---|
| `index.ts`, `modes/team/cli.ts` | Team command, solo switch, free profile selection, context confirmation and result display |
| `modes/team/contract.ts` | Validate the manifest, separate local acceptance cases, detect conflicts and recheck source bytes |
| `modes/team/delegate.ts` | Role schemas and prompts, provider routing, isolated assignments and budget counters |
| `modes/team/coordinator.ts`, `modes/task-store.ts` | Workspace locking, aggregation, approvals, revision, journal and interruption handling |
| `modes/team/verify.ts` | Bounded child processes, restricted module evaluation and parent-side comparisons |
| `examples/team-shipping/kyro.team.json`, `examples/team-shipping/shipping.mjs` | Prepared task, signed-off behavior and starting implementation |
| `modes/team/fixtures.ts`, `modes/team/benchmark.ts` | Paired deterministic proposals, real verification and metric collection |
| `modes/team/test-team.ts`, `package.json` | Regression tests and benchmark command |
| `README.md`, `docs/REPOSITORY.md`, `docs/PROGRESS.md` | Setup, scope, implementation guide and milestone record |
| `docs/BENCHMARKS.md`, `docs/phase-12-results.json` | Method, tradeoffs, run-level evidence and live evaluation protocol |

### Verification and acceptance

`npm.cmd run typecheck` passed. `node --import tsx index.ts team --help` displayed both options. The eight dedicated tests passed. `npm.cmd test` passed 160 tests and `npm.cmd run test:browser` passed three Chromium tests with no failures, skips or cancellations. `npm.cmd run --silent benchmark:team` completed ten runs and checked the journal and resulting file bytes.

| Criterion | Status | Evidence |
|---|---|---|
| Structured delegation and independent review | PASS | Mock SDK requests used separate coder and reviewer contexts. The reviewer identified a failing boundary case and only the coder revised the file. |
| Isolated execution and immutable checks | PASS | Tests rejected missing output, invalid scalar results and filesystem imports. The candidate lacked the normal process, require and fetch globals. Acceptance data stayed out of SDK prompts. |
| Conflict handling and approval | PASS | Conflicting expectations, target changes, stale source, altered contracts, declined runs and cancellation prevented installation. A successful write could be rolled back. |
| Per-role budgets and recovery | PASS | Reviewer retries stopped at the assigned request ceiling. A failed development check triggered one targeted revision. A final failure left the source unchanged. |
| Compare quality, time, cost and failures | PASS | [Paired offline evaluation](BENCHMARKS.md) measured 20/25 versus 24/25 checks, mean 635.6 versus 930.0 ms, USD 0 inference in both modes, and 60% versus 20% failed tasks for solo versus coordinated runs. |
| Live-model performance and other operating systems | NOT TESTED | Provider responses were simulated. The independent verifier and file operations ran on Windows. |

### Remaining risks, effort and next step

Only synchronous, self-contained scalar functions in one existing module are supported. Node permissions and a separate JavaScript context reduce exposure but cannot guarantee isolation of hostile code. Review the proposed source before executing it. A reviewer can give incorrect advice. The benchmark used a fixed boundary probe and scripted revisions. Both workflows missed a negative-input defect. Additional live comparisons are needed before generalizing or expanding roles.

Estimated manual engineering and review effort is four to six developer days. Phase 12 was pushed to GitHub main as [c372e13](https://github.com/inamulmd/KYRO-Autonomous-AI-Software-Engineer./commit/c372e13108fc0289728feb84618edeb395b3fdea). The remote hash matched local HEAD.

## Phase 13 — Skills, plugins and MCP

### Objective, problem and value

Developers could read some global reference files but had no way to register a project workflow without editing KYRO. Phase 13 adds reusable project and user skills, operator-controlled tool registration and a local MCP client. The first plugin reviews package scripts and dependency ranges without installing packages, running workspace scripts or requiring model credits.

### Architecture and implementation

The registry reads bounded skill directories and versioned manifests without starting plugin code. A grant binds the workspace, scoped workflow name and package content. The Agent tool factory exposes a strict empty input schema for each eligible workflow. The executor stages an external process action with an input fingerprint and the complete step list. The standard approval path controls execution. KYRO checks the files and grant again before starting a temporary Node process. The client negotiates MCP, checks all selected tool schemas before sending file text, then returns bounded observations labeled as untrusted. There is no shell interpolation. The existing Agent loop in `modes/agent/agent.ts` remains unchanged.

### Files changed

| Paths | Responsibilities |
|---|---|
| `modes/extensions/catalog.ts`, `modes/project/destination.ts` | Discovery, shared directory checks, manifests, scoped grants and review snapshots |
| `modes/extensions/mcp.ts` | Stdio lifecycle, paginated tool discovery, validation, calls and termination |
| `modes/agent/agent-tools.ts`, `modes/agent/tool-executor.ts` | Agent registration, skill reads and approved execution |
| `index.ts`, `modes/extensions/cli.ts` | List, inspect, check and run commands |
| `examples/extensions/package/SKILL.md`, `examples/extensions/package/kyro.plugin.json`, `examples/extensions/package/server.mjs` | Package health reference, two-step workflow and executable MCP example |
| `modes/extensions/test-extensions.ts`, `package.json` | Offline integration tests and regression suite registration |
| `README.md`, `docs/REPOSITORY.md`, `docs/EXTENSIONS.md`, `docs/PROGRESS.md` | Entry points, privacy guidance, install and authoring instructions, milestone report |

### Verification and acceptance

`npm.cmd run typecheck` passed. `npm.cmd test` passed all 174 tests, including 14 extension tests. `npm.cmd run test:browser` passed all three Chromium checks. There were no skips or cancellations. An earlier run encountered a runtime interruption and failures in the Ollama, Git worktree and npm install fixtures. All three passed on the full rerun with unchanged timeouts. `git diff --check` passed and `git diff -- modes/agent/agent.ts` was empty.

| Criterion | Status | Evidence |
|---|---|---|
| Add a development capability through a documented extension without changing the core Agent execution loop | PASS | The [example](EXTENSIONS.md) installed into a temporary project. A scripted model selected the dynamic tool. One approval led to two real MCP calls and a verified process exit. The Agent received both observations. |
| Discover project, global and legacy skills safely | PASS | Tests distinguished scopes, preserved legacy references, redacted sensitive content and rejected undiscovered or linked files. |
| Configure and register compatible, permission-scoped workflows | PASS | Tests rejected invalid versions, duplicate names, unknown fields, traversal, unauthorized projects, changed inputs and revoked grants. |
| Check availability and handle untrusted MCP responses | PASS | Tests exercised pagination, missing tools, schema and protocol mismatches, wrong IDs, tool errors, nonzero exit, oversized output and cancellation. |
| Live-provider selection, third-party servers, interactive terminal prompts and non-Windows platforms | NOT TESTED | The automated runs used local Node servers, simulated model decisions and noninteractive CLI subprocesses on Windows. |

### Risks, effort, progress and next step

Version 1 accepts self-contained local Node servers with fixed text inputs. It does not implement remote transports. The server can use the network. Node permissions and redaction are limited safeguards. Inspect code and data before granting access. Agent results can reach the selected model. See [the guide](EXTENSIONS.md) for limits and revocation.

Estimated manual engineering and review effort is three to five developer days. Phase 13 was pushed to GitHub main as [5c69bec](https://github.com/inamulmd/KYRO-Autonomous-AI-Software-Engineer./commit/5c69becae8c2c687a08a8f495523c3bce179915b). The remote commit matched local HEAD.

## Phase 14 — Advanced CLI and Telegram experience

### Objective, problem and value

Operators could start work in Telegram but the CLI only showed its own tasks. This milestone lets the configured owner monitor a private Telegram task from the same OS account, inspect the recorded outcome and compare file changes in a second terminal. Controls and approvals remain with the original owner and chat.

### Architecture and implementation

The monitor reads the existing SQLite journal. A shared formatter reports step and tool progress, separates model reports from recorded checks, and displays outcomes after work stops. The watcher polls every 750 ms and prints changed progress. It uses the configured private owner identity and exposes no task mutation commands. An interactive goal prompts for an outcome and testable acceptance condition before specification review.

Telegram adds session workspace selection, direct Agent drafts, draft revision, status, history, diff and cooperative pause. Workspace identities are checked before launching selected work and at execution checkpoints. Bot-local approval records match the owner, chat, message and one-time decision. Revision invalidates the previous buttons. Pause uses existing Agent checkpoints and journals the paused state without extending the original deadlines.

### Files changed

| Paths | Responsibilities |
|---|---|
| `index.ts`, `modes/task-view.ts` | Task command, owner scoping, progress polling, result and file review |
| `modes/cli.ts`, `modes/planner/planner.ts` | Goal prompts, interactive monitor shortcuts and live step notifications |
| `modes/telegram.ts`, `modes/task-pause.ts` | Bot commands, workspace selection, draft replacement, approval binding and cooperative pause |
| `modes/test-interfaces.ts`, `package.json` | Real subprocess handoff fixture, cancellation coverage and regression registration |
| `README.md`, `docs/REPOSITORY.md`, `docs/PROGRESS.md` | Operator walkthrough, implementation map and milestone evidence |

### Verification and acceptance

`npm.cmd run typecheck` passed. `npm.cmd test` passed 176 tests and `npm.cmd run test:browser` passed three Chromium checks with no failures, skips or cancellations. The focused `node --import tsx --test modes/test-interfaces.ts` run passed both tests and `node --import tsx --test modes/test-telegram.ts` passed nine tests. `git diff --check` passed. See the [handoff walkthrough](../README.md#follow-a-telegram-task-from-the-cli) for the operator commands.

| Criterion | Status | Evidence |
|---|---|---|
| Start a Telegram task, monitor it from CLI and review the verified result in either interface | PASS | A simulated private update created a real reviewed Agent task. A separate CLI process observed pending approval, pause and completion. Both surfaces reported the same five-byte write and diff. |
| Preserve owner authorization and bind callbacks to the right task and user | PASS | Tests rejected stale drafts, mismatched message IDs, other users, other chats and duplicate decisions. Local history could not fetch the private task by ID. |
| Provide instructions and review plans, changes and selected artifacts | PASS | A revision reached the scripted model, the file was approved once, and both interfaces showed the approved file diff. |
| Pause, resume, cancellation and recovery | PASS | The paused task withheld the write until the correct chat resumed. Cancellation released a blocked checkpoint. Existing recovery tests exercise saved evidence and interrupted operations. |
| Interactive goal prompts, live bot delivery and live inference | NOT TESTED | Tests used mocked Telegram transport and scripted inference on Windows. The CLI monitor, database, execution checks and filesystem operations ran locally. |

### Risks, effort, progress and next step

The monitor requires the same local user database and assumes a private chat ID matching the configured user ID. Anyone with access to that account can read its data. Chat selections and draft approvals are temporary. A checkpoint pause cannot suspend an in-flight command. Step reports can be inaccurate. The evidence covers recorded operations only.

Estimated manual engineering and review effort is three to five developer days. Phase 14 was pushed to GitHub main as [63e836f](https://github.com/inamulmd/KYRO-Autonomous-AI-Software-Engineer./commit/63e836fca470ac9e07f4e75d7e6afea3b6a04ca9). The remote hash matched local HEAD.

## Phase 15 — Desktop application

### Objective, problem and product value

Bring repository browsing, feature requests, plan review, approval, verification and file review into a single developer window. Previously the operator had to move between the terminal, an editor and separate approval messages. The desktop shows the reviewed task alongside the current project and retains the same local journal.

### Architecture and implementation

The [framework decision](DESKTOP.md#desktop-framework-decision) compares Electron and Tauri. Electron runs a local renderer and native folder picker. A narrow preload API dispatches typed operations to the normal Node runtime. KYRO reuses the Planner's specification flow, Agent, model policies, approval timeouts, workspace locks and rollback checkpoints. Manual commands and editor saves use the same guarded tool executor. The renderer presents a plan, accepts revisions, shows diffs and displays test evidence, requests, tokens and estimated costs.

### Files changed

| Paths | Responsibilities |
|---|---|
| `package.json`, `desktop/package.json`, `desktop/package-lock.json` | Optional desktop installation, pinned Electron dependency, startup and test commands |
| `desktop/start.ts`, `desktop/main.cjs`, `desktop/preload.cjs` | Launcher, window lifecycle, native selection, restricted bridge and hidden smoke check |
| `desktop/worker.ts`, `desktop/controller.ts` | Node process, request validation, workspace access, planner, approvals and journal integration |
| `desktop/index.html`, `desktop/style.css`, `desktop/ui.js` | Original desktop layout, editor, static preview, single-command terminal, feature conversation, task review and settings |
| `desktop/test-desktop.ts` | Controller and renderer integration tests with real temporary workspaces |
| `README.md`, `docs/DESKTOP.md`, `docs/REPOSITORY.md`, `docs/PROGRESS.md` | Usage, decision record, privacy boundaries, code map and milestone evidence |

### Verification and acceptance

`npm.cmd run desktop:install` installed 13 packages from the separate lockfile. `npm.cmd run typecheck` passed. `npm.cmd test` passed all 176 regression tests and `npm.cmd run test:browser` passed all three Chromium checks. `npm.cmd run test:desktop` passed both additional desktop tests. `npm.cmd run test:window` opened a hidden native Electron window on Windows and read a disposable sample file through the preload and worker.

| Criterion | Status | Evidence |
|---|---|---|
| Open a repository and request a feature | PASS | The renderer selected a temporary project through a simulated picker, opened files and submitted a parcel total feature. The native smoke test used a separate sample folder. |
| Inspect the proposed plan and approve modifications | PASS | The interface displayed the requirements and verification command before the first write. Individual reviews covered the implementation, test file and command. |
| Run verification and review final changes from the desktop interface | PASS | Node executed the new acceptance test, the report recorded R1 passing and the user interface displayed the checkpoint diff. |
| Reuse existing runtime and maintain approval boundaries | PASS | Tests exercised rejected commands, mismatched and duplicate decisions, stale saves, workspace scoping and sensitive path exclusions. |
| Live provider, interactive native folder dialog, other operating systems and packaged installer | NOT TESTED | Feature tests used scripted inference in Chromium. The real Electron window and worker were exercised separately. |

### Risks, effort, progress and next step

The first release supports the existing Node specification workflow. The editor is plain text, the terminal accepts one reviewed command at a time and the static HTML preview isolates scripts. Approved commands can change the host. Changes already applied remain when a later step fails. Model-generated tests need human review. Running from the checkout requires a local Node installation. No signed distribution was built.

Estimated manual engineering and review effort is six to ten developer days. Phase 15 is verified against the Windows development checks above. The milestone commit is `feat: build a KYRO desktop workspace for reviewed features and verified changes`.

### Desktop follow-up for provider settings

The Windows launcher now shows the application window during normal startup and tells the operator when it is running. [Providers and models](DESKTOP.md#providers-and-models) manages an encrypted list of free routes per workspace. A model can have its own key or reuse another key at the same company. The Agent displays automatic switches and warns when a task is pinned to one model.

The Windows smoke check saved, decrypted and removed a synthetic key. Four desktop tests covered workspace isolation, failed writes, unreadable storage, ordering, key selection, shared limits and the reviewed feature workflow. A simulated request moved from one OpenRouter model to another after a model-specific limit and then to Groq after a shared quota error. No live provider or billing check was performed. Type checking, all 176 regression tests and the three browser tests passed.

### Desktop follow-up for Agent responses

The Agent now distinguishes read-only questions from requests for a feature specification. Structure questions use the local repository index. Other questions use plain text with bounded project excerpts. The Agent retains failures in the conversation and identifies any local summary supplied after a failed model request. A renderer test exercises two structure requests, a simulated provider failure, a successful answer and a failed feature plan. A gateway test checks that plain-text eligibility is limited to read-only questions.

### Desktop follow-up for website previews

The Agent detects local website launch requests before model routing. The operator approves the launch in the selected workspace. A separate Node child serves the project on loopback and a sandboxed Electron view displays it. Leaving the preview stops the child. The native window check exercised the actual composer, approval, JavaScript rendering, bridge isolation and Stop action. A temporary copy of a Vite 8 project also started through the launcher and rendered two canvases in headless Chromium.

### Shared provider settings and project chats

Desktop imports earlier per-folder settings into an encrypted model list. Each model can store several keys with one preferred slot, and each folder has separate cloud permissions. A shared limit still pauses the provider. The Agent restores the current chat and model when a project reopens and offers a chat picker, deletion and New chat. Tests exercise provider migration, key selection, revocation and conversation isolation after a project switch and controller restart.

### Desktop follow-up for failed execution

Execution reports prioritize the step that failed and expose the recorded model failure sequence. A transient routing failure before any recorded actions can reopen the saved specification for fresh approval. An approved Auto request can also retry a previously failed route once when its cooldown has elapsed during failover. Tests cover the attempt limit, quota exclusions, workspace isolation and reopening a plan without generating it again.

### Desktop fallback between saved keys

The router tries the selected key first and can retry inference with another saved key on the same model. Auto can then move to other models and providers. Pinned chats stay on their model. A successful backup becomes the first choice for subsequent turns of the task. Tests cover request order, key redaction, the interactive deadline, shared quota handling, retry delays and the pinned chat notice.

### Desktop timeouts and diagnostics

Ask and Plan now allow up to 120 seconds when several saved keys are eligible, with the usual per-request limits and cancellation. Failures in chat, Recent routing and execution reports can distinguish a local time limit from an HTTP error and show elapsed time. These diagnostics exclude provider response bodies and credential values.

### Desktop model editing and key checks

Settings can change a model ID while preserving its key order and can replace only the selected key. Test key checks provider metadata with a saved or newly entered credential. The worker returns a short result and timing. Tests cover rejected credentials, a missing model, restricted workspaces, stale settings, backup keys and saving edits after a check.

### Desktop approval delivery and recovery

When an action is ready, the worker notifies the desktop window. The review dialog shows the proposed changes or command and remaining time. Periodic checks remain in place, and reloading the renderer reconnects to pending approval in the live worker. An expired first write with only read-only analysis can reopen the saved specification for fresh approval. Tests cover native delivery, rejection, reloading, closing and reopening the dialog, and retry eligibility.

### Desktop recovery for invalid tool responses

An approved file step can retry an invalid first tool response once on the same model and key, requesting a complete response without streaming. The runtime validates the tool name, arguments and file destination before staging. Reports record the failure category without the raw model output. A pinned plan with an invalid first response and no actions can be reviewed again within the original permissions. Offline tests cover incomplete streams, fresh approval, a second invalid proposal and an out-of-scope file.

Phase 16 covers production engineering. Start with a clean Windows first-run check for runtime availability, installation, model configuration and startup diagnostics before packaging.


### Desktop file recovery and Gemini tool calls

Reviewed file steps now compare the proposed content with the workspace and stop after every target is verified. Matching files stay untouched. Existing files with changes require a replacement diff and approval. Eligible retry plans recheck saved file hashes and continue remaining work under the original provider permissions.

Gemini tool turns use complete responses. Only the same model and key receive the matching tool signatures during a step. Offline checks exercise parallel calls, switching keys, cross-provider fallback and signed follow-ups. The desktop report explains blocked steps, warns about missing app interfaces during planning and offers a reviewed correction after failed checks with the approved tests preserved.
