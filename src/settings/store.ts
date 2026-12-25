// Reads and changes the person's own config file of each CLI.
import { AsyncLocalStorage } from 'node:async_hooks'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import type { CliId, CliSettings, CliState, JsonValue, SettingProblem, Shown, SkillProviderId } from '../protocol.ts'
import { backUp, inTurn, readText, replaceText } from '../files.ts'
import { saveSkillSwitch } from '../adapters/skills/index.ts'
import { applyEdits, modify } from '../vendor/jsonc-parser.js'
import { catalogFor, publicField, type Catalog } from './catalog.ts'
import { installedCli, output, withCodex, type InstalledCli } from './cli.ts'
import { check, type CatalogField } from './schema.ts'
import { hide, restore, type Hidden } from './secrets.ts'

type Config = Record<string, JsonValue>

const FILES: Record<CliId, string[]> = {
  claude: ['.claude', 'settings.json'],
  codex: ['.codex', 'config.toml'],
  agy: ['.gemini', 'antigravity-cli', 'settings.json']
}

const isObject = (v: unknown): v is Config => typeof v === 'object' && v !== null && !Array.isArray(v)

function getIn(config: JsonValue | undefined, at: readonly string[]): JsonValue | undefined {
  return at.reduce<JsonValue | undefined>((v, key) => (isObject(v) && Object.hasOwn(v, key) ? v[key] : undefined), config)
}

/** Sets or, with undefined, removes a value; parents left empty by a removal go too. */
function setIn(config: Config, [key, ...rest]: readonly string[], value: JsonValue | undefined): void {
  if (rest.length > 0) {
    const inner = config[key]
    if (inner !== undefined && !isObject(inner)) {
      if (value === undefined) return
      throw new Error(`"${key}" holds something else in the file. Reset it first.`)
    }
    if (inner === undefined && value === undefined) return
    const child = inner ?? {}
    setIn(child, rest, value)
    if (value === undefined && Object.keys(child).length === 0) delete config[key]
    else config[key] = child
  } else if (value === undefined) delete config[key]
  else config[key] = value
}

// JSON files (Claude Code and AGY)

function parseConfig(text: string, file: string): Config {
  if (!text.trim()) return {}
  try {
    const parsed = JSON.parse(text.replace(/^﻿/, '')) as JsonValue
    if (isObject(parsed)) return parsed
  } catch {
    // Reported below
  }
  throw new Error(`${path.basename(file)} is not valid JSON. Fix it in an editor first.`)
}

/** Claude Code rewrites ~/.claude.json often and guards it with this lock folder; so do we. */
async function withLock<T>(file: string, work: () => Promise<T>): Promise<T> {
  const lock = `${file}.lock`
  for (let tries = 0; ; tries++) {
    try {
      await fs.mkdir(lock)
      break
    } catch {
      // Claude Code refreshes its lock while it works; one this old was left by a crash.
      const age = await fs.stat(lock).then((s) => Date.now() - s.mtimeMs, () => 0)
      if (age > 10_000) await fs.rm(lock, { recursive: true, force: true })
      if (tries >= 40) throw new Error(`${path.basename(file)} is in use. Try again.`)
      await new Promise((done) => setTimeout(done, 50))
    }
  }
  try {
    return await work()
  } finally {
    await fs.rm(lock, { recursive: true, force: true })
  }
}

function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a !== 'object' || typeof b !== 'object' || !a || !b || Array.isArray(a) !== Array.isArray(b)) return false
  const keys = Object.keys(a)
  return (
    keys.length === Object.keys(b).length &&
    keys.every((k) => Object.hasOwn(b, k) && sameValue((a as Config)[k], (b as Config)[k]))
  )
}

type Edit = ReturnType<typeof modify>[number]

/**
 * Gives new text the line breaks and indentation of the file. The library's own formatting would
 * also touch the lines around it.
 */
