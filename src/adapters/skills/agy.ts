import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { applyEdits, modify } from '../../vendor/jsonc-parser.js'
import type { SkillActivation, SkillOrigin, SkillProviderTarget } from '../../protocol.ts'
import { inTurn, readText, replaceText } from '../../files.ts'
import { samePath } from '../../paths.ts'
import { parseJsonObject } from './json.ts'
import { runWithRollback } from './types.ts'

export interface AgyRuntimeRoot {
  id: 'agy-global' | 'agy-orca' | 'agy-orca-chat'
  label: string
  rootDir: string
  configDir: string
  manifestPath: string
  exists: boolean
}

export interface AgyEntryRule {
  path: string
  resolvedPath: string
  includeOnly: string[]
  exclude: string[]
}

export interface AgyManifest {
  file: string
  exists: boolean
  topExclude: string[]
  topIncludeOnly: string[]
  entries: AgyEntryRule[]
  inherits: Array<{
    file: string
    includeOnly: string[]
    exclude: string[]
    manifest: AgyManifest | null
  }>
}

export function orcaDataDirFor(homeDir: string): string {
  const isDefaultHome = samePath(homeDir, os.homedir())
  if (process.platform === 'darwin') return path.join(homeDir, 'Library', 'Application Support', 'orca')
  if (process.platform === 'win32') {
    const appData =
      isDefaultHome && process.env.APPDATA?.trim() ? process.env.APPDATA.trim() : path.join(homeDir, 'AppData', 'Roaming')
    return path.join(appData, 'orca')
  }
  const xdg =
    isDefaultHome && process.env.XDG_CONFIG_HOME?.trim() ? process.env.XDG_CONFIG_HOME.trim() : path.join(homeDir, '.config')
  return path.join(xdg, 'orca')
}

async function existsDir(dir: string): Promise<boolean> {
  return fs.stat(dir).then((s) => s.isDirectory(), () => false)
}

export async function detectAgyRuntimeRoots(homeDir: string): Promise<AgyRuntimeRoot[]> {
  const globalRoot = path.join(homeDir, '.gemini')
  const globalConfig = path.join(globalRoot, 'config')
  const roots: AgyRuntimeRoot[] = [
    {
      id: 'agy-global',
      label: 'Antigravity (Global)',
      rootDir: globalRoot,
      configDir: globalConfig,
      manifestPath: path.join(globalConfig, 'skills.json'),
      exists: await existsDir(globalRoot)
    }
  ]

  const orcaRoots: Array<{ id: AgyRuntimeRoot['id']; folder: string; label: string }> = [
    { id: 'agy-orca', folder: 'antigravity-agy-chat', label: 'Orca AGY Chat' },
    { id: 'agy-orca-chat', folder: 'antigravity-chat', label: 'Orca Antigravity Chat' }
  ]
  for (const candidate of orcaRoots) {
    const rootDir = path.join(orcaDataDirFor(homeDir), candidate.folder)
    if (!(await existsDir(rootDir))) continue
    const configDir = path.join(rootDir, 'config')
    roots.push({
      id: candidate.id,
      label: candidate.label,
      rootDir,
      configDir,
      manifestPath: path.join(configDir, 'skills.json'),
      exists: true
    })
  }
  return roots
}

export function isOrcaAgyRootId(id: string): boolean {
  return id === 'agy-orca' || id === 'agy-orca-chat'
}

export async function findAgyBuiltinSkillsDir(homeDir: string): Promise<string | null> {
  const sessionsDir = path.join(orcaDataDirFor(homeDir), 'agy-sessions')
  let entries: import('node:fs').Dirent[]
  try {
    entries = await fs.readdir(sessionsDir, { withFileTypes: true })
  } catch {
    return null
  }
  let bestDir: string | null = null
  let bestMtime = -1
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const candidate = path.join(sessionsDir, entry.name, 'builtin', 'skills')
    const stat = await fs.stat(candidate).catch(() => null)
    if (stat?.isDirectory() && stat.mtimeMs > bestMtime) {
      bestMtime = stat.mtimeMs
      bestDir = candidate
    }
  }
  return bestDir
}

function toStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
}

export function normalizePosix(value: string): string {
  return value.replace(/\\/g, '/')
}

