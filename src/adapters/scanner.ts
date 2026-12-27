import { createHash } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import type {
  AgentScopeId,
  AgentScopeSnapshot,
  BotSnapshot,
  ExtensionItem,
  FilePreviewResult,
  HubSnapshot,
  InstructionItem,
  ProjectWorkspaceInfo,
  ProviderVisibility,
  SkillFilesResult,
  SkillItem,
  SkillMatrixRow,
  SkillOrigin,
  SkillTreeNode
} from '../protocol.ts'
import {
  detectLanguage,
  isBlockedSecretFile,
  isSensitiveConfigFile,
  parseFrontmatter,
  truncateForPreview
} from './sanitize.ts'
import { isInside, readablePath, samePath } from '../paths.ts'
import { hideInSource, type Hidden } from '../settings/secrets.ts'
import { installedCli } from '../settings/cli.ts'
import { parse as parseToml } from '../vendor/smol-toml.js'
import {
  describeAgyRuntimeNote,
  detectAgyRuntimeRoots,
  dshHomeDir,
  evaluateAgySkillActivation,
  evaluateClaudeSkillActivation,
  evaluateCodexSkillActivation,
  evaluateDshSkillActivation,
  evaluateSharedSkillActivation,
  findAgyBuiltinSkillsDir,
  isOrcaAgyRootId,
  loadAgyManifest,
  loadSharedSupportContext,
  readCodexSkillsRules,
  readDshSkillConfig,
  type AgyManifest,
  type AgyRuntimeRoot,
  type CodexSkillRule,
  type WorkspaceDir
} from './skills/index.ts'

export const KNOWN_ORCA_SKILLS = new Set([
  'orca-cli',
  'orca-computer-use',
  'orchestration',
  'orca-plugin-authoring',
  'orca-jira',
  'orca-linear'
])

export function resolveHomeDir(homeOverride?: string): string {
  const trimmed = homeOverride?.trim()
  return trimmed && trimmed.length > 0 ? path.resolve(trimmed) : os.homedir()
}

/** MCP URLs can carry an API key in the query string or user info; never send those to the panel. */
function withoutQuery(url: string | undefined): string | undefined {
  return url?.replace(/[?#].*$/, '').replace(/\/\/[^/@]*@/, '//')
}

async function existsDir(dirPath: string): Promise<boolean> {
  try {
    const st = await fs.stat(dirPath)
    return st.isDirectory()
  } catch {
    return false
  }
}

async function safeReadJson<T>(filePath: string): Promise<T | null> {
  try {
    const raw = await fs.readFile(filePath, 'utf8')
    const trimmed = raw.replace(/^\uFEFF/, '').trim()
    if (!trimmed) return null
    return JSON.parse(trimmed) as T
  } catch {
    return null
  }
}

/** Size and state only: what a file says is read when its page opens. */
async function inspectInstructionFile(params: {
  id: string
  scope: AgentScopeId | 'bots'
  title: string
  category: InstructionItem['category']
  filePath: string
  sensitive?: boolean
}): Promise<InstructionItem> {
  const { language, isMarkdown } = detectLanguage(params.filePath)
  const stats = await fs.stat(params.filePath).catch(() => null)
  const found = stats?.isFile() ? stats : null
  return {
    id: params.id,
    scope: params.scope,
    title: params.title,
    category: params.category,
    path: params.filePath,
    status: !found ? 'missing' : found.size === 0 ? 'empty' : 'present',
    sizeBytes: found?.size ?? 0,
    updatedAt: found ? Math.round(found.mtimeMs) : null,
    language,
    isMarkdown,
    ...(params.sensitive ? { sensitive: true } : {})
  }
}

/** What a folder entry is; a link counts as what it leads to. */
async function kindOf(folder: string, entry: { name: string; isDirectory(): boolean; isFile(): boolean }): Promise<'dir' | 'file' | null> {
  if (entry.isDirectory()) return 'dir'
  if (entry.isFile()) return 'file'
  const stats = await fs.stat(path.join(folder, entry.name)).catch(() => null)
  return stats?.isDirectory() ? 'dir' : stats?.isFile() ? 'file' : null
}

async function countFilesRecursive(
  homeDir: string,
  dirPath: string,
  depth = 0,
  extraRoots: readonly string[] = []
): Promise<number> {
  if (depth > 4) return 0
  try {
    const entries = await fs.readdir(dirPath, { withFileTypes: true })
    let count = 0
    for (const entry of entries) {
      if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === '__pycache__') {
        continue
      }
      const full = path.join(dirPath, entry.name)
      if (!(await readablePath(homeDir, full, extraRoots))) continue
      const kind = await kindOf(dirPath, entry)
      if (kind === 'dir') count += await countFilesRecursive(homeDir, full, depth + 1, extraRoots)
      else if (kind === 'file') count += 1
    }
    return count
  } catch {
    return 0
  }
}

function collectDeclaredEntryRoots(manifest: AgyManifest, out: Set<string>): void {
  for (const entry of manifest.entries) out.add(entry.resolvedPath)
  for (const inh of manifest.inherits) {
    if (inh.manifest) collectDeclaredEntryRoots(inh.manifest, out)
  }
}

const PROJECT_DOT_DIRS = ['.agents', '.agent', '_agents', '_agent'] as const
const AGENT_HOME_DIRS = ['.agents', '.claude', '.codex', '.dsh', '.gemini', '.orca']

function collectAllowedProjectEntryRoots(
  manifest: AgyManifest,
  homeDir: string,
  projectRoot: string,
  out: Set<string>
): void {
  const allowed = [projectRoot, ...AGENT_HOME_DIRS.map((dir) => path.join(homeDir, dir))]
  const collect = (item: AgyManifest): void => {
    for (const entry of item.entries) {
      const resolved = path.resolve(entry.resolvedPath)
      if (allowed.some((root) => isInside(root, resolved))) out.add(resolved)
    }
    for (const inh of item.inherits) if (inh.manifest) collect(inh.manifest)
  }
  collect(manifest)
}

export async function collectAllowedExtraRoots(
  homeDir: string,
  workspaces: readonly WorkspaceDir[] = []
): Promise<string[]> {
  const roots = new Set<string>()
  const [agyRoots, builtinDir] = await Promise.all([
    detectAgyRuntimeRoots(homeDir),
    findAgyBuiltinSkillsDir(homeDir)
  ])
  for (const root of agyRoots) {
    if (isOrcaAgyRootId(root.id)) {
      roots.add(root.configDir)
      roots.add(root.rootDir)
    }
    const manifest = await loadAgyManifest(root.manifestPath, homeDir)
    collectDeclaredEntryRoots(manifest, roots)
  }
  if (builtinDir) roots.add(builtinDir)
  const dshRoot = dshHomeDir(homeDir)
  if (!samePath(dshRoot, path.join(homeDir, '.dsh'))) {
    roots.add(dshRoot)
  }
  for (const ws of workspaces) {
    const base = path.resolve(ws.path)
    for (const dot of PROJECT_DOT_DIRS) {
      roots.add(path.join(base, dot, 'skills'))
      roots.add(path.join(base, dot, 'skills.json'))
      const manifest = await loadAgyManifest(path.join(base, dot, 'skills.json'), homeDir, base)
      if (manifest.exists) collectAllowedProjectEntryRoots(manifest, homeDir, base, roots)
    }
    roots.add(path.join(base, '.codex', 'skills'))
    roots.add(path.join(base, '.codex', 'config.toml'))
    roots.add(path.join(base, '.claude', 'skills'))
    roots.add(path.join(base, '.claude', 'settings.json'))
    roots.add(path.join(base, '.claude', 'settings.local.json'))
    roots.add(path.join(base, '.dsh', 'skills'))
  }
  return [...roots]
}

async function inspectSkillDir(params: {
  homeDir: string
  dirPath: string
  scope: AgentScopeId | 'bots'
  sharedSkillsRoot: string
  forcedOrigin?: SkillOrigin
  orcaDigestNames?: Set<string>
  botName?: string
  extraRoots?: readonly string[]
  sourceLabel?: string
  projectName?: string
  projectPath?: string
  pluginName?: string
  idSuffix?: string
}): Promise<SkillItem | null> {
  try {
    const st = await fs.stat(params.dirPath)
    if (!st.isDirectory()) return null
  } catch {
    return null
  }

  const folderName = path.basename(params.dirPath)
  let realPath = params.dirPath
  try {
    realPath = await fs.realpath(params.dirPath)
  } catch {
    // Keep original path
  }

  const normDir = path.resolve(params.dirPath).toLowerCase()
  const normReal = path.resolve(realPath).toLowerCase()
  const normShared = path.resolve(params.sharedSkillsRoot).toLowerCase()
  const isLinked = normDir !== normReal
  const resolvesToShared =
    isLinked && (normReal === normShared || normReal.startsWith(`${normShared}${path.sep}`))

  const skillMdCandidate = path.join(params.dirPath, 'SKILL.md')
  let skillMdPath: string | null = null
  let name = folderName
  let description = ''
  let updatedAt: number | null = null

  try {
    const mdStat = await fs.stat(skillMdCandidate)
    if (mdStat.isFile() && (await readablePath(params.homeDir, skillMdCandidate, params.extraRoots))) {
      skillMdPath = skillMdCandidate
      updatedAt = Math.round(mdStat.mtimeMs)
      const raw = await fs.readFile(skillMdCandidate, 'utf8')
      const fm = parseFrontmatter(raw)
      if (fm.name) name = fm.name
      description = fm.description || fm.bodySummary || ''
    }
  } catch {
    try {
      const dirStat = await fs.stat(params.dirPath)
      updatedAt = Math.round(dirStat.mtimeMs)
    } catch {
      updatedAt = null
    }
  }

  let origin: SkillOrigin = params.forcedOrigin ?? 'custom'
  if (!params.forcedOrigin) {
    const isOrca = KNOWN_ORCA_SKILLS.has(folderName) || Boolean(params.orcaDigestNames?.has(folderName))
    if (isOrca) {
      origin = 'orca'
    } else if (resolvesToShared) {
      origin = 'linked-shared'
    } else {
      origin = 'custom'
    }
  }

  const fileCount = await countFilesRecursive(params.homeDir, params.dirPath, 0, params.extraRoots)
  const projectKey = params.projectPath
    ? createHash('sha256').update(path.resolve(params.projectPath)).digest('hex').slice(0, 12)
    : undefined
  const prefixParts = [
    params.scope,
    params.botName,
    params.projectName,
    projectKey,
    params.pluginName,
    params.idSuffix
  ].filter((part): part is string => Boolean(part))
  return {
    id: `${prefixParts.join(':')}:${origin}:${folderName}`,
    name,
    scope: params.scope,
    origin,
    path: params.dirPath,
    realPath,
    isLinked,
    description: description || 'No description in SKILL.md',
    fileCount,
    updatedAt,
    skillMdPath,
    ...(params.botName ? { botName: params.botName } : {}),
    ...(params.sourceLabel ? { sourceLabel: params.sourceLabel } : {}),
    ...(params.projectName ? { projectName: params.projectName } : {}),
    ...(params.projectPath ? { projectPath: params.projectPath } : {}),
    ...(params.pluginName ? { pluginName: params.pluginName } : {})
  }
}

async function scanSkillDirEntries(options: {
  homeDir: string
  dirPath: string
  scope: AgentScopeId | 'bots'
  sharedSkillsRoot: string
  forcedOrigin?: SkillOrigin
  orcaDigestNames?: Set<string>
  extraRoots?: readonly string[]
  sourceLabel?: string
  projectName?: string
  projectPath?: string
  pluginName?: string
  idSuffix?: string
}): Promise<SkillItem[]> {
  if (!(await existsDir(options.dirPath))) return []
  const entries = await fs.readdir(options.dirPath, { withFileTypes: true }).catch(() => [])
  const out: SkillItem[] = []
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    const isOrca = KNOWN_ORCA_SKILLS.has(entry.name) || Boolean(options.orcaDigestNames?.has(entry.name))
    const forcedOrigin = options.forcedOrigin === 'shared' && isOrca ? 'orca' : options.forcedOrigin
    const item = await inspectSkillDir({
      homeDir: options.homeDir,
      dirPath: path.join(options.dirPath, entry.name),
      scope: options.scope,
      sharedSkillsRoot: options.sharedSkillsRoot,
      forcedOrigin,
      orcaDigestNames: options.orcaDigestNames,
      extraRoots: options.extraRoots,
      sourceLabel: options.sourceLabel,
      projectName: options.projectName,
      projectPath: options.projectPath,
      pluginName: options.pluginName,
      idSuffix: options.idSuffix
    })
    if (item) out.push(item)
  }
  return out
}

