import type { JsonValue } from '../../protocol.ts'

export function parseJsonObject(text: string, fallbackEmpty = true): Record<string, JsonValue> {
  const clean = text.replace(/^\uFEFF/, '')
  if (!clean.trim()) return fallbackEmpty ? {} : {}
  try {
    const parsed = JSON.parse(clean) as JsonValue
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed
    }
  } catch {
    // Support basic JSONC comments and trailing commas if a user hand-edited config.json/skills.json.
    const stripped = stripJsonCommentsAndTrailingCommas(clean)
    try {
      const parsed = JSON.parse(stripped) as JsonValue
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed
      }
    } catch {
      // Unparseable JSON
    }
  }
  return {}
}

function stripJsonCommentsAndTrailingCommas(input: string): string {
  let out = ''
  let inString = false
  let escape = false
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]
    const next = input[i + 1]
    if (inString) {
      out += ch
      if (escape) escape = false
      else if (ch === '\\') escape = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      out += ch
      continue
    }
    if (ch === '/' && next === '/') {
      while (i < input.length && input[i] !== '\n') i++
      if (i < input.length) out += '\n'
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < input.length && !(input[i] === '*' && input[i + 1] === '/')) i++
      i++
      continue
    }
    out += ch
  }
  return out.replace(/,\s*([}\]])/g, '$1')
}
