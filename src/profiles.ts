// Profiles keep only the differences from Default. The values displaced by the
// active profile stay local so switching back never replaces a whole CLI config.
import { composeInstructions } from './instructions.ts'
import { codexTransaction } from './settings/cli.ts'
import { samePath } from './paths.ts'
import * as path from 'node:path'
import { lstat } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { approveInstruction, instructionAccess, canEdit, readText, replaceText, saveText } from './files.ts'
import type {
  Rule,
  ProfileEditor,
  HubSnapshot,
  JsonValue,
  ProfileAction,
  ProfileSummary,
  SkillProviderId
} from './protocol.ts'
import { hide } from './settings/secrets.ts'
import { loadSettings, saveSetting, saveSwitch } from './settings/store.ts'

const providers = ['claude', 'codex', 'agy', 'dsh'] as const
const DEFAULT = 'Default'
type Values = Record<string, { value?: JsonValue }>
type Profile = {
  name: string
  values: Values
  advanced?: boolean
  rules?: Record<string, Rule>
  explicitAuto?: string[]
  append?: string
}
type Store = { active: string; base: Values; profiles: Profile[]; defaults?: Profile; applied?: Values }
type Binding = {
  target?: string
  skill?: string
  value: JsonValue | undefined
  write: (value: JsonValue | undefined, shown?: JsonValue) => Promise<unknown>
}
type Switch = Pick<Parameters<typeof saveSwitch>[1], 'kind' | 'name' | 'targetId'>
type Bindings = Map<string, Binding>

function file(home: string, cli: SkillProviderId): string {
  if (!providers.includes(cli)) throw new Error('Unknown provider')
  return path.join(home, '.skill-ops', 'profiles', cli + '.json')
}