interface MergedSkillBucket {
  primary: SkillItem
  paths: Array<{ path: string; realPath: string; label: string }>
}

function mergeSkillSources(
  sources: ReadonlyArray<{ label: string; items: SkillItem[] }>
): { custom: MergedSkillBucket[]; system: MergedSkillBucket[] } {
  const customMap = new Map<string, MergedSkillBucket>()
  const systemMap = new Map<string, MergedSkillBucket>()

  for (const source of sources) {
    for (const item of source.items) {
      const targetMap =
        item.origin === 'orca' || item.origin === 'system' || item.origin === 'cloud-synced'
          ? systemMap
          : customMap
      const key = item.origin === 'plugin' ? `plugin:${item.pluginName ?? ''}:${item.name}` : item.name.toLowerCase()
      const existing = targetMap.get(key)
      if (!existing) {
        targetMap.set(key, {
          primary: item,
          paths: [{ path: item.path, realPath: item.realPath, label: source.label }]
        })
        continue
      }
      const alreadyTrackedPath = existing.paths.some((p) => samePath(p.path, item.path))
      if (!alreadyTrackedPath) {
        existing.paths.push({ path: item.path, realPath: item.realPath, label: source.label })
      }
    }
  }

  return {
    custom: [...customMap.values()],
    system: [...systemMap.values()]
  }
}

async function scanSharedScope(
  homeDir: string
): Promise<{
  snapshot: AgentScopeSnapshot
  orcaDigestNames: Set<string>
}> {
  const rootPath = path.join(homeDir, '.agents')
  const exists = await existsDir(rootPath)
  const sharedSkillsRoot = path.join(rootPath, 'skills')
  const orcaDigestNames = new Set<string>()

  try {
    const digestEntries = await fs.readdir(path.join(rootPath, '.orca-skill-digests'), {
      withFileTypes: true
    })
    for (const d of digestEntries) {
      if (d.isDirectory()) orcaDigestNames.add(d.name)
    }
  } catch {
    // Optional directory
  }

  const customSkills: SkillItem[] = []
  const systemSkills: SkillItem[] = []

  if (await existsDir(sharedSkillsRoot)) {
    const entries = await fs.readdir(sharedSkillsRoot, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      const item = await inspectSkillDir({
        homeDir,
        dirPath: path.join(sharedSkillsRoot, entry.name),
        scope: 'shared',
        sharedSkillsRoot,
        orcaDigestNames
      })
      if (!item) continue
      if (item.origin === 'orca') systemSkills.push(item)
      else customSkills.push(item)
    }
  }

  const sharedContext = await loadSharedSupportContext(homeDir)
  for (const skill of [...customSkills, ...systemSkills]) {
    skill.activation = await evaluateSharedSkillActivation(homeDir, {
      name: skill.name,
      skillPath: skill.path,
      realPath: skill.realPath,
      context: sharedContext
    })
  }

  const instructions: InstructionItem[] = []
  const hooksDir = path.join(rootPath, 'hooks')
  if (await existsDir(hooksDir)) {
    const hookEntries = await fs.readdir(hooksDir, { withFileTypes: true })
    for (const entry of hookEntries) {
      if ((await kindOf(hooksDir, entry)) !== 'file') continue
      instructions.push(
        await inspectInstructionFile({
          id: `shared:hook:${entry.name}`,
          scope: 'shared',
          title: entry.name,
          category: 'hook',
          filePath: path.join(hooksDir, entry.name)
        })
      )
    }
  }

  return {
    orcaDigestNames,
    snapshot: {
      id: 'shared',
      label: 'Shared (.agents)',
      rootPath,
      exists,
      instructions,
      customSkills: customSkills.sort((a, b) => a.name.localeCompare(b.name)),
      systemSkills: systemSkills.sort((a, b) => a.name.localeCompare(b.name)),
      extensions: [],
      configFiles: []
    }
  }
}

