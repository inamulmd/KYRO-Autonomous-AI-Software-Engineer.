# KYRO for Visual Studio Code

Open a local project folder and click **KYRO** in the bottom status bar, or press Ctrl+Shift+P (Cmd+Shift+P on macOS) and run **KYRO: Open Agent**. KYRO opens in VS Code’s Secondary Side Bar, on the right when Explorer is on the left.

If KYRO is hidden, run **KYRO: Open Agent** to reveal it. If the command is missing, check that KYRO is enabled in this profile and workspace, then run **Developer: Reload Window**.

In Restricted Mode, KYRO only offers **Manage Workspace Trust** and **Open another folder**. Review the folder before granting trust. The agent loads automatically after you trust the workspace.

## Get started

The shortcuts above the message box stay available after you ask a question. **Explore** shows the project structure without clearing your draft. **Plan** focuses the message box in Plan mode. **Run** opens the project script picker. They pause during plan review and execution.

- **Explore project structure** works offline. Ask uses indexed files on disk, so save edits before asking about them.
- Select **Models** (the sliders icon in the chat header) to add OpenAI GPT, xAI Grok, OpenRouter, Google Gemini, Groq, Ollama Cloud or local Ollama. Use the exact model ID or its provider page. Choose a free model with tool calling. For providers other than Ollama Cloud, select one with structured output. Confirm your own account limits. Ask and Plan can send source code, questions and recent conversation to an authorized provider.
- Enter keys only in the masked VS Code input. They are saved separately from KYRO Desktop in VS Code SecretStorage. Keys and fallback order are shared across projects in this profile. Authorize providers for each project. Select a model under **Models** to test a saved key against provider metadata, change the key, add a backup or adjust the fallback order.
- Choose **Auto** to follow your numbered list, or pin a model to use only that model and its keys. A shared provider quota can still block all its keys.
- **Ask** is read-only. Choose **Plan** to request an implementation. Review the proposed files and acceptance criteria, then approve the plan or suggest a revision. Review each diff and test command separately. The approval expires after up to five minutes. Tests execute on your machine with your permissions.
- **History** shows the most recent tasks, changed files, evidence and available recovery options. **New chat** starts another conversation. Chats are stored per folder in VS Code SecretStorage. Task records and rollback data are stored locally in VS Code extension storage.

## Set the Auto order

1. Open **Models** in the KYRO sidebar. Select a saved model and choose **Set priority number**. This action appears when at least two models are saved.
2. Enter **1** to make that model first, or choose any position in the list. Other entries shift automatically, even across providers. You can also use **Move model up** or **Move model down**. New models join at the end.
3. Close the list with **Esc** and select **Auto** in the composer. KYRO skips incompatible, disabled, cooling or unauthorized entries. Numbers stay the same across projects. Project permissions remain separate.

For example, moving `ollama-cloud/gemma4:31b` from #4 to #1 shifts the previous #1, #2 and #3 to #2, #3 and #4. The key selection for each model stays with it. The routing panel records the numbers used for that task. Auto sends one model request at a time. A valid response ends that search. After plan approval, KYRO keeps using the successful model and key while they remain eligible. If #2 fails, #3 comes before a recovered #1. A new task starts from the first eligible number again.

During a step, the original model and key can receive their own tool calls and results. OpenRouter models sharing one environment credential also retain native history. When Auto switches to another provider or saved route, KYRO sends the goal and redacted tool observations as context. The backup can see completed work without needing the original provider's call IDs or Gemini signatures. Only enable providers you trust with project context.

KYRO understands Chat Completions messages and streams, Responses API results, Gemini candidates and finished Ollama chat replies. It uses the providers’ Chat Completions endpoints by default. OpenAI GPT-5 Codex, GPT-5 Pro and o1/o3 Pro model IDs select the Responses endpoint automatically. For an OpenAI or xAI model configured in `KYRO_MODEL_POOL`, set `"protocol":"responses"` or `"protocol":"chat"` to choose explicitly. Responses requests include the current conversation with storage disabled.

**HTTP 200** means the provider replied. **Output token limit** means generation hit a limit, which may include reasoning tokens. An interrupted reply can also end without a finish signal. If a free plan is cut short and budget permits, KYRO asks for a shorter complete plan once. Auto can continue with the next eligible model. A pinned chat stays on its selected model. A partial plan, unfinished tool call or code example in a message cannot authorize an edit.

