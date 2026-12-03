// The part of Pi's extension API that pi.ts uses. Pi provides the real modules
// at runtime; declaring them here keeps Pi's packages out of package.json.
// Check against pi-mono's packages/coding-agent/src/core/extensions/types.ts
// when changing what pi.ts calls.

declare module "@earendil-works/pi-tui" {
  export interface Component {
    render(width: number): string[];
    invalidate(): void;
  }
  export class Text implements Component {
    constructor(text?: string, paddingX?: number, paddingY?: number);
    render(width: number): string[];
    invalidate(): void;
  }
  export interface TUI {
    requestRender(): void;
  }
}

declare module "@earendil-works/pi-coding-agent" {
  import type { Component, TUI } from "@earendil-works/pi-tui";

  export interface Theme {
    fg(color: string, text: string): string;
    bold(text: string): string;
  }
  export function highlightCode(code: string, lang?: string): string[];
  export function keyHint(keybinding: string, description: string): string;

  export interface ExtensionContext {
    cwd: string;
    sessionManager: { getSessionFile(): string | undefined };
    ui: {
      setWidget(
        key: string,
        content:
          | ((tui: TUI, theme: Theme) => Component & { dispose?(): void })
          | undefined,
        options?: { placement?: "aboveEditor" | "belowEditor" },
      ): void;
    };
  }

  export type ToolContent =
    | { type: "text"; text: string }
    | { type: "image"; data: string; mimeType: string };
  export interface ToolResult {
    content: ToolContent[];
    details: unknown;
  }
  export interface ToolDefinition {
    name: string;
    label: string;
    description: string;
    /** JSON Schema of the arguments. */
    parameters: Record<string, unknown>;
    renderCall?(
      args: unknown,
      theme: Theme,
      context: { expanded: boolean },
    ): Component;
    execute(
      toolCallId: string,
      params: unknown,
      signal: AbortSignal | undefined,
      onUpdate: ((partial: ToolResult) => void) | undefined,
      ctx: ExtensionContext,
    ): Promise<ToolResult>;
  }

  export interface ExtensionAPI {
    on(
      event: "session_start" | "session_shutdown",
      handler: (event: unknown, ctx: ExtensionContext) => unknown,
    ): void;
    registerTool(tool: ToolDefinition): void;
  }
}
