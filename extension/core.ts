// Host-neutral half of the agent extensions: the MCP server process,
// its lazy startup and shutdown, and the conversion of MCP results.
import { mkdtemp, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { ListToolsResult } from "@modelcontextprotocol/sdk/types.js";

const PACKAGE_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const PACKAGE_VERSION = (
  createRequire(import.meta.url)("../package.json") as { version: string }
).version;
const METADATA = createRequire(import.meta.url)(
  "../ida_mcp/mcp_metadata.json",
) as {
  "tools/list": ListToolsResult;
};
// The MCP SDK requires a request timer. Use Node's largest reliable delay so
// the host does not impose a meaningful operation cutoff; backends enforce
// their own operation-specific timeouts.
const CALL_TIMEOUT_MS = 2_147_483_647;
const STDERR_CAPTURE_MAX_CHARS = 1024 * 1024;
export const MAX_OUTPUT_LINES = 2000;
export const MAX_OUTPUT_BYTES = 50 * 1024;
// Checked against ida_mcp.mcp.MCP_ENVIRONMENT_VARIABLES by tests/test_package.py.
const MCP_ENVIRONMENT_VARIABLES = [
  "IDA_MCP_ID",
  "IDAUSR",
  "IDAPYTHON_VENV_EXECUTABLE",
  "IDA_NEXUS_IDALIB_ONLY",
  "IDA_NEXUS_STATE_DIR",
  "IDA_MCP_STATE_DIR",
  "IDA_MCP_IDLE_TIMEOUT",
] as const;

export type IdaAgent = "pi" | "omp" | "opencode";
export type IdaStatus = "starting" | "ready" | "error";

export type IdaContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export interface IdaToolResult {
  content: IdaContent[];
  details: { fullOutputPath?: string };
}

/** The part of a host's tool execution context the MCP bridge reads. */
export interface IdaToolContext {
  cwd: string;
  sessionManager?: { getSessionFile(): string | undefined };
  sessionID?: string;
}

export interface IdaTool {
  /** Name registered with the host: the MCP name behind an `ida_` prefix. */
  name: string;
  mcpName: string;
  label: string;
  description: string;
  /** JSON Schema of the arguments, as the MCP server declares it. */
  parameters: ListToolsResult["tools"][number]["inputSchema"];
}

/** The server's tools, known before it starts from the packaged metadata. */
export const IDA_TOOLS: readonly IdaTool[] = METADATA["tools/list"].tools.map(
  (tool) => ({
    name: tool.name.startsWith("ida_") ? tool.name : `ida_${tool.name}`,
    mcpName: tool.name,
    // The SDK negotiates 2025-11-25, where the title is top level;
    // annotations.title is the pre-2025-06-18 location.
    label: tool.title ?? tool.annotations?.title ?? `IDA ${tool.name}`,
    description:
      tool.description ?? `Call the Hex-Rays IDA MCP ${tool.name} tool`,
    parameters: tool.inputSchema,
  }),
);

/**
 * Keep the leading whole lines of `text` that fit both limits. A first line
 * that alone exceeds the byte limit is cut inside the line instead.
 */
export function truncateOutput(
  text: string,
  maxLines = MAX_OUTPUT_LINES,
  maxBytes = MAX_OUTPUT_BYTES,
): { content: string; truncated: boolean } {
  const lines = text.split("\n");
  if (lines.length <= maxLines && Buffer.byteLength(text, "utf8") <= maxBytes)
    return { content: text, truncated: false };

  const kept: string[] = [];
  let bytes = 0;
  for (const line of lines.slice(0, maxLines)) {
    const lineBytes = Buffer.byteLength(line, "utf8") + (kept.length ? 1 : 0);
    if (bytes + lineBytes > maxBytes) break;
    kept.push(line);
    bytes += lineBytes;
  }
  if (kept.length > 0) return { content: kept.join("\n"), truncated: true };

  // Cut the oversized first line; drop a character split by the byte cut.
  const head = Buffer.from(lines[0], "utf8")
    .subarray(0, maxBytes)
    .toString("utf8");
  return { content: head.replace(/�+$/, ""), truncated: true };
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

async function saveStartupLog(output: string): Promise<string | undefined> {
  if (!output.trim()) return undefined;

  try {
    const dir = await mkdtemp(join(tmpdir(), "pi-ida-mcp-startup-"));
    const path = join(dir, "stderr.log");
    await writeFile(path, output, "utf8");
    return path;
  } catch {
    return undefined;
  }
}

export interface IdaMcpOptions<Ctx extends IdaToolContext> {
  agent: IdaAgent;
  /** Report the server's connection state in the host's own UI. */
  showStatus(ctx: Ctx, state: IdaStatus, details: string[]): void;
}

export interface IdaMcp<Ctx extends IdaToolContext> {
  /** Begin a host session. False when one is already running. */
  startSession(): boolean;
  /** Connect and discover tools without invoking an IDA operation. */
  check(ctx: Ctx): Promise<void>;
  /** Call a tool, starting the server on the session's first call. */
  call(
    tool: IdaTool,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onProgress: ((text: string) => void) | undefined,
    ctx: Ctx,
  ): Promise<IdaToolResult>;
  /** End the session and close its server, if one was started. */
  endSession(): Promise<void>;
}

export function createIdaMcp<Ctx extends IdaToolContext>({
  agent,
  showStatus,
}: IdaMcpOptions<Ctx>): IdaMcp<Ctx> {
  const sessionPathField = `${agent}_session_path`;
  let client: Client | undefined;
  let startupPromise: Promise<Client> | undefined;
  let ready = false;
  let session: object | undefined;

  const readyDetails = (
    connected: Client,
    catalog: ListToolsResult,
  ): string[] => {
    if (agent !== "opencode") return [];
    const names = new Set(catalog.tools.map(({ name }) => name));
    const missing = IDA_TOOLS.filter(({ mcpName }) => !names.has(mcpName));
    if (missing.length) {
      throw new Error(
        `Server is missing tools: ${missing.map(({ mcpName }) => mcpName).join(", ")}`,
      );
    }
    return [
      `Server ${connected.getServerVersion()?.version ?? "unknown"}, ${names.size} tools`,
    ];
  };

  const startMcp = async (ctx: Ctx): Promise<Client> => {
    const currentSession = session;
    let next: Client | undefined;
    let capturedStderr = "";
    let captureStderr = true;
    showStatus(ctx, "starting", []);
    try {
      const [{ Client }, { StdioClientTransport }] = await Promise.all([
        import("@modelcontextprotocol/sdk/client/index.js"),
        import("@modelcontextprotocol/sdk/client/stdio.js"),
      ]);
      if (!currentSession || session !== currentSession)
        throw new Error("The Hex-Rays IDA MCP session ended during startup");
      next = new Client({ name: "ida", version: PACKAGE_VERSION });
      client = next;
      const env: Record<string, string> = {};
      for (const name of MCP_ENVIRONMENT_VARIABLES) {
        const value = process.env[name];
        if (value) env[name] = value;
      }
      const transport = new StdioClientTransport({
        command: "uv",
        // Reuse the release's environment without replacing a running server.
        args: [
          "run",
          "--no-dev",
          "--no-editable",
          "--env-file",
          "agent.env",
          "ida-mcp",
          "stdio",
          `--agent=${agent}`,
        ],
        cwd: PACKAGE_ROOT,
        stderr: "pipe",
        env,
      });

      transport.stderr?.on("data", (chunk: unknown) => {
        if (!captureStderr) return;
        const text = Buffer.isBuffer(chunk)
          ? chunk.toString("utf8")
          : String(chunk);
        capturedStderr = (capturedStderr + text).slice(
          -STDERR_CAPTURE_MAX_CHARS,
        );
      });

      await next.connect(transport);
      // Discovery also installs the SDK's structured-output validators.
      const catalog = await next.listTools();
      if (session !== currentSession || client !== next)
        throw new Error("The Hex-Rays IDA MCP session ended during startup");
      captureStderr = false;
      capturedStderr = "";
      const details = readyDetails(next, catalog);
      if (agent === "opencode") {
        const connected = next;
        connected.onclose = () => {
          if (client !== connected) return;
          client = undefined;
          startupPromise = undefined;
          ready = false;
          showStatus(ctx, "error", [
            "Server disconnected. Run /ida check to reconnect.",
          ]);
        };
      }
      ready = true;
      showStatus(ctx, "ready", details);
      return next;
    } catch (error) {
      if (client === next) client = undefined;
      await next?.close().catch(() => undefined);
      if (session === currentSession) {
        const message = error instanceof Error ? error.message : String(error);
        const logContents = `Hex-Rays IDA MCP failed to start: ${message}\n${capturedStderr ? `\n${capturedStderr}` : ""}`;
        const logPath = await saveStartupLog(logContents);
        if (session === currentSession) {
          startupPromise = undefined;
          showStatus(ctx, "error", [
            message,
            ...(logPath ? [`Log: ${logPath}`] : []),
          ]);
        }
      }
      throw error;
    }
  };

  const connect = (ctx: Ctx) => (startupPromise ??= startMcp(ctx));
  return {
    startSession() {
      if (session) return false;
      session = {};
      return true;
    },

    async check(ctx) {
      if (!session)
        throw new Error("The Hex-Rays IDA MCP session is not running");
      if (!ready || !client) {
        await connect(ctx);
        return;
      }
      const active = client;
      try {
        const details = readyDetails(active, await active.listTools());
        if (client === active) showStatus(ctx, "ready", details);
      } catch (error) {
        if (client === active) showStatus(ctx, "error", [String(error)]);
        throw error;
      }
    },

    async call(tool, params, signal, onProgress, ctx) {
      signal?.throwIfAborted();
      if (!session)
        throw new Error("The Hex-Rays IDA MCP session is not running");
      const active = await connect(ctx);
      signal?.throwIfAborted();
      if (client !== active)
        throw new Error("The Hex-Rays IDA MCP session has ended");

      const sessionPath = ctx.sessionManager?.getSessionFile();
      const path = params.path;
      // The MCP server runs from PACKAGE_ROOT; agent paths use ctx.cwd.
      // Leave home paths for Nexus to expand on the server side.
      const forwardedArgs =
        tool.mcpName === "open_database" &&
        typeof path === "string" &&
        path.length > 0 &&
        !isAbsolute(path) &&
        !path.startsWith("~")
          ? { ...params, path: resolve(ctx.cwd, path) }
          : params;
      const result = await active.callTool(
        {
          name: tool.mcpName,
          arguments: forwardedArgs,
          ...(ctx.sessionID
            ? { _meta: { "ai.opencode/sessionID": ctx.sessionID } }
            : sessionPath
              ? { _meta: { [sessionPathField]: sessionPath } }
              : {}),
        },
        undefined,
        {
          signal,
          timeout: CALL_TIMEOUT_MS,
          onprogress(progress) {
            const total = progress.total ? `/${progress.total}` : "";
            onProgress?.(
              `Hex-Rays IDA MCP progress: ${progress.progress}${total}`,
            );
          },
        },
      );

      if (!Array.isArray(result.content)) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(result.toolResult ?? result, null, 2),
            },
          ],
          details: {},
        };
      }

      const images: IdaContent[] = [];
      const textParts: string[] = [];
      for (const item of result.content) {
        if (item.type === "text") textParts.push(item.text);
        else if (item.type === "image") {
          images.push({
            type: "image",
            data: item.data,
            mimeType: item.mimeType,
          });
        } else textParts.push(JSON.stringify(item, null, 2));
      }
      if (textParts.length === 0 && result.structuredContent) {
        textParts.push(JSON.stringify(result.structuredContent, null, 2));
      }

      const fullText = textParts.join("\n");
      const truncated = truncateOutput(fullText);
      let text = truncated.content;
      let fullOutputPath: string | undefined;
      if (truncated.truncated) {
        const dir = await mkdtemp(join(tmpdir(), "pi-ida-mcp-"));
        fullOutputPath = join(dir, `${tool.mcpName}.txt`);
        await writeFile(fullOutputPath, fullText, "utf8");
        text += `\n\n[Output truncated to ${MAX_OUTPUT_LINES} lines or ${formatSize(MAX_OUTPUT_BYTES)}. Full output: ${fullOutputPath}]`;
      }

      if (result.isError) throw new Error(text || `${tool.mcpName} failed`);
      return {
        content: [
          ...(text ? [{ type: "text" as const, text }] : []),
          ...images,
        ],
        details: fullOutputPath ? { fullOutputPath } : {},
      };
    },

    async endSession() {
      session = undefined;
      const active = client;
      client = undefined;
      startupPromise = undefined;
      ready = false;
      // The host caps shutdown handlers at 2s; a stuck MCP pipe must not
      // outlive the session as an orphaned server process. Bound the close
      // so a hung transport always settles inside the budget. The timer
      // resolves on its own — it must NOT call close() again, or a hung
      // first close would wedge the race on the second close too.
      if (active)
        await Promise.race([
          active.close(),
          // setTimeout executor (not withResolvers): the repo typechecks at ES2022.
          new Promise<void>((done) => setTimeout(done, 1500)),
        ]).catch(() => undefined);
    },
  };
}

/** The title line and arguments of a tool call, styled by the host's theme. */
export function describeToolCall(
  tool: IdaTool,
  args: Record<string, unknown> | undefined,
  expanded: boolean,
  style: {
    title(text: string): string;
    muted(text: string): string;
    output(text: string): string;
    /** Highlighted lines of Python source. */
    python(code: string): string[];
    /** The "N more lines" hint under a collapsed code preview. */
    moreLines(count: number): string;
  },
): string {
  let text = style.title(tool.name);

  if (tool.mcpName === "execute_python" && typeof args?.code === "string") {
    if (typeof args.instance_id === "string") {
      text += ` ${style.muted(args.instance_id)}`;
    }

    const lines = style.python(args.code.replaceAll("\t", "    "));
    const displayed = lines.slice(0, expanded ? lines.length : 10);
    text += `\n\n${displayed.join("\n")}`;

    const remaining = lines.length - displayed.length;
    if (remaining > 0) text += `\n${style.moreLines(remaining)}`;
    return text;
  }

  const serialized = args ? JSON.stringify(args, null, 2) : undefined;
  if (serialized && serialized !== "{}") {
    text += `\n\n${style.output(serialized)}`;
  }
  return text;
}