function resolveConfigPath(rawPath: string, homeDir: string, baseDir: string, projectRoot?: string): string {
  if (rawPath.startsWith('~/')) return path.resolve(homeDir, rawPath.slice(2))
  if (rawPath === '~') return path.resolve(homeDir)
  if (path.isAbsolute(rawPath)) return path.resolve(rawPath)
  const fromBase = path.resolve(baseDir, rawPath)
  if (!projectRoot) return fromBase
  return fromBase
}

async function resolveWithFallback(
  rawPath: string,
  homeDir: string,
  baseDir: string,
  projectRoot?: string
): Promise<string> {
  if (rawPath.startsWith('~/') || rawPath === '~' || path.isAbsolute(rawPath)) {
    return resolveConfigPath(rawPath, homeDir, baseDir, projectRoot)
  }
  const primary = path.resolve(baseDir, rawPath)
  if (!projectRoot || projectRoot === baseDir) return primary
  const exists = await fs.stat(primary).then(() => true, () => false)
  if (exists) return primary
  return path.resolve(projectRoot, rawPath)
}

export async function loadAgyManifest(
  manifestPath: string,
  homeDir: string,
  projectRoot?: string,
  visited = new Set<string>()
): Promise<AgyManifest> {
  const abs = path.resolve(manifestPath)
  const dotParent = path.dirname(path.dirname(abs))
  const empty: AgyManifest = {
    file: abs,
    exists: false,
    topExclude: [],
    topIncludeOnly: [],
    entries: [],
    inherits: []
  }
  if (visited.has(abs)) return empty
  visited.add(abs)

  const rawText = await readText(abs)
  if (!rawText.trim()) return empty

  const parsed = parseJsonObject(rawText)

  const entries: AgyEntryRule[] = []
  if (Array.isArray(parsed.entries)) {
    for (const item of parsed.entries) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const p = typeof item.path === 'string' ? item.path.trim() : ''
      if (!p) continue
      entries.push({
        path: p,
        resolvedPath: await resolveWithFallback(p, homeDir, dotParent, projectRoot),
        includeOnly: toStringList(item.include_only),
        exclude: toStringList(item.exclude)
      })
    }
  }

  const inherits: AgyManifest['inherits'] = []
  if (Array.isArray(parsed.inherits)) {
    for (const item of parsed.inherits) {
      if (typeof item === 'string' && item.trim()) {
        const target = await resolveWithFallback(item.trim(), homeDir, dotParent, projectRoot)
        inherits.push({
          file: target,
          includeOnly: [],
          exclude: [],
          manifest: await loadAgyManifest(target, homeDir, projectRoot, visited)
        })
      } else if (item && typeof item === 'object' && !Array.isArray(item)) {
        const p = typeof item.path === 'string' ? item.path.trim() : ''
        if (!p) continue
        const target = await resolveWithFallback(p, homeDir, dotParent, projectRoot)
        inherits.push({
          file: target,
          includeOnly: toStringList(item.include_only),
          exclude: toStringList(item.exclude),
          manifest: await loadAgyManifest(target, homeDir, projectRoot, visited)
        })
      }
    }
  }

  return {
    file: abs,
    exists: true,
    topExclude: toStringList(parsed.exclude),
    topIncludeOnly: toStringList(parsed.include_only),
    entries,
    inherits
  }
}

export function matchesAgyPattern(skillDirPath: string, pattern: string): boolean {
  const normSkill = normalizePosix(path.resolve(skillDirPath))
  const trimmed = pattern.trim()
  if (!trimmed) return false
  const normPattern = normalizePosix(trimmed)
  if (!normPattern.includes('/')) {
    return path.posix.basename(normSkill) === normPattern
  }
  return normSkill === normPattern || normSkill.endsWith(normPattern)
}

function matchesEntryIncludeOnly(skillDirPath: string, entryRoot: string, includeOnly: readonly string[]): boolean {
  if (includeOnly.length === 0) return true
  const normRoot = normalizePosix(path.resolve(entryRoot))
  const normSkill = normalizePosix(path.resolve(skillDirPath))
  const rel = path.posix.relative(normRoot, normSkill)
  const dirName = path.posix.basename(normSkill)
  for (const raw of includeOnly) {
    if (raw.startsWith('/') || raw.includes('..')) continue
    if (raw === dirName || raw === rel) return true
  }
  return false
}

