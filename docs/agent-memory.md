# Agent memory

Understand who owns notes, how agents retrieve and write memory, and what usage and review mean.

[Back to README](../README.md)

## Ownership and review

Human-authored notes outside `Agents/` are authoritative within their scope. Agents treat those notes, Home and attachments as read-only, follow owner policies over agent-authored findings, and propose corrections with their source paths instead of editing owner content. The human owner can edit their own notes in the desktop app. Review, workspace settings and Trash are also human workflows, not an agent workaround for these restrictions. Agents must not bypass them with browser automation, endpoints or editor-only helpers.

A human review approves the exact revision of an agent note. If the note changes, that approval no longer applies and it appears changed and unreviewed until reviewed again. An agent's source status is separate from human review and does not grant owner authority.

The vault consists of ordinary Markdown files, so a human can also work with notes in an external editor or Obsidian alongside the desktop app. Axiom does not promise full Obsidian compatibility. External changes can invalidate a review; agents should use revision-aware tools rather than writing files directly.

## Integrations and the CLI

Axiom provides native Claude Code hooks, GitHub Copilot CLI hooks and an omp extension. The installer preserves unrelated settings and leaves harness-native memory preferences unchanged. If Axiom should be the only memory store, disable competing memory only after validating a fresh integrated session. Axiom does not change another memory system's settings for you, so make that cutover yourself, or with your own tooling, only after Axiom installation succeeds. Other harnesses require explicit wiring to the CLI or integration contract. Neither instructions nor native hooks guarantee enforcement by every model or tool, and direct shell access can bypass them. See [security and operations](operations.md).

The [integration contract](../integrations/instructions.md) is the detailed reference for agent behavior, source attribution, scoping and conflict handling. Search relevant memory before creating a note, cite source paths, and save durable findings under `Agents/`, not transient task details. Project findings belong under `Agents/Memory/Projects/<project-id>/`; global findings belong under `Agents/Memory/General/`. Search uses global memory and the project selected by the longest matching configured root.

After [setup](getting-started.md), the linked CLI accepts flag/value pairs. For example:

```powershell
axiom-memory policy --cwd "C:/work/sample" --query "deployment"
axiom-memory catalog
axiom-memory search --cwd "C:/work/sample" --query "deployment"
axiom-memory read --path "Agents/Memory/General/example.md"
axiom-memory workspace-icons --query "server"
```

For a new agent note, pipe Markdown on stdin and use `--expected new`. Before the first note in an unassigned workspace, select an unused canonical icon from `workspace-icons` and pass its slug with `--workspace-icon`; later notes in that workspace may omit it. Replace the example slug with the unused result you selected:

```powershell
@'
---
title: Deployment finding
source: https://example.com/source
---
# Deployment finding
A durable finding, with its source and relevant revision or date.
'@ | axiom-memory write --path "Agents/Memory/Projects/sample/deployment.md" --expected new --workspace-icon "<unused-icon-slug>"
```

To update a note, read it first and supply the returned revision as `--expected` instead of `new`. If the revision has changed, read again and resolve the conflict rather than overwriting another change. Direct file writes bypass conflict detection and recovery history. The CLI also provides `backup` and `restore`; see [operations](operations.md) for recovery.

### Capture and relationship inspection

Before saving a finding, pipe the proposed Markdown to the capture preflight. It returns existing scoped notes, current revisions and shared-term reasons; it does not write or merge:

```powershell
@'
# Deployment finding
Verify the deployment procedure before release.
'@ | axiom-memory capture --cwd "C:/work/sample" --path "Agents/Memory/Projects/sample/deployment.md"
axiom-memory knowledge --path "Agents/Memory/Projects/sample/deployment.md"
```

The omp equivalents are `shared_memory_capture` and `shared_memory_knowledge`. MCP exposes `capture_suggestions`; writes still require `expectedRevision` and remain Agents-only. Similarity is a candidate signal, not a verified duplicate or contradiction. Inspect the source, update the original with CAS or link it; propose corrections to owner notes under `Agents/Proposals/`.

