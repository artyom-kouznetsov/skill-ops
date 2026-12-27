// Turns the worker's snapshot into the groups of rows each page shows. No DOM, so tests can run it.
import type {
  AgentModel,
  AgentScopeId,
  BotSnapshot,
  CliId,
  ExtensionItem,
  HubSnapshot,
  InstructionItem,
  JsonValue,
  ProfileSummary,
  ScopeId,
  Shown,
  SkillItem,
  SkillProviderId,
  SkillProviderTarget,
  SkillTreeNode
} from '../protocol.ts'
import type { IconName } from './dom.ts'

export type Page =
  | {
      kind: 'profiles'
      title: string
      provider: SkillProviderId
      mode?: 'policies' | 'instructions' | 'create' | 'duplicate' | 'rename' | 'import' | 'export'
      skill?: string
      keys?: string[]
    }
  | { kind: 'file'; title: string; path: string; redact?: boolean }
  | { kind: 'skill'; title: string; skill: SkillItem }
  | { kind: 'folder'; title: string; nodes: SkillTreeNode[] }
  | { kind: 'built-in'; title: string; scope: AgentScopeId }
  | { kind: 'extension'; title: string; item: ExtensionItem; scope: ScopeId }
  | { kind: 'bot'; title: string; id: string }
  | { kind: 'memory'; title: string; folder: string; path: string }
  | { kind: 'settings'; title: string; cli: CliId; query?: string }
  | { kind: 'settings-group'; title: string; cli: CliId }
  | { kind: 'setting'; title: string; cli: CliId; id: string }
  | { kind: 'unknown-setting'; title: string; cli: CliId; path: string[]; reason: string }

/** Where a control saves the picked value. */
export type Change =
  | { kind: 'profile'; cli: SkillProviderId; shown: string }
  | { kind: 'skill-mode'; cli: SkillProviderId; shown: string }
  | { kind: 'setting'; cli: CliId; path: string[]; shown: Shown }
  | { kind: 'bot'; folder: string; field: 'model' | 'effort' }
  | {
      kind: 'use'
      target: {
        kind: 'plugin' | 'mcp' | 'skill'
        cli: SkillProviderId | 'shared'
        name: string
        skillPath?: string
        skillPaths?: string[]
        projectPath?: string
        targetId?: string
        preserveOtherCopies?: string[]
      }
    }

export type Choice = { label: string; value: JsonValue | undefined; description?: string }

/** A switch has two choices, on first; a select has any number. */
export type Control = { choices: Choice[]; change: Change } & (
  | { kind: 'switch'; on: boolean; mixed?: boolean; unsupported?: boolean; reason?: string }
  | { kind: 'select'; selected: number }
)

export type Row = {
  icon?: IconName
  title: string
  value?: string
  muted?: boolean
  /** Pressing the row opens this page. */
  page?: Page
  /** Shown at the end of the row instead of the value. */
  control?: Control
  /** Tooltip, when the title is not the real name. */
  hint?: string
  /** The person set this one. */
  changed?: boolean
}
export type Group = { title: string; rows: Row[] }

export const SCOPE_LABELS: Record<ScopeId, string> = {
  claude: 'Claude',
  codex: 'Codex',
  agy: 'AGY',
  dsh: 'DeepSeek',
  shared: 'Shared',
  bots: 'Bots'
}

export const PROVIDER_NAMES: Record<ScopeId, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  agy: 'Antigravity (AGY)',
  dsh: 'DeepSeek Harness',
  shared: 'Shared',
  bots: 'Bots'
}

const AGENT_SCOPES: AgentScopeId[] = ['claude', 'codex', 'agy', 'dsh', 'shared']
const SKILL_PROVIDERS: readonly SkillProviderId[] = ['claude', 'codex', 'agy', 'dsh']

export function isScopeVisible(snapshot: HubSnapshot, id: ScopeId): boolean {
  if (id === 'bots' && !snapshot.showOrcaBots) return false
  if (snapshot.visibility && snapshot.visibility[id] === false) return false
  return true
}

export function visibleScopes(snapshot: HubSnapshot): ScopeId[] {
  const all: ScopeId[] = ['claude', 'codex', 'agy', 'dsh', 'shared', 'bots']
  return all.filter((id) => isScopeVisible(snapshot, id))
}

