# xInamulClaw engineering audit · Phase 0

20 December 2026 · Windows · local main at `8f1bc46` · Guided Mode

**Decision.** Make completion depend on verified results and make each approval usable once. In an offline run, a request to create a file ended as completed with no file. In a second experiment two overlapping button presses started the same plan twice. Adding automatic failover to this execution path could repeat real changes.

**Scope.** Inspected all 30 tracked TypeScript files, README, manifest, lockfile dependency inventory, compiler configuration, ignore rules and Git status. No repository AGENTS.md found. The initial working tree was clean and main tracked origin/main. No fetch or comparison with a live remote. No project secrets inspected or transmitted. The three supplied briefs set the roadmap, with 1B and 1C inside Phase 1. This report is the only repository change. The diff at the end is proposed.

## A. Current architecture

```text
index.ts → Commander wakeup → tui/wakeup.ts
  ├─ modes/cli.ts
  │    ├─ chat → ai/chat.ts → calculator
  │    ├─ agent → runAgent → CLI approval + apply → continueAgent once
  │    └─ planner ──────────────┐
  └─ modes/telegram.ts          │
       /plan → plan buttons ────┴─→ Planner.createPlan → generatePlan → PlanManager
                                    plan approval → runPlan → executePlan
                                      → ready step → executePlannerStep
                                        → runAgent ⇄ approve/apply/continueAgent
                                        → text result or exception → step status
Agent → agent-tools.ts (Zod) → ToolExecutor ⇄ ActionTracker (memory)
                               ├─ inspection → immediate result
                               └─ proposed mutation → approved file system / host shell
Chat, plan generation, Agent and continuation → ai/client.ts → OpenRouter free router
```

### Execution and approval trace

- **Direct Agent.** [Entry](../modes/agent/agent.ts) creates a fresh tracker, message array and executor. Each stream has a ten-step SDK limit. Read tools return data immediately. Mutations add pending records. [CLI](../modes/cli.ts) streams text, collects a batch decision and marks actions approved or rejected. It runs shell actions and constructs file success messages before applying files. It continues once. A second approval only invokes the file/folder apply path.
- **Planner.** [Generator](../modes/planner/plan-generator.ts) requests a Zod object of 1–12 steps, normalizes duplicate IDs, adds the preceding step as a prerequisite, checks references and detects cycles. [PlanManager](../modes/planner/plan-manager.ts) holds ready states in a Map. [Planner](../modes/planner/planner.ts) passes the goal, step, previous results and workspace into [the step loop](../modes/planner/agent-step-executor.ts). Previous results are truncated to 1,200 characters each. Each step gets a new Agent. The loop checks captured stream errors, applies some English restriction patterns and repeats approvals through Clack or a supplied callback. A rejected batch throws. Approved shell work runs before files. Collected execution errors throw after the batch. An exception fails the step and skips pending steps. Any returned string completes the step.
- **Telegram.** [Bot](../modes/telegram.ts) exposes public start/help/ping, conditionally restricts id, and checks the configured owner on plan and action handlers. It parses a separate absolute workspace line, stores plan, chat and workspace, then presents plan buttons. An approved plan can create the directory and run in a background promise. Action buttons resolve an in-memory promise with a five-minute rejection timer. The plan entry is removed in the background job's finally block. Plan buttons have no equivalent expiry. Summaries contain statuses and descriptions, omitting step results and errors.
- **Workspace.** CLI defaults to the launch directory. [Defaults](../modes/agent/types.ts) enable every mutation category. [Executor](../modes/agent/tool-executor.ts) checks lexical containment, skips patterns including .git and .env*, and limits read_file to 1 MiB. Search and before-image reads have different limits. Skill reads have separate roots. The standalone helpers in tools/ are outside this Agent path.

## B. Inventory and baseline