With another model ready, a new route has up to 12 seconds to start responding. HTTP 200 restores the usual time allowance. A connection failure moves directly to the next model. Provider-reported temporary limits or overload can still use backup keys first. Earlier failures remain in **Model routing** as history.

KYRO checks newly saved and replaced keys against provider metadata, including backup keys. The notification reports the result. A failed check leaves the entry saved for editing. To check an existing key, choose **Models → model → Test selected key**. Key checks send no project content or generation request. A valid key can still lack credits, model access or tool support.

## Check one model before using it

Under **Models**, choose a saved model, then **Test model compatibility** → **Run checks**. To try a backup key, first use **Select first key for routing**. The check runs on demand and uses only the selected model and key. It can use up to four generation requests, which may count against your quota or incur charges. KYRO sends sample prompts without files, folder names or chat history. It never executes the sample tool.

- **Ask** checks for a complete text answer.
- **Plan** checks a small sample against KYRO’s actual requirements, task and path rules. If the provider rejects the schema or returns an invalid plan, KYRO can retry with JSON instructions and local validation.
- **Build proposal** asks for a real `create_file` tool call for a sample CommonJS module. KYRO checks the file path, JavaScript syntax and visible exports in memory. This step never writes or runs the model’s code.

The first failure stops the check. A passing result covers these samples. Different models, access levels and longer tasks can still behave differently. The checks never run automatically before a task.