function laidOut(edit: Edit, text: string, config: Config, at: readonly string[], value: JsonValue | undefined): Edit {
  if (value === undefined || !text.includes('\n')) return edit
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const indent = /\n([ \t]+)"/.exec(text)?.[1] ?? '  '
  const pretty = (v: JsonValue, level: number) =>
    JSON.stringify(v, null, indent).replace(/\n/g, eol + indent.repeat(level))
  if (edit.length > 0) return { ...edit, content: pretty(value, at.length) }
  // A new entry goes into the innermost group that is there already.
  let there = 0
  while (there < at.length - 1 && getIn(config, at.slice(0, there + 1)) !== undefined) there++
  const inner = at.slice(there + 1).reduceRight<JsonValue>((v, key) => ({ [key]: v }), value)
  const level = there + 1
  const entry = `${eol}${indent.repeat(level)}${JSON.stringify(at[there])}: ${pretty(inner, level)}`
  const isFirst = !edit.content.startsWith(',')
  return { ...edit, content: isFirst ? `${entry}${eol}${indent.repeat(level - 1)}` : `,${entry}` }
}

/** Changes one value in a JSON file and not a character elsewhere. */
export async function editJson(
  homeDir: string,
  group: string,
  file: string,
  at: readonly string[],
  next: (config: Config) => JsonValue | undefined
): Promise<void> {
  const target = await fs.realpath(file).catch(() => file)
  const before = await readText(target)
  const mark = before.startsWith('\uFEFF') ? '\uFEFF' : ''
  const text = before.slice(mark.length).trim() ? before.slice(mark.length) : '{}\n'
  const config = parseConfig(text, target)
  const value = next(config)
  const wanted = structuredClone(config)
  setIn(wanted, at, value)
  if (sameValue(wanted, config)) return

  // Removing the last value of a group removes the group.
  let depth = at.length
  if (value === undefined) while (depth > 1 && getIn(wanted, at.slice(0, depth - 1)) === undefined) depth--
  const after = applyEdits(text, modify(text, at.slice(0, depth), value, {}).map((edit) => laidOut(edit, text, config, at, value)))
  if (!sameValue(parseConfig(after, target), wanted)) {
    throw new Error(`${path.basename(target)} has an unusual form. Change it in an editor.`)
  }
  await replaceText(homeDir, group, target, before, mark + after)
}

// Codex

type CodexCall = Parameters<Parameters<typeof withCodex>[2]>[0]

async function readCodex(call: CodexCall): Promise<Config> {
  const answer = (await call('config/read', { includeLayers: true })) as {
    layers?: { name: { type: string; profile?: string | null }; config: Config }[]
  }
  return answer.layers?.find((l) => l.name.type === 'user' && !l.name.profile)?.config ?? {}
}

const writeStatus = new AsyncLocalStorage<{ overridden: boolean }>()

export async function reportOverrides<T>(work: () => Promise<T>): Promise<T> {
  const status = { overridden: false }
  const result = await writeStatus.run(status, work)
  if (status.overridden && result && typeof result === 'object') {
    Object.assign(result, { writeWarning: 'Saved to Codex user settings. Another configuration overrides some changes.' })
  }
  return result
}

async function writeCodex(call: CodexCall, at: readonly string[], value: JsonValue | undefined): Promise<void> {
  const keyPath = at.map((key) => (/^[\w-]+$/.test(key) ? key : JSON.stringify(key))).join('.')
  // overriddenMetadata describes a higher layer. The user layer was written
  // successfully and must be recorded by the profile transaction for rollback.
  const answer = await call('config/value/write', { keyPath, value: value ?? null, mergeStrategy: 'replace' })
  const status = writeStatus.getStore()
  if (status && (answer as { overriddenMetadata?: unknown })?.overriddenMetadata) status.overridden = true
}

// Both

/** Settings in the file this version does not know, cannot read, or no longer uses. */
function findProblems(config: Config, fields: CatalogField[]): SettingProblem[] {
  const problems: SettingProblem[] = []
  const visit = (value: JsonValue, at: string[]) => {
    const id = at.join('.')
    const field = fields.find((f) => f.path.join('.') === id)
    if (field) {
      const wrong = check(field, value)
      if (wrong) problems.push({ path: at, reason: wrong })
      else if (field.managed) problems.push({ path: at, reason: 'Only works in managed settings' })
      else if (field.deprecated) problems.push({ path: at, reason: 'Deprecated' })
      return
    }
    const isGroup = fields.some((f) => f.path.length > at.length && f.path.join('.').startsWith(`${id}.`))
    if (isGroup && isObject(value)) for (const [key, child] of Object.entries(value)) visit(child, [...at, key])
    else problems.push({ path: at, reason: 'Not a setting in this version' })
  }
  for (const [key, value] of Object.entries(config)) {
    if (key === '$schema') continue
    if (key === 'env' && isObject(value)) continue // Any variable is allowed there
    visit(value, [key])
  }
  return problems
}