| Area | Status | Evidence and limit |
|---|---|---|
| Windows/Node/ESM | VERIFIED | Node 22.14.0, npm 10.9.2, TypeScript 7.0.2, strict NodeNext, unchecked index and exact optional checks. CLI help lists wakeup. |
| Chat and Agent | PARTIALLY IMPLEMENTED | Chat has five SDK steps and calculator. Agent has 11 tool schemas covering read, list, search, counts, skills, create, modify, delete, mkdir and shell. Offline simulation reached the actual streaming path. No live quality result. |
| Scheduling | VERIFIED | Injected steps succeed in order. Throwing fails the step and skips a dependent step. This covers scheduler control flow only. |
| Generated plans | IMPLEMENTED — UNVERIFIED | Schema and graph checks exist. Simple plans rely on prompting. Every adjacent pair is serialized. No live sampling or bounded application-level repair suite. |
| Permissions and completion | PARTIALLY IMPLEMENTED | Staging, rejection, owner checks and an interactive-program guard exist. Confirmed failures below. No common verifier, durable action history or end-to-end cancellation. |
| Provider resilience | NOT STARTED | All four inference sites use openrouter/free. Groq client code is commented. No application gateway, independent quota policy, provider dashboard, durable pause or automatic cross-company selection. |
| Larger product | NOT STARTED | No durable tasks, scoped project memory, Git review engine, browser runner, desktop app, managed scaffolding/repair, persistent job queue, MCP host or team runtime in the tracked sources. File search, counts and skill discovery provide starting points. |

### Verification log

| Check | Observed result |
|---|---|
| `git status -sb`, `git diff --check`, `npm.cmd ls --depth=0` | PASS. Clean baseline, dependency listing successful. |
| `.\node_modules\.bin\tsc.cmd --noEmit --pretty false` | PASS, exit 0. |
| `npm.cmd test` | FAIL, exit 1. The placeholder runs no tests. |
| `node --import tsx --test modes/agent/test-shell-guard.ts modes/planner/test-execution.ts` | PASS, two test files with a dummy OpenRouter key. Notepad blocked with zero actions. Scheduler success and simulated failure assertions passed. |
| `node --import tsx modes/planner/test-execution.ts` with dotenv disabled and key absent | FAIL before assertions. Static imports reach config/env.ts:6. |
| `node --import tsx modes/planner/test-planner.ts` and `node --import tsx tools/test-calculator.ts` | Printed step_1 → step_2 → step_3 and 1000, 30. Print-only smoke checks. |
| `node --import tsx index.ts --help` | PASS with dummy key. |
| modes/planner/test-agent-step.ts and modes/planner/test-agent-approval.ts | NOT TESTED. Both reach live inference. The second can write a file after interactive approval. Live Telegram, paid models, real outages and restart recovery were also excluded. |

The first sandboxed tsx invocation failed during Windows user lookup (`uv_os_get_passwd`, ENOMEM). Rerunning with normal user lookup worked. Offline runs used `DOTENV_CONFIG_PATH=NUL` and a dummy key except for the missing-key check. The production CLI still requires configuration.

### Diagnostic evidence

One-off Node probes used `node --import tsx --input-type=module` with in-memory stubs. These are reproduction instructions for future regression tests. They are outside the two passing test files.

| Fixture | Observed | Required outcome |
|---|---|---|
| Create a one-step plan targeting an absent random file. Stub fetch with a successful text-only stream saying “Done.” Call runPlan with an approval function that counts calls and denies. | One request, zero approvals, file absent, step and plan both completed. | Missing evidence must block completion. |
| Capture the real Telegraf handlers with fake transport, plan generation and runPlan. Dispatch two matching owner plan approvals via Promise.all. | Two runPlan calls, four callback acknowledgements, no real bot or mutations. | One start and one acknowledgement attempt per callback. |
| Approve and execute a local command that exits 7. Inspect tracker. Separately attempt rejected → approved via updateStatus. | Exit 7 left status approved. The rejected record also accepted reapproval. | Record failure and refuse reuse of terminal records. |
| Fix Date.now to the same millisecond for two plans in one manager. | Same ID. Looking up the first returned the second. | Both IDs and lookups remain distinct. |

## C. Qoder comparison

Reviewed 20 December 2026. Links are official documentation, product pages and release notes. Qoder was not run. These are documented features, without comparative performance claims. Effort estimates are relative for one developer. S means a focused change, M spans modules and L needs a new subsystem. P0 blocks reliable execution, P1 follows the runtime, P2 depends on a stable foundation.