async function scanClaudeScope(
  homeDir: string,
  sharedSkillsRoot: string,
  orcaDigestNames: Set<string>,
  workspaces: readonly WorkspaceDir[] = [],
  extraRoots: readonly string[] = []
): Promise<AgentScopeSnapshot> {
  const rootPath = path.join(homeDir, '.claude')
  const exists = await existsDir(rootPath)

  const instructions: InstructionItem[] = [
    await inspectInstructionFile({
      id: 'claude:CLAUDE.md',
      scope: 'claude',
      title: 'CLAUDE.md',
      category: 'instruction',
      filePath: path.join(rootPath, 'CLAUDE.md')
    })
  ]

  const orcaCtx = await inspectInstructionFile({
    id: 'claude:orca-context.md',
    scope: 'claude',
    title: 'orca-context.md',
    category: 'hook',
    filePath: path.join(rootPath, 'orca-context.md')
  })
  if (orcaCtx.status !== 'missing') instructions.push(orcaCtx)

  const scriptsDir = path.join(rootPath, 'scripts')
  if (await existsDir(scriptsDir)) {
    const scripts = await fs.readdir(scriptsDir, { withFileTypes: true })
    for (const s of scripts) {
      if ((await kindOf(scriptsDir, s)) !== 'file') continue
      instructions.push(
        await inspectInstructionFile({
          id: `claude:script:${s.name}`,
          scope: 'claude',
          title: s.name,
          category: 'script',
          filePath: path.join(scriptsDir, s.name)
        })
      )
    }
  }

  const customSkills: SkillItem[] = []
  const systemSkills: SkillItem[] = []
  const skillsDir = path.join(rootPath, 'skills')
  if (await existsDir(skillsDir)) {
    const entries = await fs.readdir(skillsDir, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      const full = path.join(skillsDir, entry.name)
      if (entry.name === 'synced') {
        try {
          const buckets = await fs.readdir(full, { withFileTypes: true })
          for (const bucket of buckets) {
            if (!bucket.isDirectory() || bucket.name.startsWith('.')) continue
            const bucketPath = path.join(full, bucket.name)
            const syncedSkills = await fs.readdir(bucketPath, { withFileTypes: true })
            for (const sk of syncedSkills) {
              if (!sk.isDirectory() || sk.name.startsWith('.')) continue
              const item = await inspectSkillDir({
                homeDir,
                dirPath: path.join(bucketPath, sk.name),
                scope: 'claude',
                sharedSkillsRoot,
                forcedOrigin: 'cloud-synced'
              })
              if (item) systemSkills.push(item)
            }
          }
        } catch {
          // Ignore unreadable synced bucket
        }
        continue
      }

      const item = await inspectSkillDir({
        homeDir,
        dirPath: full,
        scope: 'claude',
        sharedSkillsRoot,
        orcaDigestNames
      })
      if (!item) continue
      if (item.origin === 'orca' || item.origin === 'system' || item.origin === 'cloud-synced') {
        systemSkills.push(item)
      } else {
        customSkills.push(item)
      }
    }
  }

  const extensions: ExtensionItem[] = []
  const settingsPath = path.join(rootPath, 'settings.json')
  const settings = await safeReadJson<{
    enabledPlugins?: Record<string, boolean>
    skillOverrides?: Record<string, string>
  }>(settingsPath)

  const projectSkills: SkillItem[] = []
  for (const ws of workspaces) {
    const found = await scanSkillDirEntries({
      homeDir,
      dirPath: path.join(ws.path, '.claude', 'skills'),
      scope: 'claude',
      sharedSkillsRoot,
      orcaDigestNames,
      extraRoots,
      sourceLabel: `Project · ${ws.name}`,
      projectName: ws.name,
      projectPath: ws.path,
      idSuffix: 'proj'
    })
    for (const skill of found) {
      const evalRes = await evaluateClaudeSkillActivation(homeDir, {
        name: skill.name,
        origin: skill.origin,
        projectPath: ws.path,
        skillPath: skill.path
      })
      skill.activation = evalRes.activation
      if (skill.origin !== 'cloud-synced') skill.use = evalRes.use ?? 'on'
      projectSkills.push(skill)
    }
  }

  const installedPluginsPath = path.join(rootPath, 'plugins', 'installed_plugins.json')
  const installedPlugins = await safeReadJson<{
    plugins?: Record<string, { version?: string; scope?: string; installPath?: string; projectPath?: string }[]>
  }>(installedPluginsPath)

  const seenPlugins = new Set<string>()
  if (installedPlugins?.plugins) {
    for (const [pluginKey, entries] of Object.entries(installedPlugins.plugins)) {
      seenPlugins.add(pluginKey)
      const latest = Array.isArray(entries) ? entries[0] : undefined
      const enabled = settings?.enabledPlugins?.[pluginKey] ?? true
      extensions.push({
        id: `claude:plugin:${pluginKey}`,
        name: pluginKey,
        kind: 'plugin',
        enabled,
        detail: `v${latest?.version ?? '?'} (${latest?.scope ?? 'user'})`,
        sourcePath: installedPluginsPath
      })
      if (!enabled || !Array.isArray(entries)) continue
      const install = entries.find((entry) => {
        const project = entry?.projectPath
        return typeof entry?.installPath === 'string' &&
          (!project || (typeof project === 'string' && workspaces.some((ws) => samePath(ws.path, project))))
      })
      if (!install?.installPath || !isInside(path.join(rootPath, 'plugins'), install.installPath)) continue
      const dirPath = path.join(install.installPath, 'skills')
      if (!(await readablePath(homeDir, dirPath))) continue
      const namespace = pluginKey.split('@')[0]
      const skills = await scanSkillDirEntries({
        homeDir,
        dirPath,
        scope: 'claude',
        sharedSkillsRoot,
        forcedOrigin: 'plugin',
        pluginName: pluginKey,
        sourceLabel: 'Plugin · ' + namespace
      })
      for (const skill of skills) {
        if (!skill.skillMdPath) continue
        skill.name = namespace + ':' + path.basename(skill.path)
        customSkills.push(skill)
      }
    }
  }
  if (settings?.enabledPlugins) {
    for (const [pluginKey, enabled] of Object.entries(settings.enabledPlugins)) {
      if (seenPlugins.has(pluginKey)) continue
      extensions.push({
        id: `claude:plugin:${pluginKey}`,
        name: pluginKey,
        kind: 'plugin',
        enabled: Boolean(enabled),
        detail: 'Configured in settings.json',
        sourcePath: settingsPath
      })
    }
  }

  // Skills synced from claude.ai are managed there, so they get no `use`.
  for (const skill of [...customSkills, ...systemSkills]) {
    const evalRes = await evaluateClaudeSkillActivation(homeDir, {
      name: skill.name,
      origin: skill.origin,
      skillPath: skill.path
    })
    skill.activation = evalRes.activation
    if (skill.origin !== 'cloud-synced') skill.use = evalRes.use ?? 'on'
  }

  const claudeJsonPath = path.join(homeDir, '.claude.json')
  const claudeJson = await safeReadJson<{
    mcpServers?: Record<string, { command?: string; url?: string; type?: string }>
  }>(claudeJsonPath)
  if (claudeJson?.mcpServers) {
    for (const [name, server] of Object.entries(claudeJson.mcpServers)) {
      extensions.push({
        id: `claude:mcp:${name}`,
        name,
        kind: 'mcp',
        enabled: true,
        detail: withoutQuery(server.url) ?? server.command ?? server.type ?? 'MCP server',
        sourcePath: claudeJsonPath
      })
    }
  }

  const configFiles: InstructionItem[] = [
    await inspectInstructionFile({
      id: 'claude:settings.json',
      scope: 'claude',
      title: 'settings.json',
      category: 'config',
      filePath: settingsPath,
      sensitive: true
    })
  ]

  const keybindings = await inspectInstructionFile({
    id: 'claude:keybindings.json',
    scope: 'claude',
    title: 'keybindings.json',
    category: 'config',
    filePath: path.join(rootPath, 'keybindings.json')
  })
  if (keybindings.status !== 'missing') configFiles.push(keybindings)

  return {
    id: 'claude',
    label: 'Claude Code',
    rootPath,
    exists: exists || projectSkills.length > 0,
    instructions,
    customSkills: customSkills.sort((a, b) => a.name.localeCompare(b.name)),
    systemSkills: systemSkills.sort((a, b) => a.name.localeCompare(b.name)),
    projectSkills: projectSkills.sort((a, b) => a.name.localeCompare(b.name)),
    extensions,
    configFiles
  }
}

