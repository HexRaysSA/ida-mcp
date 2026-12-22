# IDA MCP architecture

IDA MCP is an adapter over the protocol-agnostic
[`ida-nexus`](https://github.com/HexRaysSA/ida-nexus) library. Nexus owns IDA
process discovery, authenticated database services, leases, workers, and Python
execution. This repository owns the model-facing MCP protocol, semantic tracing,
agent transcript correlation, dashboard, and support-log archives.

```text
agent / MCP client
        │
        ├─ stdio or Streamable HTTP
        │
    ida_mcp.mcp
        │
        ├─ semantic trace ──> <mcp-state>/sessions/<server-id>.jsonl
        │
        └─ ida_nexus.DatabaseManager
                    │
                    └─ DatabaseHandle lease ──> GUI, idalib or idat worker
```

## Commands

The `ida-mcp` entry point requires one subcommand:

| Command | Responsibility |
|---|---|
| `stdio` | Serve MCP on stdin/stdout until the peer disconnects. |
| `http` | Serve Streamable HTTP in the foreground. |
| `dashboard` | Render semantic traces and linked agent transcripts. |
| `logs` | Build a validated support ZIP from traces, transcripts, and Nexus worker logs. |
| `hook` | Correlate one Claude, Codex, or Copilot hook event with an IDA MCP tool call. |

The CLI imports command implementations lazily. Dashboard, log, and hook
operations therefore do not initialize the MCP server or database manager.

Agent servers and hooks reuse a non-editable uv environment per release. This
keeps warm starts fast and lets a new release install alongside a running one
without replacing its locked `ida-mcp.exe` on Windows. The version bump updates
`agent.env` and the manifests together. Launchers running in the plugin root
load `agent.env`; servers using `--project` set `UV_PROJECT_ENVIRONMENT`
directly to preserve the caller's working directory. Paths are relative to the
plugin root except on Antigravity, which uses its writable plugin data folder.
Old `.venvs/<version>` directories can be removed after their sessions and
workers exit. The development `.venv` is separate.

The Pi/OMP extensions register tools during `session_start`; the OpenCode v2
plugin registers them in a server-side tool transform during setup. All three
use the packaged `ida_mcp/mcp_metadata.json` schema. The shared bridge imports the MCP SDK and starts
the server lazily on the first tool execution, then lists live tools to retain
SDK output validation. The packaged schema is also the live metadata test's
golden snapshot; intentional metadata changes regenerate it with
`IDA_MCP_UPDATE_SNAPSHOTS=1 uv run pytest tests/test_tool_metadata.py`.

OpenCode holds a separate bridge per chat session ID, even within one project.
The terminal UI calls the server plugin via RPC: `/ida status` is passive and
`/ida check` starts the same session client and verifies the live catalog.
Session deletion, moving out of the location, and plugin unload release the client.

## Tool and database model

The process-wide ZeroMCP server exposes six tools:

- `open_database(path, set_current=True)`
- `execute_python(code, instance_id=None, timeout=360)`
- `reference(query, instance_id=None)`
- `list_databases()`
- `save_database(instance_id=None)`
- `close_database(instance_id=None)`

`DatabaseManager` keeps MCP-local instance IDs and one lease for each attached
Nexus database. Separate MCP server processes retain independent leases. Closing
one MCP handle never closes a GUI database or another client's lease.

`reference` searches the selected or current IDA interpreter's API and plugin
documents. Without a current database, Nexus uses its default reference snapshot.
It does not run code in the agent's Python namespace or wait for autoanalysis.

`execute_python` resolves the target once, waits for initial autoanalysis, and
then performs persistent lease-scoped execution. MCP cancellation sends a
request-owned Nexus cancellation operation and waits for the IDA operation to
unwind before abandoning the MCP response. A failed mutating request is never
retried because it may already have executed.

Stdio EOF, SIGINT, SIGTERM, normal interpreter exit, and explicit HTTP shutdown
release the process's handles. Nexus performs final managed-worker save and
shutdown when the last lease disappears.

## Semantic tracing

One schema-1 JSONL trace is created lazily on the first tool call. Lifecycle-only
connections leave no file. Records emitted before that first call are buffered
until it arrives, including across shutdown, so a tool call that completes after
stdio EOF still writes the `mcp_started` record that correlation depends on.
Every record contains a timestamp, MCP server ID, process ID, and event. Tool calls and outcomes are paired with a `call_id`, and
database lifecycle events emitted during a call inherit that ID.

The trace location is owned by ida-mcp, independent of ida-nexus's own state:

```text
<IDA_MCP_STATE_DIR>/sessions/<mcp-server-id>.jsonl
```

When `IDA_MCP_STATE_DIR` is unset, this resolves to `<IDAUSR>/mcp/sessions`.
Sessions previously lived under ida-nexus's own state directory
(`<IDA_NEXUS_STATE_DIR>/sessions`, normally `<IDAUSR>/nexus/sessions`);
`ida-mcp dashboard` and `ida-mcp logs` still read that legacy location too,
joined with the current one, unless `--sessions-dir` or `--archive` narrows
the search to a single directory.

Agent hosts start the MCP server without the user's shell environment, so
the agent plugin manifests forward an explicit allowlist
(`MCP_ENVIRONMENT_VARIABLES`): the state and ID variables above, `IDAUSR`,
`IDAPYTHON_VENV_EXECUTABLE` so the `idat` workers Nexus starts use the IDA
Python that hcli configured, and `IDA_NEXUS_IDALIB_ONLY` for operators who
keep workers in the client's idalib. Empty forwarded values are unset again
at startup.

`IDA_MCP_ID` supplies an optional trusted process-level correlation ID.
Transcript paths are carried out-of-band or in MCP request metadata using the
`<agent-kind>_session_path` convention, without rewriting tool arguments or
emitting `permissionDecision: "allow"`:
- Pi and OMP pass `<agent>_session_path` directly in MCP JSON-RPC `params._meta`.
- OpenCode passes `ai.opencode/sessionID` in `params._meta`. The dashboard
  and support archive resolve this ID via `opencode session export` when a
  transcript is requested. An archived transcript is readable offline.
- Antigravity passes `antigravity.google/artifacts_dir` natively in `params._meta`,
  from which the server derives `antigravity_session_path`
  (`<artifacts_dir>/.system_generated/logs/transcript_full.jsonl`) without a hook.
- Copilot uses a `preMcpToolCall` hook returning `metaToUse` to set
  `copilot_session_path` directly in `params._meta`.
- Claude and Codex use silent `PreToolUse` hooks that write a short-lived
  handoff file under `<IDA_MCP_STATE_DIR>/hook-links/` keyed by `tool_use_id`;
  the server consumes it via `params._meta["claudecode/toolUseId"]` (Claude) or
  `params._meta["callId"]` (Codex, which also carries `cwd` for resolving
  relative `open_database` paths).

Only the session-path key matching the configured `--agent` is retained; without
an agent, no session-path keys are retained. Other metadata is preserved.

Unexpected database disconnection is recorded at warning level. Stdio also
receives a best-effort MCP logging notification under `ida_mcp.database`;
Streamable HTTP tracing remains available even where transport logging is not.

## Dashboard and archives

The stdlib-only dashboard reads local schema-1 traces or a validated support
archive. It correlates tool calls with results, renders Python execution and
errors, tracks database targets, and interleaves supported Claude, Codex,
Copilot, Antigravity, Pi, and OMP transcript events. The dashboard and exporter follow only
`<agent-kind>_session_path` references matching the agent in the trace's first
`mcp_started` record. Without a recorded agent, neither follows transcript paths.
This check also applies to existing traces.

The sortable **Task time** column after Cost estimates LLM/tool wall time from
linked transcripts: each user prompt through its last recorded assistant or tool
activity, excluding gaps before the next prompt. Tool-result messages are not
new user turns. Intervals use the same session attribution window as cost, and
overlapping intervals count only once. Missing timing data is shown as `—`, not
replaced by MCP session duration. This is an estimate, not instrumented compute
time: approval waits and network overhead within a turn may still be included;
in-progress turns count only through their latest recorded activity. Session
details retain elapsed Duration and show estimated Task time separately.

`ida-mcp logs` writes an `ida-mcp-logs` schema-1 ZIP with
`ida-mcp-logs.json` as its table of contents. Collecting the local sessions
directory archives the same traces the dashboard shows and skips lifecycle-only
ones; an explicitly named session file is always archived. The TOC contains checksums,
original-to-archive mappings, per-session transcript references, and missing
references. Nexus operational logs under `<nexus-state>/logs` are included as
supporting diagnostics but remain produced and owned by Nexus.

Archive extraction rejects duplicate or unsafe member names, validates sizes
and hashes, and exposes files through a private temporary directory. Missing
archive references are never resolved against the receiving machine's
filesystem.

## Embedding API

Applications can import `serve_http`, `serve_stdio`, `stop_http_server`, and
`tool` from `ida_mcp.mcp`. `serve_http` accepts a `DatabaseManager` subclass and
constructor arguments, allowing cloud or hub applications to customize database
resolution while retaining the official tools, tracing, cancellation, and
shutdown behavior.

The MCP package has direct dependencies on ZeroMCP and `packaging`. IDA Nexus
has no dependency on this package or on ZeroMCP.