function isInsidePosix(parent: string, child: string): boolean {
  const normParent = normalizePosix(path.resolve(parent))
  const normChild = normalizePosix(path.resolve(child))
  return normChild === normParent || normChild.startsWith(normParent.endsWith('/') ? normParent : `${normParent}/`)
}

export interface AgyBlockStatus {
  excluded: boolean
  reason?: string
  blockedByFile?: string
}

function manifestDeclaresPath(manifest: AgyManifest, skillDirPath: string): boolean {
  if (manifest.entries.some((e) => isInsidePosix(e.resolvedPath, skillDirPath))) return true
  return manifest.inherits.some((inh) => inh.manifest && inh.manifest.exists && manifestDeclaresPath(inh.manifest, skillDirPath))
}

export function checkManifestAgainstSkill(manifest: AgyManifest, skillDirPath: string): AgyBlockStatus {
  for (const pattern of manifest.topExclude) {
    if (matchesAgyPattern(skillDirPath, pattern)) {
      return {
        excluded: true,
        blockedByFile: manifest.file,
        reason: `Excluded by pattern "${pattern}" in ${manifest.file}`
      }
    }
  }

  if (manifest.topIncludeOnly.length > 0) {
    const included = manifest.topIncludeOnly.some((pattern) => matchesAgyPattern(skillDirPath, pattern))
    if (!included) {
      return {
        excluded: true,
        blockedByFile: manifest.file,
        reason: `Not listed in include_only of ${manifest.file}`
      }
    }
  }

  for (const entry of manifest.entries) {
    if (!isInsidePosix(entry.resolvedPath, skillDirPath)) continue
    if (!matchesEntryIncludeOnly(skillDirPath, entry.resolvedPath, entry.includeOnly)) {
      return {
        excluded: true,
        blockedByFile: manifest.file,
        reason: `Omitted by entry include_only in ${manifest.file}`
      }
    }
    for (const pattern of entry.exclude) {
      if (matchesAgyPattern(skillDirPath, pattern)) {
        return {
          excluded: true,
          blockedByFile: manifest.file,
          reason: `Excluded by entry pattern "${pattern}" in ${manifest.file}`
        }
      }
    }
  }

  for (const inh of manifest.inherits) {
    if (!inh.manifest || !inh.manifest.exists) continue
    if (!manifestDeclaresPath(inh.manifest, skillDirPath)) continue
    if (inh.includeOnly.length > 0 && !inh.includeOnly.some((p) => matchesAgyPattern(skillDirPath, p))) {
      return {
        excluded: true,
        blockedByFile: manifest.file,
        reason: `Omitted by inherits include_only in ${manifest.file}`
      }
    }
    if (inh.exclude.some((p) => matchesAgyPattern(skillDirPath, p))) {
      return {
        excluded: true,
        blockedByFile: manifest.file,
        reason: `Excluded by inherits exclude in ${manifest.file}`
      }
    }
    const sub = checkManifestAgainstSkill(inh.manifest, skillDirPath)
    if (sub.excluded) return sub
  }

  return { excluded: false }
}

export function buildAgyExcludePattern(
  homeDir: string,
  skillPath: string,
  projectPath?: string
): string {
  const absSkill = path.resolve(skillPath)
  const dirName = path.basename(absSkill)
  const normSkill = normalizePosix(absSkill)

  if (normSkill.includes('/builtin/skills/')) {
    return `/builtin/skills/${dirName}`
  }

  if (projectPath) {
    const absProj = path.resolve(projectPath)
    if (isInsidePosix(absProj, absSkill)) {
      const rel = normalizePosix(path.relative(absProj, absSkill))
      return `/${path.basename(absProj)}/${rel}`
    }
  }

  const absHome = path.resolve(homeDir)
  if (isInsidePosix(absHome, absSkill)) {
    const rel = normalizePosix(path.relative(absHome, absSkill))
    return `/${path.basename(absHome)}/${rel}`
  }

  return normSkill
}

export function resolveProjectAgyManifestPath(projectPath: string, skillPath?: string): string {
  if (skillPath) {
    const norm = normalizePosix(path.resolve(skillPath))
    const match = /\/(\.agents|\.agent|_agents|_agent)\/skills\//.exec(norm)
    if (match?.[1]) {
      return path.join(projectPath, match[1], 'skills.json')
    }
  }
  return path.join(projectPath, '.agents', 'skills.json')
}