type CodexConfig = {
  mcps: { name: string; enabled: boolean; detail: string }[]
  plugins: { name: string; enabled: boolean }[]
  skills: { path?: string; enabled?: boolean }[]
}

const asTable = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}

function readCodexConfig(raw: string): CodexConfig {
  const config = asTable(parseToml(raw.replace(/^\uFEFF/, '')))
  const text = (value: unknown) => (typeof value === 'string' ? value : undefined)
  const skills = asTable(config.skills).config
  return {
    mcps: Object.entries(asTable(config.mcp_servers)).map(([name, value]) => {
      const server = asTable(value)
      const command = text(server.command)
      return {
        name,
        enabled: server.enabled !== false,
        detail: withoutQuery(text(server.url)) ?? (command ? path.basename(command) : 'Configured in config.toml')
      }
    }),
    plugins: Object.entries(asTable(config.plugins))
      .filter(([name]) => name !== '_default')
      .map(([name, value]) => ({ name, enabled: asTable(value).enabled !== false })),
    skills: (Array.isArray(skills) ? skills : []).map((value) => {
      const skill = asTable(value)
      return { path: text(skill.path), enabled: skill.enabled !== false }
    })
  }
}

async function findCodexPluginSkills(
  homeDir: string,
  rootPath: string,
  sharedSkillsRoot: string,
  extraRoots: readonly string[],
  pluginStates: Map<string, boolean>
): Promise<Array<{ item: SkillItem; pluginKey: string; enabled: boolean }>> {
  const results: Array<{ item: SkillItem; pluginKey: string; enabled: boolean }> = []
  const pluginsDir = path.join(rootPath, 'plugins')
  if (!(await existsDir(pluginsDir))) return results

  const visitedDirs = new Set<string>()
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 4 || visitedDirs.has(dir)) return
    visitedDirs.add(dir)
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
      const full = path.join(dir, entry.name)
      const kind = await kindOf(dir, entry)
      if (kind !== 'dir') continue
      if (entry.name === 'skills') {
        const relParts = path.relative(pluginsDir, dir).split(path.sep).filter(Boolean)
        const isCache = relParts[0] === 'cache'
        let pluginKey = relParts[0] ?? path.basename(dir)
        if (isCache && relParts.length >= 3) {
          pluginKey = `${relParts[2]}@${relParts[1]}`
        } else {
          for (const k of pluginStates.keys()) {
            if (k === pluginKey || k.startsWith(`${pluginKey}@`)) {
              pluginKey = k
              break
            }
          }
        }
        const configured = pluginStates.get(pluginKey)
        if (isCache ? configured !== true : configured === false) continue
        const found = await scanSkillDirEntries({
          homeDir,
          dirPath: full,
          scope: 'codex',
          sharedSkillsRoot,
          forcedOrigin: 'plugin',
          extraRoots,
          pluginName: pluginKey,
          sourceLabel: `Plugin · ${pluginKey.replace(/@.*$/, '')}`,
          idSuffix: 'plugin'
        })
        for (const item of found) results.push({ item, pluginKey, enabled: configured !== false })
      } else {
        await walk(full, depth + 1)
      }
    }
  }

  await walk(pluginsDir, 0)
  return results
}

async function scanCodexScope(
  homeDir: string,
  sharedSkillsRoot: string,
  orcaDigestNames: Set<string>,
  workspaces: readonly WorkspaceDir[] = [],
  extraRoots: readonly string[] = []
): Promise<AgentScopeSnapshot> {
  const rootPath = path.join(homeDir, '.codex')
  const [dirExists, codexBin, codexRules] = await Promise.all([
    existsDir(rootPath),
    installedCli('codex').catch(() => null),
    readCodexSkillsRules(homeDir)
  ])

  const override = await inspectInstructionFile({
    id: 'codex:AGENTS.override.md',
    scope: 'codex',
    title: 'AGENTS.override.md',
    category: 'instruction',
    filePath: path.join(rootPath, 'AGENTS.override.md')
  })
  const instructions: InstructionItem[] = [
    await inspectInstructionFile({
      id: 'codex:AGENTS.md',
      scope: 'codex',
      title: 'AGENTS.md',
      category: 'instruction',
      filePath: path.join(rootPath, 'AGENTS.md')
    })
  ]
  if (override.status !== 'missing') instructions.unshift(override)

  const rulesDir = path.join(rootPath, 'rules')
  const extensions: ExtensionItem[] = []
  if (await existsDir(rulesDir)) {
    const ruleEntries = await fs.readdir(rulesDir, { withFileTypes: true })
    for (const r of ruleEntries) {
      if ((await kindOf(rulesDir, r)) !== 'file') continue
      instructions.push(
        await inspectInstructionFile({
          id: `codex:rule:${r.name}`,
          scope: 'codex',
          title: r.name,
          category: 'rule',
          filePath: path.join(rulesDir, r.name)
        })
      )
    }
  }

  const hooksFile = await inspectInstructionFile({
    id: 'codex:hooks.json',
    scope: 'codex',
    title: 'hooks.json',
    category: 'hook',
    filePath: path.join(rootPath, 'hooks.json')
  })
  if (hooksFile.status !== 'missing') instructions.push(hooksFile)

  const configTomlPath = path.join(rootPath, 'config.toml')
  let parsedToml: CodexConfig = {
    mcps: [],
    plugins: [],
    skills: []
  }
  try {
    const raw = await fs.readFile(configTomlPath, 'utf8')
    parsedToml = readCodexConfig(raw)
  } catch {
    // Missing or unreadable config.toml
  }

  const pluginStateMap = new Map(parsedToml.plugins.map((p) => [p.name, p.enabled]))

  const [codexNativeItems, systemDirItems, sharedItems, pluginItems] = await Promise.all([
    scanSkillDirEntries({
      homeDir,
      dirPath: path.join(rootPath, 'skills'),
      scope: 'codex',
      sharedSkillsRoot,
      orcaDigestNames,
      extraRoots
    }),
    scanSkillDirEntries({
      homeDir,
      dirPath: path.join(rootPath, 'skills', '.system'),
      scope: 'codex',
      sharedSkillsRoot,
      forcedOrigin: 'system',
      extraRoots
    }),
    scanSkillDirEntries({
      homeDir,
      dirPath: sharedSkillsRoot,
      scope: 'codex',
      sharedSkillsRoot,
      forcedOrigin: 'shared',
      orcaDigestNames,
      extraRoots,
      idSuffix: 'shared'
    }),
    findCodexPluginSkills(homeDir, rootPath, sharedSkillsRoot, extraRoots, pluginStateMap)
  ])

  const merged = mergeSkillSources([
    { label: 'Codex (' + path.join(rootPath, 'skills') + ')', items: codexNativeItems },
    { label: 'Built-in (.system)', items: systemDirItems },
    { label: 'Shared (' + sharedSkillsRoot + ')', items: sharedItems },
    { label: 'Codex plugin', items: pluginItems.map((p) => p.item) }
  ])

  const customSkills: SkillItem[] = []
  for (const bucket of merged.custom) {
    bucket.primary.activation = await evaluateCodexSkillActivation(
      homeDir,
      codexRules,
      bucket.paths.map((item) => ({ ...item, name: bucket.primary.name }))
    )
    bucket.primary.use = bucket.primary.activation.state === 'off' ? 'off' : 'on'
    customSkills.push(bucket.primary)
  }

  const systemSkills: SkillItem[] = []
  for (const bucket of merged.system) {
    bucket.primary.activation = await evaluateCodexSkillActivation(
      homeDir,
      codexRules,
      bucket.paths.map((item) => ({ ...item, name: bucket.primary.name }))
    )
    bucket.primary.use = bucket.primary.activation.state === 'off' ? 'off' : 'on'
    systemSkills.push(bucket.primary)
  }

  const projectSkills: SkillItem[] = []
  for (const ws of workspaces) {
    const [wsCodex, wsAgents] = await Promise.all([
      scanSkillDirEntries({
        homeDir,
        dirPath: path.join(ws.path, '.codex', 'skills'),
        scope: 'codex',
        sharedSkillsRoot,
        orcaDigestNames,
        extraRoots,
        sourceLabel: `Project · ${ws.name}`,
        projectName: ws.name,
        projectPath: ws.path,
        idSuffix: 'proj-codex'
      }),
      scanSkillDirEntries({
        homeDir,
        dirPath: path.join(ws.path, '.agents', 'skills'),
        scope: 'codex',
        sharedSkillsRoot,
        orcaDigestNames,
        extraRoots,
        sourceLabel: `Project · ${ws.name}`,
        projectName: ws.name,
        projectPath: ws.path,
        idSuffix: 'proj-agents'
      })
    ])
    const wsMerged = mergeSkillSources([
      { label: `${ws.name} (.codex)`, items: wsCodex },
      { label: `${ws.name} (.agents)`, items: wsAgents }
    ])
    for (const bucket of [...wsMerged.custom, ...wsMerged.system]) {
      bucket.primary.activation = await evaluateCodexSkillActivation(
        homeDir,
        codexRules,
        bucket.paths.map((item) => ({ ...item, name: bucket.primary.name }))
      )
      bucket.primary.use = bucket.primary.activation.state === 'off' ? 'off' : 'on'
      projectSkills.push(bucket.primary)
    }
  }

  for (const mcp of parsedToml.mcps) {
    extensions.push({
      id: `codex:mcp:${mcp.name}`,
      name: mcp.name,
      kind: 'mcp',
      enabled: mcp.enabled,
      detail: mcp.detail,
      sourcePath: configTomlPath
    })
  }
  for (const plugin of parsedToml.plugins) {
    extensions.push({
      id: `codex:plugin:${plugin.name}`,
      name: plugin.name,
      kind: 'plugin',
      enabled: plugin.enabled,
      detail: plugin.enabled ? 'Enabled in config.toml' : 'Disabled in config.toml',
      sourcePath: configTomlPath
    })
  }

  const configFiles: InstructionItem[] = [
    await inspectInstructionFile({
      id: 'codex:config.toml',
      scope: 'codex',
      title: 'config.toml',
      category: 'config',
      filePath: configTomlPath,
      sensitive: true
    })
  ]

  const exists =
    dirExists ||
    projectSkills.length > 0 ||
    (Boolean(codexBin) && (customSkills.length > 0 || systemSkills.length > 0))

  return {
    id: 'codex',
    label: 'Codex / ChatGPT',
    rootPath,
    exists,
    instructions,
    customSkills: customSkills.sort((a, b) => a.name.localeCompare(b.name)),
    systemSkills: systemSkills.sort((a, b) => a.name.localeCompare(b.name)),
    projectSkills: projectSkills.sort((a, b) => a.name.localeCompare(b.name)),
    extensions,
    configFiles
  }
}

