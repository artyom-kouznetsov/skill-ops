// Finds the installed CLIs, asks their version, and talks to Codex's app server.
import { AsyncLocalStorage } from 'node:async_hooks'
import { spawn } from 'node:child_process'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import type { JsonValue, SkillProviderId } from '../protocol.ts'

export type InstalledCli = { path: string; version: string }

const COMMANDS: Record<SkillProviderId, string> = { claude: 'claude', codex: 'codex', agy: 'agy', dsh: 'dsh' }
/** Where npm puts the real program behind its launcher script on Windows. */
const NPM_PROGRAMS: Partial<Record<SkillProviderId, { folder: string; file: string }>> = {
  claude: { folder: 'node_modules/@anthropic-ai/claude-code', file: 'claude.exe' },
  codex: { folder: 'node_modules/@openai/codex', file: 'codex.exe' }
}

/** Looks for a file in a folder and the ones inside it. */
async function findFile(folder: string, name: string, depth = 8): Promise<string | null> {
  const entries = await fs.readdir(folder, { withFileTypes: true }).catch(() => [])
  if (entries.some((e) => e.name === name && e.isFile())) return path.join(folder, name)
  if (depth === 0) return null
  for (const entry of entries) {
    const found = entry.isDirectory() ? await findFile(path.join(folder, entry.name), name, depth - 1) : null
    if (found) return found
  }
  return null
}

async function isFile(file: string): Promise<boolean> {
  return fs.stat(file).then(
    (s) => s.isFile(),
    () => false
  )
}

async function findProgram(command: string, npm?: { folder: string; file: string }): Promise<string | null> {
  const windows = os.platform() === 'win32'
  const home = os.homedir()
  const folders = [
    ...(process.env.PATH ?? '').split(windows ? ';' : ':').map((each) => each.replace(/^"|"$/g, '')),
    path.join(home, '.local', 'bin'),
    ...(windows
      ? [path.join(home, 'AppData', 'Roaming', 'npm'), path.join(home, 'AppData', 'Local', 'agy', 'bin')]
      : ['/opt/homebrew/bin', '/usr/local/bin'])
  ].filter(Boolean)
  for (const folder of folders) {
    const direct = path.join(folder, windows ? `${command}.exe` : command)
    if (await isFile(direct)) return fs.realpath(direct)
    const behindScript = windows && npm && (await findFile(path.join(folder, npm.folder), npm.file))
    if (behindScript) return behindScript
  }
  return null
}

/** Orca's own command. On Linux plain `orca` is the GNOME screen reader. */
export async function orcaProgram(): Promise<string | null> {
  const given = process.env.ORCA_CLI_COMMAND
  if (given && path.isAbsolute(given) && (await isFile(given))) return given
  return findProgram(os.platform() === 'linux' ? 'orca-ide' : 'orca')
}

type Finished = { stdout: string; stderr: string; code: number | null }

/** Runs a program to its end, whatever its exit code. */
export function run(program: string, args: string[], env: Record<string, string> = {}): Promise<Finished> {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...env }
    })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error(`${path.basename(program)} did not answer in time`))
    }, 20_000)
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk) => (stdout += chunk))
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk) => (stderr += chunk))
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ stdout, stderr, code })
    })
  })
}

/** What a program printed. A failed run is an error that says what the program said. */
export async function output(program: string, args: string[], env?: Record<string, string>): Promise<string> {
  const { stdout, stderr, code } = await run(program, args, env)
  if (code === 0) return stdout
  const said = (stderr.trim() || stdout.trim()).split(/\r?\n/).slice(-3).join(' ')
  throw new Error(said || `${path.basename(program)} failed with code ${code}`)
}

const versions = new Map<string, InstalledCli>()

/** The CLI on this computer, or null. Asks for the version again only after the program changed. */
export async function installedCli(id: SkillProviderId): Promise<InstalledCli | null> {
  const program = await findProgram(COMMANDS[id], NPM_PROGRAMS[id])
  if (!program) return null
  const { mtimeMs, size } = await fs.stat(program)
  const key = `${program}|${mtimeMs}|${size}`
  const known = versions.get(key)
  if (known) return known
  const version = /\d+\.\d+\.\d+[-.\w]*/.exec(await output(program, ['--version']))?.[0]
  if (!version) return null
  const found = { path: program, version }
  versions.set(key, found)
  return found
}

type CodexRequest = (method: string, params: JsonValue) => Promise<JsonValue>
const session = new AsyncLocalStorage<{ program: string; home: string; call: CodexRequest }>()

// Only nested operations in this transaction can reuse the app-server.
export async function codexTransaction<T>(home: string, work: () => Promise<T>): Promise<T> {
  const installed = await installedCli('codex')
  if (!installed) throw new Error('Codex is not installed')
  const program = installed.path
  return withCodex(program, home, (call) => session.run({ program, home, call }, work))
}

/**
 * One short conversation with `codex app-server`. Codex reads and writes its own config there, so
 * comments survive and it refuses values it would not load.
 */
export async function withCodex<T>(
  program: string,
  codexHome: string,
  work: (call: (method: string, params: JsonValue) => Promise<JsonValue>) => Promise<T>
): Promise<T> {
  const existing = session.getStore()
  if (existing && existing.program === program && existing.home === codexHome) return work(existing.call)
  const child = spawn(program, ['app-server'], {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore'],
    env: { ...process.env, CODEX_HOME: codexHome }
  })
  const waiting = new Map<number, { resolve: (v: JsonValue) => void; reject: (e: Error) => void }>()
  let nextId = 0
  let buffer = ''
  let stopped: Error | undefined
  const fail = (error: Error) => {
    stopped = error
    for (const { reject } of waiting.values()) reject(error)
    waiting.clear()
  }
  child.stdin?.on('error', fail)
  child.on('error', fail)
  const exited = new Promise<void>((done) => {
    child.on('error', () => done())
    child.on('exit', () => {
      fail(new Error('Codex stopped before it answered'))
      done()
    })
  })
  child.stdout?.setEncoding('utf8')
  child.stdout?.on('data', (chunk) => {
    buffer += chunk
    const lines = buffer.split('\n')
    buffer = lines.pop() ?? ''
    for (const line of lines.filter((l) => l.trim())) {
      let answer: { id?: number; result?: JsonValue; error?: { message: string } }
      try {
        answer = JSON.parse(line)
      } catch {
        continue // A notice, not an answer
      }
      const request = answer.id === undefined ? undefined : waiting.get(answer.id)
      if (!request || answer.id === undefined) continue
      waiting.delete(answer.id)
      if (answer.error) request.reject(new Error(answer.error.message.trim()))
      else request.resolve(answer.result ?? null)
    }
  })
  const send = (message: object) => child.stdin?.write(`${JSON.stringify(message)}\n`)
  const call = (method: string, params: JsonValue) =>
    new Promise<JsonValue>((resolve, reject) => {
      if (stopped) return reject(stopped)
      const id = ++nextId
      // A profile transaction can span many requests on one app-server.
      const timer = setTimeout(() => {
        fail(new Error('Codex did not answer in time'))
        child.kill()
      }, 20_000)
      waiting.set(id, {
        resolve(value) {
          clearTimeout(timer)
          resolve(value)
        },
        reject(error) {
          clearTimeout(timer)
          reject(error)
        }
      })
      send({ id, method, params })
    })
  try {
    await call('initialize', { clientInfo: { name: 'skill-ops', title: 'Skill Ops', version: '1' } })
    send({ method: 'initialized' })
    return await work(call)
  } finally {
    child.kill()
    await exited // It holds files in its folder until then
  }
}
