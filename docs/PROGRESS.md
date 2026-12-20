# KYRO engineering progress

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

Phase 1B is next. Introduce a shared inference gateway for Planner generation and Agent turns, then test model-scoped rate limits with a fake clock and a free-only policy. Keep retries outside the executor. Phase 1C adds independent provider failover. Durable pause and restart evidence require checkpoint storage.