function describe(
  cli: CliId,
  file: string,
  installed: InstalledCli | null,
  catalog: Catalog,
  { config, globals = {} }: { config: Config; globals?: Config },
  error?: string
): CliState {
  const values: Record<string, JsonValue> = {}
  for (const field of catalog.fields) {
    const value = getIn(field.global ? globals : config, field.path)
    if (value !== undefined) values[field.path.join('.')] = hide(value, field.path.at(-1))
  }
  return {
    cli,
    file,
    installed: installed?.version ?? null,
    catalogVersion: catalog.version,
    values,
    problems: findProblems(
      config,
      catalog.fields.filter((f) => !f.global)
    ),
    ...(error ? { error } : {})
  }
}

export function settingsFile(homeDir: string, cli: CliId): string {
  return path.join(homeDir, ...FILES[cli])
}

/** Both config files of a CLI; only Claude Code has a second one. */
async function readConfigs(homeDir: string, cli: CliId, installed: InstalledCli | null): Promise<{ config: Config; globals: Config }> {
  const file = settingsFile(homeDir, cli)
  if (cli === 'codex') {
    if (!installed) throw new Error('Codex is not installed')
    return { config: await withCodex(installed.path, path.dirname(file), readCodex), globals: {} }
  }
  const globalFile = path.join(homeDir, '.claude.json')
  return {
    config: parseConfig(await readText(file), file),
    globals: cli === 'claude' ? parseConfig(await readText(globalFile), globalFile) : {}
  }
}

async function readState(homeDir: string, cli: CliId, installed: InstalledCli | null, catalog: Catalog): Promise<CliState> {
  const file = settingsFile(homeDir, cli)
  try {
    return describe(cli, file, installed, catalog, await readConfigs(homeDir, cli, installed))
  } catch (error) {
    return describe(cli, file, installed, catalog, { config: {} }, error instanceof Error ? error.message : String(error))
  }
}

async function context(homeDir: string, cli: CliId): Promise<{ installed: InstalledCli | null; catalog: Catalog }> {
  const installed = await installedCli(cli)
  return { installed, catalog: await catalogFor(cli, installed, path.join(homeDir, '.skill-ops', 'catalogs')) }
}

export async function loadSettings(homeDir: string, cli: CliId): Promise<CliSettings> {
  let known: Awaited<ReturnType<typeof context>>
  try {
    known = await context(homeDir, cli)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    const installed = await installedCli(cli).catch(() => null)
    const file = settingsFile(homeDir, cli)
    return { cli, file, installed: installed?.version ?? null, catalogVersion: '', fields: [], values: {}, problems: [], error: reason }
  }
  const { installed, catalog } = known
  return { ...(await readState(homeDir, cli, installed, catalog)), fields: catalog.fields.map(publicField) }
}

/** The secrets shown for one setting, by tag. */
export async function settingSecrets(homeDir: string, cli: CliId, id: string): Promise<Hidden> {
  const { installed, catalog } = await context(homeDir, cli)
  const found: Hidden = new Map()
  const field = catalog.fields.find((f) => f.path.join('.') === id)
  if (!field) return found
  const { config, globals } = await readConfigs(homeDir, cli, installed)
  const value = getIn(field.global ? globals : config, field.path)
  if (value !== undefined) hide(value, field.path.at(-1), found)
  return found
}

/**
 * The value to write, given what the file says now. Someone may have changed the setting since the
 * panel showed it: list items added or removed there are kept, and anything else is refused.
 */