function collectManifestEntryDirs(manifest: AgyManifest, out: Set<string>): void {
  for (const entry of manifest.entries) out.add(entry.resolvedPath)
  for (const inh of manifest.inherits) {
    if (inh.manifest) collectManifestEntryDirs(inh.manifest, out)
  }
}

async function scanAgyScope(
  homeDir: string,
  sharedSkillsRoot: string,
  orcaDigestNames: Set<string>,
  workspaces: readonly WorkspaceDir[] = [],
  extraRoots: readonly string[] = []
): Promise<AgentScopeSnapshot> {
  const rootPath = path.join(homeDir, '.gemini')
  const configDir = path.join(rootPath, 'config')
  const [dirExists, agyBin, agyRoots, orcaBuiltinDir] = await Promise.all([
    existsDir(rootPath),
    installedCli('agy').catch(() => null),
    detectAgyRuntimeRoots(homeDir),
    findAgyBuiltinSkillsDir(homeDir)
  ])

  const instructions: InstructionItem[] = []
  for (const root of agyRoots) {
    const global = root.id === 'agy-global'
    const info = {
      id: global ? 'agy:GEMINI.md' : root.id + ':GEMINI.md',
      scope: 'agy' as const,
      title: global ? 'GEMINI.md' : root.label + ' - GEMINI.md',
      category: 'instruction' as const
    }
    const primary = await inspectInstructionFile({ ...info, filePath: path.join(root.rootDir, 'GEMINI.md') })
    const alternate = primary.status === 'missing'
      ? await inspectInstructionFile({ ...info, filePath: path.join(root.configDir, 'GEMINI.md') })
      : undefined
    instructions.push(alternate && alternate.status !== 'missing' ? alternate : primary)
  }
  const hooksFile = await inspectInstructionFile({
    id: 'agy:hooks.json',
    scope: 'agy',
    title: 'hooks.json',
    category: 'hook',
    filePath: path.join(configDir, 'hooks.json')
  })
  if (hooksFile.status !== 'missing') instructions.push(hooksFile)

  const extensions: ExtensionItem[] = []
  const configJsonPath = path.join(configDir, 'config.json')
  const configJson = await safeReadJson<{
    plugins?: Record<string, { enabled?: boolean }>
  }>(configJsonPath)

  const pluginEnabledMap = new Map<string, boolean>()
  if (configJson?.plugins) {
    for (const [name, p] of Object.entries(configJson.plugins)) {
      const enabled = p?.enabled !== false
      pluginEnabledMap.set(name, enabled)
      extensions.push({
        id: `agy:plugin:${name}`,
        name,
        kind: 'plugin',
        enabled,
        detail: 'AGY plugin (config.json)',
        sourcePath: configJsonPath
      })
    }
  }

  const mcpConfigPath = path.join(configDir, 'mcp_config.json')
  const mcpJson = await safeReadJson<{
    mcpServers?: Record<string, { command?: string; url?: string; serverUrl?: string }>
  }>(mcpConfigPath)
  if (mcpJson?.mcpServers) {
    for (const [name, srv] of Object.entries(mcpJson.mcpServers)) {
      extensions.push({
        id: `agy:mcp:${name}`,
        name,
        kind: 'mcp',
        enabled: true,
        detail: withoutQuery(srv.url ?? srv.serverUrl) ?? srv.command ?? 'MCP server',
        sourcePath: mcpConfigPath
      })
    }
  }

  const standardAgyDirs = [
    { dir: path.join(configDir, 'skills'), label: 'AGY (' + path.join(configDir, 'skills') + ')', idSuffix: 'cfg' },
    { dir: path.join(rootPath, 'skills'), label: 'AGY (' + path.join(rootPath, 'skills') + ')', idSuffix: 'gem' },
    {
      dir: path.join(rootPath, 'antigravity-cli', 'skills'),
      label: 'AGY (' + path.join(rootPath, 'antigravity-cli', 'skills') + ')',
      idSuffix: 'cli'
    }
  ]

  const orcaAgyRoots = agyRoots.filter((root) => isOrcaAgyRootId(root.id))
  for (const orcaRoot of orcaAgyRoots) {
    const shortId = orcaRoot.id === 'agy-orca' ? 'agy-chat' : 'chat'
    standardAgyDirs.push({
      dir: path.join(orcaRoot.configDir, 'skills'),
      label: `${orcaRoot.label} (${orcaRoot.configDir}/skills)`,
      idSuffix: `orca-${shortId}`
    })
    standardAgyDirs.push({
      dir: path.join(orcaRoot.rootDir, 'skills'),
      label: `${orcaRoot.label} (${orcaRoot.rootDir}/skills)`,
      idSuffix: `orca-${shortId}-root`
    })
    standardAgyDirs.push({
      dir: path.join(orcaRoot.rootDir, 'antigravity-cli', 'skills'),
      label: `${orcaRoot.label} (${orcaRoot.rootDir}/antigravity-cli/skills)`,
      idSuffix: `orca-${shortId}-cli`
    })
  }

  const customEntryDirs = new Set<string>()
  for (const rt of agyRoots) {
    const manifest = await loadAgyManifest(rt.manifestPath, homeDir)
    collectManifestEntryDirs(manifest, customEntryDirs)
  }

  const userSources: Array<{ label: string; items: SkillItem[] }> = await Promise.all(
    standardAgyDirs.map(async (src) => ({
      label: src.label,
      items: await scanSkillDirEntries({
        homeDir,
        dirPath: src.dir,
        scope: 'agy',
        sharedSkillsRoot,
        orcaDigestNames,
        extraRoots,
        idSuffix: src.idSuffix
      })
    }))
  )

  for (const extraEntryDir of customEntryDirs) {
    if (standardAgyDirs.some((d) => samePath(d.dir, extraEntryDir)) || samePath(extraEntryDir, sharedSkillsRoot)) {
      continue
    }
    userSources.push({
      label: `Configured (${path.basename(extraEntryDir)})`,
      items: await scanSkillDirEntries({
        homeDir,
        dirPath: extraEntryDir,
        scope: 'agy',
        sharedSkillsRoot,
        orcaDigestNames,
        extraRoots,
        idSuffix: 'entry'
      })
    })
  }

  const sharedAgyItems = await scanSkillDirEntries({
    homeDir,
    dirPath: sharedSkillsRoot,
    scope: 'agy',
    sharedSkillsRoot,
    forcedOrigin: 'shared',
    orcaDigestNames,
    extraRoots,
    idSuffix: 'shared'
  })
  userSources.push({ label: 'Shared (' + sharedSkillsRoot + ')', items: sharedAgyItems })

  // Scan AGY plugin skills (plugins/*/skills/*) which cannot be individually excluded via skills.json.
  const pluginSkillItems: SkillItem[] = []
  for (const pluginsBase of [
    path.join(configDir, 'plugins'),
    path.join(rootPath, 'plugins'),
    path.join(rootPath, 'antigravity-cli', 'plugins')
  ]) {
    if (!(await existsDir(pluginsBase))) continue
    const pluginDirs = await fs.readdir(pluginsBase, { withFileTypes: true }).catch(() => [])
    for (const pDir of pluginDirs) {
      if (!pDir.isDirectory() || pDir.name.startsWith('.')) continue
      const pluginName = pDir.name
      const enabledByPlugin = pluginEnabledMap.get(pluginName) ?? true
      const found = await scanSkillDirEntries({
        homeDir,
        dirPath: path.join(pluginsBase, pluginName, 'skills'),
        scope: 'agy',
        sharedSkillsRoot,
        forcedOrigin: 'plugin',
        extraRoots,
        pluginName,
        sourceLabel: `Plugin · ${pluginName}`,
        idSuffix: `plugin-${pluginName}`
      })
      for (const item of found) {
        item.activation = await evaluateAgySkillActivation(homeDir, agyRoots, {
          name: item.name,
          origin: 'plugin',
          paths: [{ path: item.path }],
          pluginName,
          enabledByPlugin
        })
        pluginSkillItems.push(item)
      }
    }
  }

  const mergedGlobal = mergeSkillSources(userSources)

  const legacyBuiltinDir = path.join(rootPath, 'antigravity', 'builtin', 'skills')
  const cliBuiltinDir = path.join(rootPath, 'antigravity-cli', 'builtin', 'skills')
  const builtinDirs = [
    ...new Set([orcaBuiltinDir, cliBuiltinDir, legacyBuiltinDir].filter((d): d is string => Boolean(d)))
  ]
  const builtinSources: Array<{ label: string; items: SkillItem[] }> = []
  for (const bDir of builtinDirs) {
    builtinSources.push({
      label: 'Built-in AGY',
      items: await scanSkillDirEntries({
        homeDir,
        dirPath: bDir,
        scope: 'agy',
        sharedSkillsRoot,
        forcedOrigin: 'system',
        extraRoots,
        idSuffix: 'builtin'
      })
    })
  }
  const mergedBuiltins = mergeSkillSources(builtinSources)

  const customSkills: SkillItem[] = [...pluginSkillItems]
  for (const bucket of mergedGlobal.custom) {
    bucket.primary.activation = await evaluateAgySkillActivation(homeDir, agyRoots, {
      name: bucket.primary.name,
      origin: bucket.primary.origin,
      paths: bucket.paths
    })
    customSkills.push(bucket.primary)
  }

  const systemSkills: SkillItem[] = []
  for (const bucket of [...mergedGlobal.system, ...mergedBuiltins.custom, ...mergedBuiltins.system]) {
    bucket.primary.activation = await evaluateAgySkillActivation(homeDir, agyRoots, {
      name: bucket.primary.name,
      origin: bucket.primary.origin,
      paths: bucket.paths
    })
    systemSkills.push(bucket.primary)
  }

  const projectSkills: SkillItem[] = []
  for (const ws of workspaces) {
    const wsSources: Array<{ label: string; items: SkillItem[] }> = []
    const scannedProjectDirs = new Set<string>()
    for (const dot of PROJECT_DOT_DIRS) {
      const dir = path.join(ws.path, dot, 'skills')
      scannedProjectDirs.add(path.resolve(dir))
      const found = await scanSkillDirEntries({
        homeDir,
        dirPath: dir,
        scope: 'agy',
        sharedSkillsRoot,
        orcaDigestNames,
        extraRoots,
        sourceLabel: `Project · ${ws.name}`,
        projectName: ws.name,
        projectPath: ws.path,
        idSuffix: `proj-${dot.replace(/^\.|^_/, '')}`
      })
      if (found.length > 0) wsSources.push({ label: `${ws.name} (${dot})`, items: found })
    }
    for (const dot of PROJECT_DOT_DIRS) {
      const manifestPath = path.join(ws.path, dot, 'skills.json')
      const manifest = await loadAgyManifest(manifestPath, homeDir, ws.path)
      if (!manifest.exists) continue
      const entryDirs = new Set<string>()
      collectManifestEntryDirs(manifest, entryDirs)
      let index = 0
      for (const entryDir of entryDirs) {
        const resolvedEntry = path.resolve(entryDir)
        if (
          scannedProjectDirs.has(resolvedEntry) ||
          samePath(resolvedEntry, sharedSkillsRoot) ||
          !isInside(ws.path, resolvedEntry)
        ) {
          continue
        }
        scannedProjectDirs.add(resolvedEntry)
        const found = await scanSkillDirEntries({
          homeDir,
          dirPath: resolvedEntry,
          scope: 'agy',
          sharedSkillsRoot,
          orcaDigestNames,
          extraRoots,
          sourceLabel: `Project · ${ws.name}`,
          projectName: ws.name,
          projectPath: ws.path,
          idSuffix: `proj-${dot.replace(/^\.|^_/, '')}-entry-${index++}`
        })
        if (found.length > 0) wsSources.push({ label: `${ws.name} (${dot} entries)`, items: found })
      }
    }
    const wsMerged = mergeSkillSources(wsSources)
    for (const bucket of [...wsMerged.custom, ...wsMerged.system]) {
      bucket.primary.activation = await evaluateAgySkillActivation(homeDir, agyRoots, {
        name: bucket.primary.name,
        origin: bucket.primary.origin,
        paths: bucket.paths,
        projectPath: ws.path
      })
      projectSkills.push(bucket.primary)
    }
  }

  const configFiles: InstructionItem[] = [
    await inspectInstructionFile({
      id: 'agy:settings.json',
      scope: 'agy',
      title: 'settings.json',
      category: 'config',
      filePath: path.join(rootPath, 'antigravity-cli', 'settings.json'),
      sensitive: true
    }),
    await inspectInstructionFile({
      id: 'agy:config.json',
      scope: 'agy',
      title: 'config.json',
      category: 'config',
      filePath: configJsonPath,
      sensitive: true
    }),
    await inspectInstructionFile({
      id: 'agy:mcp_config.json',
      scope: 'agy',
      title: 'mcp_config.json',
      category: 'config',
      filePath: mcpConfigPath,
      sensitive: true
    }),
    await inspectInstructionFile({
      id: 'agy:skills.json',
      scope: 'agy',
      title: 'skills.json',
      category: 'config',
      filePath: path.join(configDir, 'skills.json')
    })
  ]

  for (const orcaRoot of orcaAgyRoots) {
    configFiles.push(
      await inspectInstructionFile({
        id: `agy:orca-skills.json:${orcaRoot.id}`,
        scope: 'agy',
        title: `skills.json (${orcaRoot.label})`,
        category: 'config',
        filePath: orcaRoot.manifestPath
      })
    )
  }

  const exists =
    dirExists ||
    orcaAgyRoots.some((root) => root.exists) ||
    projectSkills.length > 0 ||
    (Boolean(agyBin) && (customSkills.length > 0 || systemSkills.length > 0))

  return {
    id: 'agy',
    label: 'AGY / Gemini',
    rootPath,
    exists,
    instructions,
    customSkills: customSkills.sort((a, b) => a.name.localeCompare(b.name)),
    systemSkills: systemSkills.sort((a, b) => a.name.localeCompare(b.name)),
    projectSkills: projectSkills.sort((a, b) => a.name.localeCompare(b.name)),
    extensions,
    configFiles,
    runtimeNote: describeAgyRuntimeNote(agyRoots)
  }
}

