# KYRO

A local TypeScript AI coding assistant with CLI and Telegram interfaces. It uses OpenRouter for model access, an Agent with file/shell tools, and a Planner that breaks a goal into dependent steps and executes them with approval for staged changes.

> **Status:** Early MVP / active development. Core flows have been exercised locally, but this is not a production-hardened or sandboxed code-execution service.

## Features

- **CLI modes:** chat, agent, and planner.
- **Planner:** generates a multi-step plan from a natural-language goal and tracks step dependencies and status.
- **Agent tools:** inspect files and directories and stage file/folder changes.
- **Approvals:** staged file changes and shell commands require approval before they are applied or run.
- **Telegram bot:** submit goals with `/plan`, approve or reject the overall plan, and approve or reject staged actions with inline buttons.
- **Separate workspaces:** choose a directory for a plan so project files can be created outside the KYRO repository.

## Requirements

- Node.js **22.14 or later** (the project has been exercised with Node 22.14.0).
- Git.
- An [OpenRouter API key](https://openrouter.ai/).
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
OPENROUTER_API_KEY=your_openrouter_api_key
TELEGRAM_BOT_TOKEN=your_telegram_bot_token
TELEGRAM_ALLOWED_USER_ID=your_numeric_telegram_user_id
```

- `OPENROUTER_API_KEY` is required when the application starts.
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

Choose **CLI**, then select `chat`, `agent`, or `planner`.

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
- `/plan <goal>` — generate and run a plan after approval.

Example:

```text
/plan Read package.json and summarize its scripts. Do not modify or create any files.
```

Use `/cancel <plan ID>` to stop a pending or running plan. Plan and action approvals expire after five minutes. Use a private chat. Telegram receives the action details, including file contents for review. Large proposals are attached as text documents. Use the local CLI for private work.

The bot first displays the proposed plan. Approving the plan starts execution; individual staged actions are shown with **Approve actions** and **Reject actions** buttons. Keep the terminal running while using the bot. The Agent and shell commands run on the machine hosting the Node.js process, not inside Telegram.

## Use a separate project workspace

A plan can target a different directory from the KYRO repository. Put the workspace path on its own line in the `/plan` message, using an **absolute path on the machine running the bot**.

Example for Windows:

```text
/plan Create a small TypeScript project with a README and a basic entry point.
workspace: E:\Projects\MyNewProject
```

When you approve the plan, the application prepares the selected workspace and passes it to the Agent's file tools and shell executor. If you omit `workspace:`, the default is the current working directory used when the app is started.

Choose an empty destination folder for a new project. Review every proposed action carefully. Workspace path checks help prevent file tools from escaping the selected workspace, but they do **not** constitute a security sandbox for arbitrary shell commands.

## Development checks

From PowerShell, run the offline regression suite and strict TypeScript checks.

```powershell
npm.cmd test
npm.cmd run typecheck
```

These checks need no real provider credentials or Telegram connection. The suite uses temporary workspaces, local shell fixtures, simulated model turns and mocked network responses. The separate scripts `modes/planner/test-agent-step.ts` and `modes/planner/test-agent-approval.ts` call live inference and are excluded.

## Runtime behavior

Agent mode and Planner steps share one bounded execution loop. Agent replies are displayed after evidence checks. Chat mode still streams. Review every proposed operation. If an action fails, later actions in the batch stop. Earlier changes remain in place. Ctrl+C requests cancellation while a CLI task is running.

Each run defaults to 40 model turns, 80 tool calls and 15 minutes across steps. A provider turn has 60 seconds and a shell command has 30 seconds. Limits are set through `RunOptions` in `modes/agent/agent.ts`. See the [Phase 1A report](docs/PROGRESS.md) for coverage and limitations.

## Known limitations

- This is an early MVP. Expect rough edges and verify results rather than assuming every generated step completed correctly.
- Planner steps are generated by an LLM; simple requests may produce too many steps or repeat work.
- OpenRouter's `openrouter/free` model pool can be rate-limited or return output that the plan generator cannot parse.
- Natural-language restrictions such as “do not modify files” are not a complete security policy. Keep reviewing requested actions and avoid giving the Agent access to sensitive directories.
- Shell commands execute on the local host with the permissions of the user running KYRO. Approval is not the same as sandboxing.
- Telegram is intended for a trusted, configured owner in this version. Do not expose this bot as a shared multi-user coding service without adding user/workspace isolation, stronger policy enforcement, and operational safeguards.
- Task state is in memory. After a crash or interrupted shell operation, inspect the workspace before retrying. A child process may have performed work before cancellation.
- KYRO checks recorded operations and some explicit file targets. Complex goals still require independent build, test or application checks.

## Security notes

- Never commit `.env`, API keys, bot tokens, access tokens, or private project files.
- Use a dedicated workspace for generated projects.
- Reject shell commands or file operations that you do not understand.
- Do not run this as an administrator/root account.
- Back up important projects and use Git before letting an Agent modify them.

## License

No license has been specified in this repository yet. Unless a license is added, assume that normal copyright restrictions apply and check with the repository owner before redistributing the code.