function current(store: Store): Profile {
  if (store.active === DEFAULT) return (store.defaults ??= { name: DEFAULT, values: {} })
  const profile = store.profiles.find((p) => p.name === store.active)
  if (!profile) throw new Error('Active profile is missing')
  return profile
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function validValues(values: Values) {
  return (
    object(values) &&
    Object.entries(values).every(([key, entry]) => /^(skill|file|plugin|mcp|setting):.+/.test(key) && object(entry))
  )
}

function stableKey(key: string) {
  return key.replace(/^(skill:agy-[^:]+:).*?agy-sessions\/[^/]+\/builtin\/skills\//, '$1builtin/skills/')
}

function migrateKeys<T>(entries: Record<string, T>) {
  for (const [key, entry] of Object.entries(entries)) {
    const stable = stableKey(key)
    if (stable === key) continue
    entries[stable] ??= entry
    delete entries[key]
  }
}

function validateStore(store: Store, cli: SkillProviderId) {
  if (
    !Array.isArray(store.profiles) ||
    !validValues(store.base) ||
    (store.applied !== undefined && !validValues(store.applied)) ||
    (store.defaults !== undefined && store.defaults.name !== DEFAULT)
  )
    throw new Error()
  const names = new Set<string>()
  for (const profile of [...store.profiles, ...(store.defaults ? [store.defaults] : [])]) {
    if (
      !profile ||
      typeof profile.name !== 'string' ||
      !profile.name.trim() ||
      names.has(profile.name) ||
      (profile !== store.defaults && profile.name === DEFAULT) ||
      !validValues(profile.values) ||
      (profile.advanced !== undefined && typeof profile.advanced !== 'boolean') ||
      (profile.append !== undefined && typeof profile.append !== 'string')
    )
      throw new Error()
    names.add(profile.name)
    migrateKeys(profile.values)
    if (
      profile.explicitAuto !== undefined &&
      (!Array.isArray(profile.explicitAuto) || profile.explicitAuto.some((key) => typeof key !== 'string'))
    )
      throw new Error()
    if (profile.rules !== undefined) {
      if (!object(profile.rules)) throw new Error()
      migrateKeys(profile.rules)
      for (const [key, rule] of Object.entries(profile.rules)) {
        if (!key.startsWith('skill:')) throw new Error()
        validateRule(rule, profile, cli)
      }
    }
  }
  migrateKeys(store.base)
  if (store.applied) migrateKeys(store.applied)
}

async function read(home: string, cli: SkillProviderId) {
  const text = await readText(file(home, cli))
  const revision = createHash('sha256').update(text).digest('hex')
  try {
    const store: Store = text ? JSON.parse(text) : { active: DEFAULT, base: {}, profiles: [] }
    validateStore(store, cli)
    const summary: ProfileSummary = {
      active: store.active,
      advanced: !!current(store).advanced,
      names: [DEFAULT, ...store.profiles.map((p) => p.name)],
      overrides: Object.entries(current(store).values)
        .filter(([key]) => !current(store).advanced || !key.startsWith('skill:'))
        .map(([key, { value }]) => {
          if (typeof value === 'boolean') return { key, value: value ? 'On' : 'Off' }
          if (!portable(key, value, cli)) return { key }
          return { key, value: value === undefined ? 'Not set' : String(hide(value)) }
        }),
      revision
    }
    if (current(store).append !== undefined) summary.overrides.push({ key: 'instructions:Append', value: 'Append' })
    return { store, text, summary }
  } catch {
    throw new Error('Cannot read ' + file(home, cli) + '. Check ' + path.join(home, '.skill-ops', 'backups', 'profiles') + '.')
  }
}

function skillRuleKey(
  homeDir: string,
  cli: SkillProviderId,
  skillName: string,
  skillPath: string,
  targetId: string
): string {
  const location = path.relative(homeDir, skillPath).replaceAll('\\', '/')
  const runtime = cli === 'agy' ? targetId.split('::')[0] + ':' : ''
  return stableKey('skill:' + runtime + (cli === 'codex' || cli === 'agy' ? location : skillName))
}

function modeFromSimple(value: JsonValue | undefined): Rule['mode'] {
  return value === 'name-only'
    ? 'Name only'
    : value === false
      ? 'Disabled'
      : value === 'user-invocable-only'
        ? 'Manual'
        : 'Auto'
}

function attachRuleKeys(snap: HubSnapshot): void {
  for (const cli of providers) {
    const scope = snap.scopes[cli]
    for (const skill of [...scope.customSkills, ...scope.systemSkills, ...(scope.projectSkills ?? [])]) {
      for (const target of skill.activation?.targets ?? []) {
        if (target.state === 'unsupported' || (target.cli && target.cli !== cli)) continue
        target.ruleKey = skillRuleKey(snap.homeDir, cli, skill.name, target.skillPath ?? skill.path, target.id)
      }
    }
  }
  const shared = snap.scopes.shared
  for (const skill of [...shared.customSkills, ...shared.systemSkills, ...(shared.projectSkills ?? [])]) {
    for (const target of skill.activation?.targets ?? []) {
      if (target.state === 'unsupported' || !target.cli) continue
      target.ruleKey = skillRuleKey(snap.homeDir, target.cli, skill.name, target.skillPath ?? skill.path, target.id)
    }
  }
}

export async function profileSummaries(home: string, snap?: HubSnapshot): Promise<HubSnapshot['profiles']> {
  if (snap) attachRuleKeys(snap)
  const result: HubSnapshot['profiles'] = {}
  for (const cli of providers) {
    try {
      const { store, summary } = await read(home, cli)
      if (snap && summary.advanced) {
        const profile = current(store)
        const skillModes: Record<string, string> = {}
        for (const [key, binding] of switches(snap, cli)) {
          if (!binding.skill) continue
          const base = (store.base[key] ?? binding).value
          const inherited: Rule = (store.defaults?.advanced ? store.defaults.rules?.[key] : undefined) ?? {
            mode: modeFromSimple(base)
          }
          const simple = (profile.values[key] ?? store.base[key] ?? binding).value
          const rule: Rule = profile.rules?.[key] ?? { mode: modeFromSimple(simple) }
          skillModes[key] = (rule.mode === 'Inherit' ? inherited : rule).mode
        }
        summary.skillModes = skillModes
      }
      result[cli] = summary
    } catch {
      result[cli] = {
        active: 'Unavailable',
        names: [],
        revision: '',
        overrides: [],
        error: 'Check ' + file(home, cli) + ' and ' + path.join(home, '.skill-ops', 'backups', 'profiles') + '.'
      }
    }
  }
  return result
}

function switches(snap: HubSnapshot, cli: SkillProviderId, target?: Switch): Bindings {
  const scope = snap.scopes[cli]
  const bindings: Bindings = new Map()
  for (const { name, kind, enabled } of scope.extensions) {
    if (target && (target.kind !== kind || target.name !== name)) continue
    if (cli === 'dsh' || (kind === 'mcp' && cli !== 'codex')) continue
    bindings.set(kind + ':' + name, {
      value: enabled,
      write: (on) => saveSwitch(snap.homeDir, { cli, name, kind, value: on ? 'on' : 'off' })
    })
  }
  for (const skill of [...scope.customSkills, ...scope.systemSkills, ...(scope.projectSkills ?? [])]) {
    if (target && (target.kind !== 'skill' || target.name !== skill.name)) continue
    const targets = skill.activation?.targets ?? []
    const copies = targets.flatMap((t) => (t.skillPath ? [t.skillPath] : []))
    for (const target of targets) {
      if (target.state === 'unsupported' || (target.cli && target.cli !== cli)) continue
      const skillPath = target.skillPath ?? skill.path
      const key = skillRuleKey(snap.homeDir, cli, skill.name, skillPath, target.id)
      if (bindings.has(key)) continue
      bindings.set(key, {
        skill: skill.name,
        value:
          cli === 'claude' && (skill.use === 'name-only' || skill.use === 'user-invocable-only')
            ? skill.use
            : target.state === 'on',
        write: (on) =>
          saveSwitch(snap.homeDir, {
            cli,
            kind: 'skill',
            name: skill.name,
            skillPath,
            targetId: target.id,
            projectPath: skill.projectPath,
            preserveOtherCopies: copies,
            value: typeof on === 'string' ? on : on ? 'on' : 'off'
          })
      })
    }
  }
  return bindings
}

// Never restore a whole collection over its individual switches or copy credentials.
const globalFields =
  /^(enabledPlugins|skillOverrides|plugins|mcp_servers|skills|projects|env|model_providers|marketplaces|apps|profiles)$/
const hidden = (value: JsonValue | undefined) =>
  value !== undefined && /\*{8}[0-9a-f]{6}/.test(JSON.stringify(hide(value)))

async function bindingsFor(
  snap: HubSnapshot,
  cli: SkillProviderId,
  keys: string[],
  obsolete?: Set<string>
): Promise<Bindings> {
  const home = snap.homeDir
  const bindings: Bindings = keys.some((key) => /^(skill|plugin|mcp):/.test(key)) ? switches(snap, cli) : new Map()
  if (cli !== 'dsh' && keys.some((key) => key.startsWith('setting:'))) {
    const settings = await loadSettings(home, cli)
    if (settings.error) throw new Error('Cannot read settings. Check All settings first.')
    if (obsolete) {
      const known = new Set(settings.fields.map((field) => 'setting:' + field.path.join('.')))
      for (const key of keys) if (key.startsWith('setting:') && !known.has(key)) obsolete.add(key)
    }
    for (const field of settings.fields) {
      const id = field.path.join('.')
      const key = 'setting:' + id
      if (!keys.includes(key) || field.secret || field.managed || globalFields.test(field.path[0])) continue
      const value = settings.values[id]
      if (hidden(value)) continue
      bindings.set(key, {
        value,
        write: (next, shown) => saveSetting(home, cli, field.path, next, { value: shown }, true)
      })
    }
  }
  for (const item of snap.scopes[cli].instructions) {
    const key = 'file:' + path.relative(home, item.path).replaceAll('\\', '/')
    if (!keys.includes(key) || !(await canEdit(home, item.path))) continue
    const target = (await instructionAccess(home, item.path))?.target
    const value = await readText(target ?? item.path)
    bindings.set(key, {
      target,
      value,
      write: (next, shown) => saveText(home, item.path, String(shown), String(next), target)
    })
  }
  return bindings
}

function equal(a: JsonValue | undefined, b: JsonValue | undefined): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

function record(store: Store, key: string, before: JsonValue | undefined, after: JsonValue | undefined): void {
  const profile = current(store)
  store.base[key] ??= { value: before }
  if (equal(store.base[key].value, after)) {
    delete profile.values[key]
    delete store.base[key]
  } else profile.values[key] = { value: after }
}

function nameFor(store: Store, input: string, exclude?: Profile): string {
  const name = input.trim()
  if (!name || name.length > 64 || /[\x00-\x1f]/.test(name)) throw new Error('Use a name of 1 to 64 characters')
  if (
    [DEFAULT, ...store.profiles.filter((p) => p !== exclude).map((p) => p.name)].some(
      (n) => n.toLowerCase() === name.toLowerCase()
    )
  ) {
    throw new Error('This profile name is already taken')
  }
  return name
}

type Undo = () => Promise<unknown>
async function transaction<T>(home: string, work: (undo: Undo[]) => Promise<T>): Promise<T> {
  const undo: Undo[] = []
  try {
    return await work(undo)
  } catch (error) {
    let failed = false
    for (const revert of undo.reverse()) {
      try {
        await revert()
      } catch {
        failed = true
      }
    }
    if (failed) throw new Error('Could not restore all changes. Check the backups in ' + path.join(home, '.skill-ops', 'backups') + '.')
    throw error
  }
}

function persist(home: string, cli: SkillProviderId, text: string, store: Store) {
  return replaceText(home, 'profiles', file(home, cli), text, JSON.stringify(store, null, 2) + '\n')
}

function portable(key: string, value: JsonValue | undefined, cli: SkillProviderId): boolean {
  if (cli === 'claude' && key.startsWith('skill:') && (value === 'name-only' || value === 'user-invocable-only'))
    return true
  if (/^(skill|plugin|mcp):/.test(key)) return typeof value === 'boolean'
  if (
    !/^setting:(model|model_reasoning_effort|effortLevel|model_auto_compact_token_limit|tool_output_token_limit|model_context_window)$/.test(
      key
    )
  )
    return false
  return value === undefined || typeof value === 'number' || (typeof value === 'string' && !hidden(value))
}

export async function exportProfile(home: string, cli: SkillProviderId, shown: string): Promise<string> {
  const { store, summary } = await read(home, cli)
  if (shown !== summary.revision) throw new Error('Profiles changed. Refresh first.')
  const profile = current(store)
  // Workspace and plugin cache paths are local and may include private folder names.
  const local = (key: string) => {
    if (!key.startsWith('skill:') || (cli !== 'codex' && cli !== 'agy')) return false
    const location = key.slice(6).replace(/^agy-[^:]+:/, '')
    return !/^(?:\.(?:codex|agents|gemini)(?:\/(?:config|antigravity-cli))?|builtin)\/skills\//.test(location)
  }
  const values = Object.fromEntries(
    Object.entries(profile.values).filter(([key, entry]) => !local(key) && portable(key, entry.value, cli))
  )
  const advanced = profile.advanced ?? false
  const rules = Object.fromEntries(
    Object.entries(profile.rules ?? {})
      .filter(
        ([key, rule]) => !local(key) && (rule.mode !== 'Auto' || !!values[key] || profile.explicitAuto?.includes(key))
      )
      .map(([key, rule]) => [key, validateRule(rule, profile, cli)])
  )
  return JSON.stringify(hide({ version: 2, cli, name: profile.name, values, advanced, rules }), null, 2)
}

function imported(cli: SkillProviderId, name: string, text: string): Profile {
  try {
    if (new TextEncoder().encode(text).length > 262144) throw new Error()
    const data = JSON.parse(text)
    if (
      (data.version !== 1 && data.version !== 2) ||
      data.cli !== cli ||
      !data.values ||
      typeof data.values !== 'object' ||
      Array.isArray(data.values)
    )
      throw new Error()
    const values: Values = {}
    for (const [key, item] of Object.entries(data.values)) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error()
      const { value } = item as { value?: JsonValue }
      if (!portable(key, value, cli)) throw new Error()
      values[key] = { value }
    }
    migrateKeys(values)
    const profile: Profile = { name, values }
    if (data.version === 1) return profile
    if (
      typeof data.advanced !== 'boolean' ||
      !data.rules ||
      typeof data.rules !== 'object' ||
      Array.isArray(data.rules)
    )
      throw new Error()
    profile.advanced = data.advanced
    profile.rules = {}
    for (const [key, rule] of Object.entries(data.rules)) {
      if (!key.startsWith('skill:')) throw new Error()
      profile.rules[stableKey(key)] = validateRule(rule as Rule, profile, cli)
    }
    profile.explicitAuto = Object.entries(profile.rules)
      .filter(([, rule]) => rule.mode === 'Auto')
      .map(([key]) => key)
    return profile
  } catch {
    throw new Error('Invalid profile for this provider')
  }
}

function instructionKey(snap: HubSnapshot, cli: SkillProviderId) {
  if (
    cli === 'codex' &&
    snap.scopes.codex.instructions.some((i) => i.id === 'codex:AGENTS.override.md' && i.status !== 'empty')
  )
    return 'file:.codex/AGENTS.override.md'
  const item = snap.scopes[cli].instructions.find(
    (i) => i.id === cli + ':' + (cli === 'agy' ? 'GEMINI.md' : cli === 'claude' ? 'CLAUDE.md' : 'AGENTS.md')
  )
  if (!item) throw new Error('No instruction file for this provider')
  return 'file:' + path.relative(snap.homeDir, item.path).replaceAll('\\', '/')
}

function environment(snap: HubSnapshot, cli: SkillProviderId, store: Store, fileKey: string, disk: string) {
  const bindings = switches(snap, cli)
  const skills = [...bindings].filter(([, b]) => b.skill)
  const global = String(store.base[fileKey]?.value ?? disk)
  const stamp = createHash('sha256')
    .update(JSON.stringify([fileKey, disk, skills]))
    .digest('hex')
  const counts = new Map<string, number>()
  for (const [, binding] of skills) counts.set(binding.skill!, (counts.get(binding.skill!) ?? 0) + 1)
  const rows = skills.map(([key, binding]) => {
    const base = (store.base[key] ?? binding).value
    const defaultRule = store.defaults?.advanced ? store.defaults.rules?.[key] : undefined
    const inherited: Rule = defaultRule ?? { mode: modeFromSimple(base) }
    const profile = current(store)
    const simple = (profile.values[key] ?? store.base[key] ?? binding).value
    const rule: Rule = profile.rules?.[key] ?? { mode: modeFromSimple(simple) }
    const name = binding.skill!
    const location = key
      .slice(6)
      .replace(/\/SKILL\.md$/, '')
      .replace(/\/skills\/[^/]+$/, '')
    const scope =
      counts.get(name)! > 1
        ? location
            .replace(/^agy-global:/, 'Global: ')
            .replace(/^agy-orca-chat:/, 'Orca Chat: ')
            .replace(/^agy-orca:/, 'Orca AGY: ')
        : ''
    return { key, name, scope, rule, inherited }
  })
  return { global, stamp, rows }
}

async function instructionState(snap: HubSnapshot, cli: SkillProviderId, store: Store) {
  const primary = instructionKey(snap, cli)
  const profile = current(store)
  const links: { file: string; target: string }[] = []
  const files = []
  for (const item of snap.scopes[cli].instructions) {
    const key = 'file:' + path.relative(snap.homeDir, item.path).replaceAll('\\', '/')
    const secondary = cli === 'agy' && item.id.startsWith('agy-orca') && item.id.endsWith(':GEMINI.md')
    if (key !== primary && !secondary) continue
    const access = await instructionAccess(snap.homeDir, item.path)
    if (access && !access.allowed) links.push({ file: item.path, target: access.target })
    const disk = access?.allowed && (await canEdit(snap.homeDir, item.path)) ? await readText(access.target) : undefined
    let conflict = false
    if (disk !== undefined) {
      try {
        // Append belongs to the main file. Each isolated home has its own base.
        reconcileFile(store, secondary ? { ...profile, append: undefined } : profile, key, disk)
      } catch {
        conflict = true
      }
    }
    files.push({
      key,
      disk,
      conflict,
      target: access?.target,
      title: item.title,
      runtime: secondary ? item.id.split(':')[0] : 'agy-global'
    })
  }
  const disk = files.find((f) => f.key === primary)?.disk
  const env = environment(snap, cli, store, primary, disk ?? '')
  env.stamp = createHash('sha256')
    .update(JSON.stringify([env.stamp, files]))
    .digest('hex')
  return { primary, disk, env, links, files, conflict: files.some((f) => f.conflict) }
}

export async function profileEditor(snap: HubSnapshot, cli: SkillProviderId, shown: string): Promise<ProfileEditor> {
  const { store, summary } = await read(snap.homeDir, cli)
  if (shown !== summary.revision) throw new Error('Profiles changed. Refresh first.')
  const profile = current(store)
  const {
    primary: key,
    disk,
    env: { stamp, rows, global },
    files,
    links,
    conflict
  } = await instructionState(snap, cli, store)
  const blocked = files.find((f) => f.disk === undefined)
  return {
    stamp,
    baseText: String(hide(global)),
    activationBlock: String(hide(activationBlock(String(store.applied?.[key]?.value ?? '')) ?? '')),
    unavailable: Boolean(blocked),
    conflict,
    links,
    runtimeFiles: files
      .filter((f) => f.key !== key)
      .map((f) => ({ title: f.title, text: String(hide(f.disk ?? 'Unavailable')) })),
    warning: conflict
      ? 'The activation block changed outside Skill Ops. Review the preview in Instructions before keeping the file.'
      : blocked
        ? unavailable(blocked.key)
        : key.endsWith('AGENTS.override.md')
          ? 'AGENTS.override.md takes priority over AGENTS.md.'
          : files.length > 1
            ? 'Activation rules are applied separately to each AGY home. Edit changes the global file.'
            : '',
    rules: rows.map(({ key, name, scope, rule, inherited }) => ({
      key,
      name,
      scope,
      rule: { ...rule, condition: String(hide(rule.condition ?? '')) },
      inherited: inherited.mode
    })),
    mode: profile.append !== undefined ? 'Append' : profile.values[key] ? 'Replace' : 'Inherit',
    text: String(
      hide(
        profile.name === DEFAULT
          ? (store.base[key]?.value ?? disk ?? '')
          : (profile.append ?? profile.values[key]?.value ?? '')
      )
    ),
    preview: String(hide(disk ?? 'Instruction file unavailable'))
  }
}

function overlay(
  cli: SkillProviderId,
  profile: Profile,
  env: ReturnType<typeof environment>,
  fileKey: string,
  runtime = 'agy-global'
): Values {
  const applied: Values = {}
  const lines = new Set<string>()
  const prompts = new Map<string, string>()
  if (profile.advanced) {
    for (const { key, name, scope, inherited } of env.rows) {
      if (cli === 'agy' && !key.startsWith('skill:' + runtime + ':')) continue
      const rule = profile.rules?.[key]
      if (!rule) continue
      const { mode, condition } = rule.mode === 'Inherit' ? inherited : rule
      if (cli === 'agy' && scope && mode !== 'Disabled') {
        const prompt = JSON.stringify([mode, condition])
        if (prompts.has(name) && prompts.get(name) !== prompt)
          throw new Error('Use the same activation rule for enabled AGY copies of ' + name)
        prompts.set(name, prompt)
      }
      const manual = mode === 'Manual'
      applied[key] = {
        value:
          mode === 'Name only' && cli === 'claude'
            ? 'name-only'
            : manual && cli === 'claude'
              ? 'user-invocable-only'
              : mode !== 'Disabled'
      }
      const skill = JSON.stringify(name) + (scope && cli !== 'agy' ? ' (' + JSON.stringify(scope) + ')' : '')
      if (manual && cli !== 'claude') lines.add('- Use ' + skill + ' only on explicit user request.')
      if (mode === 'Always') lines.add('- Read and apply ' + skill + ' at session start and throughout the session.')
      if (mode === 'Conditional') lines.add('- Read and apply ' + skill + ' whenever and only when: ' + condition)
    }
  }
  if (profile.append !== undefined || lines.size) {
    const base = String(profile.values[fileKey]?.value ?? env.global)
    const block = lines.size
      ? '<!-- skill-ops:start -->\n## Skill activation\n' + [...lines].join('\n') + '\n<!-- skill-ops:end -->'
      : ''
    applied[fileKey] = { value: composeInstructions(base, profile.append, block) }
  }
  return applied
}

function validateRule(rule: Rule, profile: Profile, cli: SkillProviderId): Rule {
  const mode = rule?.mode
  if (mode === 'Name only' && cli === 'claude') return { mode }
  if (
    !['Disabled', 'Auto', 'Manual', 'Always', 'Conditional', 'Inherit'].includes(mode) ||
    (mode === 'Inherit' && profile.name === DEFAULT)
  )
    throw new Error('Invalid activation rule')
  if (mode !== 'Conditional') return { mode }
  const condition = typeof rule.condition === 'string' ? rule.condition.trim() : ''
  if (!condition || condition.length > 500 || /[\r\n]|skill-ops:/.test(condition) || hidden(condition))
    throw new Error('Enter a single condition of 1 to 500 characters without secrets')
  return { mode, condition }
}

function unavailable(key: string) {
  return (
    'Cannot edit ' +
    key.slice(5) +
    '. Check permissions or approve the symlink in Profile > Instructions. Only regular Markdown targets are supported.'
  )
}

function plain(text: string) {
  return text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
}

function activationBlock(prior: string) {
  return plain(prior).match(/<!-- skill-ops:start -->[\s\S]*?<!-- skill-ops:end -->\n?$/)?.[0]
}

// Preserve external edits before composing the next instructions. Only remove
// a generated block when it still matches what we wrote byte for byte (modulo EOL).
function reconcileFile(store: Store, profile: Profile, key: string, disk: string) {
  const prior = (store.applied?.[key] ?? profile.values[key])?.value
  if (typeof prior !== 'string' || plain(prior) === plain(disk)) return
  const block = activationBlock(prior)
  let edited = plain(disk)
  if (block && edited.includes(block.trimEnd())) {
    const at = edited.indexOf(block.trimEnd())
    const end = at + (edited.slice(at).startsWith(block) ? block.length : block.trimEnd().length)
    const prefix = edited.slice(0, at)
    const original = String(store.base[key]?.value ?? '')
    const restored =
      !profile.append && !profile.values[key] && prefix === plain(original).replace(/\n+$/, '') + '\n\n'
        ? original
        : prefix.replace(/\n\n$/, '')
    const after = edited.slice(end)
    edited = after ? prefix + after : restored
  } else if (block && /<!-- skill-ops:(start|end)/.test(edited)) {
    throw new Error('Edited activation block. Open Profile > Instructions to review and keep the edited file.')
  }
  if (profile.append !== undefined) {
    const append = plain(profile.append).replace(/\n+$/, '')
    const suffix = '\n\n' + append
    const pos = edited.lastIndexOf(suffix)
    if (pos >= 0) edited = edited.slice(0, pos) + edited.slice(pos + suffix.length).replace(/^\n/, '')
    else if (edited.trimEnd() === append) edited = ''
    else {
      // The boundary is ambiguous. Preserve the entire edited text as a profile replacement.
      delete profile.append
      profile.values[key] = { value: edited }
    }
  }
  if (profile.values[key]) profile.values[key] = { value: edited }
  else store.base[key] = { value: edited }
}

export async function changeProfile(snap: HubSnapshot, cli: SkillProviderId, shown: string, action: ProfileAction) {
  const home = snap.homeDir
  const { store, summary, text } = await read(home, cli)
  if (shown !== summary.revision) throw new Error('Profiles changed. Refresh first.')
  const active = current(store)
  const defaults = (store.defaults ??= { name: DEFAULT, values: {} })
  if (action.kind === 'approve-link') {
    if (!snap.scopes[cli].instructions.some((item) => item.path === action.file && item.category === 'instruction'))
      throw new Error('Unknown instruction path')
    return approveInstruction(home, action.file, action.target)
  }
  const previous = { ...active.values, ...store.applied }
  const { primary: fileKey, disk, env, files, conflict } = await instructionState(snap, cli, store)
  if (conflict && action.kind !== 'recover')
    throw new Error('Edited activation block. Open Profile > Instructions to review and keep the edited file.')
  let next: Profile
  if (action.kind === 'recover') {
    if (action.stamp !== env.stamp || !conflict) throw new Error('Instructions changed. Refresh first.')
    for (const file of files) {
      if (!file.conflict || file.disk === undefined) continue
      const kept = plain(file.disk).replace(/<!--\s*skill-ops:(?:start|end)\b[^>]*-->\r?\n?/g, '')
      if ((file.key === fileKey && active.append !== undefined) || active.values[file.key]) {
        if (file.key === fileKey) delete active.append
        active.values[file.key] = { value: kept }
      } else store.base[file.key] = { value: kept }
    }
    active.advanced = false
    next = active
  } else if (action.kind === 'rename' || action.kind === 'delete') {
    if (active.name === DEFAULT) throw new Error('Default cannot be renamed or deleted')
    if (action.kind === 'rename') {
      active.name = nameFor(store, action.name, active)
      store.active = active.name
      return persist(home, cli, text, store)
    }
    if (action.name !== active.name) throw new Error('Profile changed')
    store.profiles = store.profiles.filter((p) => p !== active)
    next = defaults
  } else if (action.kind === 'create' || action.kind === 'import') {
    const name = nameFor(store, action.name)
    if (action.kind === 'import') {
      next = imported(cli, name, action.text)
      const skills = new Set(env.rows.map(({ key }) => key))
      for (const [key, rule] of Object.entries(next.rules ?? {})) {
        if (!skills.has(key) && rule.mode === 'Auto') delete next.rules![key]
      }
      if (Object.entries(next.rules ?? {}).some(([key, rule]) => rule.mode !== 'Auto' && !skills.has(key))) {
        throw new Error('Some Advanced rules require unavailable skills. Check installed skills and paths.')
      }
    } else {
      const source: Profile | undefined =
        action.from === DEFAULT ? { name: DEFAULT, values: {} } : store.profiles.find((p) => p.name === action.from)
      if (!source) throw new Error('Unknown base profile')
      next = { ...source, name, values: { ...source.values } }
      if (action.model) next.values['setting:model'] = { value: action.model }
    }
    store.profiles.push(next)
  } else if (action.kind === 'policies' || action.kind === 'instructions') {
    if (action.stamp !== env.stamp) throw new Error('Skills or instructions changed. Refresh first.')
    next = active
    if (action.kind === 'instructions') {
      if (
        !['Inherit', 'Append', 'Replace'].includes(action.mode) ||
        (active.name === DEFAULT && action.mode !== 'Replace')
      )
        throw new Error('Invalid instruction mode')
      if (
        action.mode !== 'Inherit' &&
        (!action.text.trim() ||
          new TextEncoder().encode(action.text).length > 131072 ||
          hidden(action.text) ||
          action.text.includes('<!-- skill-ops:'))
      )
        throw new Error('Enter instructions without secrets or managed markers')
      if (active.name === DEFAULT) {
        if (disk === undefined) throw new Error(unavailable(fileKey))
        store.base[fileKey] = { value: action.text }
        env.global = action.text
        previous[fileKey] = { value: disk }
      }
      delete next.values[fileKey]
      delete next.append
      if (action.mode === 'Append') next.append = action.text
      if (active.name !== DEFAULT && action.mode === 'Replace') next.values[fileKey] = { value: action.text }
    } else {
      if (typeof action.advanced !== 'boolean') throw new Error('Invalid mode')
      if (action.advanced) {
        next.rules = { ...next.rules }
        const explicitAuto = new Set(next.explicitAuto)
        for (const { key, rule } of env.rows) {
          const saved = validateRule(action.rules[key] ?? rule, next, cli)
          if (saved.mode !== 'Auto') explicitAuto.delete(key)
          else if (rule.mode !== 'Auto') explicitAuto.add(key)
          next.rules[key] = saved
        }
        next.explicitAuto = [...explicitAuto]
      }
      next.advanced = action.advanced
    }
  } else if (action.kind === 'inherit') {
    if (action.key !== 'instructions:Append' && !Object.hasOwn(active.values, action.key))
      throw new Error('Unknown override')
    next = { ...active, values: { ...active.values } }
    if (action.key === 'instructions:Append') delete next.append
    delete next.values[action.key]
    store.profiles = store.profiles.map((p) => (p === active ? next : p))
  } else {
    if (action.kind !== 'activate' || !summary.names.includes(action.name)) throw new Error('Unknown profile')
    if (action.name === active.name) return
    next = store.profiles.find((p) => p.name === action.name) ?? defaults
  }

  const applied = overlay(cli, next, env, fileKey)
  for (const file of files) {
    if (file.key === fileKey) continue
    const global = String(store.base[file.key]?.value ?? file.disk ?? '')
    Object.assign(applied, overlay(cli, { ...next, append: undefined }, { ...env, global }, file.key, file.runtime))
  }
  // Keep the Simple switches and the authored instructions independent of the
  // temporary values written by Advanced. Only the merged result reaches the CLI.
  const desired = { ...next.values, ...applied }
  const keys = [...new Set([...Object.keys(previous), ...Object.keys(desired)])]
  const obsolete = new Set<string>()
  const bindings = await bindingsFor(snap, cli, keys, obsolete)
  const skipped: string[] = []
  const base: Values = {}
  const writes: Array<{ binding: Binding; wanted: JsonValue | undefined }> = []
  const destinations = new Map<string, JsonValue | undefined>()
  for (const file of files) {
    if (file.target && !keys.includes(file.key)) destinations.set(file.target, file.disk)
  }
  for (const key of keys) {
    const binding = bindings.get(key)
    if (!binding) {
      // Removing an override must remain possible after uninstalling its tool.
      if (/^(skill|plugin|mcp):/.test(key) && action.kind !== 'import') continue
      if (!desired[key] && !key.startsWith('file:')) continue
      // Keep stale overrides in the profile for later repair. A denied link or
      // an unreadable file must never be mistaken for an externally deleted file.
      if (key.startsWith('file:') && !applied[key] && action.kind !== 'import') {
        const missing = await lstat(path.resolve(home, key.slice(5))).then(
          () => false,
          (err: { code?: string }) => err.code === 'ENOENT'
        )
        if (missing) {
          if (desired[key]) skipped.push(key)
          continue
        }
      }
      if (
        obsolete.has(key) &&
        action.kind !== 'import' &&
        !(action.kind === 'create' && action.model && key === 'setting:model')
      ) {
        skipped.push(key)
        continue
      }
      if (action.kind === 'inherit' && key === action.key) continue
      if (key.startsWith('file:')) throw new Error(unavailable(key))
      throw new Error('Unavailable profile item: ' + key)
    }
    const inherited = store.base[key] ?? { value: binding.value }
    const normalize = (value: JsonValue | undefined) =>
      key.startsWith('file:') && typeof value === 'string' ? value.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n') : value
    const managed = files.find((f) => f.key === key)
    if (managed && (!equal(managed.disk, binding.value) || managed.target !== binding.target))
      throw new Error('Instructions changed. Refresh first.')
    const changed = previous[key] && !equal(normalize(previous[key].value), normalize(binding.value))
    if (changed && !managed && store.applied?.[key] && key.startsWith('file:'))
      throw new Error('Instruction priority changed. Restore the previous instruction path before switching.')
    if (changed && !store.applied?.[key] && next === active && !managed && action.kind !== 'recover') {
      throw new Error('Profile item changed externally. Switch to Default and back to refresh overrides.')
    }
    if (changed && !managed && !store.applied?.[key] && next !== active) {
      // Keep manual edits to an active override when leaving the profile.
      active.values[key] = { value: binding.value }
    }
    if (desired[key]) base[key] = inherited
    const wanted = (desired[key] ?? inherited).value
    if (binding.target) {
      if (destinations.has(binding.target)) {
        if (!equal(normalize(destinations.get(binding.target)), normalize(wanted)))
          throw new Error('Different instructions target the same linked file.')
        continue
      }
      destinations.set(binding.target, wanted)
    }
    if (!equal(normalize(binding.value), normalize(wanted))) writes.push({ binding, wanted })
  }
  store.applied = applied
  store.active = next.name
  store.base = base
  const commit = () =>
    transaction(home, async (undo) => {
      for (const { binding, wanted } of writes) {
        await binding.write(wanted, binding.value)
        undo.push(() => binding.write(binding.value, wanted))
      }
      await persist(home, cli, text, store)
    })
  if (cli === 'codex' && writes.length > 1) await codexTransaction(path.join(home, '.codex'), commit)
  else await commit()
  if (skipped.length) return 'Skipped unavailable overrides: ' + skipped.join(', ')
}

// Keep the existing single-edit handlers authoritative, including shared switches
// which can change several providers or several copies of a skill at once.
export async function editWithProfile<T>(
  home: string,
  provider: SkillProviderId | 'shared',
  scan: () => Promise<HubSnapshot>,
  target: string | Switch,
  edit: () => Promise<T>,
  scanned?: (snapshot: HubSnapshot) => void
): Promise<T> {
  const active = []
  let cached: HubSnapshot | undefined
  const initial = async () => (cached ??= await scan())
  for (const cli of provider === 'shared' ? providers : [provider]) {
    if (
      provider === 'shared' &&
      typeof target === 'string' &&
      !target.startsWith('file:.' + (cli === 'agy' ? 'gemini' : cli) + '/')
    )
      continue
    if (provider === 'shared' && typeof target !== 'string' && target.targetId && !target.targetId.startsWith(cli))
      continue
    const { store, text } = await read(home, cli)
    if (
      typeof target === 'string' &&
      /^setting:(skills|skillOverrides|mcp_servers|plugins|enabledPlugins)(\.|$)/.test(target) &&
      (current(store).advanced || store.active !== DEFAULT)
    )
      throw new Error('Edit individual items on the provider tab while a profile or Advanced is active.')
    if (typeof target === 'string' && store.applied?.[target])
      throw new Error('Edit managed instructions through Profiles.')
    if (
      typeof target !== 'string' &&
      target.kind === 'skill' &&
      current(store).advanced &&
      (provider !== 'shared' ||
        ((!target.targetId || target.targetId.startsWith(cli)) && switches(await initial(), cli, target).size))
    )
      throw new Error('Use the Advanced skill editor for ' + cli)
    if (store.active !== DEFAULT) active.push({ cli, store, text })
  }
  if (!active.length) return edit()
  const capture = (snap: HubSnapshot, cli: SkillProviderId) =>
    typeof target === 'string' ? bindingsFor(snap, cli, [target]) : switches(snap, cli, target)
  const before = await initial()
  if (!samePath(before.homeDir, home)) throw new Error('Home changed. Refresh first.')
  const inputs: Array<{ cli: SkillProviderId; store: Store; text: string; bindings: Bindings }> = []
  for (const item of active) {
    const bindings = await capture(before, item.cli)
    if (!bindings.size) continue
    inputs.push({ ...item, bindings })
  }
  if (!inputs.length) return edit()

  return transaction(home, async (undo) => {
    const result = await edit()
    let after: HubSnapshot
    const captures = new Map<SkillProviderId, Bindings>()
    try {
      after = await scan()
      if (!samePath(after.homeDir, home)) throw new Error('Home changed during the edit.')
      for (const { cli } of inputs) captures.set(cli, await capture(after, cli))
    } catch (error) {
      for (const { cli, bindings } of inputs) {
        for (const [key, binding] of bindings)
          undo.push(async () => {
            const current = typeof target === 'string' ? (await bindingsFor(before, cli, [key])).get(key) : undefined
            await binding.write(binding.value, current?.value)
          })
      }
      throw error
    }
    scanned?.(after)
    const changedStores = []
    for (const { cli, store, text, bindings } of inputs) {
      const latest = captures.get(cli)!
      let changed = false
      for (const [id, binding] of bindings) {
        const saved = latest.get(id)
        if (!saved || equal(binding.value, saved.value)) continue
        undo.push(() => saved.write(binding.value, saved.value))
        record(store, id, binding.value, saved.value)
        changed = true
      }
      if (changed) changedStores.push({ cli, store, text })
    }
    // Register all native switch undos before persisting any shared profile.
    for (const { cli, store, text } of changedStores) {
      await persist(home, cli, text, store)
      undo.push(() => replaceText(home, 'profiles', file(home, cli), JSON.stringify(store, null, 2) + '\n', text))
    }
    return result
  })
}
