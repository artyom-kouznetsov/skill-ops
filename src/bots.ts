// What Orca itself knows about the bots: their project, model and whether they still exist.
// Orca has no plugin API for this, so its profile database is read, never written, and every
// change goes through the `orca` command. Without either, the bots' folders still show.
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import type { BotSnapshot, CliId, HubSnapshot, JsonValue, OrcaBot } from './protocol.ts'
import { samePath } from './paths.ts'
import { orcaProgram, run } from './settings/cli.ts'
import { listModels } from './settings/store.ts'

type BotRecord = {
  id: string
  name: string
  folder?: string
  agent: string
  paused?: boolean
  projectId?: string
  launch?: { model?: string; options?: { effort?: string } }
  updatedAt: number
}

/** Launch settings just saved, by bot id: Orca writes its database a little later. */
const justSaved = new Map<string, Pick<BotRecord, 'launch' | 'updatedAt'>>()

/** Orca's data folder, or null for a custom home folder, whose bots Orca does not run. */
export function orcaDataDir(homeDir: string): string | null {
  if (!samePath(homeDir, os.homedir())) return null
  if (os.platform() === 'win32') return path.join(process.env.APPDATA ?? path.join(homeDir, 'AppData', 'Roaming'), 'orca')
  if (os.platform() === 'darwin') return path.join(homeDir, 'Library', 'Application Support', 'orca')
  return path.join(process.env.XDG_CONFIG_HOME ?? path.join(homeDir, '.config'), 'orca')
}

/** Orca's bots by folder name, or null when its database cannot be read. */
export async function readOrcaBots(dataDir: string): Promise<Map<string, OrcaBot> | null> {
  try {
    const index = JSON.parse(await fs.readFile(path.join(dataDir, 'orca-profile-index.json'), 'utf8')) as {
      activeProfileId: string
    }
    const { DatabaseSync } = await import('node:sqlite')
    const file = path.join(dataDir, 'profiles', path.basename(index.activeProfileId), 'profile-state.db')
    const db = new DatabaseSync(file, { readOnly: true })
    try {
      const read = <T>(domain: string): T => {
        const row = db.prepare('select payload from profile_state_documents where domain = ?').get(domain)
        if (typeof row?.payload !== 'string') throw new Error(`No ${domain} in Orca's profile`)
        return JSON.parse(row.payload) as T
      }
      const bots = read<BotRecord[]>('bots')
      const repos = read<{ id: string; path: string; displayName: string }[]>('repos')
      const projects = read<{ id: string; displayName: string; sourceRepoIds?: string[] }[]>('projects')
      const workspaces = db
        .prepare("select part_key, payload from profile_state_document_parts where domain = 'worktreeMeta'")
        .all()
        .map((row) => ({
          // The key is ["<repo id>::<path>"]
          path: String((JSON.parse(String(row.part_key)) as string[])[0]).replace(/^.*?::/, ''),
          ...(JSON.parse(String(row.payload)) as { displayName?: string; botOwner?: { botId: string } })
        }))
      return new Map(
        bots.flatMap((bot): [string, OrcaBot][] => {
          if (!bot.folder) return []
          const project = projects.find((p) => p.id === bot.projectId)
          const repo = repos.find((r) => project?.sourceRepoIds?.includes(r.id))
          const saved = justSaved.get(bot.id)
          const launch = saved && saved.updatedAt > bot.updatedAt ? saved.launch : bot.launch
          return [
            [
              bot.folder,
              {
                id: bot.id,
                agent: bot.agent,
                paused: bot.paused === true,
                project: project ? { name: project.displayName, path: repo?.path ?? null } : null,
                workspaces: workspaces
                  .filter((w) => w.botOwner?.botId === bot.id)
                  .map((w) => ({ name: w.displayName || path.basename(w.path), path: w.path })),
                model: launch?.model ?? null,
                effort: launch?.options?.effort ?? null
              }
            ]
          ]
        })
      )
    } finally {
      db.close()
    }
  } catch {
    return null
  }
}

