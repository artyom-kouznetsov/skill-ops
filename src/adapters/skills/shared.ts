import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { SkillActivation, SkillProviderTarget } from '../../protocol.ts'
import { inTurn, readText, replaceText } from '../../files.ts'
import { samePath } from '../../paths.ts'
import { installedCli } from '../../settings/cli.ts'
import { settingsFile } from '../../settings/store.ts'
import {
  type AgyRuntimeRoot,
  detectAgyRuntimeRoots,
  evaluateAgySkillActivation,
  isOrcaAgyRootId,
  setAgySkillEnabled
} from './agy.ts'
import {
  type CodexSkillRule,
  evaluateCodexSkillActivation,
  readCodexSkillsRules,
  setCodexSkillEnabled
} from './codex.ts'
import {
  claudeSkillLinksTo,
  evaluateClaudeSkillActivation,
  readClaudeSkillOverride,
  setClaudeSkillEnabled
} from './claude.ts'
import {
  type DshSkillConfigState,
  dshHomeDir,
  dshHomePatchPath,
  evaluateDshSkillActivation,
  readDshSkillConfig,
  setDshSkillEnabled
} from './dsh.ts'
import { runWithRollback } from './types.ts'

async function existsDir(dir: string): Promise<boolean> {
  return fs.stat(dir).then((s) => s.isDirectory(), () => false)
}

export interface SharedSupportContext {
  codexActive: boolean
  agyActive: boolean
  dshActive: boolean
  codexRules: CodexSkillRule[]
  agyRoots: AgyRuntimeRoot[]
  dshConfig: DshSkillConfigState
}

export async function loadSharedSupportContext(homeDir: string): Promise<SharedSupportContext> {
  const isDefaultHome = samePath(homeDir, os.homedir())
  const [codexBin, agyBin, dshBin, codexDirExists, geminiDirExists, dshDirExists, agyRoots, codexRules, dshConfig] =
    await Promise.all([
      installedCli('codex').catch(() => null),
      installedCli('agy').catch(() => null),
      isDefaultHome ? installedCli('dsh').catch(() => null) : Promise.resolve(null),
      existsDir(path.join(homeDir, '.codex')),
      existsDir(path.join(homeDir, '.gemini')),
      existsDir(dshHomeDir(homeDir)),
      detectAgyRuntimeRoots(homeDir),
      readCodexSkillsRules(homeDir),
      readDshSkillConfig(homeDir)
    ])

  const agyOrcaExists = agyRoots.some((r) => isOrcaAgyRootId(r.id))
  return {
    codexActive: Boolean(codexBin || codexDirExists),
    agyActive: Boolean(agyBin || geminiDirExists || agyOrcaExists),
    dshActive: Boolean(dshBin || dshDirExists),
    codexRules,
    agyRoots,
    dshConfig
  }
}

export async function evaluateSharedSkillActivation(
  homeDir: string,
  options: {
    name: string
    skillPath: string
    realPath: string
    context: SharedSupportContext
  }
): Promise<SkillActivation> {
  const hasClaudeCopy = await claudeSkillLinksTo(homeDir, options.name, options.realPath)

  const targets: SkillProviderTarget[] = []

  if (options.context.codexActive) {
    const codexEval = await evaluateCodexSkillActivation(homeDir, options.context.codexRules, [
      { path: options.skillPath, realPath: options.realPath, label: 'Codex', name: options.name }
    ])
    for (const t of codexEval.targets ?? []) {
      targets.push({ ...t, id: 'codex', label: 'Codex' })
    }
  }

  if (options.context.agyActive) {
    const agyEval = await evaluateAgySkillActivation(homeDir, options.context.agyRoots, {
      name: options.name,
      origin: 'shared',
      paths: [{ path: options.skillPath, label: 'Antigravity (AGY)' }]
    })
    for (const t of agyEval.targets ?? []) {
      targets.push({ ...t, id: t.id })
    }
  }

  if (options.context.dshActive) {
    const dshEval = evaluateDshSkillActivation(options.context.dshConfig, {
      name: options.name,
      skillPath: options.skillPath
    })
    for (const t of dshEval.targets ?? []) {
      targets.push({ ...t, id: 'dsh', label: 'DeepSeek Harness' })
    }
  }

  if (hasClaudeCopy) {
    const claudeEval = await evaluateClaudeSkillActivation(homeDir, {
      name: options.name,
      origin: 'linked-shared',
      skillPath: path.join(homeDir, '.claude', 'skills', options.name)
    })
    for (const t of claudeEval.activation.targets ?? []) {
      targets.push({ ...t, id: 'claude', label: 'Claude Code' })
    }
  }

  if (targets.length === 0) {
    return {
      state: 'unsupported',
      configPaths: [],
      reason: 'No supported visible provider is configured to load this shared skill.',
      targets: []
    }
  }

  const actionable = targets.filter((t) => t.state !== 'unsupported')
  const states = new Set(actionable.map((t) => t.state))
  const state =
    actionable.length === 0
      ? 'unsupported'
      : states.size > 1
        ? 'mixed'
        : (actionable[0]?.state ?? 'on')

  const configPaths = [...new Set(targets.map((t) => t.configPath).filter((p): p is string => Boolean(p)))]
  const reason =
    state === 'mixed'
      ? 'Enabled in some providers and disabled in others; toggle globally or manage per provider below.'
      : undefined

  return {
    state,
    configPaths,
    ...(reason ? { reason } : {}),
    reloadHint: 'Changes write the active providers\' config files and apply to new sessions.',
    targets
  }
}

