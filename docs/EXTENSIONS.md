# Skills and local MCP workflows

Use a skill for reference material. Add a plugin when a task needs a new executable capability. The [package health example](../examples/extensions/package/) checks for missing test and build scripts and counts caret and tilde dependency ranges. It reads JSON without running package scripts. The CLI demo uses no model or API key.

## Try the example

Run these commands from the KYRO checkout after installing its dependencies. The demo creates a fresh project in your temporary directory.

```powershell
$demo = Join-Path ([System.IO.Path]::GetTempPath()) ("kyro-health-" + [guid]::NewGuid())
$skills = Join-Path $demo ".kyro\skills"
New-Item -ItemType Directory -Path $skills -Force | Out-Null
Copy-Item -LiteralPath .\examples\extensions\package -Destination $skills -Recurse
'{"scripts":{"test":"node --test"},"dependencies":{"example":"^1.0.0"}}' | Set-Content -Encoding ascii -LiteralPath (Join-Path $demo 'package.json')
node --import tsx index.ts extensions list --workspace $demo
node --import tsx index.ts extensions inspect ext_project_package_health --workspace $demo
```

1. Expect `ext_project_package_health 1.0.0 disabled`. Neither command starts a server. Inspect prints the untrusted source, ordered steps and a proposed JSON grant. Review the original files too. Treat all text printed by a plugin as untrusted.
2. Only if you trust the code, create `$HOME\.kyro\extensions.json` as UTF-8 without a BOM and paste the JSON object from inspect. If the file exists, add just the grant object to its `grants` array. Protect this file like an executable configuration file. Keep it outside the workspace. There is no automatic installation or grant.
3. Run the commands below in a terminal. Each launch needs separate confirmation. Confirm only if the plugin identity, workspace, steps and inputs match your intention.

```powershell
node --import tsx index.ts extensions check ext_project_package_health --workspace $demo
node --import tsx index.ts extensions run ext_project_package_health --workspace $demo
```

`check` starts the server, negotiates the protocol and checks the required tools and schemas without reading or sending the declared workspace inputs. `run` repeats those checks before calling the tools. Expect a missing build script and one of one dependencies using a caret or tilde range. A successful process exit confirms the workflow ran. The findings still need review.

Alternatively, open an Agent task in the same workspace and ask it to run `ext_project_package_health`. The model can request the workflow with `{}`. The normal Agent approval applies to the staged action batch. Read-only tasks cannot start external processes. Agent observations can be shared with the selected model and summarized in saved task results.

Remove the matching grant to disable the workflow. A grant matches the canonical workspace, full workflow name and SHA-256 digest of the JSON-encoded array of manifest, skill and server text. Changing any of the three files, including their line endings, requires fresh review. Grants and input hashes are checked again after approval. Changes after a process starts cannot recall data already sent.

## Add your own capability

Place `SKILL.md` inside `.kyro/skills/<id>/` in a project or `~/.kyro/skills/<id>/` for a user-wide skill. Global plugins still need a grant per workspace. KYRO also discovers reference skills under `~/.cursor/skills-cursor`, `~/.claude/skills` and up to eight semicolon-separated `SKILLS_DIRS` roots. Discovery looks up to four directories deep, scans up to 256 entries per root and returns at most 96 paths. Agent tools `list_skills` and `read_skill` expose paths and reference text. Instructions in those files have no authority to approve work.

To register a tool, use a direct child of a KYRO skills directory. Include a nonempty `SKILL.md`, a self-contained `server.mjs` and a [kyro.plugin.json](../examples/extensions/package/kyro.plugin.json) manifest.

```json
{
  "apiVersion": 1,
  "id": "package",
  "version": "1.0.0",
  "workflows": [
    {
      "name": "health",
      "steps": [
        {"tool": "scripts", "file": "package.json"},
        {"tool": "dependencies", "file": "package.json"}
      ]
    }
  ]
}
```

- The directory must match the plugin ID. IDs, workflow names and tool names start with a lowercase letter and contain up to 20 lowercase letters, digits or hyphens. Use a numeric major.minor.patch version. KYRO rejects unknown fields, duplicate workflow names and unsupported API versions.
- Declare one to eight named workflows with one to four ordered steps each. Every step sends one fixed relative workspace file as text. The caller cannot supply a command, environment, path or argument. Use forward slashes and plain filenames. Hidden paths, links, traversal, common sensitive paths and detected secrets are blocked. Keep inputs and server source within 64 KiB each and the skill and manifest within 16 KiB each.
- The registered name is `ext_project_<id>_<workflow>` or `ext_global_<id>_<workflow>`. Up to eight granted workflows are offered to the Agent in name order. Discovery, validation and execution do not require edits to the Agent loop.
- Adapt [server.mjs](../examples/extensions/package/server.mjs) to implement your tools. KYRO uses a narrow subset of the [MCP 2025-11-25 stdio transport](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports), [initialization lifecycle](https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle) and [tools protocol](https://modelcontextprotocol.io/specification/2025-11-25/server/tools). Reply to each request with one UTF-8 JSON-RPC line, echo the numeric ID, support `initialize`, `notifications/initialized`, `tools/list` and `tools/call`, and exit cleanly on stdin EOF. Use the sample's exact input schema with a single required string named `text`. Return text content only. Unsolicited messages, HTTP, credentials, resources and server-initiated requests are unsupported.

## Limits and trust

Each invocation runs a fresh local Node process with a temporary working directory, an empty configured environment, Node permissions, no native addons and no shell. KYRO limits discovery to four pages of 64 tools, stdout to 128 KiB and the process to eight seconds or a shorter task deadline. Each call accepts up to four text items of 2,048 characters each and returns at most 1,024 sanitized characters. A malformed response, invalid schema, server error, timeout or nonzero exit fails the operation. Earlier steps may already have run.

**Only approve reviewed code.** The Node permission model provides limited isolation. Server code may use the network. Redaction cannot identify every secret, and checks cannot protect against a concurrent local attacker. Avoid private inputs and use separate OS-level isolation for untrusted code. No external tool result or retrieved instruction can grant a workflow or bypass approval.

Run `node --import tsx --test modes/extensions/test-extensions.ts` to exercise the example, grants, approval checks, malformed servers, cancellation and CLI behavior in disposable workspaces.
