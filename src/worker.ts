import { watch, type FSWatcher } from 'node:fs'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import type { HubSnapshot, OrcaBot, ProviderVisibility, ScopeId } from './protocol.ts'
import { copyToClipboard } from './clipboard.ts'
import { isInside, samePath } from './paths.ts'
import type { Hidden } from './settings/secrets.ts'
import {
  collectAllowedExtraRoots,
  listSkillFiles,
  readSafeFilePreview,
  resolveHomeDir,
  scanLocalHub
} from './adapters/scanner.ts'
import { detectAgyRuntimeRoots, dshHomeDir, isOrcaAgyRootId, type WorkspaceDir } from './adapters/skills/index.ts'
import {
  botModels,
  deleteLeftover,
  forgetFact,
  orcaDataDir,
  readOrcaBots,
  setBot,
  withOrcaBots
} from './bots.ts'
import { canEdit, inTurn, instructionAccess, instructionProvider, saveText } from './files.ts'
import { profileEditor, changeProfile, editWithProfile, exportProfile, profileSummaries } from './profiles.ts'
import { loadSettings, reportOverrides, saveSetting, saveSwitch, settingSecrets, suggestValues } from './settings/store.ts'

const VISIBILITY_KEYS: Record<ScopeId, string> = {
  claude: 'showClaude',
  codex: 'showCodex',
  agy: 'showAgy',
  dsh: 'showDsh',
  shared: 'showShared',
  bots: 'showOrcaBots'
}

async function readPluginOptions(orca: OrcaWorkerApi): Promise<{
  showOrcaBots: boolean
  homeOverride: string
  visibility: ProviderVisibility
}> {
  // No fallback: guessing the home folder could change files in the wrong one.
  const all = await orca.settings.get()
  const showOrcaBots = all.showOrcaBots !== false
  return {
    showOrcaBots,
    homeOverride: typeof all.homeOverride === 'string' ? all.homeOverride : '',
    visibility: {
      claude: all.showClaude !== false,
      codex: all.showCodex !== false,
      agy: all.showAgy !== false,
      dsh: all.showDsh !== false,
      shared: all.showShared !== false,
      bots: showOrcaBots
    }
  }
}

async function listLocalWorkspaces(orca: OrcaWorkerApi, homeDir: string): Promise<WorkspaceDir[]> {
  if (!orca.host.has('workspace.list')) return []
  try {
    const { workspaces } = await orca.host.call('workspace.list')
    let focusedId: string | undefined
    if (orca.host.has('workspace.readContext')) {
      try {
        focusedId = (await orca.host.call('workspace.readContext'))?.workspaceId
      } catch {
        // Focused workspace context is optional.
      }
    }
    const botsRoot = path.join(homeDir, '.orca', 'bots')
    const seen: WorkspaceDir[] = []
    for (const ws of workspaces) {
      if (!ws.path) continue
      if (ws.hostId && ws.hostId !== 'local') continue
      if (isInside(botsRoot, ws.path)) continue
      if (seen.some((existing) => samePath(existing.path, ws.path))) continue
      seen.push({
        name: ws.name || ws.project || path.basename(ws.path),
        path: ws.path,
        ...(focusedId && ws.id === focusedId ? { focused: true } : {})
      })
    }
    return seen.sort((a, b) => Number(Boolean(b.focused)) - Number(Boolean(a.focused)))
  } catch {
    return []
  }
}

async function findWorkspaceForFile(
  orca: OrcaWorkerApi,
  targetPath: string
): Promise<{ workspaceId: string; relativePath: string } | null> {
  if (!orca.host.has('workspace.list')) return null
  try {
    const { workspaces } = await orca.host.call('workspace.list')
    let best: { workspaceId: string; relativePath: string; rootLen: number } | null = null
    for (const ws of workspaces) {
      if (!ws.path || !isInside(ws.path, targetPath)) continue
      const rootLen = path.resolve(ws.path).length
      if (best && rootLen <= best.rootLen) continue
      best = { workspaceId: ws.id, relativePath: path.relative(ws.path, targetPath).replace(/\\/g, '/'), rootLen }
    }
    return best ? { workspaceId: best.workspaceId, relativePath: best.relativePath } : null
  } catch {
    return null
  }
}