function collectEntryDirs(manifest: AgyManifest, out: Set<string>): void {
  for (const entry of manifest.entries) out.add(path.resolve(entry.resolvedPath))
  for (const inh of manifest.inherits) {
    if (inh.manifest) collectEntryDirs(inh.manifest, out)
  }
}

/**
 * Finds other physical copies of the same skill name in the AGY discovery folders. Enabling one
 * copy must not widen a bare-name exclude so far that these copies become enabled too.
 */
async function discoverSiblingSkillCopies(
  homeDir: string,
  runtimeRoots: readonly AgyRuntimeRoot[],
  skillPaths: readonly string[],
  projectPath?: string
): Promise<string[]> {
  const roots = new Set<string>()
  const addRoot = (dir: string | undefined) => {
    if (dir) roots.add(path.resolve(dir))
  }
  for (const root of runtimeRoots) {
    addRoot(path.join(root.configDir, 'skills'))
    addRoot(path.join(root.rootDir, 'skills'))
    addRoot(path.join(root.rootDir, 'antigravity-cli', 'skills'))
    const manifest = await loadAgyManifest(root.manifestPath, homeDir)
    const entries = new Set<string>()
    collectEntryDirs(manifest, entries)
    for (const entry of entries) addRoot(entry)
  }
  addRoot(path.join(homeDir, '.agents', 'skills'))
  if (projectPath) {
    for (const dot of ['.agents', '.agent', '_agents', '_agent']) {
      addRoot(path.join(projectPath, dot, 'skills'))
      const manifest = await loadAgyManifest(path.join(projectPath, dot, 'skills.json'), homeDir, projectPath)
      const entries = new Set<string>()
      collectEntryDirs(manifest, entries)
      for (const entry of entries) addRoot(entry)
    }
  }

  const wantedNames = new Set(skillPaths.map((p) => path.basename(path.resolve(p))))
  const targetReals = new Set<string>()
  for (const skillPath of skillPaths) {
    const real = await fs.realpath(skillPath).catch(() => null)
    if (real) targetReals.add(normalizePosix(path.resolve(real)))
  }
  const seen = new Set(skillPaths.map((p) => path.resolve(p)))
  const found: string[] = []
  for (const rootDir of roots) {
    let entries: import('node:fs').Dirent[]
    try {
      entries = await fs.readdir(rootDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!wantedNames.has(entry.name)) continue
      const full = path.join(rootDir, entry.name)
      const resolved = path.resolve(full)
      if (seen.has(resolved)) continue
      if (!(entry.isDirectory() || (entry.isSymbolicLink() && (await existsDir(full))))) continue
      const real = await fs.realpath(full).catch(() => null)
      if (real && targetReals.has(normalizePosix(path.resolve(real)))) continue
      seen.add(resolved)
      found.push(full)
    }
  }
  return found
}

export async function findProjectAgyManifestForSkill(
  homeDir: string,
  projectPath: string,
  skillPath?: string
): Promise<string> {
  if (skillPath) {
    const norm = normalizePosix(path.resolve(skillPath))
    if (/\/(?:\.agents|\.agent|_agents|_agent)\/skills\//.test(norm)) {
      return resolveProjectAgyManifestPath(projectPath, skillPath)
    }
    for (const dot of ['.agents', '.agent', '_agents', '_agent']) {
      const manifestPath = path.join(projectPath, dot, 'skills.json')
      const manifest = await loadAgyManifest(manifestPath, homeDir, projectPath)
      if (!manifest.exists) continue
      const entryDirs = new Set<string>()
      collectEntryDirs(manifest, entryDirs)
      if ([...entryDirs].some((dir) => isInsidePosix(dir, skillPath))) return manifestPath
    }
  }
  return resolveProjectAgyManifestPath(projectPath, skillPath)
}