function nextValue(field: CatalogField, config: Config, value: JsonValue | undefined, shown: Shown | undefined, exact: boolean): JsonValue | undefined {
  const name = field.path.at(-1)
  const current = getIn(config, field.path)
  const found: Hidden = new Map()
  const visible = current === undefined ? undefined : hide(current, name, found)
  if (exact && !sameValue(shown?.value, visible)) throw new Error('Settings changed. Refresh first.')
  let wanted = value
  const isWhole = field.kind === 'list' || field.kind === 'choices' || field.kind === 'json'
  if (shown && isWhole && !sameValue(shown.value, visible)) {
    const seen = shown.value ?? []
    const now = visible ?? []
    if (field.kind === 'json' || ![seen, now, value].every(Array.isArray)) {
      throw new Error('This setting was changed somewhere else in the meantime. Refresh to see it.')
    }
    const before = seen as JsonValue[]
    const edited = value as JsonValue[]
    const kept = (now as JsonValue[]).filter((item) => edited.includes(item) || !before.includes(item))
    wanted = [...kept, ...edited.filter((item) => !before.includes(item) && !kept.includes(item))]
  }
  if (wanted === undefined) return undefined
  const real = restore(wanted, found)
  const wrong = check(field, real)
  if (wrong) throw new Error(wrong)
  return real
}

/**
 * Sets one value, or removes it when `value` is undefined. Refuses anything the installed version
 * would not accept, because one bad value can make a CLI ignore the whole file. `shown` is what the
 * person saw when they began.
 */
export function saveSetting(
  homeDir: string,
  cli: CliId,
  at: string[],
  value: JsonValue | undefined,
  shown?: Shown,
  exact = false
): Promise<CliState> {
  return inTurn(`settings ${cli}`, async () => {
    const file = settingsFile(homeDir, cli)
    const { installed, catalog } = await context(homeDir, cli)
    const field = catalog.fields.find((f) => f.path.join('.') === at.join('.'))
    if (value !== undefined && !field) throw new Error(`${at.join('.')} is not a setting in this version`)
    // A key no version knows can only be removed.
    const next = (config: Config) => (field ? nextValue(field, config, value, shown, exact) : undefined)
    if (cli === 'codex') {
      if (!installed) throw new Error('Codex is not installed')
      return withCodex(installed.path, path.dirname(file), async (call) => {
        const wanted = next(await readCodex(call))
        await backUp(homeDir, cli, file, await readText(file))
        await writeCodex(call, at, wanted)
        return describe(cli, file, installed, catalog, { config: await readCodex(call) })
      })
    }
    if (field?.global) {
      const globalFile = path.join(homeDir, '.claude.json')
      await withLock(globalFile, () => editJson(homeDir, 'claude-global', globalFile, at, next))
    } else await editJson(homeDir, cli, file, at, next)
    return readState(homeDir, cli, installed, catalog)
  })
}

/** Turns a plugin, MCP server or skill on or off where its CLI looks for that. */
export function saveSwitch(
  homeDir: string,
  target: {
    kind: 'plugin' | 'mcp' | 'skill'
    cli: SkillProviderId | 'shared'
    name: string
    value: string
    skillPath?: string
    skillPaths?: string[]
    projectPath?: string
    targetId?: string
    preserveOtherCopies?: string[]
  }
): Promise<void> {
  if (target.kind === 'skill') {
    return saveSkillSwitch(homeDir, target)
  }
  const { kind, cli, name, value } = target
  if (cli === 'shared') return Promise.reject(new Error('Only skills can be switched for shared'))
  const on = value === 'on'
  return inTurn(`settings ${cli}`, async () => {
    if (cli === 'codex') {
      const installed = await installedCli(cli)
      if (!installed) throw new Error('Codex is not installed')
      const file = settingsFile(homeDir, cli)
      await withCodex(installed.path, path.dirname(file), async (call) => {
        const table = kind === 'mcp' ? 'mcp_servers' : 'plugins'
        if (!getIn(await readCodex(call), [table, name])) {
          throw new Error(`${name} is no longer in config.toml`)
        }
        await backUp(homeDir, cli, file, await readText(file))
        await writeCodex(call, [table, name, 'enabled'], on)
      })
    } else if (cli === 'claude' && kind === 'plugin') {
      await editJson(homeDir, cli, settingsFile(homeDir, cli), ['enabledPlugins', name], () => on)
    } else if (cli === 'agy' && kind === 'plugin') {
      const file = path.join(homeDir, '.gemini', 'config', 'config.json')
      await editJson(homeDir, 'agy-config', file, ['plugins', name, 'enabled'], () => on)
    } else throw new Error(`This cannot be changed here for ${cli}`)
  })
}

// Values worth offering for free-text settings

export type Model = { id: string; name: string; efforts: string[] }