async function scanDshScope(
  homeDir: string,
  sharedSkillsRoot: string,
  orcaDigestNames: Set<string>,
  workspaces: readonly WorkspaceDir[] = [],
  extraRoots: readonly string[] = []
): Promise<AgentScopeSnapshot> {
  const rootPath = dshHomeDir(homeDir)
  const isDefaultHome = samePath(homeDir, os.homedir())
  const [dirExists, dshBin, dshConfig] = await Promise.all([
    existsDir(rootPath),
    isDefaultHome ? installedCli('dsh').catch(() => null) : Promise.resolve(null),
    readDshSkillConfig(homeDir)
  ])

  const [dshNativeItems, sharedItems] = await Promise.all([
    scanSkillDirEntries({
      homeDir,
      dirPath: path.join(rootPath, 'skills'),
      scope: 'dsh',
      sharedSkillsRoot,
      orcaDigestNames,
      extraRoots
    }),
    scanSkillDirEntries({
      homeDir,
      dirPath: sharedSkillsRoot,
      scope: 'dsh',
      sharedSkillsRoot,
      forcedOrigin: 'shared',
      orcaDigestNames,
      extraRoots,
      idSuffix: 'shared'
    })
  ])

  const merged = mergeSkillSources([
    { label: 'DeepSeek (' + path.join(rootPath, 'skills') + ')', items: dshNativeItems },
    { label: 'Shared (' + sharedSkillsRoot + ')', items: sharedItems }
  ])

  const customSkills: SkillItem[] = []
  for (const bucket of merged.custom) {
    bucket.primary.activation = evaluateDshSkillActivation(dshConfig, {
      name: bucket.primary.name,
      skillPath: bucket.primary.path
    })
    bucket.primary.use = bucket.primary.activation.state === 'off' ? 'off' : 'on'
    customSkills.push(bucket.primary)
  }

  const systemSkills: SkillItem[] = []
  for (const bucket of merged.system) {
    bucket.primary.activation = evaluateDshSkillActivation(dshConfig, {
      name: bucket.primary.name,
      skillPath: bucket.primary.path
    })
    bucket.primary.use = bucket.primary.activation.state === 'off' ? 'off' : 'on'
    systemSkills.push(bucket.primary)
  }

  const projectSkills: SkillItem[] = []
  for (const ws of workspaces) {
    const [wsDsh, wsAgents] = await Promise.all([
      scanSkillDirEntries({
        homeDir,
        dirPath: path.join(ws.path, '.dsh', 'skills'),
        scope: 'dsh',
        sharedSkillsRoot,
        orcaDigestNames,
        extraRoots,
        sourceLabel: `Project · ${ws.name}`,
        projectName: ws.name,
        projectPath: ws.path,
        idSuffix: 'proj-dsh'
      }),
      scanSkillDirEntries({
        homeDir,
        dirPath: path.join(ws.path, '.agents', 'skills'),
        scope: 'dsh',
        sharedSkillsRoot,
        orcaDigestNames,
        extraRoots,
        sourceLabel: `Project · ${ws.name}`,
        projectName: ws.name,
        projectPath: ws.path,
        idSuffix: 'proj-agents'
      })
    ])
    const wsMerged = mergeSkillSources([
      { label: `${ws.name} (.dsh)`, items: wsDsh },
      { label: `${ws.name} (.agents)`, items: wsAgents }
    ])
    for (const bucket of [...wsMerged.custom, ...wsMerged.system]) {
      bucket.primary.activation = evaluateDshSkillActivation(dshConfig, {
        name: bucket.primary.name,
        skillPath: bucket.primary.path
      })
      bucket.primary.use = bucket.primary.activation.state === 'off' ? 'off' : 'on'
      projectSkills.push(bucket.primary)
    }
  }

  const configFiles: InstructionItem[] = [
    await inspectInstructionFile({
      id: 'dsh:cordis.patch.yml',
      scope: 'dsh',
      title: 'cordis.patch.yml',
      category: 'config',
      filePath: dshConfig.homePatchPath,
      sensitive: true
    }),
    await inspectInstructionFile({
      id: 'dsh:acp:cordis.patch.yml',
      scope: 'dsh',
      title: 'acp/cordis.patch.yml',
      category: 'config',
      filePath: dshConfig.profilePatchPath,
      sensitive: true
    })
  ]

  const exists =
    dirExists ||
    projectSkills.length > 0 ||
    (Boolean(dshBin) && (customSkills.length > 0 || systemSkills.length > 0))

  return {
    id: 'dsh',
    label: 'DeepSeek Harness',
    rootPath,
    exists,
    instructions: [
      await inspectInstructionFile({
        id: 'dsh:AGENTS.md',
        scope: 'dsh',
        title: 'AGENTS.md',
        category: 'instruction',
        filePath: path.join(rootPath, 'AGENTS.md')
      })
    ],
    customSkills: customSkills.sort((a, b) => a.name.localeCompare(b.name)),
    systemSkills: systemSkills.sort((a, b) => a.name.localeCompare(b.name)),
    projectSkills: projectSkills.sort((a, b) => a.name.localeCompare(b.name)),
    extensions: [],
    configFiles,
    runtimeNote:
      'Skill toggles write excludedSkills for tool-skill in ' + dshConfig.homePatchPath + ' and apply to new DeepSeek Harness sessions.'
  }
}

