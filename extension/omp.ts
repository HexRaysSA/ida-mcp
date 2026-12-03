// oh-my-pi extension. The Pi counterpart is pi.ts; core.ts is shared.
//
// Static imports name only the package root, which OMP documents as stable.
// Everything else is imported dynamically and optional, because a static
// import OMP cannot resolve stops the whole extension from loading.
import {
  formatKeyHints,
  getKeybindings,
  type ExtensionAPI,
  type ExtensionContext,
} from "@oh-my-pi/pi-coding-agent";

import { createIdaMcp, describeToolCall, IDA_TOOLS } from "./core.ts";

// OMP reports every MCP server's connection state on this event-bus channel
// and renders it as one combined status line.
const MCP_STATUS_CHANNEL = "mcp:connection-status";
const MCP_SERVER_NAME = "ida";
const DISCOVERABLE_TOOLS_FLAG = "ida-tools-discoverable";

/**
 * Turn off OMP's built-in disassembler (the `dsm` namespace and binary views in
 * `read`), which this extension replaces, unless the user chose a backend
 * themselves. The override is runtime-only (never written to the user's
 * config) and OMP drops the built-in tools live, so this need not finish
 * before the session starts.
 */
async function disableBuiltinDisassembler(pi: ExtensionAPI): Promise<void> {
  try {
    const { lookup } = await import(
      "@oh-my-pi/pi-coding-agent/config/registry"
    );
    const backend = lookup("disassembler.backend");
    if (backend && !backend.isConfigured(pi.pi.settings))
      backend.override(pi.pi.settings, "none");
  } catch {
    // An OMP without this setting keeps its built-in integration.
  }
}

/** OMP's syntax highlighter and row wrapper; undefined when it has moved them. */
async function loadTextHelpers() {
  try {
    const [{ highlightCode }, { wrap }, { currentTheme }] = await Promise.all([
      import("@oh-my-pi/pi-tui/text/highlight"),
      import("@oh-my-pi/pi-tui/text/width"),
      import("@oh-my-pi/pi-tui/theme/runtime"),
    ]);
    return { highlightCode, wrap, currentTheme };
  } catch {
    return undefined;
  }
}

export default function idaMcp(pi: ExtensionAPI) {
  void disableBuiltinDisassembler(pi);
  let helpers: Awaited<ReturnType<typeof loadTextHelpers>>;
  void loadTextHelpers().then((loaded) => {
    helpers = loaded;
  });
  pi.registerFlag(DISCOVERABLE_TOOLS_FLAG, {
    description:
      "Mount IDA tools under xd:// instead of exposing them directly in OMP",
    type: "boolean",
    default: false,
  });

  const ida = createIdaMcp<ExtensionContext>({
    agent: "omp",
    showStatus(_ctx, state, details) {
      pi.events.emit(
        MCP_STATUS_CHANNEL,
        state === "starting"
          ? { type: "connecting", serverNames: [MCP_SERVER_NAME] }
          : state === "ready"
            ? { type: "connected", serverName: MCP_SERVER_NAME }
            : {
                type: "failed",
                serverName: MCP_SERVER_NAME,
                error: details.join(" — ") || "startup failed",
              },
      );
    },
  });

  pi.on("session_start", () => {
    if (!ida.startSession()) return;
    const loadMode =
      pi.getFlag(DISCOVERABLE_TOOLS_FLAG) === true
        ? "discoverable"
        : "essential";
    for (const tool of IDA_TOOLS) {
      pi.registerTool({
        loadMode,
        name: tool.name,
        label: tool.label,
        description: tool.description,
        // MCP and OMP both use JSON Schema for tool inputs.
        parameters: tool.parameters,
        renderCall(args, options, theme) {
          const text = describeToolCall(
            tool,
            args as Record<string, unknown> | undefined,
            options.expanded,
            {
              title: (name) => theme.fg("toolTitle", theme.bold(name)),
              muted: (value) => theme.fg("muted", value),
              output: (value) => theme.fg("toolOutput", value),
              python: (code) =>
                helpers?.highlightCode(
                  code,
                  "python",
                  helpers.currentTheme(),
                ) ?? code.split("\n"),
              moreLines: (count) =>
                theme.fg("muted", `... (${count} more lines, `) +
                theme.fg(
                  "dim",
                  formatKeyHints(getKeybindings().keysFor("app.tools.expand")),
                ) +
                theme.fg("muted", " to expand)"),
            },
          );
          // OMP cuts rows wider than the view, so wrap them where it can.
          return {
            render: (width) =>
              text.split("\n").flatMap((line) => {
                const rows = helpers?.wrap(line, width);
                return rows?.length ? rows : [line];
              }),
          };
        },
        async execute(_id, params, signal, onUpdate, ctx) {
          return ida.call(
            tool,
            params as Record<string, unknown>,
            signal,
            (text) =>
              onUpdate?.({ content: [{ type: "text", text }], details: {} }),
            ctx,
          );
        },
      });
    }
  });

  pi.on("session_shutdown", () => ida.endSession());
}
