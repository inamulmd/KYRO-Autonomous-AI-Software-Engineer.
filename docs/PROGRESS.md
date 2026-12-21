# KYRO engineering progress

The latest milestone is [Phase 3](#phase-3--project-creation). Phases 1B and 1C were pushed together as [1ba7296](https://github.com/inamulmd/KYRO-Autonomous-AI-Software-Engineer./commit/1ba72961e7d9b8c904ed9861c11d9af27acb1974). The GitHub main branch hash matched the local commit.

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

Live Telegram delivery, a cold registry download and other operating systems are **NOT TESTED**. The workflow uses the local Node.js installation, npm and a TypeScript 7 native compiler. It checks paths and fingerprints but cannot isolate arbitrary concurrent host changes. Partial work is preserved on failure. Additional stacks remain future work.

Estimated manual implementation and review effort is several developer days. Suggested commit is `feat: create and verify approved Node.js TypeScript projects`.

The next roadmap milestone is Phase 4. Start with a bounded repair attempt for a reproducible compiler failure, then rebuild and verify the original response.
