// Stands in for Pi's packages in extension.test.ts.
export function highlightCode(code: string): string[] {
  return code.split("\n");
}

export function keyHint(keybinding: string, description: string): string {
  return `<${keybinding}> ${description}`;
}

export class Text {
  text: string;
  constructor(text: string) {
    this.text = text;
  }
  render(): string[] {
    return this.text.split("\n");
  }
  invalidate() {}
}
