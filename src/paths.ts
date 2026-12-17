// Which files the panel may see, judged by where a path really leads.
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'

const ignoresCase = os.platform() === 'win32' || os.platform() === 'darwin'

export function samePath(a: string, b: string): boolean {
  return normal(a) === normal(b)
}

function normal(file: string): string {
  const full = path.resolve(file)
  return ignoresCase ? full.toLowerCase() : full
}

/** Whether `file` is `folder` or inside it. */
export function isInside(folder: string, file: string): boolean {
  const root = normal(folder)
  const target = normal(file)
  return target === root || target.startsWith(root.endsWith(path.sep) ? root : root + path.sep)
}

/** Resolves where a write to `file` would really land, even when the file does not exist yet. */
export async function resolveTargetPath(file: string): Promise<string> {
  let current = path.resolve(file)
  const tail: string[] = []
  for (;;) {
    const real = await fs.realpath(current).catch(() => null)
    if (real) return path.join(real, ...tail.reverse())
    const parent = path.dirname(current)
    if (parent === current) return path.resolve(file)
    tail.push(path.basename(current))
    current = parent
  }
}

const ROOTS = ['.agents', '.claude', '.claude.json', '.codex', '.dsh', '.gemini', '.orca']
const SKILL_FOLDER = /^((?:\.(?:claude|codex|dsh|agents)|\.gemini(?:\/(?:config|antigravity-cli))?|\.orca\/bots\/[^/]+)\/skills\/(?:\.system\/)?[^/]+)(?:\/|$)/

async function realOrNull(file: string): Promise<string | null> {
  return fs.realpath(file).catch(() => null)
}

async function findSkillFolderForExtraRoot(lexical: string, extraRoots: readonly string[]): Promise<string | null> {
  for (const raw of extraRoots) {
    const root = path.resolve(raw)
    if (!isInside(root, lexical)) continue
    const base = path.basename(root)
    const rel = path.relative(root, lexical).replace(/\\/g, '/')
    const parts = rel.split('/').filter((part) => part.length > 0 && part !== '.')
    if (base === 'skills' || base === '.system') {
      const first = parts[0]
      if (!first || first === '..') continue
      return path.join(root, first)
    }
    // A provider config folder (for example an isolated AGY home's config/) can hold a
    // skills/<name> folder that is itself a link to a repository outside the home.
    if (parts[0] === 'skills' && parts[1] && parts[1] !== '..') {
      return path.join(root, 'skills', parts[1])
    }
  }
  return null
}

/**
 * The real path of a file the panel may read, or null. Links may lead anywhere inside the agents'
 * own folders. A skill folder that is itself a link, as people do with skills kept in a repository,
 * may be read too, but nothing in a skill can lead out of it.
 */
export async function readablePath(
  homeDir: string,
  file: string,
  extraRoots: readonly string[] = []
): Promise<string | null> {
  const lexical = path.resolve(file)
  const roots = [
    ...ROOTS.map((name) => path.join(homeDir, name)),
    ...extraRoots.map((root) => path.resolve(root))
  ]
  if (!roots.some((root) => isInside(root, lexical))) return null
  let real = await realOrNull(lexical)
  if (!real) {
    // Not there yet: judge the folder it would be in.
    const folder = await realOrNull(path.dirname(lexical))
    if (!folder) return lexical
    real = path.join(folder, path.basename(lexical))
  }
  for (const root of roots) {
    const realRoot = await realOrNull(root)
    if (realRoot && isInside(realRoot, real)) return real
  }
  const skill = SKILL_FOLDER.exec(path.relative(homeDir, lexical).replace(/\\/g, '/'))?.[1]
  const skillCandidate = skill
    ? path.join(homeDir, skill)
    : await findSkillFolderForExtraRoot(lexical, extraRoots)
  const realSkill = skillCandidate ? await realOrNull(skillCandidate) : null
  if (!realSkill || !isInside(realSkill, real)) return null
  const isSkill = await fs.stat(path.join(realSkill, 'SKILL.md')).then((s) => s.isFile(), () => false)
  return isSkill ? real : null
}