| Capability | Qoder evidence | xInamulClaw | Gap | Developer value | Effort | Priority | Acceptance test |
|---|---|---|---|---|---|---|---|
| Goal and plan | [CLI Plan](https://docs.qoder.com/cli/plan-mode) and [Goal](https://docs.qoder.com/cli/goal) support review, continued execution and pause | Generated steps, plan approval | Explicit requirements, acceptance checks and pause | Trust results | L | P0 | A claimed write with no file fails |
| Permissions | [CLI policies](https://docs.qoder.com/cli/permissions) and [desktop access](https://docs.qoder.com/qoder/approval-and-sandbox) distinguish action scopes | Approval batches | Shared enforcement, exact operation, isolation | Prevent unintended changes | L | P0 | Reject changed payload, junction escape and duplicate callback |
| Model choice | [SDK selection](https://docs.qoder.com/cli/sdk/model-policy) offers per-request selection. [CLI models](https://docs.qoder.com/cli/custom-models) supports provider keys | One router alias | Authorized free-only selection, quota scope and recovery | Continue through outages | L | P0 | Simulate two company failures and verify one write |
| Context | [Desktop context](https://docs.qoder.com/qoder/context-compaction) displays usage and supports compaction | Truncated previous text | Budgeted, provider-neutral history | Preserve constraints | M | P0 | Small window retains pending decisions and verified actions |
| Sessions | [CLI tasks](https://docs.qoder.com/cli/run-tasks) provides session resume and worktrees | Memory only | Checkpoint and side-effect reconciliation | Restart safely | L | P1 | Kill after write, resume with no repeated action |
| IDE and specifications | [IDE overview](https://docs.qoder.com/desktop/overview) covers Ask, Agent, rules and diff checks. Quest is marked retired | Text prompts and plan | Requirements mapped to evidence | Review complex work | M | P1 | Trace each requirement to a check |
| Repository intelligence | [Repo Wiki](https://docs.qoder.com/qoder/repo-wiki) documents architecture and relationships | Search and counts | Ranked retrieval and updates | Find relevant code | L | P1 | Retrieve implementation and tests within a fixed budget |
| Memory | [Memory](https://docs.qoder.com/qoder/memory) retains preferences and project context | Session text | Scoped, editable storage | Avoid repeated setup | M | P1 | Reload a rule in one workspace only |
| Review and browser | [IDE](https://docs.qoder.com/desktop/overview) describes diff review. [Browser](https://docs.qoder.com/qoder/browser) supports local preview and visual checks | Staged content, no review surface | Per-file diff, rollback, browser evidence | Catch regressions | L | P1 | Restore only agent edits and verify a corrected form |
| Remote work | [Mobile](https://qoder.com/) and [remote control](https://docs.qoder.com/qoder/remote-control) support following work across devices | Telegram /plan and buttons | Session lookup, status, cancel, verified result | Control long tasks | M | P1 | Start remotely, inspect same task from CLI |
| Cloud/background | [Cloud Agents](https://docs.qoder.com/cloud-agents/overview) exposes managed sessions and environments | Detached in-process work | Durable local queue, locking | Reduce lost work | L | P2 | Block two conflicting writers |
| Delegation | [Subagents](https://docs.qoder.com/cli/subagent) offer scoped tools. [Agent Teams](https://docs.qoder.com/cli/agent-teams) is beta | Sequential single Agent | Measured delegation, task contracts | Parallel review | L | P2 | Compare against identical single-Agent fixture |
| Extensions and SDK | [JetBrains](https://docs.qoder.com/plugins/introduction) supports Agent, rules and MCP. [Product family](https://docs.qoder.com/product-series/what-is-qoder) describes TypeScript and Python SDKs | Skill file discovery | Reusable runtime API, extension permissions | Reuse across clients | L | P2 | Add a restricted tool without editing the loop |
| Desktop | [Product overview](https://docs.qoder.com/product-series/what-is-qoder) distinguishes the standalone app and IDE | Terminal and bot | Shared task view and review UI | Inspect long jobs | L | P2 | Same approval produces the same evidence in every UI |

The [18 December desktop release](https://changelog.qoder.com/app) describes preserving the selected model after a failed custom switch. The sources reviewed do not establish quota-aware failover across independent companies or crash-safe exactly-once effects. Benchmark those separately.

## D. Ranked issues and regression backlog

**R** means reproduced locally. **S** means the implementation was inspected and the consequence is a risk. Severity reflects possible impact, independent of frequency. File locations refer to the audited revision.

| Rank | Severity / priority | Root cause and impact | Recommended fix and regression |
|---|---|---|---|
| 1 R | Critical P0 | [telegram.ts:286–308](../modes/telegram.ts#L286) awaits acknowledgement before claiming the plan, acknowledges twice on approval and sets running before another fallible await. Duplicate starts or stranded plans are possible. | Claim or reject synchronously, acknowledge once, guard cleanup and decouple notification failure. Race approve/approve and reject/approve, inject transport errors. |
| 2 R | Critical P0 | [agent-step-executor.ts:251](../modes/planner/agent-step-executor.ts#L251) treats no pending work as a return condition. [planner.ts:125](../modes/planner/planner.ts#L125) treats a returned string as success. Downstream steps may rely on missing files. | Return typed evidence, verify the requested postcondition and block unverified progress. Repeat the text-only fixture, wrong contents and empty response. |
| 3 S | Critical P0 | [tool-executor.ts:45–74](../modes/agent/tool-executor.ts#L45) uses lexical containment and case-sensitive exclusions. Skill reads accept more than SKILL.md. [Shell](../modes/agent/tool-executor.ts#L456) inherits the host environment and authority. Sensitive data could reach tools, model history or logs. | Canonicalize roots and ancestors, recheck on apply, reject unsafe links, normalize Windows case, limit skill files, filter environment/output and disable untrusted shell without isolation. Test synthetic secrets, junctions and changed parents in disposable fixtures. |
| 4 R/S | Critical P0 | [action-tracker.ts:41](../modes/agent/action-tracker.ts#L41) permits arbitrary transitions. [tool-executor.ts:471–521](../modes/agent/tool-executor.ts#L471) leaves errors approved. Create uses ordinary writes after staging, so intervening edits can be lost. | Claim action once, record failed/uncertain results, enforce exclusive creation and content preconditions. Test exit 7, second apply, changed target and two creates for one path. |
| 5 S | High P0 | [cli.ts:174–403](../modes/cli.ts#L174) synthesizes success before file apply, ignores captured stream errors and omits second-round shell execution. Both paths can run shell before a prerequisite file. Planner still applies files after a shell error. | Share a bounded execution loop and ordered batch policy. Generate observations after effects. Test forced write failure, file then command, failing first command and three approval rounds on both adapters. |
| 6 R/S | High P0 | [plan-manager.ts:15](../modes/planner/plan-manager.ts#L15) uses timestamp IDs. [telegram.ts:30–87](../modes/telegram.ts#L30) stores a resolver without explicit workspace, task, chat or immutable payload binding. Action callback removal follows an await. A promise resolves once, but conflicting acknowledgements can race. | Use unique IDs, bind user/chat/task/workspace/content/expiry, show diffs and consume a decision before awaiting. Test fixed clock, wrong chat, expiry, rejection and modified payload. |
| 7 S | High P0 | [Agent](../modes/agent/agent.ts#L56) caps SDK steps per stream. [Planner continuation](../modes/planner/agent-step-executor.ts#L170) is unbounded. Synchronous shell has no deadline. Telegraf 4.16.3 defaults to a 90 s handler timeout and /plan awaits generation. | Propagate cancellation and a single deadline, bound repeats and cost, use asynchronous supervised execution. Test slow generation, hung command, cancellation during cooldown and a responsive bot. |
| 8 S | High P0 | [client](../ai/client.ts), [chat](../ai/chat.ts#L20), [Agent](../modes/agent/agent.ts#L34) and [generator](../modes/planner/plan-generator.ts#L32) have no shared failure policy. A provider-wide outage has no independent fallback. | Add the gateway below. Simulate scoped 429s, malformed responses, unsupported tools, timeout and exhaustion without real credits. |
| 9 R | High P0 | [package.json](../package.json) has a failing placeholder and [config/env.ts](../config/env.ts#L3) requires a key even for injected scheduling. Regressions lack a clean offline gate. | Apply H. Run with no .env or credentials and require both asserting files to pass. |
| 10 S | High P1 | [PlanManager](../modes/planner/plan-manager.ts#L9), tracker and bot Maps disappear at restart. Step summaries do not preserve structured effects. | Persist checkpoints and reconcile uncertain effects. Interrupt before and after a write and prove no replay. |
| 11 S | Medium P1 | [plan-generator.ts:41–99](../modes/planner/plan-generator.ts#L41) relies on prompting for simplicity and forces a chain. [Step restrictions](../modes/planner/agent-step-executor.ts#L199) depend on English wording. | Separate explicit permission policy from goal text. Test a one-file request, independent steps, forward dependencies and read-only variants. |

[Node child processes](https://nodejs.org/api/child_process.html) documents synchronous blocking and environment defaults. [Telegram callback queries](https://core.telegram.org/bots/api#callbackquery) require acknowledgement. [OpenRouter free routing](https://openrouter.ai/docs/guides/routing/routers/free-router) can select different compatible free models behind the alias. [Rate limits](https://openrouter.ai/docs/api_reference/limits) still apply. Live 429s, latency, malformed outputs, excessive plan length, actual Telegram timeouts and secret disclosure were **not observed** in this audit.

## E. Recommended architecture

Keep the TypeScript monolith, existing AI SDK, tool schemas, dependency scheduler and UI adapters. Start with one shared function for running an approved batch. Move the surrounding loop into the runtime once the failure cases are covered.

```text
CLI / Telegram / later desktop
  ↕ commands, decisions, progress, evidence
Task runtime ── plan scheduler ── bounded Agent loop ── verifier
  │                                  ├─ policy → approval → claimed tool → observation
  │                                  └─ ModelGateway → eligible routes → direct adapters
  └─ task, step, action and decision records → checkpoints → recovery
```

1. **Execution.** Preserve original goal separately from generated titles. Give tasks, steps, approval batches and operations distinct IDs. A task may move from planning to running, wait for approval, then verify before completion. Rejection and cancellation stop new effects. Pause or block when the outcome is unknown. A model can propose work. The runtime decides whether it succeeded.
2. **Approval.** Bind an immutable proposed operation, expected prior state, canonical workspace, owner, chat, task and expiry. Claim it once before asynchronous work. Keep rejected, expired and consumed decisions terminal. Record each outcome with IDs, duration, exit code, touched paths and evidence. Reconcile unknown outcomes before any repeat. Distinguish read-only answers from verified changes.
3. **Inference.** Move generation and streaming behind one gateway. Retain the existing SDK where compatible. Only complete, validated proposals reach policy. Never put a tool execution inside a provider retry. Rebuild history from the goal, permissions, plan, recorded observations, approvals, errors, verification and remaining budgets. Compact expendable context first. Pause if mandatory information cannot fit.
4. **Routing.** Start with OpenRouter, direct Gemini, direct Groq and optional local Ollama. Each adapter owns its endpoint, credential reference, advertised capabilities, usage and normalized failures. Configure additional adapters incrementally. Filter before ranking by workspace permission, privacy, credentials, capability, capacity, price and quota. Start with automatic provider/model switching, FREE_ONLY, paid disabled and USD 0 daily. Exclude unknown cost and unapproved destinations. A free tier alone does not prove a request cannot incur charges.
5. **Recovery.** Keep a healthy route. For a model-specific limit, try another eligible model at that provider. For shared exhaustion, skip its affected routes. Respect Retry-After, capped jittered backoff, concurrency limits, circuit breakers and cancellation. Surface authentication/configuration faults. Never retry a permission denial or bypass a budget. Keep known resets separate from estimates and unknowns. Report sanitized switches, reasons, usage and health through shared model/provider commands. Persist a checkpoint before promising resumable pause. Resume automatically only with authorization.

## F. Dependency-aware roadmap

| Order | Work | Exit condition |
|---|---|---|
| 0 | Audit and offline baseline | Evidence recorded. Wire the keyless test command in H before runtime edits. |
| 1A | Callback claim, terminal actions, ordered outcomes, common Agent loop, verification, limits | All 12 runtime cases below pass. Start with the concurrent callback regression. |
| 1B | Gateway, compatible model pool, usage and cooldowns, mock clocks | A → B → C survives a scoped 429 and a temporary failure. Test the 18 supplied cases. Restart evidence depends on storage. |
| 1C | Independent authorized adapters, provider quotas, private state transfer and shared status | Exercise all 25 supplied cases, including the direct OpenRouter → Gemini → Groq simulation. Preserve one task, workspace, budget and verified effects. |
| 2 dependency | Bring forward the minimal durable checkpoint needed by 1B/1C. Then finish history, sessions, interrupted tasks and recovery. Evaluate SQLite locally. | All-unavailable pause survives restart. A recovered provider resumes without replaying completed effects. Keep 1B/1C open until this passes. |
| 3–4 | One external TypeScript stack, then bounded repair | Build, launch and verify a response. Fix a seeded failure with original tests intact. |
| 5–7 | Retrieval, isolated memory and reviewable specifications | Measure relevant files within budget, prove workspace isolation and trace requirements to results. |
| 8–10 | Selective Git review, browser checks, then measured routing improvements | Preserve unrelated edits, verify a UI repair and compare routing outcomes using fixed fixtures. Reuse 1B/1C. |
| 11–13 | Durable queue and locks, then measured delegation and scoped extensions | Block conflicts, compare with single Agent, add one permission-scoped tool independently. |
| 14–16 | Shared CLI/Telegram session controls, desktop and production packaging | Monitor one task across clients. Verify onboarding on a clean Windows installation. |

Keep mocked tests separate from opt-in live evaluations. Count verified completions, false successes, unauthorized effects, repeated operations, unexpected approvals, latency, tool calls, tokens, cost and recovery. Require zero false successes, unauthorized mutations and duplicate effects in the deterministic fixtures. No benchmark rate can be inferred from the diagnostic probes.

## G. First incomplete gates

**Phase 0 audit VERIFIED. Test integration IN PROGRESS.** The local checks and failure evidence are recorded. The npm entry point and keyless scheduler test still fail. The first runtime milestone is **1A · verified actions and single-use approvals**. Current status is PARTIALLY IMPLEMENTED. The following table records evidence against the requested scenarios, including narrower probes where a full test is still missing.

| Case | Pass condition | Current evidence |
|---|---|---|
| 1 | Read-only goal returns actual fixture data with zero writes | NOT TESTED |
| 2 | Approved create produces exact bytes once | NOT TESTED |
| 3 | Rejected create leaves no file and cannot be revived | NOT TESTED end to end. Tracker alone allows revival. |
| 4 | Concurrent duplicate approvals start one run and cause one effect | FAIL at plan start |
| 5 | Expired action or plan cannot execute | NOT TESTED |
| 6 | Nonzero shell exit records failure and prevents success | FAIL for action state. Planner checks nonzero exit separately. |
| 7 | Failed or missing write cannot complete a requested change | FAIL for missing write. Forced I/O failure still needs a fixture. |
| 8 | Three successive approval rounds each produce one matching observation | FAIL by direct CLI control flow |
| 9 | Cancellation prevents subsequent tools and requests | NOT TESTED |
| 10 | Identical scripted CLI and Telegram tasks yield equivalent decisions and evidence | NOT TESTED |
| 11 | Invalid or incomplete tool arguments cause no execution | NOT TESTED |
| 12 | Provider timeout yields a bounded failure, authorized fallback or safe pause | NOT TESTED |

The failover demonstration must additionally prove that a pending approval cannot be reused for changed arguments, completed shell and file operations execute once, secrets stay out of logs and transferred context, and disabled, paid, unknown-price, incompatible and unauthorized routes get zero requests. Simulate cloud exhaustion with and without compatible local inference. Verify cooldown, cancellation, budget exhaustion, switch history and recovery with a fake clock.

## H. First guided change · proposed only

**Problem and value.** Importing Planner loads both live inference modules before a local test begins. Load them only at the two methods that need them. This lets the existing scheduler tests exercise real scheduling without any key, fake credential or new dependency. Explicit file names keep interactive live tests out of npm test.

```diff
--- a/modes/planner/planner.ts
+++ b/modes/planner/planner.ts
@@
-import { generatePlan } from "./plan-generator.js";
@@
-import { executePlannerStep } from "./agent-step-executor.js";
@@
   async createPlan(goal: string): Promise<Plan> {
+    const { generatePlan } = await import("./plan-generator.js");
     const generated = await generatePlan(goal);
@@
     const resolvedWorkspace = path.resolve(workspacePath);
+    const { executePlannerStep } = await import("./agent-step-executor.js");
--- a/package.json
+++ b/package.json
@@
-    "test": "echo \"Error: no test specified\" && exit 1"
+    "test": "node --import tsx --test modes/agent/test-shell-guard.ts modes/planner/test-execution.ts"
```

After the proposed edit run `npm.cmd test` in PowerShell. Expected result is two passing test files, zero failures and no provider calls. This edited configuration has not been run in the working tree. The current CLI entry still imports provider code eagerly through its other modes. Update the README development checks when the command is adopted.

**Milestone record.** The only file added is `docs/PHASE-0-AUDIT.md`. Effort estimate for the guided edit and offline check is 10–20 minutes. Effort for 1A depends on the verification and shell isolation choices. Suggested audit commit is `docs: record runtime audit and offline baseline`. No commit made. After the baseline passes, capture the duplicate plan-start fixture as a failing automated test before changing the handler.
