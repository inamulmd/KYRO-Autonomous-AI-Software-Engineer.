# KYRO for Visual Studio Code

Open a local project folder and click **KYRO** in the bottom status bar or the **K** in the Activity Bar. You can also press Ctrl+Shift+P (Cmd+Shift+P on macOS) and run **KYRO: Open Agent**. The same installation works across local folders in this VS Code profile.

If the **K** is missing, check the Activity Bar overflow menu or right-click the Activity Bar and enable **KYRO**. If the command is missing too, check that the extension is enabled for the current workspace and profile, then run **Developer: Reload Window**.

In Restricted Mode, KYRO only offers **Manage Workspace Trust** and **Open another folder**. Review the folder before granting trust. The agent loads automatically after you trust the workspace.

## Get started

- **Explore project structure** works offline. Ask uses indexed files on disk, so save edits before asking about them.
- Select **Models** to add OpenRouter, Google Gemini, Groq or a local Ollama model. Use the exact model ID or its provider page. Choose a free model with tool calling and structured output. Confirm your own account limits. Ask and Plan can send source code, questions and recent conversation to an authorized provider.
- Enter keys only in the masked VS Code input. They are saved separately from KYRO Desktop in VS Code SecretStorage. Keys and fallback order are shared across projects in this profile. Authorize providers for each project. Select a model under **Models** to test a saved key against provider metadata, change the key, add a backup or adjust the fallback order.
- Choose **Auto** for eligible fallback, or pin a model to use only that model and its keys. A shared provider quota can still block all its keys.
- **Ask** is read-only. Choose **Plan** to request an implementation. Review the proposed files and acceptance criteria, then approve the plan or suggest a revision. Review each diff and test command separately. The approval expires after up to five minutes. Tests execute on your machine with your permissions.
- **History** shows the most recent tasks, changed files, evidence and available recovery options. **+ New** starts another conversation. Chats are stored per folder in VS Code SecretStorage. Task records and rollback data are stored locally in VS Code extension storage.

## Run a project

Use **KYRO: Run Project Script** to choose an npm script from a project or subfolder. Review the directory and script before launching it in a VS Code task terminal. Run it again to start a second service. **KYRO: Stop Project Script** lets you select a running KYRO task. You can also run a saved JavaScript or Python file in the active editor.

Use trusted projects only. npm can run lifecycle hooks and the terminal uses your normal environment. Install the runtimes and dependencies your project needs. KYRO's generated implementation checks currently use the Node.js test runner. Starting a server does not verify its health. The extension does not automatically send terminal logs to a provider.

## Requirements

Use desktop VS Code 1.105 or newer in a local workspace. Node.js 22.14 or newer on PATH is recommended for generated tests. Remote and virtual workspaces are unsupported. Use **KYRO: Choose Project Folder** for a multi-root workspace.

## Development

Run `npm ci` in the repository root and `npm ci --prefix vscode`. Use `npm run typecheck --prefix vscode`, `npm test --prefix vscode` and `npm run package --prefix vscode`. Install `vscode/dist/kyro.vsix` using Extensions → Install from VSIX. Reload the window after upgrading.
