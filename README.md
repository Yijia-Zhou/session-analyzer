# Session Analyzer

[中文说明](README.zh-CN.md)

**Local session history viewer for Codex, Claude Code, and DeepSeek Harness.**

**See what your AI did and how it did it.** Tool calls and long outputs can bury the conversation and make individual operations hard to review. Session Analyzer keeps messages and tool activity readable together, with commands, file changes, and results you can open in context. Browse and search earlier sessions by project when you need to find the work first.

Session Analyzer reads existing transcripts locally, without modifying or uploading their contents. Review the saved history of a current or past session in your browser.

[Quick Start](#quick-start) · [Read a session](#review-what-happened-in-a-session) · [Inspect an operation](#inspect-how-a-concrete-operation-was-performed) · [Search history](#find-an-older-session-and-continue-reading)

![Session Analyzer with project sessions on the left, readable work in the middle, and command details on the right](https://raw.githubusercontent.com/Yijia-Zhou/session-analyzer/v0.2.1/docs/assets/readme/session-analyzer-overview.png)

Keep the surrounding work in view while checking a specific operation. All demonstrations below use synthetic Codex transcripts.

## Quick Start

With **Node.js 24** (recommended) and npm installed, run the command below, replacing `<…>` with one of the listed sources:

```text
npx session-analyzer@0.2.1 --source <codex|claude-code|deepseek-harness>
```

See the [release record](https://github.com/Yijia-Zhou/session-analyzer/releases/tag/v0.2.1) for this version's changes.

Open [localhost:17890](http://127.0.0.1:17890/), choose a project, and wait for indexing. Then open a session from the left panel to start reading.

Optional: add `--repo "<path-to-project>"` to select the project whose history you want to read.

Prefer help with setup? [Let an agent start it for you](#let-an-agent-start-it-for-you).

## Review what happened in a session

In the example below, the agent changes two files, encounters a failed test, applies a follow-up patch, and reruns the test. Read messages and tool activity in order in the default **Timeline**, folding output and opening details as needed.

![Folded Timeline keeps messages and tool activity readable in a tool-heavy synthetic session](https://raw.githubusercontent.com/Yijia-Zhou/session-analyzer/v0.2.1/docs/assets/readme/session-reading-timeline.png)

When tool calls get noisy, switch to **Trajectory** to review the same conversation and tool activity in a compact view. Expand a tool group to inspect individual operations; use the sequence overview to navigate.

![The same session segment in Trajectory, with readable messages and compact, expandable tool activity](https://raw.githubusercontent.com/Yijia-Zhou/session-analyzer/v0.2.1/docs/assets/readme/session-reading-trajectory.png)

Both views show currently loaded events; load more to continue through a long session.

## Inspect how a concrete operation was performed

To check a particular change or failed command, expand its event in **Timeline**, or select the operation in **Trajectory**. Timeline shows command output and highlighted changes within the event, with supporting details on the right; Trajectory opens the selected operation's details on the right. Inspect what was requested and returned while keeping the surrounding work in view.

![An expanded Timeline patch shows highlighted changes in the center, with its result, files, and source information on the right](https://raw.githubusercontent.com/Yijia-Zhou/session-analyzer/v0.2.1/docs/assets/readme/operation-detail.png)

Read what was requested, what changed, and what the tool returned, then continue through the session. **Protocol layer** exposes supporting runtime records. **Raw records** and an event's Raw References let you check the original transcript entries when structured detail is insufficient.

## Find an older session and continue reading

Remember a filename, command, or phrase but not the session? Click the **session** scope pill beside search, choose **Entire project**, and search messages, commands, file paths, and outputs. Open a match to reach the other session and its matching event, then read the surrounding work.

![Starting in one session, searching the entire project, and opening a match in another session to resume reading](https://raw.githubusercontent.com/Yijia-Zhou/session-analyzer/v0.2.1/docs/assets/readme/project-search-and-read.gif)

The demonstration starts in session A, searches for `npm test -- project-switch`, and finds the command in session B. It ends at B's matching operation and context. For your own history, use a filename, command, or phrase you remember. Search is case-insensitive plain text; separate file, type, and status filters narrow results. Text such as `status:failed` is searched literally.

## More context when you need it

- **Related sessions:** follow supported review, subagent, and fork relationships, inspect inherited context, and return to the parent session. Availability follows each source's recorded relationships.
- **Code Mode:** inspect supported operations inside tool orchestration through structured requests and results. Coverage depends on the source and recorded evidence.
- **Codex token and cache observations:** inspect per-request token accounting and conservatively inferred drops in cache reuse, with supporting Protocol evidence. These do not establish cache expiry or server-side cache state.

![A synthetic Codex subagent session shows inherited context and navigation back to its parent](https://raw.githubusercontent.com/Yijia-Zhou/session-analyzer/v0.2.1/docs/assets/readme/derived-session-provenance.gif)

This Codex subagent example demonstrates inherited-context navigation for a delegated documentation task. See [source support and boundaries](https://github.com/Yijia-Zhou/session-analyzer/blob/v0.2.1/docs/design-docs/transcript-source-adapters.md) for differences between sources.

## Sources and requirements

| Source | Default transcript root | Custom-root option |
| --- | --- | --- |
| Codex (default) | `~/.codex` | `--codex-home` |
| Claude Code | `~/.claude` | `--claude-home` |
| DeepSeek Harness | `~/.dsh/sessions` | `--dsh-home` |

Pass the relevant option followed by your transcript root. For DeepSeek Harness, this is the sessions persistence directory. You can also switch source or edit roots in the project chooser without restarting. Only the active source is scanned; there is no mixed-source index.

Claude Code and DeepSeek Harness evolve rapidly; v0.2.1 reflects transcript formats verified at release time, and newer upstream events may not yet have dedicated support.

The installed CLI supports Node.js LTS releases starting at **22**, with **24 recommended**, and npm for installation. Codex `.jsonl.zst` and DeepSeek `session.jsonl.zstd` need Node's built-in Zstandard API, available in Node 22 from **22.15.0**, subject to the actual capability check. Uncompressed Codex `.jsonl` and DeepSeek `session.jsonl` remain readable without it. [Source development](https://github.com/Yijia-Zhou/session-analyzer/blob/v0.2.1/docs/development.md) has a separate, stricter Node/npm policy.

Current-session reading uses persisted history; it does not promise live monitoring or automatic refresh. The views present recorded operations and results without inferring hidden reasoning or causal relationships.

Claude Code external `tool-results/*` payloads are not loaded or searched. Unrecognized events in supported formats retain Protocol/Raw fallback, but not every event has a dedicated renderer. Unsupported DeepSeek format versions are skipped with diagnostics.

The server binds to `127.0.0.1` by default. Exposing it beyond localhost with `--host` can let other machines read transcripts accessible to the process. The supported v0.2 interface is the CLI; internal HTTP APIs are version-specific.

## Questions and troubleshooting

**No projects or sessions?** Check the selected source, transcript root, and project path, then clear filters. Zero matches do not establish that no history exists. See [troubleshooting](https://github.com/Yijia-Zhou/session-analyzer/blob/v0.2.1/docs/usage/troubleshooting.md).

**The page opens, but is my history ready?** Wait for indexing and check the session count and diagnostics. A reachable page only proves HTTP readiness; readable sessions may coexist with skipped artifacts. The [agent guide](https://github.com/Yijia-Zhou/session-analyzer/blob/v0.2.1/docs/usage/agent-quickstart.md) distinguishes these outcomes.

**Large history or indexing failure?** Try normal indexing first. See [diagnostics and memory recovery](https://github.com/Yijia-Zhou/session-analyzer/blob/v0.2.1/docs/usage/troubleshooting.md) for aggregate logging and temporary heap changes only after a relevant failure.

## Let an agent start it for you

Copy this request and fill in your project and source:

```text
Start Session Analyzer locally for me: https://github.com/Yijia-Zhou/session-analyzer
Project: <project path>
Transcript source: <Codex / Claude Code / DeepSeek Harness>
Choose a version that supports this source and follow its README and linked
startup guide. Verify indexing and open a session to check that it is readable.
Report the local URL, actual version, session count, and any diagnostics.
```

The [online startup and verification guide](https://github.com/Yijia-Zhou/session-analyzer/blob/v0.2.1/docs/usage/agent-quickstart.md) covers version selection, configuration, and actual reading checks. Usage guides are online documentation and are not promised inside the npm package.

## Native pi sessions in this checkout

Native pi support is new source-checkout functionality; the published `session-analyzer@0.2.1` command above does **not** include it. After [source setup and build](docs/development.md), run:

```sh
npm run dev -- --source pi --repo /path/to/project --pi-home /path/to/pi/agent
```

`--pi-home` is the agent directory containing `sessions/`, not the sessions directory itself. Its default is `PI_CODING_AGENT_DIR` when set, otherwise `~/.pi/agent`. Choose **pi** in the project chooser to switch sources.

The adapter reads native session version **3**, verified against pi **1.4.0**, without opening or migrating sessions through pi. Each root-to-leaf branch is a separate selectable Session with its tip ID in the title. Shared history appears in each containing branch, so counts and search hits are per branch, not per file. Extending a branch changes its identity when you rebuild the index. Unsupported versions are skipped with diagnostics; invalid trees retain Protocol/Raw fallback. See [pi support and limitations](docs/design-docs/pi-native-sessions.md).

## Native Qoder sessions in this checkout

After [source setup](docs/development.md), select **Qoder** in the project chooser or run:

```sh
npm run dev -- --source qoder --repo /path/to/project --qoder-home /path/to/.qoder-cn
```

The root contains `projects/` and defaults to `~/.qoder-cn`. Native messages, thinking, tool results, child Sessions and saved inline images are readable through the existing views. This is source-checkout functionality; see [coverage and real-case gaps](docs/design-docs/qoder-native-sessions.md).

For the standard Qoder CN Windows home or its WSL mount, the web server and `history serve` automatically try the desktop title database in the same Windows profile. Use `--qoder-desktop-db /path/to/main.sqlite` for a custom location. If the default file is absent, titles fall back to JSONL. Explicit JSONL custom titles retain priority, and desktop renames appear after project reindex. See the [Qoder startup guide](docs/usage/agent-quickstart.md#native-qoder-in-this-checkout--此-checkout-的原生-qoder) for the default paths and how to disable desktop titles.

## Native WorkBuddy / CodeBuddy sessions in this checkout

After [source setup](docs/development.md), run:

```sh
npm run dev -- --source workbuddy --repo /path/to/project --workbuddy-home /path/to/config-root
```

Select **WorkBuddy / CodeBuddy** in the project chooser to configure the same source. The root contains `projects/`; the default is `CODEBUDDY_CONFIG_DIR` or `~/.codebuddy`. This checkout targets the native JSONL engine format shipped with CodeBuddy **2.179.0**, not `--output-format stream-json` output or every WorkBuddy desktop database/export. Reading recorded history needs no Buddy installation, account, API key or model connection. See [coverage and limitations](docs/design-docs/workbuddy-native-sessions.md). The published `session-analyzer@0.2.1` examples above do **not** include this source.

## Native OpenCode sessions in this checkout

OpenCode native SQLite history is available in the source checkout, with layouts verified against **2.0.27**, **2.1.4**, **2.2.0**, **2.2.2**, **2.4.6**, **2.5.1**, **2.6.4–2.6.7**, and **2.7.0**. Use the development checkout to run the command below. [Source setup and build](docs/development.md)

```sh
npm run dev -- --source opencode --repo /path/to/project --opencode-home /path/to/opencode.db
```

`--opencode-home` accepts a database file or its data directory. Choose **OpenCode** in the project chooser to configure this source. Reading history does not require the OpenCode CLI, `export`, a model service or an API key. Each indexed revision captures immutable source data, so search, Detail and Raw read the same content even if OpenCode later updates it. Refresh captures a replacement; failed refreshes preserve a still-valid previous revision and report the failure. See [OpenCode support, runtime requirements and limitations](docs/design-docs/opencode-native-sessions.md).

## Native Antigravity sessions in this checkout

After [source setup](docs/development.md), select **Antigravity** in the project chooser or run:

```sh
npm run dev -- --source antigravity --repo /path/to/project --antigravity-home /path/to/.gemini/antigravity-cli
```

The root contains `brain/` and `conversation_summaries.db` (default `~/.gemini/antigravity-cli`). The adapter reads plaintext `transcript_full.jsonl` (falling back to compact `transcript.jsonl`), captures workspace, title, and subagent metadata from a private read-only SQLite snapshot (without reading `conversations_fts` or Protobuf BLOBs), and falls back to optional `annotations/<id>.pbtxt` titles when the database title is empty. Messages, reasoning, tools, parallel-batch `event_refs`, and confirmed subagent links use the existing views. This is source-checkout functionality; see [Antigravity coverage and open empirical gaps](docs/design-docs/antigravity-native-sessions.md).

## Development and contribution

The source checkout also provides a read-only `history` interface for agents: bounded event search, context windows and verifiable evidence reads in a dedicated project/source instance. `history open --ref <returned-reference>` hands a selected event to a viewer bound to the same snapshot; add `--no-browser` to return a link for inspection. This is new development functionality, not a claim about the published `0.2.1` command. See the [history guide](docs/usage/history-retrieval.md) and [packaged retrieval skill](skills/history-retrieval/SKILL.md).

See [development setup, checks, and repository layout](https://github.com/Yijia-Zhou/session-analyzer/blob/v0.2.1/docs/development.md), the [documentation index](https://github.com/Yijia-Zhou/session-analyzer/blob/v0.2.1/docs/README.md), [architecture](https://github.com/Yijia-Zhou/session-analyzer/blob/v0.2.1/docs/design-docs/logical-event-timeline.md), and [performance](https://github.com/Yijia-Zhou/session-analyzer/blob/v0.2.1/docs/design-docs/timeline-loading-and-rendering-performance.md). For issues, include the version, source, and reproduction steps; use synthetic or redacted transcripts in public reports.

BSD 3-Clause. See [LICENSE](https://github.com/Yijia-Zhou/session-analyzer/blob/v0.2.1/LICENSE).
