import fs from 'node:fs/promises'
import path from 'node:path'
import type { SkillActivation, SkillProviderTarget } from '../../protocol.ts'
import { backUp, inTurn, readText, replaceText } from '../../files.ts'
import { samePath } from '../../paths.ts'
import { installedCli, withCodex } from '../../settings/cli.ts'
import { parse as parseToml } from '../../vendor/smol-toml.js'

export interface CodexSkillRule {
  path?: string
  name?: string
  enabled: boolean
}

export async function readCodexSkillsRules(homeDir: string): Promise<CodexSkillRule[]> {
  const file = path.join(homeDir, '.codex', 'config.toml')
  let text: string
  try {
    text = await fs.readFile(file, 'utf8')
  } catch {
    return []
  }
  return parseCodexSkillsRulesFromText(text)
}

function parseCodexToml(text: string): Record<string, unknown> {
  try {
    const parsed = parseToml(text.replace(/^\uFEFF/, '')) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

function parseCodexSkillsRulesFromText(text: string): CodexSkillRule[] {
  const parsed = parseCodexToml(text) as { skills?: { config?: unknown } }
  const entries = parsed.skills?.config
  if (!Array.isArray(entries)) return []
  const rules: CodexSkillRule[] = []
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const rawPath = (entry as { path?: unknown }).path
    const rawName = (entry as { name?: unknown }).name
    const rulePath = typeof rawPath === 'string' && rawPath.trim() ? rawPath.trim() : undefined
    const ruleName = typeof rawName === 'string' && rawName.trim() ? rawName.trim() : undefined
    if (!rulePath && !ruleName) continue
    rules.push({
      ...(rulePath ? { path: rulePath } : {}),
      ...(ruleName ? { name: ruleName } : {}),
      enabled: (entry as { enabled?: unknown }).enabled !== false
    })
  }
  return rules
}

function skipTomlString(text: string, start: number): number {
  const quote = text[start]
  const triple = quote.repeat(3)
  if (text.startsWith(triple, start)) {
    let i = start + 3
    while (i < text.length) {
      if (quote === '"' && text[i] === '\\') {
        i += 2
        continue
      }
      if (text.startsWith(triple, i)) return i + 3
      i++
    }
    return text.length
  }
  let i = start + 1
  while (i < text.length) {
    const c = text[i]
    if (c === '\n' || c === '\r') return i
    if (quote === '"' && c === '\\') {
      i += 2
      continue
    }
    if (c === quote) return i + 1
    i++
  }
  return i
}

function scanTomlBracketedValue(text: string, start: number): number {
  let depth = 0
  let i = start
  while (i < text.length) {
    const c = text[i]
    if (c === '"' || c === "'") {
      i = skipTomlString(text, i)
      continue
    }
    if (c === '#') {
      while (i < text.length && text[i] !== '\n') i++
      continue
    }
    if (c === '[' || c === '{') depth++
    else if (c === ']' || c === '}') {
      depth--
      if (depth <= 0) return i + 1
    }
    i++
  }
  return text.length
}

function parseTomlKeyPath(text: string, start: number): { segments: string[]; end: number } | null {
  const segments: string[] = []
  let i = start
  for (;;) {
    while (text[i] === ' ' || text[i] === '\t') i++
    if (text[i] === '"' || text[i] === "'") {
      const quote = text[i]
      const end = skipTomlString(text, i)
      if (end > text.length || text[end - 1] !== quote) return null
      const raw = text.slice(i + 1, end - 1)
      if (quote === "'") segments.push(raw)
      else {
        try {
          segments.push(JSON.parse(`"${raw}"`) as string)
        } catch {
          return null
        }
      }
      i = end
    } else {
      let j = i
      while (j < text.length && /[A-Za-z0-9_-]/.test(text[j])) j++
      if (j === i) return null
      segments.push(text.slice(i, j))
      i = j
    }
    while (text[i] === ' ' || text[i] === '\t') i++
    if (text[i] === '.') {
      i++
      continue
    }
    return { segments, end: i }
  }
}

/** Finds an inline `skills.config = [...]` assignment in config.toml, if the file uses one. */
function findInlineSkillsConfigSpan(text: string): { start: number; end: number } | null {
  let i = text.startsWith('\uFEFF') ? 1 : 0
  let tablePath: string[] = []
  while (i < text.length) {
    while (i < text.length) {
      const c = text[i]
      if (c === ' ' || c === '\t' || c === '\r' || c === '\n') {
        i++
        continue
      }
      if (c === '#') {
        while (i < text.length && text[i] !== '\n') i++
        continue
      }
      break
    }
    if (i >= text.length) break
    if (text[i] === '[') {
      const arrayTable = text[i + 1] === '['
      const header = parseTomlKeyPath(text, i + (arrayTable ? 2 : 1))
      if (!header) return null
      let j = header.end
      while (text[j] === ' ' || text[j] === '\t') j++
      if (arrayTable) {
        if (text[j] !== ']' || text[j + 1] !== ']') return null
        j += 2
      } else {
        if (text[j] !== ']') return null
        j++
      }
      tablePath = header.segments
      while (j < text.length && text[j] !== '\n') j++
      i = j
      continue
    }
    const keyStart = i
    const key = parseTomlKeyPath(text, i)
    if (!key) return null
    let j = key.end
    while (text[j] === ' ' || text[j] === '\t') j++
    if (text[j] !== '=') return null
    j++
    while (j < text.length) {
      const c = text[j]
      if (c === ' ' || c === '\t' || c === '\r' || c === '\n') {
        j++
        continue
      }
      if (c === '#') {
        while (j < text.length && text[j] !== '\n') j++
        continue
      }
      break
    }
    if (j >= text.length) return null
    const valueStart = j
    const first = text[j]
    let valueEnd: number
    if (first === '[' || first === '{') valueEnd = scanTomlBracketedValue(text, j)
    else if (first === '"' || first === "'") valueEnd = skipTomlString(text, j)
    else {
      let k = j
      while (k < text.length && text[k] !== '\n' && text[k] !== '#') k++
      valueEnd = k
    }
    const full = [...tablePath, ...key.segments]
    if (full.length === 2 && full[0] === 'skills' && full[1] === 'config' && first === '[') {
      void valueStart
      return { start: keyStart, end: valueEnd }
    }
    i = valueEnd
  }
  return null
}

function formatTomlKey(key: string): string {
  return /^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key)
}

