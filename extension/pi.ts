// Pi extension. The oh-my-pi counterpart is omp.ts; core.ts is shared.
import {
  highlightCode,
  keyHint,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";

import {
  createIdaMcp,
  describeToolCall,
  IDA_TOOLS,
  type IdaStatus,
} from "./core.ts";

const STATUS_WIDGET_KEY = "ida-mcp:status-bar";
const STATUS_HIDE_DELAY_MS = 4000;

export default function idaMcp(pi: ExtensionAPI) {
  let statusHideTimer: NodeJS.Timeout | undefined;
  let statusWidgetMounted = false;
  let requestStatusRender: (() => void) | undefined;
  let statusWidgetState: { state: IdaStatus; details: string[] } | undefined;

  const clearStatusWidget = (ctx: ExtensionContext) => {
    if (statusHideTimer) {
      clearTimeout(statusHideTimer);
      statusHideTimer = undefined;
    }
    statusWidgetState = undefined;
    statusWidgetMounted = false;
    requestStatusRender = undefined;
    ctx.ui.setWidget(STATUS_WIDGET_KEY, undefined);
  };

  const showStatus = (
    ctx: ExtensionContext,
    state: IdaStatus,
    details: string[],
  ) => {
    if (statusHideTimer) {
      clearTimeout(statusHideTimer);
      statusHideTimer = undefined;
    }
    statusWidgetState = { state, details };

    // Pi currently removes and reinserts a widget every time setWidget() is
    // called, which changes Map insertion order relative to other extensions.
    // Mount once and mutate our component state so adjacent status widgets do
    // not swap positions while their asynchronous connections settle.
    if (!statusWidgetMounted) {
      statusWidgetMounted = true;
      ctx.ui.setWidget(
        STATUS_WIDGET_KEY,
        (tui, theme) => {
          const requestRender = () => tui.requestRender();
          requestStatusRender = requestRender;
          return {
            invalidate() {},
            dispose() {
              if (requestStatusRender === requestRender) {
                requestStatusRender = undefined;
              }
            },
            render(): string[] {
              const current = statusWidgetState;
              if (!current) return [];
              const icon =
                current.state === "ready"
                  ? theme.fg("success", "●")
                  : current.state === "error"
                    ? theme.fg("error", "●")
                    : theme.fg("warning", "○");
              const label =
                current.state === "starting"
                  ? "starting…"
                  : current.state === "ready"
                    ? "ready"
                    : "startup failed";
              const header = [
                `${icon} ${theme.fg("accent", theme.bold("Hex-Rays IDA MCP"))}`,
                theme.fg(current.state === "error" ? "error" : "muted", label),
              ].join(theme.fg("dim", "  ·  "));
              const detailLines = current.details.map((line) =>
                theme.fg("dim", `  ${line}`),
              );
              return [header, ...detailLines];
            },
          };
        },
        { placement: "belowEditor" },
      );
    } else {
      requestStatusRender?.();
    }

    if (state === "ready") {
      statusHideTimer = setTimeout(
        () => clearStatusWidget(ctx),
        STATUS_HIDE_DELAY_MS,
      );
    }
  };

  const ida = createIdaMcp<ExtensionContext>({ agent: "pi", showStatus });

  pi.on("session_start", () => {
    if (!ida.startSession()) return;
    for (const tool of IDA_TOOLS) {
      pi.registerTool({
        name: tool.name,
        label: tool.label,
        description: tool.description,
        // MCP and Pi both use JSON Schema for tool inputs.
        parameters: tool.parameters,
        renderCall(args, theme, context) {
          const text = describeToolCall(
            tool,
            args as Record<string, unknown> | undefined,
            context.expanded,
            {
              title: (name) => theme.fg("toolTitle", theme.bold(name)),
              muted: (value) => theme.fg("muted", value),
              output: (value) => theme.fg("toolOutput", value),
              python: (code) => highlightCode(code, "python"),
              moreLines: (count) =>
                theme.fg("muted", `... (${count} more lines,`) +
                ` ${keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`,
            },
          );
          return new Text(text, 0, 0);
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

  pi.on("session_shutdown", async (_event, ctx) => {
    clearStatusWidget(ctx);
    await ida.endSession();
  });
}
