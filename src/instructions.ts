// The editor and the worker must use the same separators and final newline.
export function composeInstructions(base: string, append: string | undefined, block: string): string {
  if (append === undefined && !block) return base
  return (
    [base, append, block]
      .filter((part): part is string => !!part)
      .map((part) => part.replace(/(?:\r?\n)+$/, ''))
      .join('\n\n') + '\n'
  )
}
