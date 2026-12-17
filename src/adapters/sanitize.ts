import * as path from 'node:path'

const MAX_PREVIEW_BYTES = 200_000
const encoder = new TextEncoder()

const BLOCKED_FILENAMES = new Set([
  '.credentials.json',
  '.credentials.yaml',
  '.credentials.yml',
  'auth.json',
  '.env',
  'secrets.json',
  'credentials.json',
  'credentials.yaml',
  'credentials.yml'
])

export function isBlockedSecretFile(filePath: string): boolean {
  const base = path.basename(filePath).toLowerCase()
  return BLOCKED_FILENAMES.has(base) || base.startsWith('.env.')
}

export function isSensitiveConfigFile(filePath: string): boolean {
  const base = path.basename(filePath).toLowerCase()
  return (
    base === 'settings.json' ||
    base === 'config.toml' ||
    base === '.claude.json' ||
    base === 'mcp_config.json' ||
    base === 'config.json' ||
    base === 'cordis.patch.yml' ||
    base === 'cordis.yml'
  )
}

export function detectLanguage(filePath: string): { language: string; isMarkdown: boolean } {
  const ext = path.extname(filePath).toLowerCase()
  switch (ext) {
    case '.md':
    case '.mdx':
      return { language: 'markdown', isMarkdown: true }
    case '.json':
    case '.jsonl':
      return { language: 'json', isMarkdown: false }
    case '.toml':
      return { language: 'toml', isMarkdown: false }
    case '.yaml':
    case '.yml':
      return { language: 'yaml', isMarkdown: false }
    case '.ts':
    case '.mts':
    case '.tsx':
      return { language: 'typescript', isMarkdown: false }
    case '.js':
    case '.mjs':
    case '.cjs':
      return { language: 'javascript', isMarkdown: false }
    case '.py':
      return { language: 'python', isMarkdown: false }
    case '.ps1':
      return { language: 'powershell', isMarkdown: false }
    case '.sh':
      return { language: 'bash', isMarkdown: false }
    case '.rules':
      return { language: 'python', isMarkdown: false }
    default:
      return { language: 'text', isMarkdown: false }
  }
}

/**
 * Keeps previews small enough to send to the panel and draw at once (UTF-8 safe).
 */
export function truncateForPreview(text: string, maxBytes = MAX_PREVIEW_BYTES): {
  content: string
  truncated: boolean
} {
  const clean = text.replace(/^\uFEFF/, '')
  if (encoder.encode(clean).length <= maxBytes) {
    return { content: clean, truncated: false }
  }
  let lo = 0
  let hi = clean.length
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (encoder.encode(clean.slice(0, mid)).length <= maxBytes) {
      lo = mid
    } else {
      hi = mid - 1
    }
  }
  let cut = clean.slice(0, lo)
  const lastNewline = cut.lastIndexOf('\n')
  if (lastNewline > lo * 0.7) {
    cut = cut.slice(0, lastNewline)
  }
  return {
    content: cut,
    truncated: true
  }
}

export function parseFrontmatter(markdown: string): {
  name?: string
  description?: string
  bodySummary: string
} {
  const clean = markdown.replace(/^\uFEFF/, '')
  const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(clean)
  let name: string | undefined
  let description: string | undefined
  let body = clean

  if (fmMatch) {
    const fm = fmMatch[1]
    body = fmMatch[2]
    const nameMatch = /^name:\s*(.+)$/m.exec(fm)
    if (nameMatch) {
      name = nameMatch[1].trim().replace(/^['"]|['"]$/g, '')
    }
    const descInline = /^description:\s*(.+)$/m.exec(fm)
    if (descInline) {
      const val = descInline[1].trim()
      if (val === '>-' || val === '|' || val === '>') {
        const lines = fm.split(/\r?\n/)
        const idx = lines.findIndex((l) => /^description:\s*/.test(l))
        const collected: string[] = []
        for (let i = idx + 1; i < lines.length; i++) {
          if (/^\s+/.test(lines[i])) {
            collected.push(lines[i].trim())
          } else {
            break
          }
        }
        description = collected.join(' ')
      } else {
        description = val.replace(/^['"]|['"]$/g, '')
      }
    }
  }

  const firstLine =
    body
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length > 0 && !l.startsWith('---')) ?? ''
  return {
    name,
    description: description?.slice(0, 260),
    bodySummary: firstLine.replace(/^#+\s*/, '').slice(0, 140)
  }
}
