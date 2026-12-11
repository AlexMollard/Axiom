<p align="center"><img src="src-tauri/icons/128x128.png" width="96" height="96" alt="Axiom app icon: a light A with a clay full stop on a charcoal tile"></p>

<h1 align="center">Axiom</h1>

<p align="center"><strong>Your private Markdown vault. A live map of what your tools know.</strong></p>

Axiom is a local-first Windows app for people who work across notes, projects and coding agents. It keeps your knowledge in ordinary Markdown files, then makes it searchable, reviewable, portable and visible without turning an agent into the owner of your vault.

<p align="center"><a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT license"></a></p>

> **Windows only.** Axiom is a Windows 11 desktop app (WebView2). There are no macOS or Linux builds.

[Download the latest release](https://github.com/AlexMollard/Axiom/releases/latest) · [Get started](docs/getting-started.md) · [Explore the docs](#documentation)

![A cinematic 3D view of the Axiom knowledge graph, with glowing note clusters and the live harness routes connecting them](docs/assets/cinematic-graph.png)

*Cinematic graph: notes become a navigable 3D map, while recent agent and tool activity appears as rings, beams and moving routes. This screenshot uses a fictional demonstration vault.*

![The Axiom desktop app: custom title bar, workspace navigation, recent agent activity, pinned notes and a review queue](docs/assets/overview.png)

*The desktop workspace: review what agents learned, open the evidence, and keep the Markdown files you already own. No personal or project data is pictured.*

## A native app, built to feel quick

| | |
| --- | --- |
| **Desktop-first** | A frameless window with its own title bar, tabs, split view and pop-out note windows. Windows 11 rounded corners, dark caption and a DPI-aware icon. |
| **Always at hand** | Lives in the tray, opens a quick switcher anywhere with **Ctrl+Alt+K**, and sends Windows toast notifications you can mute per workspace. Click one to open the note it is about. |
| **Stays current** | Installs per user and updates itself in place from GitHub Releases. |
| **Calm by design** | A neutral charcoal interface with a single clay accent, Manrope and JetBrains Mono type, and the Keystone "A." mark across the app, taskbar and installer. |

## Built around how work actually moves

| | What Axiom gives you |
| --- | --- |
| **A workspace, not a file dump** | Organize projects into Work, Home and Personal groups with icons and pinned notes. Every workspace starts with its own icon until you or an agent choose another. Search the whole vault, jump through the command palette, or open notes in tabs and split view. |
| **A live map of your knowledge** | Explore 2D and 3D graphs, spotlight clusters, follow links, replay bursts of agent activity, and pop the cinematic view onto a second monitor. |
| **Markdown with real editing tools** | Write with live preview and recoverable drafts, inspect prior versions, or open a note in Obsidian. The canonical notes remain ordinary files. |
| **Agent memory with a review boundary** | See new and changed findings, compare exact revisions, and keep `Owner/`, `Home.md` and protected control notes human-owned. |
| **Cleanup with recovery built in** | Scan duplicates, overlaps, empty notes, stale candidates and machine-specific paths. AI Optimize can tidy, move and merge agent memories behind a recovery snapshot; eligible removals go to recoverable Trash. |
| **Context across connected tools** | Connect Claude Code, GitHub Copilot CLI, Hermes Agent, omp, the guarded MCP server, or the CLI. Structured locations, aliases and roles let a harness resolve the client, server or tool repository without asking again. |
| **Markdown that can travel** | Export a compressed, checksummed archive for USB or network transfer, preview conflicts, merge Markdown with AI and keep both sides of binary conflicts. Private runtime state and machine-specific project roots stay out. |
| **Evidence in the workflow** | Search with section-level passage evidence, inspect source and review history, and see where agent memories were delivered. Add optional local GPU embeddings for paraphrase and overlap discovery. |

## You own the rules

Your notes and policies are authoritative within their scope. Agents keep their findings under `Agents/`, cite sources, and use revision-aware writes. Human review stays separate from an agent's own status labels.

This is one vault with clear responsibilities, not a second generated knowledge base to keep in sync. The desktop app and Obsidian work with the same Markdown; private indexes and operational state live separately.

> Ownership is enforced through instructions and guarded APIs, not an operating-system sandbox. Local storage also does not prevent retrieved passages from reaching a cloud model. See [security and privacy](docs/operations.md#security-and-privacy).

## Get started

### Use it

1. Download `AxiomDesktop-win-Setup.exe` from the [latest release](https://github.com/AlexMollard/Axiom/releases/latest) and run it, then open **Axiom** from the Start menu.
2. **[Set up Axiom](docs/getting-started.md)**: the backend needs **Node.js 22.13+ and PowerShell 7**. Choose private vault and backup locations and write your owner policies.
3. **Start the local backend** and register it to run hidden at sign-in:

   ```powershell
   ./scripts/start.ps1 -Register
   ```

4. **[Connect your agents](docs/getting-started.md#optional-agent-integrations)** if you want native memory integration with Claude Code, GitHub Copilot CLI, Hermes Agent or omp. Bun and omp are only needed for the omp integration.

### Build from source

Clone the repository and follow [Development](docs/development.md#build-from-source) for prerequisites (Node, Rust with MSVC, WebView2, PowerShell 7 and the packaging tools), build and test commands, and [forking notes](docs/development.md#forking). Contributions are welcome; see [CONTRIBUTING.md](CONTRIBUTING.md).

The backend powers the desktop app, the `axiom-memory` CLI and the MCP server. It serves the interface only to the desktop app; opening its address in a browser shows a short notice instead. Semantic models are not required or loaded by default, and Axiom is not a full replacement for Obsidian or its plugin ecosystem.

## How it's built

| Layer | Technology |
| --- | --- |
| Desktop shell | [Tauri 2](https://tauri.app) in Rust on WebView2, with `windows`/`windows-sys` for native Windows polish |
| Interface | React 19 and Vite, CodeMirror 6, d3-force graphs, lucide icons |
| Backend | Node.js 22 on loopback with built-in SQLite for search, usage and embeddings |
| Agents | Claude Code and GitHub Copilot CLI hooks, a Hermes Agent plugin, an omp extension and an MCP server built on `@modelcontextprotocol/sdk` |
| Packaging | Native [Velopack](https://velopack.io) installer, delta updates and GitHub Releases; Authenticode signing when configured |

## Documentation

| Guide | Start here when you want to… |
| --- | --- |
| [Getting started](docs/getting-started.md) | Install, configure a private vault and connect supported tools. |
| [Agent memory](docs/agent-memory.md) | Understand ownership, reviews, CLI workflows and what usage tracking really measures. |
| [Operations](docs/operations.md) | Manage startup, diagnose the runtime, protect private data, and back up or restore a vault. |
| [Development](docs/development.md) | Run local development, find the relevant source, verify changes and understand performance trade-offs. |

Notes remain yours; backups are local unless you arrange independent copies.

## License

MIT, see [LICENSE](LICENSE). To report a vulnerability, see [SECURITY.md](SECURITY.md).
