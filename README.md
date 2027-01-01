# KYRO

A local TypeScript AI coding assistant with VS Code, desktop, CLI and Telegram interfaces. It supports OpenAI GPT, xAI Grok, OpenRouter, Google Gemini, Groq, Ollama Cloud and local Ollama, an Agent with file/shell tools, and a Planner that breaks a goal into dependent steps and executes them with approval for staged changes.

> **Status:** Early MVP / active development. Core flows have been exercised locally, but this is not a production-hardened or sandboxed code-execution service.

## Features

- **[KYRO for VS Code](vscode/README.md)** brings chat, project plans, diff approval, test results and project scripts into a VS Code sidebar. Run `npm ci --prefix vscode` and `npm run package --prefix vscode` after installing the root dependencies to build `vscode/dist/kyro.vsix`.
- **Desktop** opens a workspace in a native window with an editor, Agent panel, plan review, approved commands and test results. [Launch KYRO Desktop](#kyro-desktop).
- **CLI and Telegram** share task progress and recorded checks. [Follow a Telegram task in a second terminal](#follow-a-telegram-task-from-the-cli).
- **Skills and plugins** let you add project or global references and run reviewed MCP workflows. Try the [package health example](docs/EXTENSIONS.md) without an API key.
- **Team verification** lets a coding agent propose a module change and an independent reviewer suggest edge cases. See [the team guide](#verify-a-change-with-a-coder-and-reviewer).
- **Background jobs** schedule Agent tasks, run up to two independent workspaces concurrently and lock conflicting directories. See [the queue guide](#schedule-background-agent-tasks).
- **Task recovery** saves Agent and Planner progress locally and lets you review interrupted tasks before resuming.
- **CLI modes:** new project, repair, browser verification, specification, repository inspection, Git review, memory, chat, agent, and planner.
- **Planner:** generates a multi-step plan from a natural-language goal and tracks step dependencies and status.
- **Agent tools:** inspect files and directories and stage file/folder changes.
- **Approvals:** staged file changes and shell commands require approval before they are applied or run.
- **Telegram bot:** submit goals with `/plan`, approve or reject the overall plan, and approve or reject staged actions with inline buttons.
- **Separate workspaces:** choose a directory for a plan so project files can be created outside the KYRO repository.

## Requirements

- Node.js **22.14 or later** (the project has been exercised with Node 22.14.0).
- Git.
- A key for each cloud provider you choose, or a running local Ollama server with a compatible model.
- A Telegram bot token from [@BotFather](https://t.me/BotFather) if you want to use Telegram.

## Installation

Clone the repository and install dependencies:

```powershell
git clone https://github.com/inamulmd/KYRO-Autonomous-AI-Software-Engineer..git KYRO
cd KYRO
npm install
```

If the repository is private, you need access to it before cloning.

## Configuration

Create a file named `.env` in the repository root. Do not commit this file or share its contents.

```dotenv
OPENROUTER_API_KEY=
GEMINI_API_KEY=
GROQ_API_KEY=
OLLAMA_API_KEY=
TELEGRAM_BOT_TOKEN=your_telegram_bot_token
TELEGRAM_ALLOWED_USER_ID=your_numeric_telegram_user_id
```

- Leave unused keys blank. The default pool uses `OPENROUTER_API_KEY`. Gemini, Groq and Ollama Cloud also require explicit workspace and billing settings below. Local Ollama needs no key.
- `TELEGRAM_BOT_TOKEN` is required to start Telegram mode.
- `TELEGRAM_ALLOWED_USER_ID` should be the numeric Telegram user ID allowed to control the bot. Set it before using `/plan`.

The repository's `.gitignore` excludes `.env` and `.env.local`. Keep your keys private even if the repository is public.

### Create a Telegram bot

1. Open [@BotFather](https://t.me/BotFather) in Telegram and use `/newbot`.
2. Copy the token into `TELEGRAM_BOT_TOKEN` in `.env`.
3. Start the app as shown below and choose **Telegram**.
4. Message your bot with `/id` to get your numeric user ID.
5. Set `TELEGRAM_ALLOWED_USER_ID` to that number in `.env`, then restart the app.

Do not publish your bot token or remove the owner restriction to make the bot publicly accessible. The bot can request local file changes and shell commands on the computer where it runs.

## Run the application

From the repository root:

```powershell
npx tsx index.ts wakeup
```

Choose **CLI**, **Telegram**, or **Exit** from the startup menu.

### CLI

Choose **CLI**, then select `new`, `repair`, `browser`, `spec`, `repo`, `git`, `memory`, `chat`, `agent`, `goal`, or `planner`.

- **browser** runs a local site through a desktop and mobile flow. Enter `browser demo` to try the [bouquet form](#verify-a-browser-flow).
- **goal** asks for an outcome and an observable acceptance test. It opens the specification review flow so you can revise the checks before approving. Use `goal ABSOLUTE_PATH` to choose the project directly.
- **spec** prepares a reviewable feature specification with requirements, target files and acceptance tests.
- **git** inspects Git changes, branches and worktrees. Use `/changes ID` or `/rollback ID` for a completed task.
- **memory** saves and reviews project notes for later Agent and Planner tasks.
- **repo** maps a project, finds references and ranks code and tests for a change request.
- **repair** checks a trusted TypeScript application and proposes a correction when a check fails.
- **new** creates and verifies a local Node.js and TypeScript HTTP application.

- **chat** provides the chat interface.
- **agent** runs a coding task through the Agent tools.
- **planner** generates a plan, shows its steps, asks for plan approval, and then runs ready steps in dependency order. Staged changes prompt for individual approval.

### Telegram

Choose **Telegram**, then open your bot chat.

Available commands:

- `/start` — show the welcome message.
- `/help` — show available commands.
- `/ping` — check that the bot is online.
- `/id` — show your numeric Telegram user ID.
- `/workspace PATH` selects a project for this private chat session. `/run GOAL` proposes a single Agent task. Use `/revise ID feedback` before approval.
- `/status ID`, `/pause ID`, `/resume ID`, `/cancel ID`, `/history` and `/diff ID [PATH]` monitor and review tasks.
- `/queue` lists your private queue. Use `/queue add GOAL` with a workspace line and `/queue work` to start processing.
- `/browser ABSOLUTE_PATH` checks a trusted static site on the bot host in the owner's private chat.
- `/memory help` explains private project notes and workspace selection.
- `/repo map` shows the repository structure in the owner's private chat. Add `workspace: ABSOLUTE_PATH` on the next line.
- `/git status`, `/git branches` and `/git diff PATH` inspect a Git repository. Add `workspace: ABSOLUTE_PATH` on the next line.
- `/changes ID` lists the task's file changes. Append a file path to view its diff. Use `/rollback ID PATH` to review one reverse diff in the owner's private chat.
- `/spec <goal>` drafts a feature specification in the owner's private chat. Add `workspace: ABSOLUTE_PATH` on a new line.
- `/plan <goal>` — generate and run a plan after approval.

Example:

```text
/plan Read package.json and summarize its scripts. Do not modify or create any files.
```

Use `/cancel <plan ID>` to stop a pending or running plan. Plan and action approvals expire after five minutes. Use a private chat. Telegram receives the action details, including file contents for review. Large proposals are attached as text documents. Use the local CLI for private work.

The bot first displays the proposed plan. Approving the plan starts execution; individual staged actions are shown with **Approve actions** and **Reject actions** buttons. Keep the terminal running while using the bot. The Agent and shell commands run on the machine hosting the Node.js process, not inside Telegram.

## KYRO Desktop

From the checkout with the root dependencies installed, run the optional desktop installation once. Then open the app with or without a trusted project path.

```powershell
npm.cmd run desktop:install
npm.cmd run desktop
```

To start in a specific folder, use `npm.cmd run desktop -- "E:\Projects\Example"`. The editor and terminal work offline.

Each project reopens its latest chat with the selected model. Use **New chat** to start fresh or pick a conversation from the list in the Agent panel.

Use **Ask** in the Agent header for [read-only project questions](docs/DESKTOP.md#ask-about-your-project), or **Plan** for changes. The default **Ask or plan** selects a mode from your wording. Try `check the project structure` for an offline summary. For a Vite or static website, select **Overview → Run website** or type `run this website here` in Ask or plan to [preview it inside KYRO](docs/DESKTOP.md#run-a-website) without a model call.

Use **Settings → Providers & models → + Add model** to [connect and order free models](docs/DESKTOP.md#providers-and-models) across desktop projects. Use **+ Key** to save additional keys for a model. Select a key and choose **Edit** then **Test key** to check the saved credential and model listing. Paste a replacement to test it before saving. Allow a saved provider for a new folder without entering its key again. On a timeout or temporary overload, KYRO tries other saved keys for the same model first. **Auto · Free models** then tries other eligible models at that company before switching providers. A shared quota skips the affected provider.

If a request times out or returns HTTP 503, [test one free model at a time](docs/DESKTOP.md#troubleshoot-free-model-requests) before replacing a key.

Use **Open folder** to select a local Node.js project. Describe a feature and an observable check in the Agent panel. Read the proposed requirements, files and test command. Send a revision or approve the plan. Review each action separately, including the Node test command. Open a changed file from the report to see its diff.

See the [desktop guide](docs/DESKTOP.md) for the workflow, model and privacy settings, framework comparison, and current limits. The desktop is a development build. These optional dependencies are separate from the CLI and Telegram installation.

## Follow a Telegram task from the CLI

Run the bot and CLI under the same local OS account with the same `TELEGRAM_ALLOWED_USER_ID`. From the configured owner's private chat, send each of these messages separately. Choose an existing, trusted directory on the host.

```text
/workspace E:\Projects\Example
/run Create a file named demo.txt containing exactly "ready"
```

Review the draft. To add instructions before approving, send `/revise ID feedback`. The new draft replaces the earlier buttons. Approve the latest draft and copy its task ID. When the file approval arrives, leave it pending and run these commands from the KYRO checkout in another terminal.

```powershell
node --import tsx index.ts tasks --telegram
$id = Read-Host "Paste the task ID"
node --import tsx index.ts tasks $id --telegram --watch
```

Approve or reject the file in Telegram. The watcher prints progress when it changes, then displays the recorded result. Ctrl+C stops only the watcher. After a successful write, compare Telegram `/status ID` and `/diff ID demo.txt` with the following commands.

```powershell
node --import tsx index.ts tasks $id --telegram
node --import tsx index.ts tasks $id --telegram --changes
node --import tsx index.ts tasks $id --telegram --diff demo.txt
```

- Without `--telegram`, the command reads CLI-owned tasks. At the interactive prompt use `/telegram [ID]` for a snapshot of the private bot history or `/history`, `/status ID` and `/watch ID` for local work. A watcher can attach after execution starts. Drafts awaiting plan approval live only in the bot.
- The Telegram monitor uses the configured numeric user ID as the private chat ID. It offers no group selection, approvals, cancellation or rollback. Keep the SQLite file private. Anyone who controls this OS account can read its local data.
- `/workspace` shows the selection and `/workspace clear` clears it. A `workspace: ABSOLUTE_PATH` line overrides the selection for a new task. The bot forgets the selection on restart. The selected directory applies to `/run`, `/plan` and `/spec`. Existing `/plan` behavior still allows a new directory or the bot's working directory when no workspace is selected.
- `/pause ID` requests a stop at the next Agent checkpoint. An active command can finish and an open approval can still expire. A task can finish before another checkpoint. Watch for `paused` in the task status. Use `/resume ID` or `/cancel ID` in the original chat. The task deadline and workspace lock remain in force. Use the separate queue controls for queued jobs.
- Step reports contain model text. Recorded checks describe the operations KYRO verified at execution time. File diffs use the original checkpoints and refuse changed or untracked targets. Review important results with project tests.

## Verify a change with a coder and reviewer

Use this opt-in CLI workflow for one existing, self-contained JavaScript module. A coordinator assigns one writer and a separate reviewer. Neither role receives file tools or shell access. The coordinator runs approved checks and offers a final diff only after the proposed code passes.

**Try the offline benchmark** without a provider key. It runs five pairs of scripted proposals in temporary projects. [Benchmark results and limitations](docs/BENCHMARKS.md) explain what was measured.

```powershell
npm.cmd run benchmark:team
```

**Try a live task** with a configured free model that supports structured output. Use a fresh copy of the example outside the KYRO repository.

```powershell
$demo = Join-Path ([System.IO.Path]::GetTempPath()) ("kyro-shipping-" + [guid]::NewGuid())
Copy-Item -LiteralPath .\examples\team-shipping -Destination $demo -Recurse
npx.cmd tsx index.ts team $demo
```

Use `--solo` for the same coder and verification process without reviewer probes. Add `--profile NAME` to narrow eligible models. For a fair comparison, start each mode on its own unchanged copy. Roles use separate model requests and may use the same model. A local Ollama model needs the relevant `code` and `review` entries in its task list.

1. Review the workspace, goal, target file and possible model destinations. Confirm before sending the source, examples and development feedback. The acceptance section stays with the coordinator.
2. The coder returns a full replacement for the specified file. The reviewer can propose up to four additional cases. Conflicting expectations or an attempted write outside the contract stop the task.
3. Inspect the entire proposed module and the development checks. Approve only code you trust. A failed development check allows one revision and another review of the proposed code. The coordinator evaluates the final candidate against the unchanged acceptance cases in a separate process. Failed acceptance leaves the original untouched.
4. Review the final file diff separately. KYRO checks the source and manifest again before applying the change and verifies the written bytes. Use the task ID at the interactive CLI prompt with `/task ID`, `/changes ID` or `/rollback ID`. Review interrupted work before starting a fresh task.

For a custom task, use [kyro.team.json](examples/team-shipping/kyro.team.json) as the contract. Provide a `goal`, a relative `file` ending in `.mjs`, a named synchronous function export in `entry`, 1 to 12 public `examples` and 1 to 24 local `acceptance` cases. Each case has a unique name, a unique list of up to eight scalar JSON arguments and one scalar expected value. Each input file is limited to 16 KiB. Modules must be self-contained and side-effect free.

**Limits and trust.** The coder has four provider attempts and a 32,000 reported-token threshold. The reviewer has two attempts and a 16,000 threshold. Lower task settings still apply. Candidate checks run under the current account in fresh Node processes with a five-second timeout, a 64 MiB old-space setting, Node permissions and an isolated JavaScript context. Imports and host globals are unavailable in normal use. These measures cannot guarantee safe execution of hostile code. Use only trusted projects and inspect the proposed source before approving. This workflow currently uses the CLI and free routing only.

## Schedule background Agent tasks

Use the queue for individual Agent goals in trusted, existing directories. Configure a free model with tool support first. The submitter and worker need access to the same KYRO database and compatible routing settings. Choose independent directories or Git worktrees for parallel work.

From a PowerShell terminal in KYRO, submit work and start a worker.

```powershell
npx.cmd tsx index.ts queue add "Read README.md and summarize setup" --workspace "E:\Projects\Store" --priority 8
npx.cmd tsx index.ts queue add "Inspect package.json" --workspace "E:\Projects\API"
npx.cmd tsx index.ts queue work
```

Leave that terminal open for approvals. In a second terminal, replace `JOB_ID` with the printed `job_...` ID.

```powershell
npx.cmd tsx index.ts queue list
npx.cmd tsx index.ts queue show JOB_ID
npx.cmd tsx index.ts queue pause JOB_ID
npx.cmd tsx index.ts queue resume JOB_ID
npx.cmd tsx index.ts queue cancel JOB_ID
```

- **Schedule and priority.** Add `--at 2027-01-02T10:30:00Z` for a UTC start time or omit it to make a job eligible immediately. Priorities run from 0 through 9, with 9 first and a default of 5. Ties use the earliest scheduled time and then insertion order. Blocked jobs stay in the queue while other eligible work runs.
- **Limits.** Each shared task database supports 100 waiting jobs and two concurrent background jobs. Each job uses the normal Agent limits, including a 15-minute deadline, 40 model turns and 80 tool calls. Provider limits still apply. Add `--profile NAME` to narrow the free model pool. The worker checks the original workspace identity, model and provider permissions and the current configuration before execution.
- **Approvals.** Every file or shell action still requires review. CLI reviews appear one at a time on the worker terminal. A noninteractive worker rejects actions requiring approval. Use `queue work --drain` to process currently available work and exit when idle. Normal `queue work` keeps checking for new jobs. Ctrl+C cancels active jobs on that worker and leaves unclaimed jobs queued.
- **Pause and cancellation.** A queued job can pause immediately. A running job pauses at a checkpoint between operations. An in-flight request or command may finish first. A paused active job keeps its lock and slot. Its deadline and approval timer keep running. Cancellation stops new actions and requests interruption of work in progress. Review any already applied changes.
- **Evidence.** Use `queue show JOB_ID` for recent events and the linked `plan_...` task ID. In KYRO's interactive CLI, `/queue` lists jobs and `/task PLAN_ID` shows the task. Use `/changes PLAN_ID` and `/rollback PLAN_ID` for eligible file operations.

### Queue from Telegram

Use the configured owner's private chat. The goal must fit on the first line. The workspace line is required. Priority, schedule and free profile lines are optional.

```text
/queue add Read README.md and summarize setup
workspace: E:\Projects\Store
priority: 8
```

Send `/queue work` to start this chat's worker. Use `/queue list`, `/queue show JOB_ID`, `/queue pause JOB_ID`, `/queue resume JOB_ID` or `/queue cancel JOB_ID`. Use `/queue stop` to cancel active jobs and stop polling. Restart the worker after restarting the bot. Telegram and CLI queues have separate owners and share the same machine-wide limits when using the same database. Telegram receives reviews and progress messages.

### Workspace locks and interruptions

Workers sharing `~/.kyro/tasks.sqlite` lock canonical paths. Concurrent jobs cannot claim the same directory, its parent or a subdirectory. Foreground Agent and Planner execution, project creation, repair, browser verification, CLI Git review and rollback also check these locks. Locks coordinate KYRO processes using that database. They cannot prevent a person, an external editor or a shell command from touching other paths.

If a worker exits unexpectedly, a claimed job becomes `needs_review` and keeps its lock. Inspect the linked task, changed files and any surviving subprocesses first. When safe, use `queue cancel JOB_ID` to release the lock. A worker never automatically replays interrupted actions. Check whether the linked task is eligible for manual recovery before scheduling any remaining work. Pending jobs persist until a worker starts again.

Keep goals free of secrets. Shell history, process arguments, SQLite records and Telegram messages can retain them. The worker runs under your local user account. The queue provides coordination and approval checks, with no OS sandbox.

## Verify a browser flow

Install the matching Chromium headless shell once after installing dependencies. Then start KYRO.

```powershell
npx.cmd playwright install chromium --only-shell
npx.cmd tsx index.ts wakeup
```

Choose **CLI** and enter `browser demo`. KYRO copies [Bud & Branch](examples/bouquet/) to a new temporary directory and gives the order card a fixed 640px width in the copy. No provider key is needed for the browser check.

1. Review the file list, steps and evidence path. Approve to serve the listed files on loopback and run their JavaScript in Chromium.
2. Check the first report. The form should extend 270px past the right edge at a viewport width of 390px.
3. Review the separate CSS diff and retest request. If approved, KYRO caps the card at its container width and repeats the same steps in fresh desktop and mobile sessions. Both should display **All set, Mira!** with zero horizontal overflow.
4. Open the reported directory under `~/.kyro/browser/<task-id>/`. Each completed round has a `report.json` and start and end PNGs for both viewports. Use `/changes ID` to review the edit and `/rollback ID` to undo it. The demo copy and evidence remain until you remove them.

For your own site, use `browser E:\Projects\store` in the CLI or `/browser E:\Projects\store` in a private bot chat. Choose an absolute directory outside KYRO containing built static assets and a `kyro.browser.json` file like this one.

```json
{
  "files": ["index.html", "style.css", "order.js"],
  "steps": [
    {"action": "goto", "path": "/"},
    {"action": "inspect", "selector": "#order"},
    {"action": "fill", "selector": "#name", "value": "Mira"},
    {"action": "click", "selector": "#reserve"},
    {"action": "expect", "selector": "#confirmation", "text": "All set, Mira!"}
  ]
}
```

List every required local asset. The first step must navigate to a listed path and the last must check visible text. Use CSS selectors and synthetic data. A page error, console error, failed request, HTTP error, failed step or horizontal overflow greater than one pixel fails the check. KYRO proposes at most one correction for a measured mobile overflow that matches a single fixed-width ID rule in a linked stylesheet. Other failures need manual review. An applied edit remains available for review if retesting fails. Use Ctrl+C or `/cancel ID` to stop. Restart interrupted checks with a fresh approval.

**Privacy and scope.** Use trusted sites only. The preview uses a temporary loopback port and restricts requests to local GETs. It cannot run framework build scripts or exercise external services. The mobile check changes viewport size only. Password inputs and elements marked `data-kyro-private` are masked in screenshots. Other visible data, paths and diagnostics can remain in local evidence. Telegram receives approval details, form values, diffs and summaries. Screenshots stay local. Use the CLI for private projects.

## Review Git and undo KYRO file changes

At the CLI mode prompt, enter `git` to choose a Git repository root, or use `git E:\Projects\Checkout`. Select a file to see staged and working-tree diffs separately. The two status columns show the index and working tree. `??` means untracked. KYRO treats a rename as a deletion and an addition. Suggested commit messages are based on filenames. Review and edit the suggestion before using it.

The CLI can list branches and worktrees, create a local branch at the reviewed HEAD, or create a new branch in an isolated worktree. Choose a new sibling directory for the worktree. Both creation options require confirmation. The existing checkout stays on its branch. The new worktree starts at the committed revision and excludes uncommitted edits. To work there, enter `agent`, `planner` or `spec` followed by the new absolute path. The Git review commands do not stage, commit, push, merge, switch or delete branches.

### Review a KYRO task

1. Inspect the unified diff before approving a file operation. For Agent batches containing only distinct file targets, choose which files to apply. A partial selection writes only those files and stops the task with a failed status so dependent steps cannot assume full completion. Mixed shell and file batches, project setup and repair rounds retain whole-batch approval.
2. Use `/tasks` to find a task ID. At the CLI mode prompt, use `/changes ID` to see its file changes separately from the rest of the workspace. Telegram supports `/changes ID` for the summary and `/changes ID PATH` for a file. These commands require the same owner and a finished task.
3. Use `/rollback ID` in the CLI, select files, inspect the reverse diff and confirm. In private Telegram, use `/rollback ID PATH` and confirm the single-file preview. Telegram receives review details. Use the CLI for private projects.

KYRO records the text immediately before an approved file change and verifies the result against its saved fingerprint. This preserves edits that were already in the working tree, including unstaged edits to the same file. Rollback leaves Git's index alone. A later edit, an intervening change between KYRO writes, a linked file or a replaced workspace can block rollback. Keep the user changes and resolve such conflicts manually.

**Scope and privacy.** Only file-tool creates, edits and deletions with confirmed execution and local checkpoints are eligible. Shell effects, dependency installs, build output and created directories remain. Older tasks lack these checkpoints. KYRO checks all selected paths before starting and rechecks each operation. A filesystem error or cancellation during application can leave a partial rollback. Run `/changes ID` again to see what remains.

Prior text for edits and deletions is stored unencrypted in a separate table in `~/.kyro/tasks.sqlite`. Restoring a path clears its saved text from that table. Other checkpoint text persists across restarts. Protect this database and its backups. Filters reject common sensitive paths, recognized credentials and binary inputs, but they cannot recognize every secret. Work only in trusted repositories. Git configuration, filters and approved project commands can run local code.

## Build a feature from a specification

Use `agent` or `planner` for a small request. Use `spec` when you want to review exactly how requirements map to files and acceptance tests. The first version targets existing trusted Node.js workspaces that can run JavaScript tests directly with Node.

1. Enter `spec` at the CLI mode prompt and select an existing project directory. You can also enter `spec E:\Projects\Checkout`.
2. Describe the behavior. For example, ask for a checkout discount of 10 percent, integer totals in cents and rejection of negative prices.
3. Inspect the product summary, technical design, requirement IDs, acceptance criteria, dependencies, files and test command. Give feedback to regenerate the draft, cancel it or approve it. The CLI can also include `requirements.md`, `design.md` and `tasks.md` as a separate creation step. Existing documents will block that step.
4. Approve or reject each proposed batch. Check that each test makes meaningful assertions about the implementation. Review the final Node test command separately. **Tests run with your host permissions.** Only approve trusted code.
5. Enter `/task ID` to inspect the saved requirement, implementation and verification evidence. Use `/resume ID` after an eligible interruption. Use Ctrl+C to stop a CLI run. If a check fails, enter `/replan ID` and give feedback. The new draft requires approval. Earlier accepted writes stay on disk.

In the configured owner's private Telegram chat, send one message with two lines.

```text
/spec Add a 10 percent checkout discount and reject negative prices.
workspace: E:\Projects\Checkout
```

Use `/revise ID FEEDBACK` to replace a pending draft or `/replan ID FEEDBACK` after a failure. A replacement has a new approval ID. Use `/cancel ID` to stop a draft or active run. Pending Telegram approvals expire after five minutes. Telegram receives proposals and review details.

### Scope and verification

Each draft supports up to eight requirements, ten implementation tasks with distinct targets, and one separate `.test.js`, `.test.mjs` or `.test.cjs` file. Implementation tasks can create and edit their listed files. The test step writes only the selected test file. KYRO then requests approval for `node --test --test-reporter=tap TEST_FILE`. Each criterion needs a passing top-level test named with the requirement ID and a space, such as `R1 applies the discount`. Skipped, cancelled, missing and pending tests block completion.

Drafts are held in memory until execution starts. The task checkpoint retains the approved specification, dependencies, step states, file evidence and test result. Replanning after a failed check keeps the original acceptance criteria and test file hash. If those tests must change, start a new specification and review its expectations. Revisions are limited to six per chain. A passing report shows that the named tests ran successfully. It cannot determine whether the tests describe every intended behavior.

## Inspect a repository

Choose `repo` at the CLI mode prompt to enter an absolute project directory and a query. To inspect the current directory, enter any of these commands directly at that prompt.

```text
/repo map
/repo search AbortSignal
/repo refs repairProject
/repo Change how repairProject verifies corrections
```

The CLI runs these searches locally without model calls. A change request returns ranked excerpts with paths and starting lines. KYRO measures the serialized sections against an 8,192-byte budget. The map shows project areas, dependencies and instruction files. JavaScript and TypeScript reference matches use identifier spelling and can include unrelated names.

For Telegram, send the command in the configured owner's private chat with the directory on a second line. **Telegram receives the results, including source snippets.** Use the CLI for sensitive work.

```text
/repo refs calculateTax
workspace: E:\Projects\My API
```

Agent and Planner steps may include up to 1,200 bytes of relevant paths, symbols and line numbers in model requests. File tools can still read additional content. The index is held in memory and refreshed for subsequent queries. See [Repository guide](docs/REPOSITORY.md) for exclusions, size limits, ranking and verification.

## Remember project decisions

Enter `memory` at the CLI mode prompt to choose an existing project directory and a command. For the current directory, try these commands one at a time.

```text
/memory add decision Queue invoice delivery using an outbox
/memory find invoice
/memory list
```

Exit KYRO, start it again and repeat `/memory find invoice`. The saved decision should appear for the same project. Use `memory` to select another directory and enter `find invoice` to verify isolation. For Agent and Planner work in that project, enter `agent E:\Projects\My API` or `planner E:\Projects\My API` at the CLI mode prompt. Bare `agent` and `planner` use the current directory.

| Command after `/memory` | What it does |
|---|---|
| `add CATEGORY TEXT` | Saves one non-sensitive note of up to 500 characters and returns an ID |
| `list [PAGE]` | Lists ten previews per page, including stale entries |
| `find WORDS` | Returns up to ten active matches |
| `show ID` | Displays the full note, owner, workspace, source, creation time, last edit and validity |
| `edit ID TEXT` | Replaces the note and renews its validity |
| `expire ID` | Immediately excludes a note from retrieval while keeping it for inspection |
| `delete ID` | Removes the note from KYRO memory |

Use `session` for a temporary reminder. It disappears when the store closes. A `failure` expires after 14 days. A `project` fact, `preference`, architecture `decision`, verified `solution` or project `instruction` expires after 90 days. Expired notes stay visible until deleted. Record solutions after you verify them. KYRO takes the category from you.

**Save only information you can share with your chosen models.** KYRO stores explicitly added notes. Planning and Agent requests can include up to five active notes totaling 1,500 UTF-8 bytes. Preferences and instructions apply throughout that workspace. Other notes are ranked by overlapping words. Notes are untrusted context and grant no approval. Use local-only routing for private work.

The SQLite store at `~/.kyro/tasks.sqlite` is local and unencrypted. Each owner and project can hold 200 persistent and 200 temporary notes. Project identity includes the canonical directory and its file system identity. Moving or replacing the directory can make the old notes inaccessible. Credential filters reject known keys and common secret formats. Never enter secrets. Deletion cannot retract messages, model requests or backups.

In the configured Telegram owner's private chat, include the absolute directory on a second line. Telegram receives the command and results. The bot keeps each owner and chat separate from CLI notes.

```text
/memory find invoice
workspace: E:\Projects\My API
```

## Create a TypeScript application

Choose **CLI** and enter `new` for guided setup, or enter this command at the CLI mode prompt or in the authorized Telegram chat.

```text
/new node-ts my-api E:\Projects\My API
```

The first stack is `node-ts`. Choose a name of up to 63 lowercase letters, digits or hyphens, starting with a letter. The rest of the command is the absolute destination, including spaces. Leave off surrounding quotes. The parent directory must exist. Use a new or completely empty folder outside KYRO. Existing files, links and Windows junctions block creation.

Review the proposed files, locked dependencies and commands before approving. The approval expires after five minutes. The setup uses a built-in template and requires no AI credentials.

1. KYRO creates the package manifest, lockfile, TypeScript configuration, HTTP server source, README and Git ignore file.
2. It runs `npm ci` with package scripts disabled. It prefers the local cache and may download the pinned packages from the public npm registry. The project uses the TypeScript compiler and Node.js type definitions for development. The server uses Node's built-in HTTP module.
3. KYRO compiles the application, runs the result on a temporary loopback port, checks the response status and JSON for three routes and stops the verification server.
4. Use `/tasks` and `/task ID` to review the outcome. Use Ctrl+C in CLI or `/cancel ID` in Telegram to stop setup. Files already created remain available for inspection. After interruption, review the directory before starting a new setup. KYRO blocks automatic replay of project creation.

To run the verified app again in PowerShell, open the generated directory and start the server.

```powershell
Set-Location -LiteralPath 'E:\Projects\My API'
npm.cmd start
```

Visit [the health endpoint](http://127.0.0.1:3000/health). The example returns `{"name":"my-api","status":"ok"}`. Stop with Ctrl+C. For source changes, use `npm.cmd run dev` to watch the TypeScript file, or run `npm.cmd run build` before restarting the compiled server.

## Diagnose and repair a TypeScript project

Enter `repair` in the CLI or use the following command in the CLI or the authorized Telegram chat. Use an absolute path on the host, without quotes.

```text
/repair E:\Projects\My API
```

**Only approve projects you trust.** KYRO runs project code with your operating system permissions. A temporary copy prevents stale build output from passing the check. It provides no security sandbox.

1. Review and approve the baseline commands. KYRO copies the project inputs into a temporary directory under the project, compiles the source and runs the original Node.js tests. For a KYRO HTTP service it also checks the original three endpoint responses. Your existing `dist` directory is left alone.
2. If a check fails, KYRO records the diagnostic and proposes one change at a time. It handles some compiler suggestions, missing returns and NodeNext configuration errors locally. For other source errors, the configured free model gateway may receive diagnostics and ranked, redacted source and test excerpts. Retrieved sections have a separate 12,000-byte budget. A proposed replacement must match text included in the source excerpts. Use local-only routing for private projects. Missing dependencies can be restored with an approved `npm ci --ignore-scripts` only when the original KYRO manifest and lockfile match and `node_modules` is absent.
3. Review the file, original contents, replacement and retest command. Rejection leaves that proposal unapplied. KYRO checks that the original inputs are unchanged before writing. It rebuilds in a fresh directory and reruns the checks after every approved correction.
4. Use `/task ID` to review evidence. Ctrl+C in the CLI or `/cancel ID` in Telegram stops work. An interruption requires review and a new `/repair` run. Earlier approved changes remain on disk even if a later check fails. After successful repair, run `npm.cmd run build` to update your own compiled output.

### Supported repair inputs and limits

- Use a single external Node.js project with `package.json`, a JSON `tsconfig.json` and a `src` directory. KYRO supports its generated HTTP app or JavaScript Node tests in `test`, `tests` or `__tests__`, and files ending in `.test.js`, `.spec.js` or their CommonJS and ESM equivalents. Tests should import the compiled code from `dist`.
- The first version excludes custom test scripts, TypeScript test runners, linked inputs, inherited TypeScript configs and composite builds. Skipped or pending tests prevent a passing result. A check uses up to 150 input files, 512 KB per file and 2 MB total.
- Model proposals can replace one unique substring in a TypeScript implementation file under `src`. They cannot select a test, package manifest or compiler configuration. A narrowly scoped local fix can align `module` with `NodeNext` resolution.
- Each run allows up to three corrections, six provider requests and 15 minutes. KYRO checks the 32,000 reported-token threshold before each request. Stricter routing settings take priority. A repeated failure, a repeated source state or a newly failing check stops the loop.

## Use a separate project workspace

A plan can target a different directory from the KYRO repository. Put the workspace path on its own line in the `/plan` message, using an **absolute path on the machine running the bot**.

Example for Windows:

```text
/plan Create a small TypeScript project with a README and a basic entry point.
workspace: E:\Projects\MyNewProject
```

When you approve the plan, the application prepares the selected workspace and passes it to the Agent's file tools and shell executor. If you omit `workspace:`, the default is the current working directory used when the app is started.

Choose an empty destination folder for a new project. Review every proposed action carefully. Workspace path checks help prevent file tools from escaping the selected workspace, but they do **not** constitute a security sandbox for arbitrary shell commands.

## Model routing for chat, Agent and Planner

KYRO starts in **FREE_ONLY** mode with a USD 0 spending limit. It uses OpenRouter's free router first. With the default configuration, a model-specific rate limit, temporary overload, unsupported capability, timeout or context error can trigger one lookup of the public model catalog. KYRO selects eligible zero-priced `:free` variants for fallback. A shared quota or provider outage moves the next attempt to a compatible authorized provider, if available. Authentication and permission errors stop it. Desktop Auto can move past a configuration error to a different authorized free provider. [VS Code Auto](vscode/README.md#set-the-auto-order) follows your numbered models and can switch after a configuration error or provider HTTP 402, skipping a rejected billing key or a shared billing restriction. Other clients stop on billing errors. CLI, Telegram and pinned requests stop on configuration errors. Chat checks every calculator follow-up against the same routing policy and request budget.

Enter these commands at the CLI mode prompt or in the owner-authorized Telegram chat. Settings apply to the running process. Separate launches use the same environment configuration.

| Command | Effect |
|---|---|
| `/providers`, `/provider status`, `/provider health`, `/provider usage` | Show routes, provider health, usage, remaining quota when reported and cooldowns |
| `/provider history`, `/budget` | Review recent switches, failure reasons and budget |
| `/provider enable ID`, `/provider disable ID`, `/provider priority ID NUMBER` | Manage the allowed providers. Lower numbers go first. |
| `/model local`, `/model privacy`, `/provider auto` | Restrict to local models, prefer local models with cloud fallback, or return to configured routing |
| `/models`, `/model status` | Show last route, policy, eligibility and cooldowns |
| `/model discover` | Add verified free catalog entries to the current pool |
| `/model use ID`, `/model auto`, `/model free` | Pin a free model or return to automatic free routing |
| `/model enable ID`, `/model disable ID` | Change model eligibility |
| `/model fallback ID1 ID2` | Prioritize the listed models ahead of other eligible models |
| `/model strategy NAME` | Choose priority, speed, reliable, task, quality, cost, balanced or adaptive |
| `/model health`, `/model usage`, `/model history`, `/model budget` | Inspect outcomes, reported tokens, recent routing events and spending policy |
| `/model profiles` | List the configured task profiles, eligible model IDs and spending policy |
| `/model reset` | Restore the configured selection and ordering. Existing cooldowns remain in effect. |

For a fixed pool, set `KYRO_MODEL_POOL` to a JSON object in the environment before launch. This PowerShell example keeps automatic catalog discovery off and limits requests to the free alias.

```powershell
$env:KYRO_MODEL_POOL = '{"strategy":"task","maxAttempts":4,"maxRequests":80,"maxReportedTokens":500000,"concurrency":2,"allowedProviders":["openrouter"],"models":[{"id":"openrouter/free","priority":1,"billing":"free","inputCost":0,"outputCost":0,"tools":true,"structured":true}]}'
```

For multiple candidates add entries with current IDs from [OpenRouter's model catalog](https://openrouter.ai/docs/api/api-reference/models/list-all-models-and-their-properties). Use only authorized [free variants](https://openrouter.ai/docs/guides/routing/model-variants/free). Set both per-token costs to zero and declare supported features explicitly. Optional fields include `provider`, `enabled`, `context`, `maxOutput`, `reasoning`, `vision`, `timeoutMs`, `cooldownMs`, `quality` from 0 to 1 and `tasks` such as `["debug","review"]`. Lower priority numbers go first. Cost ranking ties at zero. Use unique model IDs across all providers. Do not put credentials in model configuration or Telegram messages.

### Enable additional providers

Copy [the example pool](docs/model-pool.example.json) to a private location outside the repository. Replace the sample paths and model names. Remove any providers you do not intend to use. Update model IDs in both the model list and any profiles that reference them. Check tool support, structured output support and context limits for each model. Only OpenRouter supports automatic catalog discovery. The other adapters use the explicit model list.

```powershell
$env:KYRO_MODEL_POOL = Get-Content -LiteralPath "$HOME\.kyro\model-pool.json" -Raw
npx tsx index.ts wakeup
```

- `openrouter` uses the existing free router. Its default pool permits any workspace unless restricted. The example limits it to one workspace.
- `gemini` and `groq` use [Google's direct endpoint](https://ai.google.dev/gemini-api/docs/openai) and [Groq's direct endpoint](https://console.groq.com/docs/openai). Each needs its own local key, allowlist entry, exact absolute workspace in `providerOptions` and `unbilled: true`. The example leaves both confirmations **false**. Set each to true only after verifying that the account cannot incur charges for that model. KYRO cannot verify billing settings. A free allowance on a paid account can run out.
- `ollama` uses the [local API](https://docs.ollama.com/api/openai-compatibility) at `127.0.0.1:11434`. Start the server with [cloud features disabled](https://docs.ollama.com/faq) using `OLLAMA_NO_CLOUD=1`. Choose a small installed quantized model for a 16 GB laptop. KYRO checks local metadata before sending a prompt and rejects models marked as remote. List only tasks the model can handle in `tasks`. The example limits it to chat, inspection, documentation and planning.
- Set `localOnly: true` to keep all inference local or use `localWorkspaces` for selected directories. KYRO also blocks cloud inference in descendants and in parent workspaces that could read those directories. A conversation or task that uses the local-only lock keeps it until it ends. `privacyFirst: true` allows cloud fallback. For confidential projects use the CLI, since Telegram itself receives submitted goals and approval details.
- Each enabled cloud destination can receive the prompt, prior tool calls, source excerpts and execution evidence for that workspace. Redaction handles configured keys and common secret patterns. Keep sensitive files out of model-accessible directories.
- `ollama-cloud` uses [Ollama’s hosted API](https://docs.ollama.com/api/openai-compatibility) with `OLLAMA_API_KEY`, the provider allowlist, an exact authorized workspace and `unbilled: true`. Use a hosted tag such as `gemma4:31b` and a tool-capable model for edits. KYRO requests plan JSON and validates it locally. [VS Code setup](vscode/README.md#use-ollama-cloud-with-an-api-key) uses the extension’s secret storage.
- Provider priority defaults to OpenRouter, Gemini, Groq, local Ollama, then Ollama Cloud. Compatible models within the active provider come first after a model-specific failure. Set `autoModelSwitch` or `autoProviderSwitch` to false to restrict fallback. The default attempt limit is four per decision. Increase `maxAttempts` if your intended chain is longer (maximum ten). Provider statistics and cooldowns are process-local. Task history and daily spending estimates persist in SQLite. Missing quota data is shown as unknown.

### Route a single task

Use a profile to narrow the models and limits for one task. For example, add this top-level field to the fixed pool above, keeping the existing `models` list.

```json
{
  "profiles": {
    "review": {
      "models": ["openrouter/free"],
      "strategy": "adaptive",
      "complexity": "complex",
      "maxRequests": 12,
      "maxReportedTokens": 60000
    }
  }
}
```

Run `/model profiles` at the CLI mode prompt. Then enter `agent --profile review E:\Projects\Example` or `planner --profile review E:\Projects\Example`. Omit the directory to use the current workspace. A planner shares its profile and counters across plan generation, retries and execution. In the owner's private Telegram chat, put a free profile on its own line in a new `/plan` or `/spec` request.

```text
/plan Review the checkout flow and summarize missing tests
workspace: E:\Projects\Example
profile: review
```

The profile can only narrow existing permissions. Unknown names, incompatible model lists and missing capabilities prevent dispatch. Provider order, local-only settings, manual pins and workspace restrictions still apply. To restrict a task to one model, list only its ID. Include a structured model for planning and a tool-capable model for execution. If you allow multiple providers, each authorized destination may receive prior tool results. Review the list before submitting private code.

Profiles default to `adaptive` with `complexity` set to `auto`. Among candidates at the same provider priority, the gateway weighs the task type, available context, declared reasoning support and quality, observed reliability, response time and estimated share of the task budget. Planning, debugging, review and larger requests favor reasoning and quality. Short chat, inspection and documentation requests favor speed. Choose `simple` or `complex` to override the heuristic. For free models the cost term is zero.

The request cap counts retries. The token threshold uses provider reports and is checked before each attempt. A single response can cross it. Use `/task ID` to check reported tokens, incomplete usage reports and estimated spending. A recovered free task requires the same profile name and a subset of the original model and provider pairs. The stricter saved or configured request and token limit wins.

### Control estimated inference costs

**Default spending is USD 0.** The example pool leaves paid inference disabled. Paid execution is limited to explicitly confirmed CLI Agent and Planner profiles. Telegram, ordinary tasks and free profiles cannot use them. KYRO never upgrades a free request to a paid one.

For a paid task, the operator must configure all of the following locally.

- Set a positive `maxDailyCostUsd` in the pool and a positive `maxCostUsd` in a separate named profile. Use only individually named OpenRouter `vendor/model` IDs in this profile. Each needs `billing` set to `paid`, both `inputCost` and `outputCost` in USD **per token**, a positive combined rate, and accurate context and output limits.
- Include the exact absolute directory in `providerOptions.openrouter.workspaces` and keep OpenRouter enabled. Confirm the displayed workspace, model list, rates and limits at the CLI prompt for that task. The default answer is no. Authorization covers retries within the listed models and expires with the task. An interrupted paid task requires a fresh task and confirmation.

KYRO reserves the maximum estimated input and output cost within the declared context before each dispatch. The SQLite ledger uses integer millionths of a dollar and UTC dates across processes sharing the same task database. Complete reported usage replaces the reservation. Missing or incomplete usage retains the reservation, including after a crash. Check `/budget` at the CLI mode prompt for today's total. Rates, context limits and usage reports can be inaccurate and other charges can apply. Set a provider-side limit for actual billing.

### Pause and resume

**When paused**, keep the process open. After the reported cooldown, use `/resume` in the CLI or `/resume <plan ID>` in Telegram. This retries the waiting model turn, preserving the action history and remaining limits. The task deadline continues during a pause. Use `/cancel` or `/cancel <plan ID>` to end the wait. If Telegram plan generation itself fails, retry `/plan` when eligible. No actions have started at that point.

Set `autoResume: true` to let a waiting call retry after a known reset or estimated cooldown within 15 minutes and the existing deadline. KYRO rechecks file evidence before continuing. Otherwise it waits for an operator. During execution the CLI and Telegram save pause records under `$HOME\.kyro\checkpoints`. These JSON files support review only. SQLite holds the recovery state.

### Recover a task after a restart

When a CLI Agent task or an approved CLI or Telegram plan starts execution, KYRO saves a task ID and its progress in `$HOME\.kyro\tasks.sqlite`. Node 22.14 may print an experimental SQLite warning. No database server is required.

Use the CLI mode prompt or the original owner and chat in Telegram. Each interface defaults to its own tasks. The [CLI monitor](#follow-a-telegram-task-from-the-cli) can also read the owner's private Telegram tasks.

| Command | Action |
|---|---|
| `/tasks` | List the 20 most recently updated tasks and their IDs |
| `/task ID` | Review the goal, workspace, steps, counters, approvals and action outcomes |
| `/resume ID` | Request recovery of an interrupted task in its original workspace |
| `/cancel ID` | Close an interrupted task permanently. In Telegram this can also stop a live plan. |

1. Run `npx tsx index.ts wakeup` again. Choose the interface you used for the task.
2. Run `/tasks`, then `/task ID` with the saved ID. Check the workspace, especially shell effects.
3. For an `interrupted` task, use `/resume ID`. CLI asks for confirmation. KYRO checks previous file results, skips completed steps and gives the next model a summary of verified work. Every new mutation needs fresh approval. The original time limit continues while the app is closed.
4. If you see `needs_review`, a shell command might have run. KYRO blocks resume. Inspect its effects and any processes still running, then cancel the record and start a new task for the remaining work. A changed or missing verified file also blocks recovery. Cancellation does not undo changes.

Keep the local database and pause records private. The database stores goals, plan text, step results, file paths, approval metadata, fingerprints and routing history in plaintext. The action records omit raw file contents, shell commands and output. The separate rollback table retains prior file text as described in [Git review](#review-git-and-undo-kyro-file-changes). Goals or results can still include sensitive project text. Chat conversations and proposals awaiting initial plan approval do not survive a restart.

## Development checks

From PowerShell, run the offline regression suite and strict TypeScript checks.

```powershell
npm.cmd test
npm.cmd run typecheck
```

Run `npm.cmd run benchmark:team` for the paired offline evaluation. Run `npm.cmd run test:browser` separately for the three Chromium integration tests after [installing the browser](#verify-a-browser-flow). The default suite checks the manifest, preview server, repair selection and approvals without launching Chromium.

These checks need no real provider credentials or Telegram connection. The suite uses temporary workspaces, local shell fixtures, simulated model turns and mocked provider responses. Git tests use local temporary repositories and worktrees without contacting a remote. The project test runs a real offline npm install and a short-lived loopback server. It needs the packages from KYRO's lockfile in the npm cache. Run `npm.cmd ci` in a fresh checkout to install dependencies and populate the cache. The separate scripts `modes/planner/test-agent-step.ts` and `modes/planner/test-agent-approval.ts` call live inference and are excluded.

## Runtime behavior

Agent mode and Planner steps share one bounded execution loop. Agent replies are displayed after evidence checks. Chat displays complete lines as they arrive so credentials split across chunks can be redacted. Review every proposed operation. If an action fails, later actions in the batch stop. Earlier changes remain in place. Ctrl+C requests cancellation while a CLI task is running.

Each run defaults to 40 model turns, 80 tool calls and 15 minutes across steps. By default a model attempt has 30 seconds, Planner generation has 60 seconds total and a shell command has 30 seconds. Desktop can allow up to 120 seconds for a question or plan when the selected models have backup keys. Limits are set through `RunOptions` in `modes/agent/agent.ts`. See the [engineering progress report](docs/PROGRESS.md) for coverage and limitations.

## Known limitations

- This is an early MVP. Expect rough edges and verify results rather than assuming every generated step completed correctly.
- Planner steps are generated by an LLM; simple requests may produce too many steps or repeat work.
- OpenRouter's `openrouter/free` model pool can be rate-limited or return output that the plan generator cannot parse.
- Natural-language restrictions such as “do not modify files” are not a complete security policy. Keep reviewing requested actions and avoid giving the Agent access to sensitive directories.
- Shell commands execute on the local host with the permissions of the user running KYRO. Approval is not the same as sandboxing.
- Telegram is intended for a trusted, configured owner in this version. Do not expose this bot as a shared multi-user coding service without adding user/workspace isolation, stronger policy enforcement, and operational safeguards.
- Recovery detects identical recorded operations. Equivalent shell commands written differently still require careful human review. Long interruptions can exceed the task deadline.
- KYRO checks recorded operations and some explicit file targets. Complex goals still require independent build, test or application checks.

## Security notes

- Never commit `.env`, API keys, bot tokens, access tokens, or private project files.
- Use a dedicated workspace for generated projects.
- Reject shell commands or file operations that you do not understand.
- Do not run this as an administrator/root account.
- Back up important projects and use Git before letting an Agent modify them.

## License

No license has been specified in this repository yet. Unless a license is added, assume that normal copyright restrictions apply and check with the repository owner before redistributing the code.
