// Stands in for oh-my-pi's packages in extension.test.ts.
export const settings = {
  configured: false,
  overrides: [] as [id: string, value: unknown][],
};

export function lookup(id: string) {
  if (id !== "disassembler.backend") return undefined;
  return {
    isConfigured: () => settings.configured,
    override(_scope: unknown, value: unknown) {
      settings.overrides.push([id, value]);
    },
  };
}

export function formatKeyHints(keys: readonly string[]): string {
  return keys.join("/");
}

export function getKeybindings() {
  return { keysFor: (action: string) => [`<${action}>`] };
}

export function highlightCode(code: string): string[] {
  return code.split("\n");
}

export function wrap(text: string, width: number): string[] {
  const rows: string[] = [];
  for (let i = 0; i < text.length; i += width)
    rows.push(text.slice(i, i + width));
  return rows;
}

export function currentTheme() {
  return {};
}