export function formatSize(bytes: number): string {
  return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`
}

/** Groups without rows are left out everywhere. */
function groups(...list: [title: string, rows: Row[]][]): Group[] {
  return list.filter(([, rows]) => rows.length > 0).map(([title, rows]) => ({ title, rows }))
}

// Rows

function fileIcon(item: InstructionItem): IconName {
  if (item.isMarkdown) return 'file'
  if (item.category === 'hook') return 'zap'
  if (item.category === 'script') return 'terminal'
  return item.category === 'rule' ? 'file' : 'settings'
}

function fileRow(item: InstructionItem): Row {
  const value = {
    present: formatSize(item.sizeBytes),
    empty: 'Empty',
    missing: 'Not set',
    error: 'Unreadable'
  }[item.status]
  const page: Page = { kind: 'file', title: item.title, path: item.path, redact: item.sensitive }
  return { icon: fileIcon(item), title: item.title, value, page }
}

function skillToggleControl(skill: SkillItem): Control | undefined {
  if (skill.scope === 'bots') return undefined
  const activation = skill.activation
  if (activation?.state === 'unsupported') {
    return {
      kind: 'switch',
      on: true,
      unsupported: true,
      reason: activation.reason ?? 'This skill cannot be disabled individually.',
      choices: ON_OFF,
      change: {
        kind: 'use',
        target: {
          kind: 'skill',
          cli: skill.scope,
          name: skill.name,
          skillPath: skill.path,
          ...(skill.projectPath ? { projectPath: skill.projectPath } : {})
        }
      }
    }
  }
  const targetPaths = [
    ...new Set((activation?.targets ?? []).map((t) => t.skillPath).filter((p): p is string => Boolean(p)))
  ]
  const on = activation ? activation.state === 'on' : skill.use !== 'off'
  const mixed = activation?.state === 'mixed'
  return {
    kind: 'switch',
    on,
    ...(mixed ? { mixed: true } : {}),
    ...(activation?.reason ? { reason: activation.reason } : {}),
    choices: ON_OFF,
    change: {
      kind: 'use',
      target: {
        kind: 'skill',
        cli: skill.scope,
        name: skill.name,
        skillPath: skill.path,
        ...(targetPaths.length > 0 ? { skillPaths: targetPaths } : {}),
        ...(targetPaths.length > 0 ? { preserveOtherCopies: targetPaths } : {}),
        ...(skill.projectPath ? { projectPath: skill.projectPath } : {})
      }
    }
  }
}

function skillRow(skill: SkillItem, value?: string, withToggle = true): Row {
  const page: Page = { kind: 'skill', title: skill.name, skill }
  const control = withToggle ? skillToggleControl(skill) : undefined
  const muted = skill.activation ? skill.activation.state === 'off' : skill.use === 'off'
  if (control) {
    return {
      icon: 'package',
      title: skill.name,
      ...(value ? { value } : {}),
      muted,
      hint: skill.activation?.reason ?? skill.description,
      page,
      control
    }
  }
  return { icon: 'package', title: skill.name, value, muted, page }
}

const CLIS: readonly string[] = ['claude', 'codex', 'agy'] satisfies CliId[]
const isCli = (scope: ScopeId): scope is CliId => CLIS.includes(scope)

const ON_OFF: Choice[] = [
  { label: 'On', value: 'on' },
  { label: 'Off', value: 'off' }
]

function extensionControl(item: ExtensionItem, scope: ScopeId): Control | undefined {
  // Only Codex has an on/off setting for its MCP servers.
  if (!isCli(scope) || (item.kind === 'mcp' && scope !== 'codex')) return undefined
  const target = { kind: item.kind, cli: scope, name: item.name }
  return { kind: 'switch', on: item.enabled, choices: ON_OFF, change: { kind: 'use', target } }
}

function extensionRow(item: ExtensionItem, scope: ScopeId): Row {
  // Plugin keys read `name@marketplace`; the plugin's own page shows the marketplace.
  const title = item.kind === 'plugin' ? item.name.replace(/(.)@.*$/, '$1') : item.name
  return {
    icon: item.kind === 'mcp' ? 'plug' : 'blocks',
    title,
    value: item.enabled ? 'On' : 'Off',
    muted: !item.enabled,
    page: { kind: 'extension', title, item, scope },
    control: extensionControl(item, scope)
  }
}

function botRow(bot: BotSnapshot): Row {
  const page: Page = { kind: 'bot', title: bot.name, id: bot.id }
  return { icon: 'bot', title: bot.name, value: bot.orca?.project?.name, muted: bot.leftover, page }
}

/** SKILL.md first, then the other files, then folders. */
export function nodeRows(nodes: readonly SkillTreeNode[]): Row[] {
  const files = nodes.filter((n) => n.kind === 'file')
  const folders = nodes.filter((n) => n.kind === 'dir')
  return [
    ...files.map((n): Row => {
      const page: Page = { kind: 'file', title: n.label, path: n.path }
      return { icon: 'file', title: n.label, value: n.description, page }
    }),
    ...folders.map((n): Row => {
      const children = n.children ?? []
      const count = countFiles(children)
      const page: Page = { kind: 'folder', title: n.label, nodes: children }
      return { icon: 'folder', title: n.label, value: `${count} ${count === 1 ? 'file' : 'files'}`, page }
    })
  ]
}

function countFiles(nodes: readonly SkillTreeNode[]): number {
  return nodes.reduce((n, node) => n + (node.kind === 'file' ? 1 : countFiles(node.children ?? [])), 0)
}

// Pages

/** Which agents have a custom skill, as the short text in its row. */
function skillReach(snapshot: HubSnapshot, skill: SkillItem): string {
  if (skill.sourceLabel) return skill.sourceLabel
  if (skill.origin === 'orca') return 'Orca built-in'
  if (skill.origin === 'system') return 'Built-in'
  if (skill.origin === 'cloud-synced') return 'claude.ai'
  const row = snapshot.skillMatrix.find((r) => r.name === skill.name)
  const visibleProviders = SKILL_PROVIDERS.filter((s) => isScopeVisible(snapshot, s))
  const scopes = row
    ? AGENT_SCOPES.filter(
        (scope) =>
          row[scope] !== 'missing' &&
          !(row.shared !== 'missing' && row[scope] === 'linked' &&
            snapshot.scopes[scope].customSkills.some((s) => s.name === skill.name && s.origin === 'linked-shared')) &&
          (scope === 'shared' ? isScopeVisible(snapshot, 'shared') || visibleProviders.length > 0 : isScopeVisible(snapshot, scope))
      )
    : []
  if (scopes.length === 0) return skill.origin === 'shared' ? 'Shared only' : ''
  if (scopes.length === 1) return `${SCOPE_LABELS[scopes[0]]} only`
  if (
    visibleProviders.length > 1 &&
    visibleProviders.every((s) => scopes.includes(s)) &&
    scopes.some((s) => s !== 'shared')
  ) {
    return visibleProviders.length === SKILL_PROVIDERS.length ? 'All agents' : scopes.map((s) => SCOPE_LABELS[s]).join(', ')
  }
  return scopes.map((s) => SCOPE_LABELS[s]).join(', ')
}

export function profileControlRows(profile: ProfileSummary, scope: SkillProviderId): Row[] {
  const advanced = !!profile.advanced
  const page: Page = { kind: 'profiles', title: 'Profiles', provider: scope }
  const profileRow: Row =
    profile.names.length > 1
      ? {
          icon: 'layers',
          title: 'Profile',
          page,
          control: {
            kind: 'select',
            selected: Math.max(0, profile.names.indexOf(profile.active)),
            choices: profile.names.map((name) => ({ label: name, value: name })),
            change: { kind: 'profile', cli: scope, shown: profile.revision }
          }
        }
      : { icon: 'layers', title: 'Profile', value: profile.active, page }

  const modeRow: Row = {
    icon: 'settings',
    title: 'Skill mode',
    value: advanced ? 'Advanced' : 'Simple',
    control: {
      kind: 'switch',
      on: advanced,
      reason: advanced ? 'Switch to Simple' : 'Switch to Advanced',
      choices: [
        { label: 'Advanced', value: true },
        { label: 'Simple', value: false }
      ],
      change: { kind: 'skill-mode', cli: scope, shown: profile.revision }
    },
    page: advanced ? { kind: 'profiles', title: 'Activation rules', mode: 'policies', provider: scope } : undefined
  }
  return [profileRow, modeRow]
}

export function scopeGroups(snapshot: HubSnapshot, id: ScopeId): Group[] {
  if (id === 'bots') {
    return groups(
      ['Bots', snapshot.bots.filter((b) => !b.leftover).map(botRow)],
      ['Left over from deleted bots', snapshot.bots.filter((b) => b.leftover).map(botRow)]
    )
  }
  const scope = snapshot.scopes[id]
  if (!scope.exists) return []
  const isInstruction = (i: InstructionItem) => i.isMarkdown || i.category === 'rule'
  const skills = scope.customSkills.map((skill) => {
    const source = skillReach(snapshot, skill)
    return skillListRow(snapshot, skill, source === 'Shared only' ? undefined : source)
  })
  if (scope.systemSkills.length > 0) {
    const page: Page = { kind: 'built-in', title: 'Built-in', scope: id }
    skills.push({ icon: 'layers', title: 'Built-in', value: String(scope.systemSkills.length), page })
  }

  const projectSections: Array<[string, Row[]]> = []
  const projectMap = new Map<string, SkillItem[]>()
  for (const ps of scope.projectSkills ?? []) {
    const label = ps.projectName ?? 'Project'
    const list = projectMap.get(label) ?? []
    list.push(ps)
    projectMap.set(label, list)
  }
  for (const [projName, items] of projectMap.entries()) {
    projectSections.push([
      `Project · ${projName}`,
      items.map((s) => skillListRow(snapshot, s, s.sourceLabel ?? `Project · ${projName}`))
    ])
  }

  const config = [...scope.configFiles, ...scope.instructions.filter((i) => !isInstruction(i))]
  const settings: Row[] = isCli(id)
    ? [{ icon: 'settings', title: 'All settings', page: { kind: 'settings', title: 'Settings', cli: id } }]
    : []
  return groups(
    ['Settings', settings],
    ['Instructions', scope.instructions.filter(isInstruction).map(fileRow)],
    ['Skills', skills],
    ...projectSections,
    ['MCP', scope.extensions.filter((e) => e.kind === 'mcp').map((e) => extensionRow(e, id))],
    ['Plugins', scope.extensions.filter((e) => e.kind === 'plugin').map((e) => extensionRow(e, id))],
    ['Config', config.filter((i) => i.status !== 'missing').map(fileRow)]
  )
}

const AGENT_NAMES: Record<string, string> = { claude: 'Claude', codex: 'Codex', antigravity: 'AGY', dsh: 'DeepSeek' }

/** A picker over values Orca cannot clear again, so "Not set" shows only until one is picked. */
function botControl(folder: string, field: 'model' | 'effort', value: string | null, offered: Choice[]): Control | undefined {
  if (offered.length === 0) return undefined
  const known = offered.some((c) => c.value === value)
  const current: Choice = value === null ? { label: 'Not set', value: undefined } : { label: value, value }
  const choices = known ? offered : [current, ...offered]
  return {
    kind: 'select',
    selected: Math.max(0, choices.findIndex((c) => c.value === (value ?? undefined))),
    choices,
    change: { kind: 'bot', folder, field }
  }
}

/** `models` arrives later than the rest of the page; the rows are plain text until then. */
export function botGroups(snapshot: HubSnapshot, id: string, models: AgentModel[] = []): Group[] {
  const bot = snapshot.bots.find((b) => b.id === id)
  if (!bot) return []
  const { orca } = bot
  const files = bot.docs.map((doc): Row => {
    const row = fileRow(doc)
    const isMemory = orca && doc.title === 'MEMORY.md' && doc.status === 'present'
    return isMemory ? { ...row, page: { kind: 'memory', title: doc.title, folder: id, path: doc.path } } : row
  })
  const about: Row[] = []
  if (orca) {
    const model = models.find((m) => m.id === orca.model)
    const efforts = model ? model.efforts : [...new Set(models.flatMap((m) => m.efforts))]
    about.push(
      { icon: 'folder', title: 'Project', value: orca.project?.name ?? 'None', hint: orca.project?.path ?? undefined },
      { icon: 'bot', title: 'Agent', value: AGENT_NAMES[orca.agent] ?? orca.agent },
      {
        icon: 'layers',
        title: 'Model',
        value: orca.model ?? 'Not set',
        control: botControl(id, 'model', orca.model, models.map((m) => ({ label: m.name, value: m.id })))
      },
      {
        icon: 'zap',
        title: 'Effort',
        value: orca.effort ?? 'Not set',
        control: botControl(id, 'effort', orca.effort, efforts.map((e) => ({ label: e, value: e })))
      },
      { icon: 'info', title: 'Status', value: orca.paused ? 'Paused' : 'Active' }
    )
  }
  const workspaces = (orca?.workspaces ?? []).map((w): Row => ({ icon: 'folder', title: w.name, value: w.path }))
  return groups(['Bot', about], ['Workspaces', workspaces], ['Files', files], ['Skills', bot.skills.map((s) => skillRow(s))])
}

/** The facts in a MEMORY.md, one per list line. */
export function memoryFacts(text: string): string[] {
  return text.split(/\r?\n/).flatMap((line) => /^- (.*\S)\s*$/.exec(line)?.[1] ?? [])
}

export function builtInGroups(snapshot: HubSnapshot, scope: AgentScopeId): Group[] {
  const from = (s: SkillItem) =>
    s.origin === 'orca' ? 'Orca' : s.origin === 'cloud-synced' ? 'claude.ai' : 'Built-in'
  return groups(['Skills', snapshot.scopes[scope].systemSkills.map((s) => skillListRow(snapshot, s, from(s)))])
}

const CLAUDE_USES: Choice[] = [
  { label: 'On', value: 'on' },
  { label: 'Name only', value: 'name-only' },
  { label: 'Only when I ask', value: 'user-invocable-only' },
  { label: 'Off', value: 'off' }
]

export function findLiveSkill(snapshot: HubSnapshot, opened: SkillItem): SkillItem {
  if (opened.scope === 'bots') {
    for (const bot of snapshot.bots) {
      const hit = bot.skills.find((s) => s.id === opened.id)
      if (hit) return hit
    }
    return opened
  }
  const s = snapshot.scopes[opened.scope]
  return (
    [...s.customSkills, ...s.systemSkills, ...(s.projectSkills ?? [])].find((item) => item.id === opened.id) ?? opened
  )
}

function sharedManaged(snapshot: HubSnapshot, skill: SkillItem) {
  return skill.scope === 'shared' && skill.activation?.targets?.some(t => t.cli && snapshot.profiles?.[t.cli]?.advanced)
}

function advancedSkill(snapshot: HubSnapshot, skill: SkillItem) {
  return skill.scope !== 'shared' && skill.scope !== 'bots' && snapshot.profiles?.[skill.scope]?.advanced
}

function advancedSkillMode(snapshot: HubSnapshot, skill: SkillItem): string | undefined {
  if (!advancedSkill(snapshot, skill) || skill.activation?.state === 'unsupported') return undefined
  const modes = snapshot.profiles?.[skill.scope as SkillProviderId]?.skillModes
  if (!modes) return undefined
  const found = new Set<string>()
  for (const target of skill.activation?.targets ?? []) {
    if (target.state === 'unsupported') continue
    const mode = target.ruleKey ? modes[target.ruleKey] : undefined
    if (mode) found.add(mode)
  }
  if (found.size === 0) return undefined
  return found.size === 1 ? [...found][0] : 'Mixed'
}

function skillListRow(snapshot: HubSnapshot, skill: SkillItem, fallbackValue?: string): Row {
  if (advancedSkill(snapshot, skill)) {
    if (skill.activation?.state === 'unsupported') return skillRow(skill, fallbackValue, true)
    const mode = advancedSkillMode(snapshot, skill)
    const row = skillRow(skill, mode ?? fallbackValue, false)
    if (mode) row.muted = mode === 'Disabled'
    return row
  }
  return skillRow(skill, fallbackValue, !sharedManaged(snapshot, skill))
}

function skillUse(snapshot: HubSnapshot, opened: SkillItem): Row[] {
  const skill = findLiveSkill(snapshot, opened)
  const { scope } = skill
  if (scope === 'bots') return []

  const rows: Row[] = []
  if (scope !== 'shared' && advancedSkill(snapshot, skill)) {
    if (skill.activation?.state === 'unsupported') {
      const lock = skillToggleControl(skill)
      if (lock) rows.push({ icon: 'info', title: 'Enabled', control: lock })
    }
    if (skill.activation?.reason) {
      rows.push({ icon: 'info', title: 'Limitation', value: skill.activation.reason, hint: skill.activation.reason })
    }
    if (skill.activation?.reloadHint) {
      rows.push({ icon: 'refresh', title: 'Session reload', value: skill.activation.reloadHint, hint: skill.activation.reloadHint })
    }
    return rows
  }
  const managed = sharedManaged(snapshot, skill)
  if (managed) rows.push({ icon: 'info', title: 'Enabled', value: 'Set per provider' })
  const mainControl = managed ? undefined : skillToggleControl(skill)
  if (mainControl) {
    rows.push({
      icon: 'info',
      title: 'Enabled',
      control: mainControl
    })
  }

  if (scope === 'claude' && skill.origin !== 'cloud-synced') {
    const mode = skill.use ?? 'on'
    rows.push({
      icon: 'settings',
      title: 'Invocation',
      control: {
        kind: 'select',
        selected: Math.max(0, CLAUDE_USES.findIndex((c) => c.value === mode)),
        choices: CLAUDE_USES,
        change: {
          kind: 'use',
          target: {
            kind: 'skill',
            cli: 'claude',
            name: skill.name,
            ...(skill.projectPath ? { projectPath: skill.projectPath } : {})
          }
        }
      }
    })
  }
  if (skill.activation?.reason) {
    rows.push({ icon: 'info', title: 'Limitation', value: skill.activation.reason, hint: skill.activation.reason })
  }
  if (skill.activation?.reloadHint) {
    rows.push({ icon: 'refresh', title: 'Session reload', value: skill.activation.reloadHint, hint: skill.activation.reloadHint })
  }
  return rows
}

function skillTargetRows(snapshot: HubSnapshot, opened: SkillItem): Row[] {
  const skill = findLiveSkill(snapshot, opened)
  if (advancedSkill(snapshot,skill)) return []
  const targets = visibleProviderTargets(snapshot, skill)
  if (targets.length === 0) return []
  if (targets.length <= 1 && skill.scope !== 'shared') return []
  const allTargetPaths = [
    ...new Set(
      (skill.activation?.targets ?? [])
        .map((t) => t.skillPath)
        .filter((p): p is string => Boolean(p))
    )
  ]

  return targets.map((target): Row => {
    if (target.state !== 'unsupported' && target.cli && snapshot.profiles?.[target.cli]?.advanced) {
      const mode = (target.ruleKey && snapshot.profiles[target.cli]?.skillModes?.[target.ruleKey]) || 'Advanced'
      return {
        icon: 'settings',
        title: target.label,
        value: mode,
        muted: mode === 'Disabled',
        page: {
          kind: 'profiles',
          provider: target.cli,
          mode: 'policies',
          title: target.label,
          skill: skill.name,
          ...(target.ruleKey ? { keys: [target.ruleKey] } : {})
        }
      }
    }
    const control: Control = {
      kind: 'switch',
      on: target.state === 'on',
      unsupported: target.state === 'unsupported',
      reason: target.reason,
      choices: ON_OFF,
      change: {
        kind: 'use',
        target: {
          kind: 'skill',
          cli: skill.scope === 'shared' ? 'shared' : (target.cli ?? (skill.scope as SkillProviderId)),
          name: skill.name,
          skillPath: target.skillPath ?? skill.path,
          ...(skill.projectPath ? { projectPath: skill.projectPath } : {}),
          targetId: target.id,
          ...(allTargetPaths.length > 0 ? { preserveOtherCopies: allTargetPaths } : {})
        }
      }
    }
    return {
      icon: 'bot',
      title: target.label,
      value: target.configPath,
      muted: target.state === 'off',
      hint: target.reason ?? target.configPath,
      control
    }
  })
}

function visibleProviderTargets(snapshot: HubSnapshot, skill: SkillItem): SkillProviderTarget[] {
  const targets = skill.activation?.targets ?? []
  if (skill.scope !== 'shared') return targets
  const visibleProviders = SKILL_PROVIDERS.filter((id) => isScopeVisible(snapshot, id))
  return targets.filter((t) => !t.cli || visibleProviders.includes(t.cli))
}

export function skillGroups(
  snapshot: HubSnapshot,
  opened: SkillItem,
  nodes: readonly SkillTreeNode[]
): Group[] {
  const skill = findLiveSkill(snapshot, opened)
  const isCustom = !skill.projectPath && (skill.origin === 'custom' || skill.origin === 'linked-shared' || skill.origin === 'shared')
  const row = isCustom ? snapshot.skillMatrix.find((r) => r.name === skill.name) : undefined
  const visibleAgentScopes = AGENT_SCOPES.filter(
    (s) => s === 'shared' || isScopeVisible(snapshot, s)
  )
  const reach = row
    ? visibleAgentScopes.map(
        (scope): Row => ({
          icon: scope === 'shared' ? 'folder' : 'bot',
          title: SCOPE_LABELS[scope],
          value: { real: 'Yes', linked: 'Linked', missing: 'No' }[row[scope]],
          muted: row[scope] === 'missing'
        })
      )
    : []

  // Only config files of providers visible in this view are shown.
  const configPaths =
    skill.scope === 'shared'
      ? [
          ...new Set(
            visibleProviderTargets(snapshot, skill)
              .map((t) => t.configPath)
              .filter((p): p is string => Boolean(p))
          )
        ]
      : isScopeVisible(snapshot, skill.scope)
        ? (skill.activation?.configPaths ?? [])
        : []
  const configRows: Row[] = configPaths.map((cfgPath): Row => {
    const fileName = cfgPath.split(/[\\/]/).pop() ?? cfgPath
    return {
      icon: 'settings',
      title: fileName,
      value: cfgPath,
      page: { kind: 'file', title: fileName, path: cfgPath, redact: true }
    }
  })

  const details = skillUse(snapshot, skill)
  const source = skillReach(snapshot, skill)
  if (source === 'Shared only') details.push({ icon: 'folder', title: 'Source', value: source })
  return groups(
    ['Skill', details],
    ['Providers', skillTargetRows(snapshot, skill)],
    ['Configured in', configRows],
    ['Available in', reach],
    ['Files', nodeRows(nodes)]
  )
}

export function extensionGroups(snapshot: HubSnapshot, opened: ExtensionItem, scope: ScopeId): Group[] {
  const current = scope === 'bots' ? undefined : snapshot.scopes[scope].extensions.find((e) => e.id === opened.id)
  const item = current ?? opened
  const rows: Row[] = [
    { icon: 'info', title: 'Enabled', value: item.enabled ? 'On' : 'Off', control: extensionControl(item, scope) }
  ]
  if (item.kind === 'mcp') {
    const isUrl = /^https?:/.test(item.detail)
    rows.push({ icon: 'terminal', title: isUrl ? 'URL' : 'Command', value: item.detail })
  } else {
    const marketplace = /.@(.+)$/.exec(item.name)?.[1]
    if (marketplace) rows.push({ icon: 'package', title: 'Source', value: marketplace })
    const version = /^v(\S+)/.exec(item.detail)?.[1]
    if (version) rows.push({ icon: 'layers', title: 'Version', value: version })
  }
  const file = item.sourcePath.split(/[\\/]/).pop() ?? item.sourcePath
  const page: Page = { kind: 'file', title: file, path: item.sourcePath, redact: true }
  return groups(
    [item.kind === 'mcp' ? 'MCP server' : 'Plugin', rows],
    ['Defined in', [{ icon: 'settings', title: file, page }]]
  )
}

/** Matches across every tab, one group per tab. */
export function searchGroups(snapshot: HubSnapshot, query: string): Group[] {
  const needle = query.trim().toLowerCase()
  if (!needle) return []
  const matches = (row: Row) => {
    const description = row.page?.kind === 'skill' ? row.page.skill.description : ''
    return `${row.title} ${description}`.toLowerCase().includes(needle)
  }
  return groups(
    ...visibleScopes(snapshot).map((id): [string, Row[]] => {
      const listed = scopeGroups(snapshot, id).flatMap((g) => g.rows)
      const nested =
        id === 'bots'
          ? snapshot.bots.flatMap((bot) => [
              ...bot.docs.map((d) => ({ ...fileRow(d), value: bot.name })),
              ...bot.skills.map((s) => skillRow(s, bot.name))
            ])
          : snapshot.scopes[id].systemSkills.map((s) => skillListRow(snapshot, s, 'Built-in'))
      const rows = [...listed.filter((r) => r.page?.kind !== 'built-in'), ...nested]
      return [SCOPE_LABELS[id], rows.filter(matches)]
    })
  )
}