In the desktop app, **Inspect knowledge** follows explicit `supersedes` and `conflicts_with` references and shows possible overlaps. Dates are file last-updated times, not proof of when a fact became true. Unresolved references and directed cycles remain warnings. No replacement, merge or human approval is applied automatically.

### GitHub Copilot CLI

The Copilot hooks deliver the same context as the Claude Code hooks. A new session receives the owner policies for the working directory's project, and each prompt can add up to two matching excerpts from that project's notes, once per session. Sub-agents receive pointers to the owner notes instead of their text. The context is capped at 8 KiB; owner policies that do not fit are an error, not truncated. Each delivery is recorded as a `copilot` usage receipt. [Getting started](getting-started.md#github-copilot-cli) covers installation.

The `preToolUse` guard inspects shell commands and the file-edit tools (`create`, `edit`, `apply_patch` and `str_replace_editor`), and denies a call that would write inside the vault outside `Agents/`. It reads tool arguments only, so it cannot see what a script or another process writes; it is a rule, not isolation. Agents save memory through the registered `axiom` MCP server, whose tools Copilot names `axiom-search`, `axiom-read`, `axiom-write` and so on.

## Search, drafts and note history

Search uses local SQLite FTS5/BM25, with weighted title, path and content matches. It supports short terms such as `UI` and distinguishes `C++` from `C#`. When configured, local Qwen embeddings add semantic candidates, fused with lexical ranking; results carry a heading, source offset/line, passage, revision and honest match reason. Opening a result focuses its section. The app presents lexical results immediately and then hybrid results, with URL-backed mode and filters.

CLI, MCP and omp searches default to hybrid when embeddings are enabled; pass `--mode lexical` to CLI or `mode: "lexical"` to the search tool to avoid inference. Response `semantic` metadata distinguishes disabled, sleeping, incomplete and unavailable retrieval. Missing inference never silently pretends to be complete semantic search: lexical results remain usable. Read matched sources before relying on them.

Automatic owner-policy hooks never perform model inference. They may reuse persisted query/document vectors but otherwise retain lexical references; this prevents a background wake from blocking a model session or consuming GPU memory. Required owner policies always bypass ranking and remain mandatory. Embedding/index maintenance is not a usage receipt; only delivered excerpts/context count.

Capture suggestions and each note's Knowledge panel include semantic overlaps/related notes within the permitted workspace and global scope. Similarity is not agreement, contradiction, approval or proof of duplication. No note is rewritten, merged, linked or reviewed automatically. Vectors do not change owner precedence.

The command palette shows up to 20 recently opened notes for this vault in the app. These are navigation preferences, not agent-usage receipts. Missing notes are omitted.

The editor debounces local draft storage and flushes on navigation or page exit where possible. On return, explicitly recover or discard the draft. Drafts are isolated by vault and note, capped at 1 MiB of serialized data each, and include the original baseline; storage quotas or a crash before persistence can still prevent recovery. Cancel leaves a locally retained draft. Save changes the canonical file only when requested. If disk content changed, recovery blocks saving and offers comparison, copy and deliberate reload instead of overwriting it.

**Revision history** lists the versions archived before Axiom saves. Preview the difference and explicitly restore a selected version; the current content is archived first and a stale current revision is rejected. External-editor changes may not have been archived. New archives carry a content checksum; older archives are visibly unverified. Human review is separate: restoring exactly previously approved bytes may regain that revision's existing approval, but restore never edits the review ledger. Control ledgers cannot be restored through this interface.

## Usage is delivery, not understanding

Usage records supported deliveries by note path: CLI, MCP, omp, Claude and Copilot reads, excerpts and context. A receipt says what was delivered, not whether an agent understood or used it, nor that a model is currently connected. MCP clients are labeled from the identity supplied during protocol initialization when Axiom recognizes the client; unknown MCP and all CLI callers remain unidentified because they cannot be independently verified. It does not cover arbitrary direct file reads or every possible integration path. Missing or quiet history is not evidence that a note is safe to delete, and Axiom does not automatically delete notes.

### 3D graph activity

The Graph view has a 2D/3D switch and an expand button: expanded, the graph fills the main panel (the top bar and sidebar stay) and the heading, summary, workspace filters, note list and inspector step aside until you press the button again or Esc. Selection carries over, and leaving the Graph view resets it. In 3D, each visual channel means one thing, and the key in the corner says which: a note's **colour** is its workspace, its **size** is how often it was used in the **Usage in** window, and a thin **ring** around it is the agent that last read, searched, received or wrote it in the past seven days, fading as that use ages. A **burst**, the ring expanding and fading, marks activity arriving now (wider and softer for search results). Notes are frosted lanterns: a dark, slightly see-through shell with a soft rim in the workspace colour, around a glowing core that grows bigger and brighter the more the note was used. The selected note gets the strongest rim and a white outer ring, and its links brighten while the others dim. Agent writes through the CLI, MCP or omp burst in that agent's colour. Other changes to the vault, such as edits in Obsidian, burst in a neutral colour with no agent attached; saves from this window's own editor and optimizer runs do not burst.

Activity comes from a seven-day log kept beside the usage receipts: one event per delivered note (read, excerpt, context) and one per agent write, each with its time and source. Editor saves and human-approved optimizer changes are not logged, and the log does not affect usage counts or stale-note cleanup. A logging failure never fails the read or write it describes. `GET /api/activity?since=<ISO time>&until=<ISO time>` returns `events` (oldest first, the newest 5,000 when capped, with `truncated`) plus `activity`, each note's last use, which seeds the glow. It only shows activity routed through Axiom; an agent that edits or reads the vault files directly does not appear. All MCP clients share one colour.

Each harness with activity in the window (Claude, omp, the CLI, Copilot, MCP) is a fixed, labelled node with a glowing core on a ring just outside the notes; hover it for its touch count. The ring follows the bulk of the cloud, not its farthest stragglers, so a few isolated notes neither push it out nor shrink the view. It counts the last seven days at most, since that is all the log keeps. When a harness touches a note, a **beam** arcs from the harness to the note: light flows along it, a spark with a short tail travels to the note and bursts it on arrival, the harness flashes, and the beam fades a few seconds later. Writes are the brightest and widest, reads normal, and search excerpts faint and thin. Touching the same note again while its beam is lit keeps it lit, a little stronger, instead of adding another. At most 40 beams show at once, dropping the oldest. With reduced motion, a beam is a still arc that fades, with no spark or flowing light.

Each active agent also appears as a small orb shaped and coloured like its harness, flying to the notes it touches in event order, with a fading streak behind it as its trail. Live, the notes that arrive together, such as the few a prompt hook pulls into context at once, play out one after another about a fifth of a second apart: the harness sweeps its beams across them and its orb tours them in order, leaving a lit route. Only very large bursts, such as a broad search during fast replay, pulse the overflow in place. An orb fades after about 15 seconds of quiet; its next trip sets out from its harness, so separate bursts do not draw false routes between them. With reduced motion, orbs jump between notes without trails.

Each hop an orb makes also leaves a lit **path** between the two notes in the agent's colour, with light flowing in the direction of travel. The path grows with the orb, stays fully lit for about 8 seconds after it lands, then fades over about 6, so a run of hops reads as a route: newest bright, oldest faint. Walking the same hop again re-lights it a little stronger instead of adding another, and a real link between the two notes shows in the agent's colour while its path is lit. Writes are the brightest and widest, reads normal, and search excerpts faint. At most 60 paths show at once, dropping the oldest. Replay draws the same paths; with reduced motion a path appears whole and fades, with no flowing light.

The timeline under the graph replays the log for the current window (the last 24 hours, or seven days for the longer windows, since the log keeps seven days). Drag it to see the rings as of that moment, or press play at 1×, 10× or 60×; quiet stretches are skipped, and replay drives the same orbs and bursts. While you scrub or replay, live activity waits and plays when you press **Live** or the replay catches up with now.

Notes are tinted in a slightly softened version of their workspace colour from the 2D view, while agent rings keep the brightest colours. A gentle pull groups each workspace into its own region, and the biggest hubs carry name labels, shortened past 24 characters. A hub's label shows only while the hub is big enough on screen to read, and a label that would overlap a bigger hub's label is hidden until the view changes. Turning off **Note titles** hides every note label, the selected note's too, so notes are named only by their hover tooltip; harness labels always show, and the setting is remembered. Notes keep about the same size on screen whatever the vault size, and the layout spreads with the vault rather than a fixed spacing. The view opens framed on the notes and harnesses, clear of the key and the timeline, and refits when the panel resizes (window, side panel or split) unless you have turned or zoomed the camera, in which case your view stays. **Follow selected** keeps the camera on the selected note while the layout moves it.

**Cinematic** (in the 3D bar, remembered across restarts) is for leaving the graph open on a second monitor. While the view is Live, the camera slowly orbits the whole cloud, about one turn every two and a half minutes, with a gentle bob and a slight push in and out. When an agent touches notes, it eases over two or three seconds to a 3/4 view of that agent's harness and the route it is walking, and holds each shot for at least six seconds: one agent that keeps going is followed along its route, several agents take turns, and a burst such as a 40-excerpt search is a single move. About nine seconds after the last event it drifts back out to the orbit. Any camera input (drag, wheel, fly keys, F or A) or selecting a note pauses it, with a "Cinematic paused" chip, and it eases back in 15 seconds after the last input; the switch stays on. Replay keeps its own camera. With reduced motion there is no orbit and no glide: the camera holds the overview and cuts straight to each new shot, at most once every eight seconds. Cinematic renders continuously while it is moving the camera, and nothing at all while the window is hidden; with it off, the view sleeps between changes as before.

The **activity log** in the bottom-left corner lists the latest ten touches, newest at the bottom and older rows fading (in a short graph pane the oldest drop off the top, so it never covers the key): the agent's colour and name, what it did (read, searched, context for a note pulled into context, or wrote), the note in its workspace colour, wrapping to two lines if its title is long (hover for the full title and path), and how long ago. The excerpts from one search fold into one row, such as "claude searched · 12 notes", which lists its notes on hover or click; a change no agent logged reads "edited outside" (Axiom compares the file's modification time and size, so a note that was only read never shows as changed). Clicking a note selects it and flies to it, which also pauses Cinematic. It shows the same events as the beams; while replaying it shows the replayed events with their replay times instead, and returns to the live rows on Live. Screen readers hear at most one new row every ten seconds. The × hides it (remembered), and Cinematic makes it larger, to read from across a desk.

