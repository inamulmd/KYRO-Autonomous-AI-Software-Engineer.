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

## Providers and models

1. Open a trusted project. Go to **Settings → Providers & models → + Add model**. Finish or discard any current task before editing routes.
2. Select a provider. **Browse models** and **Get API key** open official pages in your default browser. Enter the exact model ID or paste a supported individual model page link. Links only identify a model. KYRO uses fixed provider endpoints.
3. Enter a key, use a configured environment key or reuse a saved key from another model at the same provider. Confirm the provider may receive this project's context and that you have unbilled access with tool calls and structured output. Click **Save model**.
4. **+ Key** saves another credential for the same model. Choose **Key 1**, **Key 2** or another saved slot to set the first key for a new task or question. **Edit** lets you test the selected slot and update the model ID or key. **Delete key** removes that slot. Each model can hold up to ten saved keys. You can also add another model and reuse the selected key from a model at the same provider. The copy is independent. Use the arrows to change the order of providers or models.
5. Leave the Agent selector on **Auto · Free models** for fallback. Selecting one model pins the conversation to that model and its saved keys. When another model is available, **Use Auto** below the composer clears the pin for future requests. It does not resend the previous message. The Agent shows switches and Settings shows recent attempts, cooldowns and available quota reports. **Configured** means KYRO has a route and credentials. Saving does not send a test request.