async function scanOrcaBots(homeDir: string, sharedSkillsRoot: string): Promise<BotSnapshot[]> {
  const botsRoot = path.join(homeDir, '.orca', 'bots')
  if (!(await existsDir(botsRoot))) return []

  const bots: BotSnapshot[] = []
  const entries = await fs.readdir(botsRoot, { withFileTypes: true })
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    const botDir = path.join(botsRoot, entry.name)
    const docNames = ['AGENTS.md', 'CLAUDE.md', 'SOUL.md', 'MEMORY.md', 'bot.json']
    const docs: InstructionItem[] = []
    for (const docName of docNames) {
      const item = await inspectInstructionFile({
        id: `bot:${entry.name}:${docName}`,
        scope: 'bots',
        title: docName,
        category: 'bot-doc',
        filePath: path.join(botDir, docName)
      })
      if (item.status !== 'missing') docs.push(item)
    }

    const skills: SkillItem[] = []
    const botSkillsDir = path.join(botDir, 'skills')
    if (await existsDir(botSkillsDir)) {
      const skEntries = await fs.readdir(botSkillsDir, { withFileTypes: true })
      for (const sk of skEntries) {
        if (sk.name.startsWith('.')) continue
        const item = await inspectSkillDir({
          homeDir,
          dirPath: path.join(botSkillsDir, sk.name),
          scope: 'bots',
          sharedSkillsRoot,
          forcedOrigin: 'bot',
          botName: entry.name
        })
        if (item) skills.push(item)
      }
    }

    const meta = await safeReadJson<{ name?: string }>(path.join(botDir, 'bot.json'))
    bots.push({
      id: entry.name,
      name: meta?.name?.trim() || entry.name,
      rootPath: botDir,
      docs,
      skills
    })
  }
  return bots.sort((a, b) => a.name.localeCompare(b.name))
}

function buildSkillMatrix(scopes: Record<AgentScopeId, AgentScopeSnapshot>): SkillMatrixRow[] {
  const byName = new Map<string, SkillMatrixRow>()
  const scopeIds: AgentScopeId[] = ['shared', 'claude', 'codex', 'agy', 'dsh']

  for (const scopeId of scopeIds) {
    for (const sk of scopes[scopeId].customSkills) {
      if (scopeId !== 'shared' && sk.origin === 'shared') continue
      if (sk.origin === 'plugin' || sk.projectPath) continue
      let row = byName.get(sk.name)
      if (!row) {
        row = {
          name: sk.name,
          description: sk.description,
          shared: 'missing',
          claude: 'missing',
          codex: 'missing',
          agy: 'missing',
          dsh: 'missing',
          primarySkillId: sk.id,
          primaryPath: sk.realPath
        }
        byName.set(sk.name, row)
      }
      row[scopeId] = sk.isLinked ? 'linked' : 'real'
      if (row.description === 'No description in SKILL.md' && sk.description) {
        row.description = sk.description
      }
    }
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name))
}