**Pop out** (in the 3D bar) opens the 3D graph of the current workspace, or of all vaults, in a window of its own, sized 1280×800 to begin with, to leave on a second monitor. It holds only the graph, with Cinematic and the activity log on by default (their switches there are separate from the main window's), a key that folds away, and the 3D bar and timeline, which appear when the pointer is over them or they have keyboard focus. It follows the same live events as the main window and only reads: double-clicking or opening a note shows it in the main window. There is one such window: popping out again focuses it, switching it to the new workspace. Closing it leaves Axiom running. In the desktop app the window may only ask the main window to show a note; in a browser it is a named pop-up window.

The 3D camera works like Maya's and keeps the horizon level. Drag (or Alt+drag) tumbles around the pivot, which is the selected note or else the graph's centre; middle-drag (or Alt+middle-drag) pans; the wheel dollies toward the pointer, and Alt+right-drag dollies too. Holding the right button flies: move the mouse to look around, W A S D to move, Q and E to go down and up, Shift to go faster, and the wheel to change the fly speed. On release, the pivot sits in front of the camera. **F** frames the selected note (or everything when nothing is selected) and **A** frames everything; with reduced motion both jump instead of gliding. Keys act only while the graph has focus or the pointer is over it, never while typing in a field, and held keys are released when the window loses focus. The **?** button in the 3D bar lists the controls.

The 3D view only draws while something changes: once the layout settles and no orb, beam, pulse, replay or camera move is running, it stops rendering until the next input, hover, resize or activity event.

**Usage in** (24 hours, 7 days or 30 days) sizes each note by how often it was used in that window, on a log scale. **Used only** hides notes with no use in the window. Counts come from `GET /api/heat?window=24h|7d|30d`: deliveries from the daily receipts, which count whole UTC days (so 24 hours covers today and yesterday), plus agent writes from the seven-day log, so writes older than seven days do not count towards 30 days.

## Clean up notes

Open **Clean up** from the dashboard, library navigation, command palette or Memory health. Choose a workspace or scan the whole vault, then inspect the category tabs:

- **Duplicates:** identical Markdown bodies after frontmatter, line-ending and surrounding blank-line normalization. Code and links are retained; different project scopes are never grouped together. Matching bodies do not establish matching metadata or authority.
- **Merge suggestions:** lexical content/subject overlap, plus optional local Qwen document-vector similarity within the same project. Cards distinguish lexical, semantic and combined evidence, including the actual best-matching content passages. These are review-only hints: no Trash action is offered, and a merge hint alone cannot authorize cleanup deletion. Shared import provenance, link destinations and heading-only chunks are excluded from semantic comparison; already-linked index/detail pairs are not treated as redundant. Cosine similarity is not a probability, agreement check or proof that merging is safe.
- **Empty:** no substantive body beyond an optional initial title. Code-only and link-only notes are not empty.
- **Stale:** the existing usage tracker has sufficient observed history to classify the note. A fresh tracker, old modification date alone or absent receipts cannot establish staleness.

Use **Review suggestion** to inspect rendered sources and optional Markdown source, then choose **Approve**, **Reject** or **Undecided**. Approval requires every source to load at the scanned revision; changed/missing sources block approval and require a rescan. Add instructions and optionally choose a preferred destination. The decision filter and progress counts help work through the queue. These decisions are local to the desktop app, isolated by vault and source revisions, and do not edit notes or mark their contents reviewed. Storage failure is reported; session-only decisions can still be exported. Re-scan after a reload to recover decisions for unchanged candidates. To combine decisions made in separate workspaces, scan **All workspaces** before export.

**Copy JSON handoff** exports all candidates in the current completed scan with decisions, instructions, preferred destinations, source paths/revisions and measured evidence. The selectable JSON and **Download JSON** are fallbacks when clipboard access is unavailable. Only approved agent-owned merge/duplicate suggestions have `execution: "agent-merge"`; suggestions involving Owner/control notes have `execution: "human-proposal"`, and rejected/undecided/other categories have no execution authorization. The brief requires verifying the vault ID, re-reading full sources, stopping on changed revisions, preserving provenance and disagreements, and no automatic deletion or review-ledger changes. An approval is permission to evaluate a merge, not proof that it is appropriate. Embeddings supply comparison evidence, not generated reasoning or a merged draft. Exported private paths, excerpts and user instructions must only be shared with a trusted agent; handing them to a cloud model is not local-only processing.

**Prepare AI analysis pack** is a separate, self-contained JSON export for a model that cannot access the vault. It includes every proposal in the current completed scan, regardless of category/decision display filters or prior approval, plus each full source note once. Source paths/revisions, measured evidence, existing decisions, optional instructions/destination, scan limitations and a task brief travel together. The brief asks for reasoned recommendations, conflicts, questions and considered Markdown drafts; every suggestion is marked `execution: "analysis-only"` with no edit/deletion authority. Rejected decisions are preserved rather than silently reinstated. Linked notes outside the candidate sources are not included, so the model must identify missing context.

Use **Copy AI pack** or **Download AI pack** (`axiom-cleanup-analysis.json`); selectable JSON remains available when clipboard permission is denied. Full sources are read locally and checked against the scanned revisions; a changed/missing source aborts the export instead of returning a partial pack. Preparation can be cancelled. Rescanning, changing workspace or changing decisions invalidates a prepared pack. The complete JSON is bounded to 8 MiB and 1,000 unique sources, with explicit failure rather than silent truncation; choose a workspace for a smaller pack and check the receiving model's context limit. Nothing is uploaded automatically. Unlike the compact handoff, this file contains full private Markdown: sending it to a cloud model sends those notes to that provider. Any later application still requires current vault policies/revisions and human-only handling of Owner notes.

After preparing a pack, **Copy prompt** copies the companion instructions to paste beside the uploaded/pasted JSON. The prompt is also included as `suggestedPrompt` in the file. It asks the receiving model to assess every candidate from full sources, reconcile overlapping suggestions, preserve decisions/provenance/disagreements, and return finished Markdown drafts in the requested JSON response. It explicitly requires identifying unreviewed candidates if context/output capacity is insufficient. A selectable prompt provides the clipboard-denial fallback; no source writes or new execution authority are introduced.

Scanning does not change canonical notes, approve findings or record fake deliveries. It may maintain the existing derivative usage inventory/retention state. **Include semantic comparison** is checked by default: an explicit scan first shows lexical results, then compares document vectors when embeddings are configured. Missing vectors can load the pinned local model; uncheck the option for a lexical-only scan. Complete matching cached vectors can be compared without contacting Ollama, even while it is unavailable. Provider failure preserves lexical results and an explicit unavailable status; partial or cancelled comparison is never presented as an exhaustive clean bill of health. Changing workspace aborts the old request. Canonical revisions and relationships are checked again before semantic evidence is returned.

Lexical comparison shares its 5,000-pair budget round-robin across workspaces rather than consuming it alphabetically in the first large workspace. Coverage lists inspected/possible pairs per workspace. Lexical hints examine at most 300 substantive active notes per project, 4,000 normalized content terms per note and 200 suggestions globally. Semantic comparison separately bounds input inspection to 20,000 entries, admits at most 2,000 notes/32 MiB of content, compares up to 16 content chunks per note and 16,000 total chunks, limits work to 200,000 chunk comparisons and returns at most 200 pairs. It uses a 0.65 cosine cutoff for candidate discovery, not a merge-confidence score. Coverage/status identifies omitted long-note content, missing vectors and other limits. Narrow the workspace when coverage is partial. Exact-body duplicate detection is not truncated by merge limits. The screen also shows insufficient usage history and tracking start time; semantic similarity does not establish staleness.

Nothing is preselected. **Move to Trash** confirms one eligible note at a time and uses the existing reversible Trash workflow. Cleanup removal is blocked for owner/control notes, pins, resolved incoming links, human review history and decision/proposal/handover/replacement/conflict provenance. Historical material is retained for inspection rather than silently purged. At confirmation, Axiom reloads the configuration, rescans eligibility and checks the canonical revision; a changed, newly protected or no-longer-eligible note produces a conflict instead of deletion. Inspect, cancel and rescan when this happens. Arbitrary external file writers are not covered by an OS-level multi-file transaction.

Restore a removed note from **Trash**. Cleanup does not automatically merge text, rewrite links, transfer metadata, permanently purge notes or edit the human review ledger. These are human workflows, never an agent workaround for owner-note restrictions.

### Memory Optimizer reports

Under **Clean up → Memory Optimizer**, use **Run history** to inspect reports from the app or CLI, including proposed changes from a preview. Reopen **Clean up** to load reports saved by the CLI. Preview reports show action summaries and reasons, not full edits, and cannot be applied from history. Starting a live run asks the model to generate a new plan.