function formatTomlValue(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'boolean' || typeof value === 'bigint') return String(value)
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('Codex skills.config has a number that TOML cannot store.')
    return String(value)
  }
  if (value instanceof Date) return value.toISOString()
  if (Array.isArray(value)) return `[${value.map(formatTomlValue).join(', ')}]`
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
    return `{ ${entries.map(([key, inner]) => `${formatTomlKey(key)} = ${formatTomlValue(inner)}`).join(', ')} }`
  }
  throw new Error('Codex skills.config has a value that TOML cannot store.')
}

/**
 * Codex's skills/config/write drops entries from an inline `[skills] config = [...]` array. Move
 * those entries to the standard `[[skills.config]]` form before asking Codex to change them.
 */
function normalizeInlineSkillsConfig(text: string): string {
  if (!text.trim()) return text
  const span = findInlineSkillsConfigSpan(text)
  if (!span) return text
  const parsed = parseCodexToml(text) as { skills?: { config?: unknown } }
  const rawConfig = parsed.skills?.config
  if (!Array.isArray(rawConfig)) return text
  const blocks = rawConfig.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error('config.toml has an unusual inline skills.config form; change it in an editor first.')
    }
    const lines = ['[[skills.config]]']
    for (const [key, value] of Object.entries(entry as Record<string, unknown>)) {
      lines.push(`${formatTomlKey(key)} = ${formatTomlValue(value)}`)
    }
    return lines.join('\n')
  })

  const lineStart = text.lastIndexOf('\n', span.start - 1) + 1
  const start = text.slice(lineStart, span.start).trim() === '' ? lineStart : span.start
  let end = span.end
  const newline = text.indexOf('\n', span.end)
  if (newline >= 0 && text.slice(span.end, newline).trim() === '') end = newline + 1
  let out = text.slice(0, start) + text.slice(end)
  if (blocks.length > 0) {
    if (out.length > 0 && !out.endsWith('\n')) out += '\n'
    if (out.length > 0 && !out.endsWith('\n\n')) out += '\n'
    out += `${blocks.join('\n\n')}\n`
  }
  const verify = parseCodexToml(out) as { skills?: { config?: unknown } }
  if (JSON.stringify(verify.skills?.config ?? []) !== JSON.stringify(rawConfig)) {
    throw new Error('config.toml has an unusual inline skills.config form; change it in an editor first.')
  }
  return out
}

interface CodexConfigState {
  exists: boolean
  text: string
}

async function readCodexConfigState(file: string): Promise<CodexConfigState> {
  const exists = await fs.stat(file).then((s) => s.isFile(), () => false)
  return { exists, text: exists ? await readText(file) : '' }
}

