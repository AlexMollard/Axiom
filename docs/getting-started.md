# Getting started

Set up a private vault and launch Axiom on Windows.

[Back to README](../README.md)

## Prerequisites and build

Install Node.js 22.13 or newer and PowerShell 7. Bun and omp are needed only for the omp integration. In PowerShell 7, from the application checkout, install dependencies, build the interface and link the CLI:

```powershell
npm ci --ignore-scripts
npm run build
npm link --ignore-scripts
```

## Private configuration and vault

Axiom normally reads `%LOCALAPPDATA%/Axiom/config.json`; if `LOCALAPPDATA` is unavailable, it uses `~/.config/Axiom/config.json`. Alternatively, set `AXIOM_CONFIG` to an absolute private configuration path (the older `SHARED_BRAIN_CONFIG` name still works). Make the override available to login-started processes and agent sessions as well as your interactive shell. Keep the configuration, vault and backups outside the Git checkout.

If the chosen configuration does not already exist, create its parent directory and copy `config.example.json` there. Do not overwrite an existing configuration. Edit the copy to use your own absolute paths and an available port. For example:

```json
{
  "vault": "C:/private/axiom/vault",
  "backupDir": "C:/private/axiom/backups",
  "port": 4317,
  "projects": [
    { "id": "sample", "root": "C:/work/sample", "additionalRoots": ["C:/work/sample-other"] }
  ]
}
```

The vault and backup directories must be separate, with neither inside the other. `projects` may be empty. Project IDs must be unique and use lowercase letters, digits and hyphens, beginning with a letter or digit. Project roots and optional `additionalRoots` must be absolute; the longest matching root selects the workspace.

Create the vault and its `Owner` directory. A human must write both `Owner/Policies.md` and `Owner/Preferences.md` with the owner's actual rules and preferences. These are required policy inputs, not generated defaults; do not invent policy text for the owner.

## Optional agent integrations

If you only use the desktop app, skip the installer. To install the native Claude Code hooks, GitHub Copilot CLI files, Hermes Agent plugin and omp extension wrapper, after creating the two owner files run:

```powershell
node scripts/install.mjs
```

The installer preserves unrelated settings and saves rollback copies and an installation report in private backup storage. It does not install dependencies, link the CLI or edit global instruction files. When relocating an existing installation, supply the absolute old application root so matching old Axiom handlers can be replaced:

```powershell
node scripts/install.mjs --previous-root "C:/absolute/old/app"
```