interface FileState {
  existed: boolean
  text: string
}

async function readFileState(file: string): Promise<FileState> {
  const existed = await fs.stat(file).then(() => true, () => false)
  return { existed, text: existed ? await readText(file) : '' }
}

interface FileSnapshot extends FileState {
  group: string
  file: string
}

async function snapshotFile(group: string, file: string): Promise<FileSnapshot> {
  const state = await readFileState(file)
  return { group, file, ...state }
}

/** Restores the snapshot only when nobody else changed the file since this step wrote it. */
async function restoreExactSnapshot(
  homeDir: string,
  snapshot: FileSnapshot,
  written: FileState
): Promise<boolean> {
  const current = await readFileState(snapshot.file)
  if (current.existed !== written.existed || current.text !== written.text) return false
  if (current.existed === snapshot.existed && current.text === snapshot.text) return true
  if (snapshot.existed) {
    if (current.existed) {
      await replaceText(homeDir, snapshot.group, snapshot.file, current.text, snapshot.text)
    } else {
      await replaceText(homeDir, snapshot.group, snapshot.file, '', snapshot.text)
    }
  } else if (current.existed) {
    await inTurn(`write ${path.resolve(snapshot.file).toLowerCase()}`, async () => {
      const again = await readFileState(snapshot.file)
      if (!again.existed || again.text !== current.text) return
      await fs.rm(snapshot.file, { force: true })
    })
  }
  return true
}