async function restoreCodexConfigState(
  homeDir: string,
  file: string,
  before: CodexConfigState,
  current: CodexConfigState
): Promise<void> {
  if (before.exists) {
    if (before.text !== current.text || !current.exists) {
      await replaceText(homeDir, 'codex', file, current.text, before.text)
    }
    return
  }
  if (!current.exists) return
  await inTurn(`write ${path.resolve(file).toLowerCase()}`, async () => {
    const again = await readCodexConfigState(file)
    if (!again.exists || again.text !== current.text) return
    await fs.rm(file, { force: true })
  })
}

async function resolveSkillMdCandidates(skillPath: string, realPath?: string): Promise<string[]> {
  if (!skillPath.includes('/') && !skillPath.includes('\\') && !skillPath.endsWith('.md')) {
    return [skillPath]
  }
  const candidates = new Set<string>()
  const addDir = (dir: string) => {
    const normalized = dir.endsWith('.md') ? dir : path.join(dir, 'SKILL.md')
    candidates.add(path.resolve(normalized))
  }
  addDir(skillPath)
  if (realPath) addDir(realPath)
  for (const item of [...candidates]) {
    const real = await fs.realpath(item).catch(() => null)
    if (real) candidates.add(real)
  }
  return [...candidates]
}

export async function evaluateCodexSkillActivation(
  homeDir: string,
  rules: readonly CodexSkillRule[],
  skillPaths: ReadonlyArray<{ path: string; realPath?: string; label?: string; name?: string }>
): Promise<SkillActivation> {
  const configFile = path.join(homeDir, '.codex', 'config.toml')
  const normalizedRules = await Promise.all(
    rules.map(async (rule) => {
      const rulePath = rule.path ? path.resolve(rule.path) : null
      return {
        raw: rulePath,
        real: rulePath ? await fs.realpath(rule.path!).catch(() => null) : null,
        name: rule.name ?? null,
        enabled: rule.enabled
      }
    })
  )

  const targets: SkillProviderTarget[] = []
  for (let i = 0; i < skillPaths.length; i++) {
    const item = skillPaths[i]
    const candidates = await resolveSkillMdCandidates(item.path, item.realPath)
    const names = new Set<string>()
    if (item.name) names.add(item.name)
    for (const candidate of candidates) names.add(path.basename(path.dirname(candidate)))
    let matchedEnabled = true
    for (const rule of normalizedRules) {
      const pathHit =
        rule.raw !== null &&
        candidates.some(
          (candidate) => samePath(candidate, rule.raw!) || (rule.real !== null && samePath(candidate, rule.real))
        )
      const nameHit = rule.name !== null && names.has(rule.name)
      const hit = pathHit || nameHit
      if (hit) matchedEnabled = rule.enabled
    }
    targets.push({
      id: `codex-${i}`,
      label: item.label || (skillPaths.length > 1 ? item.path : 'Codex'),
      cli: 'codex',
      state: matchedEnabled ? 'on' : 'off',
      configPath: configFile,
      ...(candidates[0] ? { skillPath: candidates[0] } : {}),
      reloadHint: 'Restart Codex or start a new session to reload skills.'
    })
  }

  const states = new Set(targets.map((target) => target.state))
  const state = states.size > 1 ? 'mixed' : (targets[0]?.state ?? 'on')
  return {
    state,
    configPaths: [configFile],
    reloadHint: 'Changes write [[skills.config]] in ~/.codex/config.toml and apply to new Codex sessions.',
    targets
  }
}