Restart Claude Code, GitHub Copilot CLI, Hermes Agent and omp in fresh sessions so the integrations load. See [agent memory](agent-memory.md#integrations-and-the-cli) for supported harnesses, existing memory-store settings, ownership and usage workflows.

### GitHub Copilot CLI

The installer configures the GitHub Copilot CLI in `~/.copilot`, or in the directory named by `COPILOT_HOME` when that is set. It writes or updates three files and leaves the rest of that directory alone, including `config.json`, `settings.json`, other hook files and other MCP servers:

| File | Purpose |
| --- | --- |
| `hooks/axiom.json` | Delivers Axiom context at `sessionStart`, `userPromptSubmitted` and `subagentStart`, and guards writes at `preToolUse`. |
| `mcp-config.json` | Adds the `axiom` MCP server. An existing `axiom` entry is replaced and every other entry is kept. |
| `instructions/axiom.instructions.md` | Global instructions that point Copilot at the Axiom tools and the [integration contract](../integrations/instructions.md). |

Before it writes any file, the installer validates these targets, refuses to replace an `axiom.json` or `axiom.instructions.md` that Axiom did not write, and runs the real hook as a self-test. If any check fails, the installer stops before it writes anything. It also warns when the Copilot home's `settings.json` sets `disableAllHooks`, which stops every hook from running. After moving the application, run the installer again from the new checkout so the Copilot files point at it.

Start a new Copilot session after installing. The **Harnesses** page then shows whether the Copilot files are configured for this checkout and which Axiom hook Copilot last ran. `node integrations/launch.mjs copilot [args]` starts a native `copilot.exe` from `PATH` after checking that the private configuration and owner policies load. Copilot's own memory feature (`copilot memories`) is separate and unchanged.

This was tested with Copilot CLI 1.0.115-7 on Windows. The Copilot cloud agent runs remotely and cannot reach a local vault, so it is not supported. VS Code Copilot Chat has not been tested; configure it as one of the [other MCP clients](#other-mcp-clients) if you want to try it. See [agent memory](agent-memory.md#github-copilot-cli) for what the hooks do and [operations](operations.md#github-copilot-integration) for failure behaviour and removal.

### Hermes Agent

The installer configures Hermes Agent when the Hermes home holds a `config.yaml`. The home is `HERMES_HOME` when set, otherwise `%LOCALAPPDATA%\hermes` on Windows and `~/.hermes` elsewhere. Without a `config.yaml` the installer skips Hermes. It changes `config.yaml` only through the `hermes` command, so the `hermes` executable must be on `PATH` or in the home's `bin` folder:

| Change | Purpose |
| --- | --- |
| `plugins/axiom` in the Hermes home | A small Python plugin. Hermes runs sessions inside its gateway, so only a plugin can see a session's real working directory. Its hooks pass that directory to Axiom's Node hook. `axiom.json` beside it names this checkout's Node and hook script. |
| `pre_llm_call` plugin hook | Sends the owner policies on a conversation's first turn and on the first turn after a compaction, and up to two matching excerpts on each turn. |
| `post_compaction` plugin hook | Marks a compacted conversation so that its next turn receives the owner policies again. |
| `pre_tool_call` plugin hook | Guards writes made with the `terminal`, `write_file` and `patch` tools. |
| `plugins.enabled` | `hermes plugins enable axiom` turns the plugin on, and reloads the plugins of a running gateway. |
| `mcp_servers.axiom` | Adds the `axiom` MCP server. |

Your other plugins, hooks, approvals and MCP servers are kept. The installer refuses to overwrite a `plugins/axiom` folder it did not write. Shell hooks and approvals left by an earlier Axiom version are removed once the plugin is enabled. Before it writes anything, the installer runs the real hook as a self-test. It also copies `config.yaml`, the shell hook allowlist and the plugin files into the rollback folder. Each `hermes` call starts Hermes, so this step can take a minute. At startup, the desktop app repairs paths for an existing Hermes installation, for example after an update moves the checkout. It never adds the integration where it is absent, and it leaves an `axiom` plugin or MCP server you disabled turned off.

Hermes gives every enabled plugin and MCP server to every platform it serves, including chat gateways such as Discord, Telegram or WeChat. Anyone who can message a gateway bot can therefore receive the owner policies, search the vault and write under `Agents/`. MCP servers can be limited per platform: the `no_mcp` sentinel in `platform_toolsets.<platform>` removes all of them, and listing server names there allows only those. Plugin hooks cannot be scoped per platform. Chat platforms run in the profile's terminal directory, usually your home folder, so they get global context, not a project's.

Start a new Hermes session after installing. The **Harnesses** page then shows whether the plugin is current and enabled for this checkout and which Axiom hook Hermes last ran. `hermes plugins list` shows the plugin from Hermes' side. `node integrations/launch.mjs hermes [args]` starts a native `hermes` from `PATH` after checking that the private configuration and owner policies load. Hermes' built-in memory (`memory.memory_enabled`) is separate and unchanged. See [agent memory](agent-memory.md#hermes-agent) for what the hooks do and [operations](operations.md#hermes-agent-integration) for failure behaviour and removal.

### Other MCP clients

The official-SDK stdio server exposes policy, project location lookup, search, read, guarded agent writes, unused icons and capture suggestions. It does not expose human editing, review, deletion, administration or history restore. Configure it in the client's MCP settings; the exact configuration wrapper depends on the client:

```json
{
  "mcpServers": {
    "axiom": {
      "command": "node",
      "args": [
        "C:/apps/Axiom/integrations/mcp.mjs",
        "--config", "C:/private/axiom/config.json",
        "--cwd", "C:/work/sample"
      ]
    }
  }
}
```

Use your actual checkout, private configuration and project directory. Keep the host session's project and MCP `--cwd` aligned. Without `--cwd`, the server uses its launch working directory; some hosts do not launch it in the project root. `AXIOM_CONFIG` is also supported (as is the older `SHARED_BRAIN_CONFIG`). After linking the package, `axiom-memory-mcp` is the equivalent executable.

Each stdio client starts a process; Axiom does not add a permanently running MCP daemon. Enable only the integrations you use. The native installer does not register MCP servers or edit other clients' settings, apart from the GitHub Copilot CLI and Hermes Agent entries described above. MCP makes tools available, not mandatory; retain native policy hooks where configured and validate a fresh session before disabling another memory system.

## Optional local semantic retrieval

Lexical search requires no model. For semantic search, install and run [Ollama](https://ollama.com/download), then obtain the official [Qwen3-Embedding-0.6B Q8_0 GGUF](https://huggingface.co/Qwen/Qwen3-Embedding-0.6B-GGUF/resolve/main/Qwen3-Embedding-0.6B-Q8_0.gguf). The Apache-2.0 artifact is 639,150,592 bytes. Setup verifies SHA-256 `06507c7b42688469c4e7298b0a1e16deff06caf291cf0a5b278c308249c3e439` before importing anything.

With the same private configuration selected as the application:

```powershell
npm run setup:embeddings -- --model-file "C:/models/Qwen3-Embedding-0.6B-Q8_0.gguf"
axiom-memory index-embeddings
./scripts/start.ps1 -Restart
```

Setup accepts `--config "C:/private/axiom/config.json"` and an optional loopback `--endpoint`. It imports the verified artifact as `axiom-qwen3-embedding:latest`, pins the local manifest digest in private configuration, backs up the previous configuration and preserves unrelated settings. It refuses to overwrite an existing alias with different/unverified weights. It does not download a model, start Ollama, alter its global settings, or configure its login startup. Ollama must be available; Axiom's watchdog supervises Axiom, not Ollama.

Ollama selects available GPU acceleration. Axiom requests a 2,048-token context, 256-token batch, 1,024 dimensions and a two-minute inference idle keep-alive. Cold loading can take tens of seconds; the app shows lexical results first. Model allocation is not a total VRAM guarantee. Restart cached harness sessions after upgrading. See [operation and disabling](operations.md#semantic-search-operation) and [measurement boundaries](retrieval-qualification.md).

## Start the application

```powershell
./scripts/start.ps1 -Register
```

This starts the local backend and registers it to start hidden at sign-in. Then open the **Axiom** desktop app from the Start menu. The backend serves the interface only to the desktop app; opening its address in a browser shows a short notice instead. This is a product boundary, not access control: the loopback API, CLI and MCP server work exactly as before.

The integration installer also installs the desktop app into `%LOCALAPPDATA%/AxiomDesktop` when a Velopack installer is available locally in `Releases/` or from GitHub Releases. Pass `--skip-desktop` to install only agent integrations. You can also run `AxiomDesktop-win-Setup.exe` from the latest GitHub release directly.

To pack or publish the self-contained Velopack desktop installer locally:

```powershell
npm run desktop:pack
npm run desktop:install
npm run desktop:release
```

Packing needs extra tools (Rust, `vpk`, and the icon generator's Python); see [build from source](development.md#build-from-source).

The app, Windows taskbar, and installer artwork are generated from the same Keystone mark: a light "A" with a clay full stop on a neutral charcoal tile. The main window picks a frame from the Windows icon resource at its monitor's DPI.

`AxiomDesktop-win-Setup.exe` is the native Velopack installer for Axiom. Use it directly for install or repair; it does not extract and execute a second installer from a custom wrapper. Command-line arguments, including `--silent` and `--installto`, go directly to Velopack. Verify releases through GitHub's asset page and the published feed hashes; releases are Authenticode-signed when the signing identity is configured.