KYRO uses the configured Chat Completions endpoints. It translates token limits, message roles and schema settings, including [Groq’s structured output modes](https://console.groq.com/docs/structured-outputs). Agent replies can arrive as complete JSON or streamed fragments. KYRO assembles one complete reply and validates it before showing an action. A tool ID can repeat in a different reviewed step without replaying an earlier action.

## When a change request stays in chat

**Ask** is read-only. If KYRO detects a build request, choose **Switch to Plan** to keep your text and review it before sending. **Ask anyway** requests an explanation only. Reviewed implementation steps create or edit individual files. To start over, open an empty folder or request a separate subfolder.

**HTTP 402** means the provider rejected the request for a billing or credit restriction. In VS Code, Auto skips the rejected model and key for this task and can continue to another eligible model using a separate key, including one at the same provider. A shared billing restriction skips the provider. A pinned request stops. KYRO never enables paid routing to resolve this error. Only authorize models you have verified are unbilled for your account.

## Choose permissions for one plan

**Review each action** is the default. To approve the work in one step, choose **Allow planned edits and tests**, click **Approve plan**, then review the paths and test command in the VS Code dialog. **Allow this task** permits KYRO to create or overwrite the listed implementation and test files and execute the displayed Node test command for this run. Generated tests run with your account permissions, including potential access to other files and the network. Only grant access for trusted work. Cancellation, completion and retries do not carry permission into another task.

## Local actions

Direct deletion requests in Ask and Plan use the same local review in every model, including when a provider is unavailable. For “delete the project structure”, choose files or folders, select the exact items, then check the list before approving. To remove a populated subfolder, choose **Choose folders and contents**. The project root stays in place. For a mixed request such as “delete these files and build a website”, review deletion separately. **Switch to Plan** puts just the build request in the composer for your review. No deletion is included in a build approval.

Click **Local** in the chat header to create a nested folder, review a shell command, remove files, or remove empty or populated folders. These actions work without a model. For example, send `mkdir src/components` or `/shell node --version`. Review the actual path or command before confirming. Shell commands use the VS Code task terminal in the selected folder. Check the terminal for results and use **KYRO: Stop Project Script** to stop a running command. Avoid entering secrets.

For a request such as `delete the sub folder with the files`, choose **Choose folders and contents**. Select the folders once, without also selecting their descendants. Review every path and file diff. Confirm **Delete reviewed folders and files** only if you intend to remove the whole selection. KYRO removes individual files before removing empty directories. This bypasses the Trash. KYRO stores prior file contents locally. It does not save a copy of empty folders.

Each review covers up to 20 entries including nested directories. Hidden, linked, protected, binary, sensitive or oversized entries block the review. A changed selection must be reviewed again. If an operation fails after removal begins, check Task history for partial changes.

## Review file removal offline

Send a standalone request such as `delete this existing folder files` or `remove cli.js` in Ask or Plan. Click **Choose files to review** and select up to 20 files in VS Code. A previous failed cleanup request may also show **Review files offline**. Nothing is preselected, even when you name a file. KYRO sends no model request for this operation.

Review the file list and diff. **Reject** leaves the files alone. **Approve…** opens a separate VS Code confirmation. **Delete reviewed files** removes the selected files directly, bypassing the Trash. KYRO saves the previous contents in local SQLite rollback history. Folders stay in place.

The picker lists up to 2,000 results from the current project. Hidden paths, linked files, sensitive data, binaries and oversized files are blocked. Save edits before selecting files. If a file changes during review, select the files again. Send any new feature request separately in Plan.

## Remove empty folders offline

Send `delete the sub folder in this folder` or `remove empty subfolders` in Ask or Plan. Click **Choose empty folders**, select the directories and review the paths. You can also open **Review empty folders** directly from a successful file removal report. Click **Approve…** and confirm **Delete reviewed empty folders**. For a previously failed request, **Review empty folders offline** reopens the picker.

The picker checks up to 2,000 subfolders and accepts up to 20 selections. The project root, links, hidden directories and protected paths are excluded. A hidden file or a nested directory makes a folder nonempty. KYRO checks the selection again before removing anything and uses nonrecursive removal. Empty folders bypass the Trash and have no rollback copy. No model or API key is needed.

## When tests fail

**TESTS** writes the checks. **CHECK** runs them. KYRO parses JavaScript and JSON proposals before writing. It provides excerpts of the reviewed implementation to the test writer and checks for missing exports, missing labels and empty test bodies. These checks cover common patterns. They cannot establish whether every fixture is correct.

When a Node run finishes with a failing requirement, KYRO can attempt **one repair** of reviewed JS, HTML or CSS targets. It gives the model a bounded diagnostic, the requirements and excerpts from the original tests. Under **Review each action**, review the new diff and approve the command again. **Allow planned edits and tests** covers the repair and recheck within the approved task. Both runs are recorded. The original test file must stay unchanged, and the same command must pass all requirement checks.

A timeout, missing dependency, failed approval, unchanged proposal or changed test file stops automatic repair. Review the report before choosing another action.

KYRO checks common literal package imports and missing Node test hooks before proposing a generated test. It requests one correction if needed, within the current task budget. It does not install packages. Dynamic imports and runtime behavior still need the real test run.

Reopen the task in **History** to see **Current test setup** when a local issue is detected. On eligible failed checks, **Review new tests** proposes a separate Node test file with the same acceptance criteria. The original tests and failed report remain unchanged. The new task checks the recorded implementation hashes and stops if the files changed. Review the new test file and command before running. Passing this separate check does not change the original failure or repair missing dependencies for other commands.

**Plan a fix** remains available for implementation failures. It preserves the approved test baseline.

## If a plan request fails

For `openrouter/free` plans KYRO waits up to 30 seconds for the response to start. If HTTP 200 arrives, KYRO allows up to 60 seconds total for that attempt, subject to the time reserved for fallback. The full request stays within two minutes. You can cancel at any time. HTTP 200 alone does not guarantee a complete plan.

If a plan arrives after 30 seconds and fails validation, KYRO sends the correction to the next saved key when available. In Auto with no backup key, it can move straight to the next eligible model. This keeps more time for the next response within the same deadline. Expand **Model routing** to see which local check failed, such as an unknown requirement, a circular dependency or a repeated file. KYRO keeps the proposed edits behind plan review.

The chat shows the selected model and the HTTP status when available. **Model routing** opens automatically after a failed attempt. It shows each provider, model, key number when available, error category, HTTP status if received, and elapsed time. The task report keeps these details even after a successful switch. **Manage models** lets you check the model ID and test the selected key. A successful key check verifies access to metadata only. It cannot guarantee generation, tool calls or valid plans.

Selecting a specific model pins the chat to that route. If you have another eligible model, **Use Auto** clears the pin without submitting your draft. You can also choose another model directly. Review the prompt before resending it.

[OpenRouter Free](https://openrouter.ai/docs/guides/routing/routers/free-router) selects from available free models. If it explicitly rejects the JSON schema format for a plan, KYRO can retry once on the same free route and key using a JSON instruction. KYRO still validates the response locally before showing a plan. This retry counts against request limits. In **Auto**, a configuration error skips that model and tries the next compatible free model already allowed for this project. This also works when no HTTP status was recorded. Authentication and permission errors stop the request. Time, attempt and task budgets still apply.

If you have only one eligible provider, open **Models**, select a backup model, and choose **Allow provider for this project** or enable the model as needed. Leave the model selector on **Auto**. KYRO only uses providers you have authorized.

## Clean up a project

Use **Local → Remove files** for individual files, including files at the project root. Use **Local → Remove folders and their contents** for nested folders. Review the list and confirm each batch. Removal bypasses the Trash. Nothing is preselected. For older failed cleanup plans, open **History**, check the file diffs and use the local review options. An empty file still exists on disk.

## Resume a build that stopped on a missing file

Open **Task history**, select the failed task and choose **Review retry** if available. KYRO reuses the plan, checks previously verified files and keeps the original provider restrictions. Review the targets and approve the new run. No new planning request is needed.

A step can inspect a file or folder assigned to a later step before it exists. Only the current step's files can be changed. The first approved file creation makes its parent folders automatically. KYRO shares excerpts of completed dependencies with the next step and checks explicit JavaScript module imports against known exports before review.

The first failed step in **Task report** gives the reason the build stopped. Earlier model attempts stay available under **Model routing**, including when a retry succeeded. Choose **View task report** in chat to return to the step results.

## Use OpenAI GPT or xAI Grok

1. Open **Models → Add a model** and choose **OpenAI (GPT)** or **xAI (Grok)**. [Grok uses its own inference API](https://docs.grok.com/developers/rest-api-reference/inference). Groq has a separate provider entry. Enter an exact model ID that supports Chat Completions and tool calls.
2. Confirm that this project may send context to the provider and that your API access is unbilled. Use an [OpenAI API key](https://platform.openai.com/api-keys) or [xAI API key](https://console.x.ai/). [ChatGPT and API billing are separate](https://help.openai.com/en/articles/8156019). KYRO cannot enforce a spending limit on the provider account.
3. Choose **Auto** and set the model's position. To test one provider, pin its model and try **Ask**, then **Plan**. A catalog check alone cannot verify tool support.

KYRO accepts a single fenced JSON object and common plan field aliases. If a plan still fails validation or the provider rejects structured output, KYRO can request one fresh JSON plan within the attempt and time limits. Auto can then continue to the next eligible model. Every plan must pass the same local file, requirement and dependency checks before review.

## Use Ollama Cloud with an API key

1. [Create an Ollama API key](https://ollama.com/settings/keys) and choose a [cloud model](https://ollama.com/search?c=cloud) available within your account’s free limits.
2. Open **KYRO: Manage Models and Keys** → **Add a model** → **Ollama Cloud**. Enter a model tag such as `gemma4:31b`, approve sharing context for this project, and paste the key in the masked field.
3. Select the saved model → **Test selected key**. KYRO checks the HTTP status of Ollama’s [authenticated balance endpoint](https://docs.ollama.com/api/balance), discards the balance data, and checks the public model list. It sends no project data during the check. It cannot confirm billing, remaining quota or tool support.
4. Pick `ollama-cloud/gemma4:31b` in the chat to use just that model and its saved keys, or **Auto** to allow fallback. Try asking a question such as “What is this app for?” The Explore shortcut runs locally regardless of model.

KYRO sends the model’s original tag to [Ollama’s hosted chat API](https://docs.ollama.com/api/openai-compatibility). You do not need to install Ollama. The saved prefix lets you keep a local model with the same tag. [Cloud models lack native schema enforcement](https://docs.ollama.com/capabilities/structured-outputs), so KYRO requests JSON and checks the result locally. Invalid plans cannot run. Edits require a tool-capable model and your approval.

For offline inference choose **Ollama (local)** with an installed model on port 11434. This option never takes a cloud key.

## Run a project

Use **KYRO: Run Project Script** to choose an npm script from a project or subfolder. Review the directory and script before launching it in a VS Code task terminal. Run it again to start a second service. **KYRO: Stop Project Script** lets you select a running KYRO task. You can also run a saved JavaScript or Python file in the active editor.

Use trusted projects only. npm can run lifecycle hooks and the terminal uses your normal environment. Install the runtimes and dependencies your project needs. KYRO's generated implementation checks currently use the Node.js test runner. Starting a server does not verify its health. The extension does not automatically send terminal logs to a provider.

## Requirements

Use desktop VS Code 1.106 or newer in a local workspace. Node.js 22.14 or newer on PATH is recommended for generated tests. Remote and virtual workspaces are unsupported. Use **KYRO: Choose Project Folder** for a multi-root workspace.

## Development

Run `npm ci` in the repository root and `npm ci --prefix vscode`. Use `npm run typecheck --prefix vscode`, `npm test --prefix vscode` and `npm run package --prefix vscode`. Install `vscode/dist/kyro.vsix` using Extensions → Install from VSIX. Reload the window after upgrading.