export async function setCodexSkillEnabled(
  homeDir: string,
  options: {
    name?: string
    skillPath: string
    skillPaths?: readonly string[]
    enabled: boolean
    projectPath?: string
  }
): Promise<void> {
  const configFile = path.join(homeDir, '.codex', 'config.toml')
  const enabled = options.enabled
  const rawPaths = options.skillPaths && options.skillPaths.length > 0 ? options.skillPaths : [options.skillPath]
  const resolvedMds = new Set<string>()
  for (const raw of rawPaths) {
    const candidates = await resolveSkillMdCandidates(raw)
    const targetMd =
      candidates[candidates.length - 1] ??
      (raw.includes('/') || raw.includes('\\') ? path.join(path.resolve(raw), 'SKILL.md') : raw)
    resolvedMds.add(targetMd)
  }
  const mdList = [...resolvedMds]
  await inTurn('settings codex', async () => {
    const installed = await installedCli('codex')
    if (!installed) throw new Error('Codex is not installed')
    const beforeState = await readCodexConfigState(configFile)
    await backUp(homeDir, 'codex', configFile, beforeState.text)
    let lastState = beforeState
    let opList: Array<{ selector: CodexSelector; previous: boolean | undefined }> = []
    try {
      const normalizedText = normalizeInlineSkillsConfig(beforeState.text)
      if (normalizedText !== beforeState.text) {
        await replaceText(homeDir, 'codex', configFile, beforeState.text, normalizedText)
        lastState = await readCodexConfigState(configFile)
      }
      const rules = parseCodexSkillsRulesFromText(normalizedText)
      const normalizedRules = await Promise.all(
        rules.map(async (rule) => {
          const rulePath = rule.path ? path.resolve(rule.path) : null
          return {
            rule,
            raw: rulePath,
            real: rule.path ? await fs.realpath(rule.path).catch(() => null) : null
          }
        })
      )
      const operations = new Map<string, CodexSelector>()
      for (const md of mdList) {
        const candidates = await resolveSkillMdCandidates(md)
        const names = new Set<string>()
        if (options.name) names.add(options.name)
        for (const candidate of candidates) names.add(path.basename(path.dirname(candidate)))
        let matched = false
        for (const entry of normalizedRules) {
          const pathHit =
            entry.raw !== null &&
            candidates.some(
              (candidate) =>
                samePath(candidate, entry.raw!) || (entry.real !== null && samePath(candidate, entry.real))
            )
          const nameHit = entry.rule.name !== undefined && names.has(entry.rule.name)
          if (!pathHit && !nameHit) continue
          matched = true
          if (entry.rule.enabled === enabled) continue
          const selector: CodexSelector | null =
            pathHit && entry.rule.path
              ? { kind: 'path', value: entry.rule.path }
              : entry.rule.name
                ? { kind: 'name', value: entry.rule.name }
                : null
          if (selector) operations.set(selectorKey(selector), selector)
        }
        if (!enabled && !matched) {
          const selector: CodexSelector = { kind: 'path', value: md }
          operations.set(selectorKey(selector), selector)
        }
      }
      opList = [...operations.values()].map((selector) => {
        let previous: boolean | undefined
        for (const rule of rules) {
          if (
            (selector.kind === 'path' &&
              rule.path &&
              samePath(path.resolve(rule.path), path.resolve(selector.value))) ||
            (selector.kind === 'name' && rule.name === selector.value)
          ) {
            previous = rule.enabled
          }
        }
        return { selector, previous }
      })

      if (opList.length > 0) {
        await withCodex(installed.path, path.dirname(configFile), async (call) => {
          for (const op of opList) {
            await call(
              'skills/config/write',
              op.selector.kind === 'path'
                ? { path: op.selector.value, enabled }
                : { name: op.selector.value, enabled }
            )
            lastState = await readCodexConfigState(configFile)
          }
        })
      }

      const afterRules = parseCodexSkillsRulesFromText(lastState.text)
      const verified = await evaluateCodexSkillActivation(
        homeDir,
        afterRules,
        mdList.map((md) => ({ path: md, ...(options.name ? { name: options.name } : {}) }))
      )
      for (const target of verified.targets ?? []) {
        if (target.state !== (enabled ? 'on' : 'off')) {
          throw new Error(
            `Codex did not apply the requested state for "${options.name ?? path.basename(mdList[0] ?? '')}".`
          )
        }
      }
    } catch (error) {
      const rollbackErrors: string[] = []
      try {
        const current = await readCodexConfigState(configFile)
        if (current.exists === lastState.exists && current.text === lastState.text) {
          await restoreCodexConfigState(homeDir, configFile, beforeState, current)
        } else {
          const undoList: Array<{ selector: CodexSelector; enabled: boolean }> = []
          for (const op of opList) {
            if (op.previous === undefined) {
              if (!enabled) undoList.push({ selector: op.selector, enabled: true })
            } else if (op.previous !== enabled) {
              undoList.push({ selector: op.selector, enabled: op.previous })
            }
          }
          if (undoList.length > 0) {
            await withCodex(installed.path, path.dirname(configFile), async (call) => {
              for (const undo of undoList) {
                await call(
                  'skills/config/write',
                  undo.selector.kind === 'path'
                    ? { path: undo.selector.value, enabled: undo.enabled }
                    : { name: undo.selector.value, enabled: undo.enabled }
                )
              }
            })
          }
        }
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError instanceof Error ? rollbackError.message : String(rollbackError))
      }
      if (rollbackErrors.length > 0 && error instanceof Error) {
        throw new Error(`${error.message} (rollback warnings: ${rollbackErrors.join('; ')})`)
      }
      throw error
    }
  })
}

interface CodexSelector {
  kind: 'path' | 'name'
  value: string
}

function selectorKey(selector: CodexSelector): string {
  return selector.kind === 'path' ? `path:${path.resolve(selector.value)}` : `name:${selector.value}`
}
