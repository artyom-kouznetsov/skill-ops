// Safe changes to the person's files: a backup first, then one move into place.
import { createHash, randomUUID } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { detectAgyRuntimeRoots } from './adapters/skills/agy.ts'
import { dshHomeDir } from './adapters/skills/dsh.ts'
import { resolveTargetPath, samePath } from './paths.ts'
import { KNOWN_ORCA_SKILLS } from './adapters/scanner.ts'
import { isBlockedSecretFile } from './adapters/sanitize.ts'

const BACKUPS_KEPT = 20
const strictUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

/**
 * The file's text with its byte order mark, or '' when it does not exist. Refuses anything but
 * UTF-8, so writing the text back always gives the same bytes.
 */
export async function readText(file: string): Promise<string> {
  const bytes = await fs.readFile(file).catch((error: { code?: string }) => {
    if (error.code === 'ENOENT') return new Uint8Array()
    throw error
  })
  try {
    return strictUtf8.decode(bytes)
  } catch {
    throw new Error(`${path.basename(file)} is not UTF-8 text, so it cannot be changed here`)
  }
}

/** Keeps the last versions of each file apart, in ~/.skill-ops/backups/<group>/<name>-<id>. */
export async function backUp(homeDir: string, group: string, file: string, text: string): Promise<void> {
  if (!text) return
  const id = createHash('sha256').update(path.resolve(file)).digest('hex').slice(0, 8)
  const folder = path.join(homeDir, '.skill-ops', 'backups', group, `${path.basename(file)}-${id}`)
  await fs.mkdir(folder, { recursive: true, mode: 0o700 })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const name = `${stamp}-${randomUUID().slice(0, 8)}${path.extname(file)}`
  await fs.writeFile(path.join(folder, name), text, { mode: 0o600, flag: 'wx' })
  const old = (await fs.readdir(folder)).sort().slice(0, -BACKUPS_KEPT)
  await Promise.all(old.map((each) => fs.rm(path.join(folder, each), { force: true })))
}

/** Work on one file runs one after another, whoever asks. */
const queues = new Map<string, Promise<unknown>>()
export function inTurn<T>(key: string, work: () => Promise<T>): Promise<T> {
  const next = (queues.get(key) ?? Promise.resolve()).then(work, work)
  const settled = next.then(
    () => {},
    () => {}
  )
  queues.set(key, settled)
  void settled.then(() => {
    if (queues.get(key) === settled) queues.delete(key)
  })
  return next
}

/**
 * Replaces `before` with `after`, unless the file says something else by now. The new text is
 * written beside the file and moved over it, so a running CLI never reads half a file.
 */
export function replaceText(
  homeDir: string,
  group: string,
  file: string,
  before: string,
  after: string
): Promise<void> {
  return inTurn(`write ${path.resolve(file).toLowerCase()}`, async () => {
    const unchanged = async () => {
      if ((await readText(file)) !== before) throw new Error('The file changed in the meantime. Open it again first.')
    }
    await unchanged()
    const mode = await fs.stat(file).then(
      (s) => s.mode & 0o777,
      () => 0o600
    )
    await backUp(homeDir, group, file, before)
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
    const draft = `${file}.${randomUUID().slice(0, 8)}.skill-ops.tmp`
    try {
      await fs.writeFile(draft, after, { mode, flag: 'wx' })
      await unchanged()
      await fs.rename(draft, file)
    } catch (error) {
      await fs.rm(draft, { force: true })
      throw error
    }
  })
}

// Text files that can be edited in the panel

// Only recognized provider instruction paths can request a grant. A grant is
// specific to both ends of a link and expires when the worker stops.
const approvedLinks = new Map<string, string>()

export async function instructionProvider(home: string, file: string) {
  if (samePath(file, path.join(dshHomeDir(home), 'AGENTS.md'))) return 'dsh'
  if (samePath(file, path.join(home, '.claude', 'CLAUDE.md'))) return 'claude'
  if (['AGENTS.md', 'AGENTS.override.md'].some((name) => samePath(file, path.join(home, '.codex', name))))
    return 'codex'
  if (path.basename(file) === 'GEMINI.md') {
    for (const root of await detectAgyRuntimeRoots(home)) {
      if ([root.rootDir, root.configDir].some((dir) => samePath(file, path.join(dir, 'GEMINI.md')))) return 'agy'
    }
  }
}