function cleanJsonValue<T>(value: T): T {
  if (value === null || value === undefined) return null as T
  if (typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') return (Number.isFinite(value) ? value : null) as T
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : cleanJsonValue(item))) as T
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) out[k] = cleanJsonValue(v)
    }
    return out as T
  }
  return null as T
}

let stopResources: (() => void) | null = null

export function deactivate(): void {
  stopResources?.()
  stopResources = null
}

export default function activate(orca: OrcaWorkerApi): void {
  deactivate()
  orca.log(`Skill Ops worker started (host API ${orca.api.major}.${orca.api.minor})`)

  const watchers = new Map<string, FSWatcher>()
  const disposables: Array<{ dispose(): void }> = []
  let refreshTimer: ReturnType<typeof setTimeout> | null = null
  let suppressWatchUntil = 0
  let batchingSettings = false
  let disposed = false

  const suppressWatcher = () => {
    suppressWatchUntil = Date.now() + 900
  }

  const closeWatchers = () => {
    for (const watcher of watchers.values()) {
      try {
        watcher.close()
      } catch {
        // Ignore close errors
      }
    }
    watchers.clear()
    if (refreshTimer) {
      clearTimeout(refreshTimer)
      refreshTimer = null
    }
  }

  const scheduleExternalRefresh = () => {
    if (disposed) return
    if (refreshTimer) clearTimeout(refreshTimer)
    const delay = Math.max(300, suppressWatchUntil - Date.now() + 50)
    refreshTimer = setTimeout(() => {
      refreshTimer = null
      if (disposed) return
      if (Date.now() < suppressWatchUntil) {
        scheduleExternalRefresh()
        return
      }
      // Orca drops events over 256 KiB. Large snapshots fit in request replies.
      orca.panels.post('hub.refreshed', {})
    }, delay)
    const timer = refreshTimer as unknown as { unref?: () => void }
    timer.unref?.()
  }

  async function syncWatchers(homeDir: string, workspaces: readonly WorkspaceDir[]): Promise<void> {
    if (disposed) return
    const agyRoots = await detectAgyRuntimeRoots(homeDir).catch(() => [])
    const dshRoot = dshHomeDir(homeDir)
    const candidates = new Set<string>([
      path.join(homeDir, '.agents', 'skills'),
      path.join(homeDir, '.claude'),
      path.join(homeDir, '.claude', 'skills'),
      path.join(homeDir, '.codex'),
      path.join(homeDir, '.codex', 'skills'),
      dshRoot,
      path.join(dshRoot, 'skills'),
      path.join(dshRoot, 'profiles', 'acp'),
      path.join(homeDir, '.gemini'),
      path.join(homeDir, '.gemini', 'config'),
      path.join(homeDir, '.gemini', 'skills'),
      path.join(homeDir, '.gemini', 'antigravity-cli', 'skills')
    ])
    for (const root of agyRoots) {
      if (isOrcaAgyRootId(root.id)) {
        candidates.add(root.rootDir)
        candidates.add(root.configDir)
      }
    }
    for (const ws of workspaces) {
      for (const dot of ['.agents', '.agent', '_agents', '_agent']) {
        candidates.add(path.join(ws.path, dot))
        candidates.add(path.join(ws.path, dot, 'skills'))
      }
      candidates.add(path.join(ws.path, '.codex'))
      candidates.add(path.join(ws.path, '.claude'))
      candidates.add(path.join(ws.path, '.dsh'))
      candidates.add(path.join(ws.path, '.dsh', 'skills'))
    }

    const activeDirs = new Set<string>()
    for (const dir of candidates) {
      const ok = await fs.stat(dir).then((s) => s.isDirectory(), () => false)
      if (ok) activeDirs.add(path.resolve(dir))
    }

    for (const [watched, w] of watchers.entries()) {
      if (!activeDirs.has(watched)) {
        try {
          w.close()
        } catch {
          // ignore
        }
        watchers.delete(watched)
      }
    }

    for (const dir of activeDirs) {
      if (watchers.has(dir)) continue
      try {
        const w = watch(dir, { persistent: false }, (_event, filename) => {
          if (filename && /(?:\.sqlite(?:-wal|-shm)?|\.jsonl|\.lock)$/.test(filename)) return
          scheduleExternalRefresh()
        })
        w.on('error', () => {
          try {
            w.close()
          } catch {
            // ignore
          }
          watchers.delete(dir)
        })
        watchers.set(dir, w)
      } catch {
        // Ignore directories that cannot be watched on this platform
      }
    }
  }

  stopResources = () => {
    disposed = true
    closeWatchers()
    for (const disposable of disposables.splice(0)) {
      try {
        disposable.dispose()
      } catch {
        // Ignore disposal errors
      }
    }
  }

  async function scan(): Promise<HubSnapshot> {
    const opts = await readPluginOptions(orca)
    const homeDir = resolveHomeDir(opts.homeOverride)
    const workspaces = await listLocalWorkspaces(orca, homeDir)
    const snapshot = await withOrcaBots(
      await scanLocalHub({
        homeOverride: opts.homeOverride,
        showOrcaBots: opts.showOrcaBots,
        workspaces,
        visibility: opts.visibility
      })
    )
    snapshot.profiles = await profileSummaries(homeDir, snapshot)
    void syncWatchers(snapshot.homeDir, workspaces)
    return cleanJsonValue(snapshot)
  }

  orca.panels.handle('hub.snapshot', async () => {
    const snapshot = await scan()
    orca.log(
      `Scanned home=${snapshot.homeDir} customSkills=${snapshot.skillMatrix.length} bots=${snapshot.bots.length}`
    )
    return snapshot
  })

  orca.panels.handle('hub.readFile', async (input) => {
    const opts = await readPluginOptions(orca)
    const homeDir = resolveHomeDir(opts.homeOverride)
    const workspaces = await listLocalWorkspaces(orca, homeDir)
    const extraRoots = await collectAllowedExtraRoots(homeDir, workspaces)
    const access = await instructionAccess(homeDir, input.path)
    if (access?.allowed) extraRoots.push(access.target)
    const preview = await readSafeFilePreview({
      filePath: input.path,
      homeDir,
      extraRoots,
      forceRedact: input.redact
    })
    const canOpen =
      preview.exists &&
      orca.host.has('editor.open') &&
      (await findWorkspaceForFile(orca, preview.path)) !== null
    if (access && !access.allowed) preview.error = 'Linked instructions. Allow the target in Profile > Instructions.'
    const whole = !preview.truncated && !preview.redacted
    return cleanJsonValue({ ...preview, canOpen, canEdit: whole && (await canEdit(homeDir, preview.path)) })
  })

  orca.panels.handle('hub.listSkillFiles', async (input) => {
    const opts = await readPluginOptions(orca)
    const homeDir = resolveHomeDir(opts.homeOverride)
    const workspaces = await listLocalWorkspaces(orca, homeDir)
    const extraRoots = await collectAllowedExtraRoots(homeDir, workspaces)
    return cleanJsonValue(
      await listSkillFiles({
        skillPath: input.skillPath,
        homeDir,
        extraRoots
      })
    )
  })

  /** The home folder in use. A change names the one its panel shows, and is refused for any other. */
  async function home(shown?: string): Promise<string> {
    const current = resolveHomeDir((await readPluginOptions(orca)).homeOverride)
    if (shown !== undefined && !samePath(shown, current)) {
      throw new Error('The home folder was changed in the plugin settings. Refresh first.')
    }
    return current
  }

  orca.panels.handle('settings.load', async ({ cli }) => cleanJsonValue(await loadSettings(await home(), cli)))

  // A profile transition and the edits it records must never interleave.
  function mutate<T>(shownHome: string, work: (dir: string) => Promise<T>): Promise<T> {
    return inTurn('hub edits', async () => {
      const dir = await home(shownHome)
      suppressWatcher()
      try {
        return await reportOverrides(() => work(dir))
      } finally {
        suppressWatcher()
      }
    })
  }

  orca.panels.handle('profiles.change', ({ home: shownHome, cli, shown, action }) =>
    mutate(shownHome, async (dir) => {
      const snap = await scan()
      if (!samePath(snap.homeDir, dir)) throw new Error('Home changed. Refresh first.')
      const warning = await changeProfile(snap, cli, shown, action)
      const updated = await scan()
      if (warning) updated.writeWarning = warning
      return updated
    })
  )

  orca.panels.handle('profiles.editor', async ({ home: shownHome, cli, shown }) => {
    const snap = await scan()
    if (!samePath(snap.homeDir, shownHome)) throw new Error('Home changed. Refresh first.')
    return profileEditor(snap, cli, shown)
  })

  orca.panels.handle('profiles.export', async ({ home: shownHome, cli, shown }) =>
    exportProfile(await home(shownHome), cli, shown)
  )

  orca.panels.handle('settings.save', async ({ home: shownHome, cli, path: at, value, shown }) => {
    const settings = await mutate(shownHome, (dir) =>
      editWithProfile(dir, cli, scan, 'setting:' + at.join('.'), () => saveSetting(dir, cli, at, value, shown))
    )
    orca.log(`${value === undefined ? 'Reset' : 'Changed'} ${cli} ${at.join('.')}`)
    return cleanJsonValue(settings)
  })

  orca.panels.handle('settings.suggest', async ({ cli, id }) => cleanJsonValue(await suggestValues(await home(), cli, id)))

  orca.panels.handle('hub.switch', async ({ home: shownHome, ...target }) => {
    return mutate(shownHome, async (dir) => {
      let updated: HubSnapshot | undefined
      await editWithProfile(dir, target.cli, scan, target, () => saveSwitch(dir, target), snap => { updated = snap })
      orca.log(`Set ${target.cli} ${target.kind} ${target.name} to ${target.value}`)
      if (!updated) return scan()
      updated.profiles = await profileSummaries(dir, updated)
      return cleanJsonValue(updated)
    })
  })

  orca.panels.handle('hub.saveFile', async ({ home: shownHome, path: file, before, after }) => {
    await mutate(shownHome, async (dir) => {
      const provider = await instructionProvider(dir, file)
      const key = 'file:' + path.relative(dir, file).replaceAll('\\', '/')
      return editWithProfile(dir, provider ?? 'shared', scan, key, () => saveText(dir, file, before, after))
    })
    orca.log(`Saved ${file}`)
    return null
  })

  orca.panels.handle('hub.setVisibility', async (updates) => {
    batchingSettings = true
    const before = await orca.settings.get()
    const changed: Array<[string, boolean]> = []
    try {
      for (const [scopeId, next] of Object.entries(updates) as Array<[ScopeId, boolean | undefined]>) {
        const key = VISIBILITY_KEYS[scopeId]
        if (key && typeof next === 'boolean' && typeof orca.settings.set === 'function') {
          const previous = before[key]
          changed.push([key, typeof previous === 'boolean' ? previous : true])
          await orca.settings.set(key, next)
        }
      }
      return await scan()
    } catch (error) {
      for (const [key, previous] of changed.reverse()) {
        await orca.settings.set(key, previous).catch(() => {})
      }
      throw error
    } finally {
      batchingSettings = false
    }
  })

  orca.panels.handle('hub.copySecret', async ({ home: shownHome, tag, path: file, cli, id }) => {
    const homeDir = await home(shownHome)
    let found: Hidden = new Map()
    if (file) {
      const workspaces = await listLocalWorkspaces(orca, homeDir)
      const extraRoots = await collectAllowedExtraRoots(homeDir, workspaces)
      await readSafeFilePreview({ filePath: file, homeDir, extraRoots, forceRedact: true, found })
    } else if (cli && id) found = await settingSecrets(homeDir, cli, id)
    const secret = found.get(tag)
    if (secret === undefined) throw new Error('This value was changed in the meantime. Refresh first.')
    await copyToClipboard(secret)
    return null
  })

  async function findBot(folder: string): Promise<OrcaBot> {
    const dataDir = orcaDataDir(await home())
    const bot = dataDir ? (await readOrcaBots(dataDir))?.get(folder) : undefined
    if (!bot) throw new Error('Orca does not have this bot')
    return bot
  }

  orca.panels.handle('bots.models', async ({ agent }) => cleanJsonValue(await botModels(await home(), agent)))

  orca.panels.handle('bots.set', async ({ home: shownHome, folder, ...change }) => {
    await setBot(await home(shownHome), await findBot(folder), change)
    orca.log(`Changed bot ${folder}: ${JSON.stringify(change)}`)
    return scan()
  })

  orca.panels.handle('bots.forget', async ({ home: shownHome, folder, fact }) => {
    await home(shownHome)
    await forgetFact(await findBot(folder), fact)
    orca.log(`Removed a fact from the memory of bot ${folder}`)
    return null
  })

  orca.panels.handle('bots.open', async ({ folder }) => {
    const { workspaces } = await orca.host.call('workspace.list')
    const root = path.join(await home(), '.orca', 'bots', folder)
    const workspace = workspaces.find((w) => samePath(w.path, root))
    if (!workspace) throw new Error('Orca does not list this bot')
    await orca.host.call('workspace.open', { workspaceId: workspace.id })
    return null
  })

  orca.panels.handle('bots.deleteLeftover', async ({ home: shownHome, folder }) => {
    await deleteLeftover(await home(shownHome), folder)
    orca.log(`Moved the leftover bot folder ${folder} to ${path.join(shownHome, '.skill-ops', 'deleted')}`)
    return scan()
  })

  orca.panels.handle('hub.openInOrca', async (input) => {
    if (!orca.host.has('editor.open')) {
      return { opened: false, reason: 'editor.open is unavailable on this Orca version.' }
    }
    const match = await findWorkspaceForFile(orca, input.path)
    if (!match) {
      return {
        opened: false,
        reason: 'This file is outside your currently registered Orca workspaces.'
      }
    }
    try {
      await orca.host.call('editor.open', {
        workspaceId: match.workspaceId,
        path: match.relativePath
      })
      return { opened: true }
    } catch (err) {
      return {
        opened: false,
        reason: err instanceof Error ? err.message : 'Failed to open file in Orca editor.'
      }
    }
  })

  orca.commands.register('skill-ops.refresh', async () => {
    orca.panels.post('hub.refreshed', {})
    return 'Refreshed Skill Ops'
  })

  const settingsDisposable = orca.settings.onDidChange(() => {
    if (batchingSettings) return
    orca.panels.post('hub.refreshed', {})
  })
  if (settingsDisposable && typeof settingsDisposable.dispose === 'function') {
    disposables.push(settingsDisposable)
  }

  const refreshFromHostEvent = () => scheduleExternalRefresh()
  if (orca.events && typeof orca.events.on === 'function') {
    for (const event of ['workspace.changed', 'workspace.created', 'workspace.removed'] as const) {
      const disposable = orca.events.on(event, refreshFromHostEvent)
      if (disposable && typeof disposable.dispose === 'function') disposables.push(disposable)
    }
  }
}