export async function scanLocalHub(options: {
  homeOverride?: string
  showOrcaBots: boolean
  workspaces?: readonly WorkspaceDir[]
  visibility?: ProviderVisibility
}): Promise<HubSnapshot> {
  const homeDir = resolveHomeDir(options.homeOverride)
  const sharedSkillsRoot = path.join(homeDir, '.agents', 'skills')
  const workspaces = options.workspaces ?? []
  const extraRoots = await collectAllowedExtraRoots(homeDir, workspaces)

  const { snapshot: shared, orcaDigestNames } = await scanSharedScope(homeDir)
  const [claude, codex, agy, dsh, bots] = await Promise.all([
    scanClaudeScope(homeDir, sharedSkillsRoot, orcaDigestNames, workspaces, extraRoots),
    scanCodexScope(homeDir, sharedSkillsRoot, orcaDigestNames, workspaces, extraRoots),
    scanAgyScope(homeDir, sharedSkillsRoot, orcaDigestNames, workspaces, extraRoots),
    scanDshScope(homeDir, sharedSkillsRoot, orcaDigestNames, workspaces, extraRoots),
    options.showOrcaBots ? scanOrcaBots(homeDir, sharedSkillsRoot) : Promise.resolve([])
  ])

  const scopes: Record<AgentScopeId, AgentScopeSnapshot> = { shared, claude, codex, agy, dsh }
  const skillMatrix = buildSkillMatrix(scopes)
  const projects: ProjectWorkspaceInfo[] = workspaces.map((ws) => ({
    name: ws.name,
    path: ws.path,
    ...(ws.focused ? { focused: true } : {})
  }))

  return {
    scannedAt: Date.now(),
    showOrcaBots: options.showOrcaBots,
    ...(options.visibility ? { visibility: options.visibility } : {}),
    ...(projects.length > 0 ? { projects } : {}),
    scopes,
    bots,
    skillMatrix,
    homeDir
  }
}

/** Text in the encodings Windows programs write; anything else shows its readable parts. */
function decodeText(bytes: Uint8Array): string {
  const encoding =
    bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8'
  return new TextDecoder(encoding).decode(bytes)
}

export async function readSafeFilePreview(params: {
  filePath: string
  homeDir: string
  extraRoots?: readonly string[]
  forceRedact?: boolean
  /** Filled with the secrets that were hidden. */
  found?: Hidden
}): Promise<FilePreviewResult> {
  const resolved = path.resolve(params.filePath)
  const real = await readablePath(params.homeDir, resolved, params.extraRoots)
  const title = path.basename(resolved)
  const { language, isMarkdown } = detectLanguage(resolved)

  if (!real) {
    return {
      path: resolved,
      title,
      exists: false,
      sizeBytes: 0,
      updatedAt: null,
      language,
      isMarkdown: false,
      redacted: false,
      truncated: false,
      content: '',
      error: 'Access denied: file is outside configured agent config directories.'
    }
  }

  if (isBlockedSecretFile(resolved) || isBlockedSecretFile(real)) {
    return {
      path: resolved,
      title,
      exists: true,
      sizeBytes: 0,
      updatedAt: null,
      language: 'text',
      isMarkdown: false,
      redacted: true,
      truncated: false,
      content: 'Preview blocked: this file contains credentials or authentication tokens.'
    }
  }

  try {
    const st = await fs.stat(resolved)
    if (!st.isFile()) {
      return {
        path: resolved,
        title,
        exists: false,
        sizeBytes: 0,
        updatedAt: null,
        language,
        isMarkdown: false,
        redacted: false,
        truncated: false,
        content: '',
        error: 'Target is not a file.'
      }
    }
    if (st.size === 0) {
      return {
        path: resolved,
        title,
        exists: true,
        sizeBytes: 0,
        updatedAt: Math.round(st.mtimeMs),
        language,
        isMarkdown,
        redacted: false,
        truncated: false,
        content: ''
      }
    }

    const ext = path.extname(resolved).toLowerCase()
    if (['.png', '.jpg', '.jpeg', '.webp', '.gif', '.sqlite', '.db', '.exe', '.dll'].includes(ext)) {
      return {
        path: resolved,
        title,
        exists: true,
        sizeBytes: st.size,
        updatedAt: Math.round(st.mtimeMs),
        language: 'text',
        isMarkdown: false,
        redacted: false,
        truncated: false,
        content: `Binary file (${ext}, ${Math.round(st.size / 1024)} KB) — text preview not available.`
      }
    }

    const raw = decodeText(await fs.readFile(real))
    const format = /\.json$/i.test(real)
      ? 'json'
      : /\.toml$/i.test(real)
        ? 'toml'
        : /\.ya?ml$/i.test(real)
          ? 'yaml'
          : null
    const found: Hidden = params.found ?? new Map()
    let text = raw
    if (format) {
      try {
        text = hideInSource(raw, format, found)
      } catch {
        // A config that does not parse can hold a secret anywhere; other files are shown as they are.
        if (params.forceRedact || isSensitiveConfigFile(resolved) || isSensitiveConfigFile(real)) {
          throw new Error('This file has an error, so its secrets cannot be hidden. Open it in an editor.')
        }
      }
    }
    const redacted = found.size > 0
    const { content, truncated } = truncateForPreview(text)

    return {
      path: resolved,
      title,
      exists: true,
      sizeBytes: st.size,
      updatedAt: Math.round(st.mtimeMs),
      language,
      isMarkdown,
      redacted,
      truncated,
      content
    }
  } catch (err) {
    return {
      path: resolved,
      title,
      exists: false,
      sizeBytes: 0,
      updatedAt: null,
      language,
      isMarkdown: false,
      redacted: false,
      truncated: false,
      content: '',
      error: err instanceof Error ? err.message : 'Unable to read file.'
    }
  }
}

async function buildSkillTree(
  homeDir: string,
  dirPath: string,
  rootPath: string,
  depth = 0,
  extraRoots: readonly string[] = []
): Promise<SkillTreeNode[]> {
  if (depth > 3) return []
  try {
    const entries = await fs.readdir(dirPath, { withFileTypes: true })
    const visible: { name: string; kind: 'dir' | 'file' }[] = []
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === '__pycache__') continue
      if (!(await readablePath(homeDir, path.join(dirPath, entry.name), extraRoots))) continue
      const kind = await kindOf(dirPath, entry)
      if (kind) visible.push({ name: entry.name, kind })
    }
    const sorted = visible.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1
      if (a.name.toLowerCase() === 'skill.md') return -1
      if (b.name.toLowerCase() === 'skill.md') return 1
      return a.name.localeCompare(b.name)
    })

    const nodes: SkillTreeNode[] = []
    for (const entry of sorted.slice(0, 60)) {
      const full = path.join(dirPath, entry.name)
      const rel = path.relative(rootPath, full).replace(/\\/g, '/')
      if (entry.kind === 'dir') {
        const children = await buildSkillTree(homeDir, full, rootPath, depth + 1, extraRoots)
        nodes.push({
          key: rel,
          label: entry.name,
          description: `${children.length} items`,
          kind: 'dir',
          path: full,
          children
        })
      } else {
        let desc = ''
        try {
          const st = await fs.stat(full)
          desc = st.size >= 1024 ? `${(st.size / 1024).toFixed(1)} KB` : `${st.size} B`
        } catch {
          // ignore
        }
        nodes.push({
          key: rel,
          label: entry.name,
          description: desc,
          kind: 'file',
          path: full
        })
      }
    }
    return nodes
  } catch {
    return []
  }
}

export async function listSkillFiles(params: {
  skillPath: string
  homeDir: string
  extraRoots?: readonly string[]
}): Promise<SkillFilesResult> {
  const resolved = path.resolve(params.skillPath)
  const extraRoots = params.extraRoots ?? []
  if (!(await readablePath(params.homeDir, resolved, extraRoots))) {
    return { rootPath: resolved, nodes: [], defaultFilePath: null }
  }
  const nodes = await buildSkillTree(params.homeDir, resolved, resolved, 0, extraRoots)
  const skillMd = nodes.find((n) => n.kind === 'file' && n.label.toLowerCase() === 'skill.md')
  const firstFile = skillMd ?? nodes.find((n) => n.kind === 'file') ?? null
  return {
    rootPath: resolved,
    nodes,
    defaultFilePath: firstFile ? firstFile.path : null
  }
}