export async function instructionAccess(home: string, file: string) {
  if (!(await instructionProvider(home, file))) return
  const source = path.resolve(file)
  const info = await fs.lstat(source).catch(() => null)
  const target = await resolveTargetPath(source)
  if (!target.toLowerCase().endsWith('.md') || isBlockedSecretFile(target)) return
  if (info) {
    const stat = await fs.stat(source).catch(() => null)
    if (!stat?.isFile()) return
  }
  const expected = path.resolve(await fs.realpath(home), path.relative(home, source))
  const linked = !!info?.isSymbolicLink() || !samePath(target, expected)
  const id = JSON.stringify([home, source])
  return { id, target, allowed: !linked || approvedLinks.get(id) === target }
}

export async function approveInstruction(home: string, file: string, target: string) {
  const access = await instructionAccess(home, file)
  if (!access || access.target !== target) throw new Error('Link changed. Refresh first.')
  approvedLinks.set(access.id, target)
}

/** Orca rewrites a bot's AGENTS.md, CLAUDE.md and bot.json, so of those only SOUL.md counts. */
const OWN_TEXT = /^(\.codex\/rules\/[^/]+|\.orca\/bots\/[^/]+\/SOUL\.md)$/
const SKILL =
  /^(?:\.(?:claude|codex|dsh|agents)|\.gemini(?:\/(?:config|antigravity-cli))?|\.orca\/bots\/[^/]+)\/skills\/([^/]+)\/(?:.+\/)?[^/]+$/
const TEXT_TYPES = new Set([
  '.md',
  '.txt',
  '.json',
  '.yaml',
  '.yml',
  '.toml',
  '.py',
  '.js',
  '.mjs',
  '.ts',
  '.sh',
  '.ps1',
  '.rules'
])

/** Skills Orca installs: the ones it lists in ~/.agents and the ones known by name. */
export async function orcaSkillNames(homeDir: string): Promise<Set<string>> {
  const listed = await fs.readdir(path.join(homeDir, '.agents', '.orca-skill-digests')).catch(() => [] as string[])
  return new Set([...KNOWN_ORCA_SKILLS, ...listed])
}

function isOwnText(homeDir: string, file: string, orcaSkills: Set<string>): boolean {
  const name = path.relative(homeDir, file).replace(/\\/g, '/')
  if (isBlockedSecretFile(file)) return false
  if (OWN_TEXT.test(name)) return true
  const skill = SKILL.exec(name)?.[1]
  // Skills Orca installs or claude.ai syncs would be overwritten by their owner.
  return (
    skill !== undefined &&
    skill !== 'synced' &&
    !skill.startsWith('.') &&
    !orcaSkills.has(skill) &&
    TEXT_TYPES.has(path.extname(file).toLowerCase())
  )
}

/** Whether the person may edit this file here. A link is judged by where it leads. */
export async function canEdit(homeDir: string, file: string): Promise<boolean> {
  const resolved = path.resolve(file)
  const access = await instructionAccess(homeDir, resolved)
  if (access && !access.allowed) return false
  const real = access?.target ?? (await resolveTargetPath(resolved))
  if (!access) {
    const orcaSkills = await orcaSkillNames(homeDir)
    if (!isOwnText(homeDir, resolved, orcaSkills) || !isOwnText(await fs.realpath(homeDir), real, orcaSkills))
      return false
  }
  return readText(real).then(
    () => true,
    () => false
  )
}

/** Saves edited text, keeping the file's own line endings and byte order mark. */
export async function saveText(
  homeDir: string,
  file: string,
  before: string,
  after: string,
  expectedTarget?: string
): Promise<void> {
  if (!(await canEdit(homeDir, file))) throw new Error('This file cannot be edited here')
  const access = await instructionAccess(homeDir, file)
  const target = access?.target ?? (await fs.realpath(file).catch(() => path.resolve(file)))
  if ((access && !access.allowed) || (expectedTarget && target !== expectedTarget))
    throw new Error('Link changed. Refresh first.')
  const onDisk = await readText(target)
  const plain = (text: string) => text.replace(/^﻿/, '').replace(/\r\n/g, '\n')
  if (plain(onDisk) !== plain(before)) throw new Error('The file changed in the meantime. Open it again first.')
  const mark = onDisk.startsWith('﻿') ? '﻿' : ''
  const text = plain(after)
  await replaceText(
    homeDir,
    'files',
    target,
    onDisk,
    mark + (onDisk.includes('\r\n') ? text.replace(/\n/g, '\r\n') : text)
  )
}