export async function evaluateAgySkillActivation(
  homeDir: string,
  runtimeRoots: readonly AgyRuntimeRoot[],
  skill: {
    name: string
    origin: SkillOrigin
    paths: ReadonlyArray<{ path: string; label?: string }>
    projectPath?: string
    pluginName?: string
    enabledByPlugin?: boolean
  }
): Promise<SkillActivation> {
  const configJsonPath = path.join(runtimeRoots[0]?.configDir ?? path.join(homeDir, '.gemini', 'config'), 'config.json')
  if (skill.origin === 'plugin') {
    const pluginLabel = skill.pluginName ?? 'this plugin'
    const enabled = skill.enabledByPlugin !== false
    return {
      state: 'unsupported',
      configPaths: [configJsonPath],
      reason: enabled
        ? `Bundled with Antigravity plugin "${pluginLabel}". AGY skills.json cannot disable plugin skills individually; toggle the plugin under Plugins instead.`
        : `Bundled with Antigravity plugin "${pluginLabel}", which is disabled. Enable the plugin under Plugins to use this skill; it cannot be enabled individually.`,
      reloadHint: 'Applies when plugins reload in a new Antigravity session.'
    }
  }

  const rootManifests = await Promise.all(
    runtimeRoots.map(async (root) => ({
      root,
      manifest: await loadAgyManifest(root.manifestPath, homeDir)
    }))
  )

  const projectChecks: AgyBlockStatus[] = []
  const extraConfigPaths: string[] = []
  if (skill.projectPath) {
    for (const pathEntry of skill.paths) {
      const manifestPath = await findProjectAgyManifestForSkill(
        homeDir,
        skill.projectPath,
        pathEntry.path
      )
      const projectManifest = await loadAgyManifest(manifestPath, homeDir, skill.projectPath)
      const check = checkManifestAgainstSkill(projectManifest, pathEntry.path)
      projectChecks.push(check)
      if (check.excluded) {
        const blocking = check.blockedByFile ?? manifestPath
        if (!extraConfigPaths.includes(blocking)) extraConfigPaths.push(blocking)
      }
    }
  }

  const targets: SkillProviderTarget[] = []
  for (let i = 0; i < skill.paths.length; i++) {
    const pathEntry = skill.paths[i]
    const projCheck = projectChecks[i] ?? { excluded: false }
    for (const rm of rootManifests) {
      const globalCheck = checkManifestAgainstSkill(rm.manifest, pathEntry.path)
      const excluded = projCheck.excluded || globalCheck.excluded
      const reason = projCheck.excluded ? projCheck.reason : globalCheck.reason
      const label =
        runtimeRoots.length > 1 && skill.paths.length > 1
          ? `${rm.root.label} · ${pathEntry.label ?? path.basename(path.dirname(path.dirname(pathEntry.path)))}`
          : runtimeRoots.length > 1
            ? rm.root.label
            : skill.paths.length > 1
              ? (pathEntry.label ?? pathEntry.path)
              : 'Antigravity (AGY)'
      targets.push({
        id: skill.paths.length > 1 ? `${rm.root.id}::${pathEntry.path}` : rm.root.id,
        label,
        cli: 'agy',
        state: excluded ? 'off' : 'on',
        configPath: rm.root.manifestPath,
        skillPath: pathEntry.path,
        ...(reason ? { reason } : {}),
        reloadHint: 'Applies to new Antigravity agent sessions.'
      })
    }
  }

  const states = new Set(targets.map((target) => target.state))
  const state = states.size > 1 ? 'mixed' : (targets[0]?.state ?? 'on')
  const configPaths = [
    ...new Set([
      ...targets.map((target) => target.configPath).filter((p): p is string => Boolean(p)),
      ...extraConfigPaths
    ])
  ]
  const reason =
    state === 'mixed'
      ? 'Activation differs across Antigravity copies or runtimes.'
      : targets.find((target) => target.reason)?.reason

  return {
    state,
    configPaths,
    ...(reason ? { reason } : {}),
    reloadHint: 'Updates global skills.json exclude rules; applies to new Antigravity agent sessions.',
    targets
  }
}