async function claudeModels(homeDir: string): Promise<Model[]> {
  const folder = path.join(homeDir, '.claude', 'cache', 'model-catalog')
  const models = new Map<string, Model>()
  for (const name of (await fs.readdir(folder).catch(() => [] as string[])).filter((n) => /-cc\.json$/.test(n))) {
    const file = JSON.parse(await readText(path.join(folder, name))) as {
      catalog?: { config?: { models?: { id: string; name: string; thinking?: { effort_options?: { id: string }[] } }[] } }
    }
    for (const { id, name: label, thinking } of file.catalog?.config?.models ?? []) {
      models.set(id, { id, name: label, efforts: (thinking?.effort_options ?? []).map((e) => e.id) })
    }
  }
  return [...models.values()]
}

async function codexModels(call: CodexCall): Promise<(Model & { tiers: string[] })[]> {
  const { data } = (await call('model/list', {})) as {
    data: {
      model: string
      displayName?: string
      supportedReasoningEfforts?: { reasoningEffort: string }[]
      serviceTiers?: { id: string }[]
    }[]
  }
  return data.map((m) => ({
    id: m.model,
    name: m.displayName ?? m.model,
    efforts: (m.supportedReasoningEfforts ?? []).map((e) => e.reasoningEffort),
    tiers: (m.serviceTiers ?? []).map((t) => t.id)
  }))
}

/** `agy models` prints one line per model and effort: an id ending in the effort, a tab, a label. */
async function agyModels(program: string): Promise<Model[]> {
  const models = new Map<string, Model>()
  for (const row of (await output(program, ['models'])).split(/\r?\n/)) {
    const [id, label] = row.split('\t')
    if (!label) continue
    const effort = /-(none|low|medium|high|xhigh|max)$/.exec(id)?.[1]
    const base = effort ? id.slice(0, -effort.length - 1) : id
    const model = models.get(base) ?? { id: base, name: effort ? label.replace(/ \([^)]*\)\s*$/, '') : label.trim(), efforts: [] }
    if (effort) model.efforts.push(effort)
    models.set(base, model)
  }
  const order = ['none', 'low', 'medium', 'high', 'xhigh', 'max']
  for (const model of models.values()) model.efforts.sort((a, b) => order.indexOf(a) - order.indexOf(b))
  return [...models.values()]
}

/** The models a CLI offers now, with the effort levels of each. */
export async function listModels(homeDir: string, cli: CliId): Promise<Model[]> {
  if (cli === 'claude') return claudeModels(homeDir)
  const installed = await installedCli(cli)
  if (!installed) return []
  if (cli === 'agy') return agyModels(installed.path)
  return withCodex(installed.path, path.join(homeDir, '.codex'), codexModels)
}

export async function suggestValues(homeDir: string, cli: CliId, id: string): Promise<string[]> {
  const installed = await installedCli(cli)
  if (cli === 'claude') {
    if (/^(model|advisorModel)$/.test(id)) return ['opus', 'sonnet', 'haiku', 'fable', ...(await claudeModels(homeDir)).map((m) => m.id)]
    if (id !== 'outputStyle') return []
    const own = await fs.readdir(path.join(homeDir, '.claude', 'output-styles')).catch(() => [] as string[])
    return ['default', 'Explanatory', 'Learning', ...own.filter((n) => n.endsWith('.md')).map((n) => n.slice(0, -3))]
  }
  if (!installed) return []
  if (cli === 'agy') {
    if (id !== 'model') return []
    // AGY saves the label, the second column.
    const rows = (await output(installed.path, ['models'])).split(/\r?\n/)
    return rows.flatMap((row) => row.split('\t')[1]?.trim() || [])
  }
  if (!/(^|\.)(model|review_model|\w*_model|\w*reasoning_effort|service_tier|model_provider)$/.test(id)) return []
  return withCodex(installed.path, path.join(homeDir, '.codex'), async (call) => {
    if (id === 'model_provider') {
      const own = getIn(await readCodex(call), ['model_providers'])
      return ['openai', ...Object.keys(isObject(own) ? own : {})]
    }
    const data = await codexModels(call)
    if (id.endsWith('model')) return data.map((m) => m.id)
    const current = getIn(await readCodex(call), ['model'])
    const models = data.some((m) => m.id === current) ? data.filter((m) => m.id === current) : data
    const offered = models.flatMap((m) => (id.endsWith('effort') ? m.efforts : m.tiers))
    return [...new Set(offered)]
  })
}
