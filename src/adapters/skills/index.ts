import { setAgySkillEnabled } from './agy.ts'
import { setClaudeSkillEnabled } from './claude.ts'
import { setCodexSkillEnabled } from './codex.ts'
import { setDshSkillEnabled } from './dsh.ts'
import { setSharedSkillEnabled } from './shared.ts'
import type { SkillSwitchInput } from './types.ts'

export * from './types.ts'
export * from './agy.ts'
export * from './codex.ts'
export * from './claude.ts'
export * from './dsh.ts'
export * from './shared.ts'

export async function saveSkillSwitch(
  homeDir: string,
  target: SkillSwitchInput
): Promise<void> {
  const enabled = target.value === 'on'
  if (target.cli === 'shared') {
    if (!target.skillPath) {
      throw new Error(`Missing skill path for shared skill "${target.name}".`)
    }
    await setSharedSkillEnabled(homeDir, {
      name: target.name,
      skillPath: target.skillPath,
      value: target.value,
      targetId: target.targetId,
      skillPaths: target.skillPaths,
      projectPath: target.projectPath,
      preserveOtherCopies: target.preserveOtherCopies
    })
    return
  }

  if (target.cli === 'codex') {
    const skillPath = target.skillPath ?? target.name
    await setCodexSkillEnabled(homeDir, {
      name: target.name,
      skillPath,
      skillPaths: target.skillPaths,
      enabled,
      projectPath: target.projectPath
    })
    return
  }

  if (target.cli === 'claude') {
    await setClaudeSkillEnabled(homeDir, {
      name: target.name,
      value: target.value,
      projectPath: target.projectPath
    })
    return
  }

  if (target.cli === 'agy') {
    const skillPath = target.skillPath ?? target.name
    await setAgySkillEnabled(homeDir, {
      name: target.name,
      skillPath,
      skillPaths: target.skillPaths,
      enabled,
      projectPath: target.projectPath,
      targetId: target.targetId,
      preserveOtherCopies: target.preserveOtherCopies
    })
    return
  }

  if (target.cli === 'dsh') {
    await setDshSkillEnabled(homeDir, {
      name: target.name,
      enabled
    })
    return
  }

  throw new Error(`Skill toggling is not supported for ${String(target.cli)}`)
}