async function patchManifestFile(
  homeDir: string,
  manifestPath: string,
  skillPath: string,
  enabled: boolean,
  projectPath?: string,
  preserveOtherCopies: readonly string[] = []
): Promise<() => Promise<void>> {
  const prevExisted = await fs.stat(manifestPath).then(() => true, () => false)
  const prevText = prevExisted ? await readText(manifestPath) : ''
  const eol = prevText.includes('\r\n') ? '\r\n' : '\n'
  const baseText = prevText.trim() ? prevText : `{}${eol}`
  const parsed = parseJsonObject(baseText)

  let working = baseText
  const applyKeyEdit = (keyPath: (string | number)[], nextValue: unknown) => {
    const edits = modify(working, keyPath, nextValue, {
      formattingOptions: { insertSpaces: true, tabSize: 2, eol }
    })
    working = applyEdits(working, edits)
  }

  const pattern = buildAgyExcludePattern(homeDir, skillPath, projectPath)
  const currentExclude = toStringList(parsed.exclude)

  if (!enabled) {
    if (!currentExclude.some((p) => matchesAgyPattern(skillPath, p))) {
      applyKeyEdit(['exclude'], [...currentExclude, pattern])
    }
  } else {
    const nextExclude: string[] = []
    for (const p of currentExclude) {
      if (!matchesAgyPattern(skillPath, p)) {
        nextExclude.push(p)
        continue
      }
      // Narrow a broad bare pattern if sibling physical copies exist and should stay excluded.
      if (!p.includes('/') && preserveOtherCopies.length > 0) {
        for (const sibling of preserveOtherCopies) {
          if (path.resolve(sibling) === path.resolve(skillPath)) continue
          if (matchesAgyPattern(sibling, p)) {
            const anchored = buildAgyExcludePattern(homeDir, sibling, projectPath)
            if (!nextExclude.includes(anchored)) nextExclude.push(anchored)
          }
        }
      }
    }
    applyKeyEdit(['exclude'], nextExclude.length > 0 ? nextExclude : undefined)

    // Also remove matching exclude patterns inside matching entries[] if present.
    if (Array.isArray(parsed.entries)) {
      const manifest = await loadAgyManifest(manifestPath, homeDir, projectPath)
      for (let i = 0; i < manifest.entries.length; i++) {
        const entry = manifest.entries[i]
        if (!isInsidePosix(entry.resolvedPath, skillPath)) continue
        if (entry.exclude.some((p) => matchesAgyPattern(skillPath, p))) {
          const filtered = entry.exclude.filter((p) => !matchesAgyPattern(skillPath, p))
          applyKeyEdit(['entries', i, 'exclude'], filtered.length > 0 ? filtered : undefined)
        }
        if (entry.includeOnly.length > 0 && !matchesEntryIncludeOnly(skillPath, entry.resolvedPath, entry.includeOnly)) {
          applyKeyEdit(['entries', i, 'include_only'], [...entry.includeOnly, path.basename(skillPath)])
        }
      }
    }

    const topIncludeOnly = toStringList(parsed.include_only)
    if (topIncludeOnly.length > 0 && !topIncludeOnly.some((p) => matchesAgyPattern(skillPath, p))) {
      applyKeyEdit(['include_only'], [...topIncludeOnly, pattern])
    }
  }

  if (prevExisted && working === prevText) return async () => {}
  if (!prevExisted && !working.trim()) return async () => {}
  if (!prevExisted && JSON.stringify(parseJsonObject(working)) === '{}') return async () => {}

  await replaceText(homeDir, 'agy-config', manifestPath, prevText, working)
  return async () => {
    const current = await readFileState(manifestPath)
    if (current.exists && current.text === working) {
      if (prevExisted) {
        if (prevText !== working) {
          await replaceText(homeDir, 'agy-config', manifestPath, working, prevText)
        }
      } else {
        await removeIfUnchanged(manifestPath, working)
      }
      return
    }
    // Another process edited this manifest. Undo only this skill's rule, keeping everything else.
    if (!current.exists) return
    await patchManifestFile(homeDir, manifestPath, skillPath, !enabled, projectPath, preserveOtherCopies)
    if (!prevExisted) {
      const after = await readFileState(manifestPath)
      if (after.exists && JSON.stringify(parseJsonObject(after.text)) === '{}') {
        await removeIfUnchanged(manifestPath, after.text)
      }
    }
  }
}

interface FileState {
  exists: boolean
  text: string
}

async function readFileState(file: string): Promise<FileState> {
  const exists = await fs.stat(file).then(() => true, () => false)
  return { exists, text: exists ? await readText(file) : '' }
}

async function removeIfUnchanged(file: string, expected: string): Promise<void> {
  await inTurn(`write ${path.resolve(file).toLowerCase()}`, async () => {
    const current = await readFileState(file)
    if (!current.exists || current.text !== expected) return
    await fs.rm(file, { force: true })
  })
}

