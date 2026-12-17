import fs from 'node:fs/promises'
import path from 'node:path'
import { parseJsonObject } from './json.ts'
import type { SkillActivation, SkillOrigin, SkillProviderTarget } from '../../protocol.ts'
import { readText } from '../../files.ts'
import { editJson } from '../../settings/store.ts'

const VALID_CLAUDE_MODES = new Set(['off', 'name-only', 'user-invocable-only'])

async function readClaudeOverrides(file: string): Promise<Record<string, string>> {
  const text = await readText(file)
  if (!text.trim()) return {}
  const parsed = parseJsonObject(text)
  const raw = parsed.skillOverrides
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === 'string' && VALID_CLAUDE_MODES.has(value)) out[key] = value
  }
  return out
}

export async function readClaudeSkillOverride(homeDir: string, name: string): Promise<string | undefined> {
  const overrides = await readClaudeOverrides(path.join(homeDir, '.claude', 'settings.json'))
  return overrides[name]
}

export async function evaluateClaudeSkillActivation(
  homeDir: string,
  options: { name: string; origin: SkillOrigin; projectPath?: string; skillPath?: string }
): Promise<{ activation: SkillActivation; use?: string }> {
  const globalFile = path.join(homeDir, '.claude', 'settings.json')
  if (options.origin === 'cloud-synced') {
    return {
      activation: {
        state: 'unsupported',
        configPaths: [globalFile],
        reason: 'Managed by Claude cloud sync; cannot be disabled locally.'
      }
    }
  }

  const globalOverrides = await readClaudeOverrides(globalFile)
  const globalMode = globalOverrides[options.name]
  if (options.projectPath) {
    const localFile = path.join(options.projectPath, '.claude', 'settings.local.json')
    const teamFile = path.join(options.projectPath, '.claude', 'settings.json')
    const [localOverrides, teamOverrides] = await Promise.all([
      readClaudeOverrides(localFile),
      readClaudeOverrides(teamFile)
    ])
    const localMode = localOverrides[options.name]
    const teamMode = teamOverrides[options.name]
    const effective = localMode ?? teamMode ?? globalMode
    const state = effective === 'off' ? 'off' : 'on'
    const overridingFile = localMode !== undefined ? localFile : teamMode !== undefined ? teamFile : undefined
    let reason: string | undefined
    if (overridingFile) {
      const rel = path.relative(options.projectPath, overridingFile).replace(/\\/g, '/')
      if (state === 'off') {
        reason = `Disabled in project ${rel}; global ~/.claude/settings.json cannot override it.`
      } else if (globalMode === 'off') {
        reason = `Enabled in project ${rel}, overriding global ~/.claude/settings.json.`
      }
    }
    const configPaths = overridingFile ? [globalFile, overridingFile] : [globalFile]
    const target: SkillProviderTarget = {
      id: 'claude-global',
      label: 'Claude Code',
      cli: 'claude',
      state,
      configPath: globalFile,
      ...(options.skillPath ? { skillPath: options.skillPath } : {}),
      ...(reason ? { reason } : {}),
      reloadHint: 'Writes skillOverrides in ~/.claude/settings.json (by skill name); applies to new Claude sessions.'
    }
    return {
      ...(effective ? { use: effective } : {}),
      activation: {
        state,
        configPaths,
        ...(reason ? { reason } : {}),
        reloadHint: 'Writes skillOverrides in ~/.claude/settings.json (by skill name); applies to new Claude sessions.',
        targets: [target]
      }
    }
  }

  const state = globalMode === 'off' ? 'off' : 'on'
  return {
    ...(globalMode ? { use: globalMode } : {}),
    activation: {
      state,
      configPaths: [globalFile],
      reloadHint: 'Writes skillOverrides in ~/.claude/settings.json (by skill name); applies to new Claude sessions.',
      targets: [
        {
          id: 'claude-global',
          label: 'Claude Code',
          cli: 'claude',
          state,
          configPath: globalFile,
          ...(options.skillPath ? { skillPath: options.skillPath } : {}),
          reloadHint: 'Applies to new Claude Code sessions.'
        }
      ]
    }
  }
}

export async function setClaudeSkillEnabled(
  homeDir: string,
  options: { name: string; value: string; projectPath?: string }
): Promise<void> {
  const mode = options.value === 'on' ? undefined : options.value
  const globalFile = path.join(homeDir, '.claude', 'settings.json')
  if (options.projectPath) {
    const localFile = path.join(options.projectPath, '.claude', 'settings.local.json')
    const teamFile = path.join(options.projectPath, '.claude', 'settings.json')
    const [localOverrides, teamOverrides] = await Promise.all([
      readClaudeOverrides(localFile),
      readClaudeOverrides(teamFile)
    ])
    const localMode = localOverrides[options.name]
    const teamMode = teamOverrides[options.name]
    const overridingFile = localMode !== undefined ? localFile : teamMode !== undefined ? teamFile : undefined
    const projectMode = localMode ?? teamMode
    if (projectMode !== undefined && overridingFile) {
      if (options.value === 'off' && projectMode !== 'off') {
        throw new Error(`Enabled in project ${overridingFile}; global ${globalFile} cannot override it.`)
      }
      if (options.value !== 'off' && projectMode === 'off') {
        throw new Error(`Disabled in project ${overridingFile}; global ${globalFile} cannot override it.`)
      }
    }
  }

  await editJson(homeDir, 'claude', globalFile, ['skillOverrides', options.name], () => mode)
}

export async function claudeSkillLinksTo(
  homeDir: string,
  name: string,
  sharedRealPath: string
): Promise<boolean> {
  const claudeDir = path.join(homeDir, '.claude', 'skills', name)
  const real = await fs.realpath(claudeDir).catch(() => null)
  if (!real) return false
  const shared = await fs.realpath(sharedRealPath).catch(() => path.resolve(sharedRealPath))
  return path.resolve(real) === path.resolve(shared)
}