| Provider | What to enter |
|---|---|
| [OpenRouter](https://openrouter.ai/models?max_price=0) | Use `openrouter/free` or a specific model ending in `:free`. |
| [Google Gemini](https://ai.google.dev/gemini-api/docs/models) and [Groq](https://console.groq.com/docs/models) | Use a model ID available to your unbilled account. KYRO cannot check the billing status of your account. |
| [OpenAI GPT](https://platform.openai.com/docs/models) and [xAI Grok](https://docs.x.ai/developers/models) | Choose a Chat Completions model with tools and enter its exact ID. Use a provider API key with confirmed unbilled access. API charges can apply separately from chat subscriptions. |
| [Ollama Cloud](https://ollama.com/search?c=cloud) | Use a cloud model tag such as `gemma4:31b` and an [Ollama API key](https://ollama.com/settings/keys). No local server is needed. Use a tool-capable model for edits. KYRO validates plan JSON locally. |
| [Ollama (local)](https://ollama.com/library) | Use an installed local model tag. Run Ollama on localhost port 11434. No key is needed. |

For Google Gemini, the form suggests [`gemini-3.1-flash-lite`](https://aistudio.google.com/docs/models/gemini-3.1-flash-lite) for the first model. Check [free tier availability](https://aistudio.google.com/docs/pricing#gemini-3.1-flash-lite) for your account. A label such as `Gemini API Key` names the credential in AI Studio. Paste the credential value only in **API key**. If saving fails, correct the highlighted field in the open form and retry. Switching providers or closing the form clears the unsaved key. **Saved key** confirms local storage. **Edit** opens a blank, masked field. Leave it empty to keep the current key, or paste a replacement. **Save changes** updates the selected key only. A model ID change applies to all keys for that row across projects.

For Ollama Cloud, **Test key** checks the HTTP status of the [authenticated balance endpoint](https://docs.ollama.com/api/balance) and discards the response body. The public model catalog alone cannot verify a key. Saved cloud models have an `ollama-cloud/` prefix so you can also use a local model with the same name.

To troubleshoot, choose a key in the model row, click **Edit**, then **Test key**. A blank field checks the existing key. If you paste a new key, KYRO tests that value before you save. You can also test while adding a model or key. The check does not save changes, send a prompt, switch to a backup, or share project files.

KYRO checks the [OpenRouter key](https://openrouter.ai/docs/api/api-reference/api-keys/get-current-api-key) and public catalog separately. For [Gemini](https://ai.google.dev/api/models) and [Groq](https://console.groq.com/docs/api-reference), it checks the model list with the selected credential. **Key accepted** means the metadata request succeeded. A missing model, permission denial, quota limit, connection issue or temporary provider failure has a separate message. A listed model can still fail during generation or tool use. The check times out after 12 seconds.

On a timeout, network error or temporary overload, KYRO tries the model's remaining keys in order, wrapping to Key 1 after the last slot. It uses the real request to check each key and keeps a successful key for the rest of that task unless it fails. The preference in Settings stays unchanged. Auto then tries eligible models at the same company before switching providers. Chat and Recent routing show key numbers only.

Each attempt counts toward the request and time limits. Desktop allows up to ten attempts per decision and respects a lower configured limit. A question or plan normally has 60 seconds total. When an eligible model has backup keys, KYRO allows 90 seconds for three eligible attempts or 120 seconds for four or more. The default per-attempt limit remains 30 seconds. Cancel stops the request and prevents further attempts. A provider's retry delay takes precedence. A rate limit only triggers a key change if the provider explicitly limits that key alone. In Auto, a configuration failure skips that provider for the current request and can switch to a different authorized free provider within the attempt limit. Authentication, permission and billing errors stop the request.

**Recent routing** shows up to twelve events with the key number when a model has more than one key. For failures it shows elapsed time and, when available, the HTTP error code. **KYRO time limit** means the app stopped waiting for the response. **Overload** covers temporary HTTP 500, 502 and 503 errors. Neither a timeout nor an overload establishes that a key has run out of quota. The earliest retry in Auto can refer to a different model from the one that failed last. Check each model row for its own cooldown.

For example, put two OpenRouter models first and Groq next. When just the first model is rate limited, Auto can try the second. A shared account or daily quota skips both and tries Groq. Adding keys does not increase a shared quota. See the [Gemini project limits](https://ai.google.dev/gemini-api/docs/rate-limits) and [Groq organization limits](https://console.groq.com/docs/rate-limits). If every eligible route is unavailable, the request pauses or stops. Authentication errors and KYRO task budgets can also stop a request. Desktop never selects a paid profile.

Saved providers, models, keys and fallback order are shared by all projects in this desktop account. Opening a new folder shows a **Review saved providers** button. Choose **Allow for project** for each cloud provider you trust with that folder. No key entry is required. **Revoke for project** stops access for this folder.

When you first open a project after upgrading, KYRO imports earlier folder settings into the encrypted list, keeping different keys for the same model in separate slots. Check which slot is selected. Changing the preferred key, disabling a model or removing a model affects every project. The first save replaces [environment routing](../README.md#model-routing-for-chat-agent-and-planner) in Desktop. **Restore environment defaults** removes the shared list and its project permissions. Local restrictions such as provider allowlists and local-only workspaces still apply. The CLI, Telegram and your `.env` file are unchanged.

KYRO encrypts saved settings with [Electron safeStorage](https://www.electronjs.org/docs/latest/api/safe-storage) under the desktop user data directory. Protect your OS account. The masked form sends newly entered keys to the worker. Saved values are never returned to the form. If encrypted settings cannot be read, desktop blocks model requests for that workspace until the storage problem is resolved.

## Troubleshoot free model requests

Start with **Settings → Providers & models → Recent routing**. Read the failure for each attempt. A switch records what KYRO tried next. The last error in chat can come from a different provider than the first failure.

| Message | What to do |
| --- | --- |
| **KYRO time limit** | KYRO stopped waiting. The cause of the delay is unknown. Test the model by itself using the steps below. |
| **HTTP 503** | The service was temporarily unavailable. Wait until the model's cooldown ends. If it happens again, wait longer between attempts or try another model. See [Google's error guide](https://aistudio.google.com/docs/api-errors) and [retry advice](https://aistudio.google.com/docs/troubleshooting). |
| **HTTP 429** | Check the provider's quota and reset time. [Gemini limits](https://ai.google.dev/gemini-api/docs/rate-limits) apply per project. [OpenRouter limits](https://openrouter.ai/docs/api_reference/limits) also apply across keys. Adding keys does not increase those shared limits. |
| **invalid-output** during execution | The model's response failed validation. Check **Task history** for details. If no actions ran, use **Review retry** when offered. |
| **API key rejected** or **HTTP 401** | Verify that the key belongs to this provider. Paste a replacement in **Edit**, test it, then save it. |
| **HTTP 403** or **Model not listed** | Check account permissions, key restrictions and the exact model ID in the provider's catalog. |

For example, four OpenRouter keys plus another eligible model can give the first OpenRouter request about **24 seconds**. KYRO divides the 120-second Ask or Plan budget among the four keys and reserves one share for the next model. The 30-second per-attempt setting is an upper bound. The [OpenRouter free router](https://openrouter.ai/docs/guides/routing/routers/free-router) can select a different compatible free model on each request.

### Test one model at a time

1. Select a key in the model row. Choose **Edit → Test key** with the key field blank. A successful result confirms access to metadata. It leaves your settings unchanged.
2. After cooldown, select the specific model in the **Agent** panel. Choose **Ask** and send `hi`. KYRO sends a real text request without project excerpts for this greeting. It counts toward usage. The pin allows other saved keys for that model. Check **Recent routing** to see which key was tried.
3. If the greeting succeeds, choose **Plan** and try a small request such as `Plan a single-page todo app with local storage.` A plan needs structured output. Execution also needs tool calls. You can cancel the draft without running anything.
4. If Gemini keeps returning 503, check [the project's limits in AI Studio](https://aistudio.google.com/rate-limit). For a separate fallback, use **+ Add model → Google Gemini**, enter `gemini-3.1-flash-lite`, and reuse a Gemini key. Check [Flash-Lite pricing](https://aistudio.google.com/docs/models/gemini-3.1-flash-lite#pricing) and confirm unbilled access for your account before saving. Google also lists [Gemini 3.8 Flash standard free-tier pricing](https://aistudio.google.com/docs/models/gemini-3.8-flash#pricing).
5. If one model responds reliably, use the up arrows in Settings to put its provider and model first. This order is shared across projects. Return the Agent selector to **Auto · Free models** to restore cross-provider fallback.

## Ask about your project

After opening a folder, try `check the project structure` in the Agent panel. KYRO lists indexed files, folder contents and available README and package details locally. Ignore rules, supported file types and indexing limits can leave files out of this summary.

**Ask or plan** uses the wording of the request to choose between a question and a feature plan. You can force **Ask** or **Plan** from the Agent header. This control is separate from the model selector. While a draft is open, messages revise that draft. Approve or discard it before asking another question.

For other questions such as `Tell me what this project is about`, Ask sends the question, a project summary and selected repository excerpts to an eligible model. Only use providers you trust with project data. Ask reads saved files and cannot run commands, edit files or start a plan. When a provider fails, its error stays in the conversation and the local summary is labeled separately. Reopening the same project folder restores its most recent conversation and model selection. A new folder starts with an empty conversation. Use **New chat** for a fresh thread or select a previous chat by its first message. The cross beside the picker deletes the current chat after confirmation.

Desktop stores chats in encrypted files under the app's user data directory. Each project retains up to 100 chats, the most recent 200 messages per chat and up to 4 MiB in total. Follow-up questions and new feature plans can use up to eight recent messages in the selected chat, each shortened to 900 characters. The chat transcript does not restore pending approvals or running commands. Conversations from versions that kept messages only in memory cannot be recovered after closing the window.

## Run a website

Choose **Overview → Run website** or type `run this website here` in **Ask or plan** mode. Review the folder and launch method, then choose **Approve and run**. This request uses no model or API key. Changes to the launch inputs require a fresh review.

- For a Vite workspace, KYRO uses the [Vite server API](https://vite.dev/guide/api-javascript.html) from the project's installed dependencies. Open the folder with `package.json` and `index.html`. A separate Node process runs the project's configuration and plugins with your OS permissions. Trust the project before launching it. KYRO does not run arbitrary package scripts or install dependencies.
- For a static site, KYRO serves `index.html` and supported local web assets. It excludes dotfiles, linked files and dependencies. Other application servers and serverless functions are outside this preview.
- The live page runs in a separate [Electron WebContentsView](https://www.electronjs.org/docs/latest/api/web-contents-view) in the center pane without the KYRO bridge. Its browser session limits web requests to the local preview origin. Remote fonts, APIs and CDN assets may be unavailable. The server listens on loopback, so other local applications may also access it while running.
- Choose **Reload** to refresh the page. **Stop**, switching away from the preview, changing folders or closing KYRO ends the server. The editor's **Preview** button still shows only the static HTML buffer.

## Request and verify a feature

1. **Open folder** or Ctrl+O selects an existing project. Choose a trusted folder, since commands run with your account privileges. The explorer hides dotfiles and excluded paths, shows up to 500 entries per directory and opens reviewable text files up to 256,000 bytes.
2. In the Agent panel describe an outcome with an observable test. For a small Node project, try `Add a total(a,b) export in total.mjs. Test that two plus three returns five.` Press Ctrl+Enter or the send button. The selected provider can receive project context and task data.
3. Read the draft. Check the requirements, dependency order, target paths and test command. Send a one-line revision in the same panel or approve the current plan. Approval starts work. File operations still require review. When an app plan promises a CLI or website but appears to omit its interface or an end-to-end check, use **Include a runnable CLI** or **Include a runnable website** to request a revision. This is a wording check, so review the resulting plan.
4. When an action is ready, **Approval required** opens with the proposed diff or command and a countdown. Inspect the full proposal before choosing **Approve actions**. **Review later** or Escape returns to the workspace. Use **Review actions** in the Agent panel to reopen the dialog. The timer keeps running for up to five minutes, subject to the task deadline. Rejecting an action stops the task. Earlier changes can remain. Review the test file before allowing its command. Generated code can be harmful and is executed on the host.
5. Read the execution report. KYRO checks that the Node TAP results cover the requirement IDs and contain no failures, skips, cancellations or pending tests. Review the tests for meaningful assertions. Passing generated tests alone cannot establish that the requested behavior is correct.
6. Click a changed filename to inspect the final diff. Conflicting files are marked as such. Task history filters the 20 most recent local tasks to the selected workspace. CLI users can inspect the same records via `node --import tsx index.ts tasks ID` and use existing recovery and rollback commands.

### Working with existing files

KYRO checks the targets listed in each approved file step. Short, reviewable existing targets may be included in the model request. A proposal for an existing file becomes a replacement diff. Read it carefully and reject it if any work would be lost. When the proposed content matches exactly, KYRO verifies the file without rewriting it or adding a rollback entry. A change while the model is working or while approval is pending stops the affected write. Files outside the step stay outside its write permissions.

An implementation step ends after KYRO verifies every target on disk. No extra model confirmation is needed. The test step and the separately approved test command still determine whether the task passes. When Gemini needs a follow-up, KYRO uses complete tool responses and keeps tool signatures in memory for the same step, model and key. Switching keys keeps the tool observations without forwarding the signature.

## Retry a failed plan

When a model fails during an approved task, the report highlights the failed step and lists model errors in order. Later checks may have been skipped. In Auto mode, if two or more routes have failed and a previously timed-out or overloaded model has already finished cooling down, KYRO can retry one model request within the normal attempt limit. This does not replay tools or commands.

A plan can succeed even when execution fails. Planning uses structured responses. Execution needs valid tool calls. If a response during an approved file step is missing a tool call, malformed or incomplete, Desktop can ask the same model and key once more for a complete, non-streamed response. This counts against the normal request limits. KYRO discards the invalid proposal and checks the new one before staging anything. The normal action review still applies. The report shows a short diagnostic when available. Older reports may only show `invalid-output`.

Open **Task history**, select the failed task and click **Review retry**. This can reopen an eligible routing failure, an expired file review, an older file collision or a Gemini HTTP 400 after a tool call. The original report stays unchanged. KYRO opens a new plan for approval without another planning request. Original model restrictions, project permissions and cooldowns still apply. For another provider after a pinned run, select **Use Auto** and request a new plan.

- Check the reuse list before approving. Earlier verified files must still match the saved contents. Changed files stop recovery. New edits and commands require fresh approval.
- A retry never transfers an expired authorization, repeats a shell command on its own or overrides a rejected edit. Inspect the diff if a previous step changed files.
- If an approved test command ran and failed, **Plan a fix** can request a new implementation plan from the failure report. KYRO locks the approved tests and requirements for that correction. Review the new plan, changes and test command separately. If the tests themselves need correcting, start a fresh plan.

## Other controls

- **Editor** has line numbers, a configurable font size and Ctrl+S for review of an existing text file. A changed on-disk version blocks a stale save. Rejecting a save keeps the proposed text in the editor. Copy important edits before closing the window.
- **Terminal** runs a single reviewed command per request with a short-lived shell. The working directory is the project root. Output is bounded, redacted where possible and confined to the current session. There is no persistent shell, interactive input or PTY.
- **Preview** displays the current HTML buffer in a sandboxed frame. Scripts and remote assets are blocked. Use KYRO's browser verification workflow for interactive sites.
- **Project memory** shows active local notes. Manage them in the CLI. **Task report** shows model requests, reported tokens and estimated inference cost. Missing provider reports and misconfigured pricing can affect counts.
- **Settings** stores the editor font size locally. Protect your project, environment and local task database. A private workspace can still contain secrets that automated redaction misses.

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

The window check starts hidden Electron, opens a temporary project and reads a sample file across the preload and Node worker boundary. It also saves, decrypts and removes synthetic provider keys and exercises a live static site through the Agent, including script isolation and Stop. The desktop tests need the Playwright Chromium browser. They use the actual renderer in headless Chromium, a test bridge, a simulated folder selection and scripted provider responses. File writes, SQLite journal entries, approvals, Node tests, terminal execution and final diff checks run locally. Neither test needs a paid provider or a live model.
