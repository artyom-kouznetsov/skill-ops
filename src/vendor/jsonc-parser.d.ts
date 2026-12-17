type Edit = { offset: number; length: number; content: string }
type Formatting = { insertSpaces?: boolean; tabSize?: number; eol?: string }
/** Edits that set the value at a path, or remove it when the value is undefined. */
export function modify(
  text: string,
  path: (string | number)[],
  value: unknown,
  options: { formattingOptions?: Formatting }
): Edit[]
export function applyEdits(text: string, edits: Edit[]): string