export async function setSharedSkillEnabled(
  homeDir: string,
  options: {
    name: string
    skillPath: string
    value: string
    targetId?: string
    skillPaths?: readonly string[]
    projectPath?: string
    preserveOtherCopies?: readonly string[]
  }
): Promise<void> {
  const enabled = options.value === 'on'
  const realPath = await fs.realpath(options.skillPath).catch(() => options.skillPath)
  const context = await loadSharedSupportContext(homeDir)
  const evalResult = await evaluateSharedSkillActivation(homeDir, {
    name: options.name,
    skillPath: options.skillPath,
    realPath,
    context
  })
  const targets = evalResult.targets ?? []

  if (options.targetId) {
    const target = targets.find((t) => t.id === options.targetId)
    if (!target) {
      throw new Error(`"${options.name}" is not linked to shared skill provider target "${options.targetId}".`)
    }
    if (target.cli === 'codex') {
      await setCodexSkillEnabled(homeDir, {
        name: options.name,
        skillPath: target.skillPath ?? options.skillPath,
        enabled,
        projectPath: options.projectPath
      })
      return
    }
    if (target.cli === 'claude') {
      await setClaudeSkillEnabled(homeDir, { name: options.name, value: options.value })
      return
    }
    if (target.cli === 'agy') {
      await setAgySkillEnabled(homeDir, {
        name: options.name,
        skillPath: target.skillPath ?? options.skillPath,
        enabled,
        targetId: target.id,
        projectPath: options.projectPath,
        preserveOtherCopies: options.preserveOtherCopies
      })
      return
    }
    if (target.cli === 'dsh') {
      await setDshSkillEnabled(homeDir, {
        name: options.name,
        enabled
      })
      return
    }
    throw new Error(`Unknown shared skill provider target: ${options.targetId}`)
  }

  const actionableTargets = targets.filter((t) => t.state !== 'unsupported')
  if (actionableTargets.length === 0) {
    throw new Error(`No supported providers found for shared skill "${options.name}".`)
  }

  const steps: Array<{ run: () => Promise<() => Promise<void>> }> = []
  const seenAgyRoots = new Set<string>()
  let hasCodex = false
  let hasClaude = false
  let hasDsh = false

  for (const t of actionableTargets) {
    if (t.cli === 'codex' && !hasCodex) {
      hasCodex = true
      const prevOn = t.state === 'on'
      const file = path.join(homeDir, '.codex', 'config.toml')
      steps.push({
        run: async () => {
          const snapshot = await snapshotFile('codex', file)
          await setCodexSkillEnabled(homeDir, { name: options.name, skillPath: options.skillPath, enabled })
          const written = await readFileState(file)
          const changed =
            written.existed !== snapshot.existed || written.text !== snapshot.text
          return async () => {
            if (!changed) return
            if (await restoreExactSnapshot(homeDir, snapshot, written)) return
            await setCodexSkillEnabled(homeDir, {
              name: options.name,
              skillPath: options.skillPath,
              enabled: prevOn
            })
          }
        }
      })
    } else if (t.cli === 'agy') {
      const rootId = t.id.split('::')[0]
      if (seenAgyRoots.has(rootId)) continue
      if (rootId !== 'agy-global' && !isOrcaAgyRootId(rootId)) continue
      seenAgyRoots.add(rootId)
      const manifest = t.configPath ?? path.join(homeDir, '.gemini', 'config', 'skills.json')
      const prevOn = t.state === 'on'
      steps.push({
        run: async () => {
          const snapshot = await snapshotFile('agy-config', manifest)
          await setAgySkillEnabled(homeDir, {
            name: options.name,
            skillPath: options.skillPath,
            enabled,
            targetId: rootId,
            preserveOtherCopies: options.preserveOtherCopies
          })
          const written = await readFileState(manifest)
          const changed =
            written.existed !== snapshot.existed || written.text !== snapshot.text
          return async () => {
            if (!changed) return
            if (await restoreExactSnapshot(homeDir, snapshot, written)) return
            await setAgySkillEnabled(homeDir, {
              name: options.name,
              skillPath: options.skillPath,
              enabled: prevOn,
              targetId: rootId,
              preserveOtherCopies: options.preserveOtherCopies
            })
          }
        }
      })
    } else if (t.cli === 'claude' && !hasClaude) {
      hasClaude = true
      const claudeFile = settingsFile(homeDir, 'claude')
      const previousMode = await readClaudeSkillOverride(homeDir, options.name)
      const previousValue = previousMode ?? 'on'
      steps.push({
        run: async () => {
          const snapshot = await snapshotFile('claude', claudeFile)
          await setClaudeSkillEnabled(homeDir, { name: options.name, value: options.value })
          const written = await readFileState(claudeFile)
          const changed =
            written.existed !== snapshot.existed || written.text !== snapshot.text
          return async () => {
            if (!changed) return
            if (await restoreExactSnapshot(homeDir, snapshot, written)) return
            await setClaudeSkillEnabled(homeDir, { name: options.name, value: previousValue })
          }
        }
      })
    } else if (t.cli === 'dsh' && !hasDsh) {
      hasDsh = true
      const dshPatch = t.configPath ?? dshHomePatchPath(homeDir)
      const prevOn = t.state === 'on'
      steps.push({
        run: async () => {
          const snapshot = await snapshotFile('dsh', dshPatch)
          await setDshSkillEnabled(homeDir, { name: options.name, enabled })
          const written = await readFileState(dshPatch)
          const changed =
            written.existed !== snapshot.existed || written.text !== snapshot.text
          return async () => {
            if (!changed) return
            if (await restoreExactSnapshot(homeDir, snapshot, written)) return
            await setDshSkillEnabled(homeDir, { name: options.name, enabled: prevOn })
          }
        }
      })
    }
  }

  await runWithRollback(steps)
}
