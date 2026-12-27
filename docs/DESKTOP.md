# KYRO Desktop

KYRO Desktop is a Windows-tested development build. It uses the same local Agent, Planner, model gateway, workspace locks and SQLite task journal as KYRO's command line.

## Start the application

Use Node.js 22.14 or later. In the repository root, run the following from PowerShell.

```powershell
npm.cmd ci
npm.cmd run desktop:install
npm.cmd run desktop
```

The second command installs the dependencies pinned in `desktop/package-lock.json` and downloads the matching Electron runtime. Repeat it after updating that lockfile. CLI and Telegram users can skip it. A window can also start in a trusted directory with `npm.cmd run desktop -- "E:\Projects\Example"`.

Configure inference in KYRO's local environment as described in [model routing](../README.md#model-routing-for-chat-agent-and-planner). Desktop uses eligible free models. The Agent selector can restrict a task to a configured model that supports both structured planning and tool calls. Auto mode uses the existing routing and workspace rules. No paid profile enrollment or credentials editor is included.

## Request and verify a feature

1. **Open folder** or Ctrl+O selects an existing project. Choose a trusted folder, since commands run with your account privileges. The explorer hides dotfiles and excluded paths, shows up to 500 entries per directory and opens reviewable text files up to 256,000 bytes.
2. In the Agent panel describe an outcome with an observable test. For a small Node project, try `Add a total(a,b) export in total.mjs. Test that two plus three returns five.` Press Ctrl+Enter or the send button. The selected provider can receive project context and task data.
3. Read the draft. Check the requirements, dependency order, target paths and test command. Send a one-line revision in the same panel or approve the current plan. Approval starts work. File operations still require review.
4. Inspect the complete proposed diff before approving each action. Rejecting an action stops the task. Earlier changes can remain. Review the test file before allowing its command. Generated code can be harmful and is executed on the host.
5. Read the execution report. KYRO checks that the Node TAP results cover the requirement IDs and contain no failures, skips, cancellations or pending tests. Review the tests for meaningful assertions. Passing generated tests alone cannot establish that the requested behavior is correct.
6. Click a changed filename to inspect the final diff. Conflicting files are marked as such. Task history filters the 20 most recent local tasks to the selected workspace. CLI users can inspect the same records via `node --import tsx index.ts tasks ID` and use existing recovery and rollback commands.

## Other controls

- **Editor** has line numbers, a configurable font size and Ctrl+S for review of an existing text file. A changed on-disk version blocks a stale save. Rejecting a save keeps the proposed text in the editor. Copy important edits before closing the window.
- **Terminal** runs a single reviewed command per request with a short-lived shell. The working directory is the project root. Output is bounded, redacted where possible and confined to the current session. There is no persistent shell, interactive input or PTY.
- **Preview** displays the current HTML buffer in a sandboxed frame. Scripts and remote assets are blocked. Use KYRO's browser verification workflow for interactive sites.
- **Project memory** shows active local notes. Manage them in the CLI. **Task report** shows model requests, reported tokens and estimated inference cost. Missing provider reports and misconfigured pricing can affect counts.
- **Settings** stores the editor font size locally. Credentials stay out of the renderer API. Protect your project, environment and local task database. A private workspace can still contain secrets that automated redaction misses.

## Implementation and trust boundaries

The launcher starts Electron separately from the Node worker. The worker uses the installed Node binary for TypeScript, SQLite and the existing tool runtime. The renderer receives a small request API via a sandboxed preload. Only the main window's top frame can make calls. Folder selection uses an OS dialog. The worker validates the request schema, checks the workspace identity and uses scoped paths. A plan ID or a single-use action nonce identifies the decision being made. The renderer has no raw Node API, and the window denies popups, downloads, permissions and remote navigation. See [Electron's security guidance](https://www.electronjs.org/docs/latest/tutorial/security).

Desktop uses the CLI owner identity. There is no separate desktop approval service or Agent loop. Approvals and unsubmitted edits are held in memory. Closing the app requests cancellation and can leave partial results. Use CLI task review after any interruption. Restrict access to the OS account.

## Desktop framework decision

The existing TypeScript process handles orchestration and tools. It needs a window, a folder picker and a restricted bridge for displaying and approving work. Electron is the only new direct desktop dependency. It provides those native features while letting the renderer use small local HTML, JavaScript and CSS files. The checkout already includes Playwright for automated tests.

| Consideration | Electron | Tauri |
|---|---|---|
| Node integration | The [Electron process model](https://www.electronjs.org/docs/latest/tutorial/process-model) supports a JavaScript main process. A separate normal Node worker keeps CLI behavior and SQLite consistent. | The [Tauri architecture](https://v2.tauri.app/concept/architecture/) supports a native backend. Retaining this Node runtime would require a bridge such as a [sidecar](https://v2.tauri.app/develop/sidecar/). |
| Development | Existing Node and npm tools cover this checkout. | Rust tooling and platform dependencies would add another build environment. |
| Windows | The pinned Electron binary was installed and exercised on Windows. | [Windows prerequisites](https://v2.tauri.app/start/prerequisites/) include WebView2 and native build tools. Rust and Cargo were absent from the development shell. |
| Memory | Chromium, Electron's main process and the separate Node worker consume memory. Measure the full process tree under a representative workload before release. | A system webview avoids bundling Chromium. Webview processes and the retained Node worker still need memory. No matched Tauri benchmark was run. |
| Packaging | A future [Electron Forge](https://www.electronjs.org/docs/latest/tutorial/tutorial-packaging) build must include the worker runtime, sign the package and handle updates. | Native packages would need target-specific worker binaries and their lifecycle managed alongside the shell. |
| Maintenance | Pin and update Electron for Chromium and Node fixes. Test sandbox and IPC behavior on upgrades. | Maintain Rust, webview compatibility and the worker protocol together. |

In one Windows smoke run after capturing the first frame, Electron reported four processes with a combined working set of 377 MiB. The sum can count shared pages multiple times and excludes the separate Node worker and launcher. This is a startup observation. It does not establish typical memory use or a performance advantage over Tauri.

Choose Electron for the first working Windows client. Revisit Tauri if measured startup, memory or distribution costs justify the extra toolchain. No installer, signing, update service, production hardening or cross-platform certification is included.

## Reproduce the checks

```powershell
npm.cmd run typecheck
npm.cmd run test:window
npm.cmd run test:desktop
```

The window check starts hidden Electron, opens a temporary project and reads a sample file across the preload and Node worker boundary. The desktop tests need the Playwright Chromium browser. They use the actual renderer in headless Chromium, a test bridge, a simulated folder selection and scripted provider responses. File writes, SQLite journal entries, approvals, Node tests, terminal execution and final diff checks run locally. Neither test needs a paid provider or a live model.
