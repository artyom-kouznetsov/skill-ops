import type { SkillActivation, SkillOrigin, SkillProviderId } from '../../protocol.ts'

export interface WorkspaceDir {
  name: string
  path: string
  focused?: boolean
}

export interface DiscoveredSkillRef {
  name: string
  dirName?: string
  origin: SkillOrigin
  path: string
  realPath: string
  projectName?: string
  projectPath?: string
  pluginName?: string
  enabledByPlugin?: boolean
}

export interface SkillSwitchInput {
  cli: SkillProviderId | 'shared'
  name: string
  value: string
  skillPath?: string
  skillPaths?: string[]
  projectPath?: string
  targetId?: string
  preserveOtherCopies?: string[]
}

export interface RollbackEntry {
  undo: () => Promise<void>
}

export async function runWithRollback<T>(
  steps: ReadonlyArray<{
    run: () => Promise<() => Promise<void>>
  }>
): Promise<void> {
  const undos: Array<() => Promise<void>> = []
  try {
    for (const step of steps) {
      const undo = await step.run()
      undos.push(undo)
    }
  } catch (err) {
    const rollbackErrors: string[] = []
    for (let i = undos.length - 1; i >= 0; i--) {
      try {
        await undos[i]()
      } catch (undoErr) {
        rollbackErrors.push(undoErr instanceof Error ? undoErr.message : String(undoErr))
      }
    }
    if (rollbackErrors.length > 0 && err instanceof Error) {
      throw new Error(`${err.message} (rollback warnings: ${rollbackErrors.join('; ')})`)
    }
    throw err
  }
}

export type SkillEvaluator = (ref: DiscoveredSkillRef) => Promise<SkillActivation>