/** Adds what Orca knows to the bots found on disk. */
export async function withOrcaBots(snapshot: HubSnapshot): Promise<HubSnapshot> {
  const dataDir = orcaDataDir(snapshot.homeDir)
  const known = dataDir && (await readOrcaBots(dataDir))
  if (!known) return snapshot
  const bots = snapshot.bots.map((bot): BotSnapshot => {
    const orca = known.get(bot.id)
    return orca ? { ...bot, orca } : { ...bot, leftover: true }
  })
  return { ...snapshot, bots }
}

async function orca(args: string[]): Promise<JsonValue> {
  const program = await orcaProgram()
  if (!program) throw new Error('The orca command was not found')
  // A refusal comes as JSON too, with a failing exit code.
  const { stdout, stderr } = await run(program, [...args, '--json'])
  let answer: { ok: boolean; result?: JsonValue; error?: { message: string } }
  try {
    answer = JSON.parse(stdout)
  } catch {
    throw new Error(stderr.trim() || 'Orca gave no answer')
  }
  if (!answer.ok) throw new Error(answer.error?.message ?? 'Orca refused this')
  return answer.result ?? null
}

const AGENTS: Record<string, CliId> = { claude: 'claude', codex: 'codex', antigravity: 'agy' }

export async function botModels(homeDir: string, agent: string): ReturnType<typeof listModels> {
  const cli = AGENTS[agent]
  return cli ? listModels(homeDir, cli) : []
}

/** Orca stores any text here, so only values the agent offers are passed on. */
export async function setBot(homeDir: string, bot: OrcaBot, change: { model?: string; effort?: string }): Promise<void> {
  const models = await botModels(homeDir, bot.agent)
  const { model, effort } = change
  if (model !== undefined && !models.some((m) => m.id === model)) throw new Error(`${model} is not offered`)
  const current = models.find((m) => m.id === (model ?? bot.model))
  const efforts = current ? current.efforts : models.flatMap((m) => m.efforts)
  if (effort !== undefined && !efforts.includes(effort)) throw new Error(`${effort} is not offered for this model`)
  const args = ['bot', 'set', '--bot', bot.id]
  if (model !== undefined) args.push('--model', model)
  if (effort !== undefined) args.push('--effort', effort)
  const { bot: record } = (await orca(args)) as unknown as { bot: BotRecord }
  justSaved.set(bot.id, { launch: record.launch, updatedAt: record.updatedAt })
}

export async function forgetFact(bot: OrcaBot, fact: string): Promise<void> {
  await orca(['bot', 'memory', 'forget', '--bot', bot.id, '--fact', fact])
}

/**
 * Moves the folder of a bot that Orca no longer has to ~/.skill-ops/deleted. Orca is asked again
 * first: its database lags, so a bot made a moment ago can look like a leftover.
 */
export async function deleteLeftover(homeDir: string, folder: string): Promise<void> {
  const root = path.join(homeDir, '.orca', 'bots')
  const target = path.join(root, folder)
  if (path.dirname(target) !== root || !(await fs.lstat(target)).isDirectory()) throw new Error('Not a bot folder')
  const dataDir = orcaDataDir(homeDir)
  const known = dataDir && (await readOrcaBots(dataDir))
  if (!known) throw new Error("Orca's bot list cannot be read, so nothing was deleted")
  const { bots } = (await orca(['bot', 'list'])) as unknown as { bots: { id: string }[] }
  const own = JSON.parse(await fs.readFile(path.join(target, 'bot.json'), 'utf8')) as { id?: string }
  if (!own.id || known.has(folder) || bots.some((b) => b.id === own.id)) {
    throw new Error('Orca still has this bot. Delete it in its settings.')
  }
  const bin = path.join(homeDir, '.skill-ops', 'deleted')
  await fs.mkdir(bin, { recursive: true })
  await fs.rename(target, path.join(bin, `${folder}-${new Date().toISOString().replace(/[:.]/g, '-')}`))
}