export async function setAgySkillEnabled(
  homeDir: string,
  options: {
    name: string
    skillPath: string
    skillPaths?: readonly string[]
    enabled: boolean
    projectPath?: string
    targetId?: string
    preserveOtherCopies?: readonly string[]
  }
): Promise<void> {
  const allSkillPaths =
    options.skillPaths && options.skillPaths.length > 0 ? [...new Set(options.skillPaths)] : [options.skillPath]
  if (allSkillPaths.some((p) => normalizePosix(path.resolve(p)).includes('/plugins/'))) {
    throw new Error(
      `"${options.name}" is bundled in an AGY plugin and cannot be toggled individually via skills.json; toggle the plugin instead.`
    )
  }

  return inTurn('settings agy', async () => {
    const runtimeRoots = await detectAgyRuntimeRoots(homeDir)

    let targets: Array<{ manifestPath: string; skillPath: string }> = []
    if (options.targetId) {
      const sep = options.targetId.indexOf('::')
      const rootId = sep >= 0 ? options.targetId.slice(0, sep) : options.targetId
      const explicitSkillPath = sep >= 0 ? options.targetId.slice(sep + 2) : undefined
      const matchedRoot = runtimeRoots.find((r) => r.id === rootId)
      if (!matchedRoot) throw new Error(`Unknown Antigravity runtime target: ${options.targetId}`)
      const selectedPaths = explicitSkillPath ? [explicitSkillPath] : allSkillPaths
      targets = selectedPaths.map((p) => ({ manifestPath: matchedRoot.manifestPath, skillPath: p }))
    } else {
      for (const root of runtimeRoots) {
        for (const p of allSkillPaths) {
          targets.push({ manifestPath: root.manifestPath, skillPath: p })
        }
      }
    }

    if (options.enabled && options.projectPath) {
      for (const skillPath of new Set(targets.map((t) => t.skillPath))) {
        const projectManifestPath = await findProjectAgyManifestForSkill(
          homeDir,
          options.projectPath,
          skillPath
        )
        const projectManifest = await loadAgyManifest(projectManifestPath, homeDir, options.projectPath)
        const projCheck = checkManifestAgainstSkill(projectManifest, skillPath)
        if (projCheck.excluded) {
          throw new Error(
            `"${options.name}" is excluded by project manifest ${projCheck.blockedByFile ?? projectManifestPath}: ${projCheck.reason ?? 'project rule'}.`
          )
        }
      }
    }

    const toggled = new Set(targets.map((target) => path.resolve(target.skillPath)))
    const siblingCopies = await discoverSiblingSkillCopies(
      homeDir,
      runtimeRoots,
      targets.map((target) => target.skillPath),
      options.projectPath
    )
    const preserveOutside = [
      ...new Set([...(options.preserveOtherCopies ?? []), ...siblingCopies])
    ].filter((p) => !toggled.has(path.resolve(p)))

    await runWithRollback(
      targets.map((target) => ({
        run: async () => {
          const rollback = await patchManifestFile(
            homeDir,
            target.manifestPath,
            target.skillPath,
            options.enabled,
            undefined,
            preserveOutside
          )
          const after = await loadAgyManifest(target.manifestPath, homeDir)
          const check = checkManifestAgainstSkill(after, target.skillPath)
          if (check.excluded === options.enabled) {
            await rollback()
            throw new Error(
              options.enabled
                ? `"${options.name}" is still excluded by ${check.blockedByFile ?? target.manifestPath}: ${check.reason ?? 'inherited rule'}`
                : `Could not disable "${options.name}" in ${target.manifestPath}`
            )
          }
          return rollback
        }
      }))
    )
  })
}

export function describeAgyRuntimeNote(roots: readonly AgyRuntimeRoot[]): string {
  const manifests = roots.map((root) => root.manifestPath)
  if (manifests.length > 1) {
    return `Updates apply to ${manifests.join(' and ')} for new AGY sessions.`
  }
  const primary = manifests[0] ?? path.join(os.homedir(), '.gemini', 'config', 'skills.json')
  return `Uses ${primary} (exclude / include_only / inherits); changes apply to new AGY sessions.`
}
