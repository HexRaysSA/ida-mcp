// The part of oh-my-pi's extension API that omp.ts uses. OMP provides the real
// modules at runtime; declaring them here keeps OMP's packages out of
// package.json. Check against oh-my-pi's docs/extensions.md and
// packages/coding-agent/src/extensibility/extensions/types.ts when changing
// what omp.ts calls.

declare module "@oh-my-pi/pi-tui/text/highlight" {
  export function highlightCode(
    code: string,
    lang: string | undefined,
    theme: import("@oh-my-pi/pi-tui/theme/runtime").Theme,
  ): string[];
}

declare module "@oh-my-pi/pi-tui/text/width" {
  export function wrap(text: string, width: number): string[];
}

declare module "@oh-my-pi/pi-tui/theme/runtime" {
  export interface Theme {
    fg(color: string, text: string): string;
  }
  export function currentTheme(): Theme;
}

declare module "@oh-my-pi/pi-coding-agent/config/registry" {
  export interface SettingHandle {
    isConfigured(scope: unknown): boolean;
    override(scope: unknown, value: unknown): void;
  }
  export function lookup(id: string): SettingHandle | undefined;
}

declare module "@oh-my-pi/pi-coding-agent" {
  import type { Theme } from "@oh-my-pi/pi-tui/theme/runtime";

  export interface ExtensionTheme extends Theme {
    bold(text: string): string;
  }
  export function formatKeyHints(keys: string | readonly string[]): string;
  export function getKeybindings(): { keysFor(action: string): string[] };

  export interface ExtensionContext {
    cwd: string;
    sessionManager: { getSessionFile(): string | undefined };
  }

  export type ToolContent =
    | { type: "text"; text: string }
    | { type: "image"; data: string; mimeType: string };
  export interface ToolResult {
    content: ToolContent[];
    details?: unknown;
  }
  export interface ExtensionRows {
    render(width: number): readonly string[];
  }
  export interface ToolDefinition {
    name: string;
    label: string;
    description: string;
    /** JSON Schema of the arguments. */
    parameters: Record<string, unknown>;
    loadMode?: "essential" | "discoverable";
    renderCall?(
      args: unknown,
      options: { expanded: boolean },
      theme: ExtensionTheme,
    ): ExtensionRows | undefined;
    execute(
      toolCallId: string,
      params: unknown,
      signal: AbortSignal | undefined,
      onUpdate: ((partial: ToolResult) => void) | undefined,
      ctx: ExtensionContext,
    ): Promise<ToolResult>;
  }

  export interface ExtensionAPI {
    /** The host package; `settings` is the scope setting handles take. */
    pi: { settings: unknown };
    events: { emit(channel: string, data: unknown): void };
    on(
      event: "session_start" | "session_shutdown",
      handler: (event: unknown, ctx: ExtensionContext) => unknown,
    ): void;
    registerTool(tool: ToolDefinition): void;
    registerFlag(
      name: string,
      options: {
        description?: string;
        type: "boolean" | "string";
        default?: boolean | string;
      },
    ): void;
    getFlag(name: string): boolean | string | undefined;
  }
}
