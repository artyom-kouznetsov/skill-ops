// Every setting a given version of a CLI understands. The list is made on this computer from the
// vendor's own files when a version is first seen, then kept on disk. None ships with the plugin:
// the descriptions are the vendors' texts.
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { gunzipSync } from 'node:zlib'
import type { CliId, JsonValue, SettingField } from '../protocol.ts'
import { output, type InstalledCli } from './cli.ts'
import { interfaceToSchema } from './dts.ts'
import { groupFor } from './groups.ts'
import { check, flatten, type CatalogField, type Schema } from './schema.ts'
import { isSecretName } from './secrets.ts'

export type Catalog = { version: string; fields: CatalogField[] }

/** Part of the file name, so a change to how lists are made does not read old ones. */
const FORMAT = 1

async function download(url: string): Promise<Uint8Array> {
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) })
  if (!response.ok) throw new Error(`${url} answered ${response.status}`)
  return new Uint8Array(await response.arrayBuffer())
}

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes)

/** Files of an npm package, by path inside `package/`. */
function untar(bytes: Uint8Array): Map<string, Uint8Array> {
  const files = new Map<string, Uint8Array>()
  const field = (at: number, length: number) => text(bytes.subarray(at, at + length)).replace(/\0.*$/s, '')
  for (let at = 0; at + 512 <= bytes.length && bytes[at] !== 0; ) {
    const size = Number.parseInt(field(at + 124, 12), 8) || 0
    files.set(field(at, 100).replace(/^package\//, ''), bytes.subarray(at + 512, at + 512 + size))
    at += 512 + Math.ceil(size / 512) * 512
  }
  return files
}

/** Reads a default out of a description, only from wording that states one. */
function statedDefault(field: CatalogField): boolean | undefined {
  if (field.kind !== 'switch' || field.default !== undefined) return undefined
  const about = field.description ?? ''
  if (/\bdefaults? ?(is|to|of|:)? ?`?true\b|absent or true|when true \(default\)/i.test(about)) return true
  if (/\bdefaults? ?(is|to|of|:)? ?`?false\b|absent or false|when false \(default\)/i.test(about)) return false
  return undefined
}

function finish(cli: CliId, fields: CatalogField[]): CatalogField[] {
  return fields.map((field) => {
    const known = statedDefault(field)
    return {
      ...field,
      ...(known === undefined ? {} : { default: known }),
      group: field.group || groupFor(cli, field.path),
      ...(isSecretName(field.path.at(-1) ?? '') ? { secret: true } : {})
    }
  })
}

// Claude Code: the Agent SDK release built for the same version types every settings.json key, and
// the settings reference adds topic, scope, default and what each option does.

type Reference = {
  summary: string
  topic: string
  scope: string
  default?: string
  type?: string
  options: Map<string, string>
}

const DOCS = 'https://code.claude.com/docs/en'

function readReference(markdown: string): Map<string, Reference> {
  const entries = new Map<string, Reference>()
  for (const [, key, summary, topic, scope] of markdown.matchAll(
    /^\| \[`([^`]+)`\]\([^)]*\) \| (.*?) \| ([^|]+?) \| ([^|]+?) \|$/gm
  )) {
    entries.set(key, { summary, topic: topic.replace(/ settings$/, 's').replace(/^Sandboxs$/, 'Sandbox'), scope, options: new Map() })
  }
  for (const section of markdown.split(/^### /m).slice(1)) {
    const entry = entries.get(/^`([^`]+)`/.exec(section)?.[1] ?? '')
    if (!entry) continue
    entry.default = /^\* \*\*Default\*\*: (.*)$/m.exec(section)?.[1]
    entry.type = /^\* \*\*Type\*\*: (.*)$/m.exec(section)?.[1]
    const type = /^\* \*\*Type\*\*: .*\n((?:  \* .*\n)*)/m.exec(section)?.[1] ?? ''
    for (const [, value, meaning] of type.matchAll(/^  \* `"?([^`"]*)"?`: (.*)$/gm)) entry.options.set(value, meaning)
  }
  return entries
}

/** Limits of a number, which the typings leave out and the reference states in words. */
function statedRange(type = ''): Pick<CatalogField, 'min' | 'max' | 'integer'> {
  const number = (pattern: RegExp) => {
    const found = pattern.exec(type)?.[1]
    return found === undefined ? undefined : Number(found.replace(/,/g, ''))
  }
  const min =
    number(/(?:minimum|at least|greater than|between|from) `?(-?[\d,.]*\d)/i) ?? (/positive/i.test(type) ? 1 : undefined)
  const max = number(/(?:maximum|at most|up to|between `?[\d,.]+`? (?:and|to)|from `?[\d,.]+`? to) `?([\d,.]*\d)/i)
  return {
    ...(min === undefined ? {} : { min }),
    ...(max === undefined ? {} : { max }),
    ...(/whole number|integer/i.test(type) ? { integer: true } : {})
  }
}

/** Adds what the reference knows about a setting, or about the group it belongs to. */
function explain(field: CatalogField, reference: Map<string, Reference>): CatalogField {
  const own = reference.get(field.path.join('.'))
  const nearest = own ?? field.path.map((_, i) => reference.get(field.path.slice(0, -i).join('.'))).find(Boolean)
  const managed = nearest
    ? nearest.scope === 'Managed'
    : /^managed settings only|^self-hosted runner|and set in managed settings|managed settings only\)|anthropic-run mirror/i.test(field.description ?? '')
  const literal = /^`([^`]+)`$/.exec(own?.default?.replace(/\.$/, '') ?? '')?.[1]
  let preset: JsonValue | undefined
  try {
    preset = literal === undefined ? undefined : (JSON.parse(literal) as JsonValue)
  } catch {
    // Prose in code style; kept as a note
  }
  const usable = preset !== undefined && preset !== null && check(field, preset) === null
  return {
    ...field,
    ...(field.kind === 'number' ? statedRange(own?.type) : {}),
    group: managed ? 'Managed by an organization' : (nearest?.topic ?? 'Other'),
    description: [own?.summary, field.description].filter(Boolean).join('.\n\n') || undefined,
    ...(managed ? { managed: true } : {}),
    ...(usable ? { default: preset } : own?.default ? { defaultNote: own.default } : {}),
    ...(own && field.options
      ? { options: field.options.map((o) => ({ ...o, description: own.options.get(o.value) ?? o.description })) }
      : {}),
    ...(/^Deprecated/.test(own?.summary ?? '') ? { deprecated: true } : {})
  }
}

/** The Agent SDK release made for a version of Claude Code. */
async function sdkVersion(version: string): Promise<string> {
  // The numbers have run in step since 2.1; the registry knows for certain, but its list is long.
  if (version.startsWith('2.1.')) return version.replace('2.1.', '0.3.')
  const { versions } = JSON.parse(text(await download('https://registry.npmjs.org/@anthropic-ai/claude-agent-sdk'))) as {
    versions: Record<string, { claudeCodeVersion?: string }>
  }
  const found = Object.keys(versions).find((v) => versions[v].claudeCodeVersion === version)
  if (!found) throw new Error(`no typed settings for Claude Code ${version} yet`)
  return found
}

async function claudeCatalog({ version, path: program }: InstalledCli): Promise<CatalogField[]> {
  const sdk = await sdkVersion(version)
  const base = 'https://registry.npmjs.org/@anthropic-ai/claude-agent-sdk/-/claude-agent-sdk'
  const files = untar(gunzipSync(await download(`${base}-${sdk}.tgz`)))
  const manifest = JSON.parse(text(files.get('package.json') ?? new Uint8Array())) as { claudeCodeVersion?: string }
  if (manifest.claudeCodeVersion !== version) throw new Error(`No typed settings for Claude Code ${version}`)
  const schema = interfaceToSchema(text(files.get('sdk.d.ts') ?? new Uint8Array()), 'Settings')
  const reference = readReference(text(await download(`${DOCS}/settings-reference.md`)))
  const source = await programText(program)

  const fields = flatten(schema, (p) => p[0] === 'hooks' || p[0] === 'env').filter(
    (f) => f.path[0] !== '$schema' && f.path[0] !== 'env'
  )
  // Switches and short lists the reference has beyond the typings, among them the ones Claude Code
  // keeps in ~/.claude.json. The page describes the newest release, hence the look in the program.
  const typed = new Set(fields.flatMap((f) => f.path.map((_, i) => f.path.slice(0, i + 1).join('.'))))
  for (const [key, entry] of reference) {
    if (typed.has(key) || key.includes('.') || key === 'env' || !source.includes(key)) continue
    const values = [...entry.options.keys()]
    const isSwitch = /^`(true|false)`/.test(entry.default ?? '') || values.includes('true')
    if (!isSwitch && values.length < 2 && entry.scope !== 'Global config') continue
    fields.push({
      path: [key],
      group: '',
      ...(isSwitch
        ? { kind: 'switch' }
        : values.length > 1
          ? { kind: 'choice', options: values.map((value) => ({ value })) }
          : { kind: 'text' }),
      ...(entry.scope === 'Global config' ? { global: true } : {})
    })
  }

  const variables: CatalogField[] = []
  const docs = text(await download(`${DOCS}/env-vars.md`))
  // Later tables on the page name some variables again for other reasons.
  const table = /^\| Variable \| Purpose \|\n(?:\|.*\n)+/m.exec(docs.replace(/\r/g, ''))?.[0] ?? ''
  for (const row of table.matchAll(/^\| `([A-Z][A-Z0-9_]+)`[^|]*\| (.*?) \|\s*$/gm)) {
    if (!source.includes(row[1])) continue
    const description = row[2].replace(/\\\|/g, '|')
    variables.push({
      path: ['env', row[1]],
      group: 'Environment variables',
      kind: /\bset (this )?to `?(1|true)`?(?![\d\w.])/i.test(description) ? 'flag' : 'text',
      description,
      ...(/^deprecated/i.test(description) ? { deprecated: true } : {})
    })
  }
  return [
    ...fields.map((f) => {
      const full = explain(f, reference)
      return full.group === 'Global configs' ? { ...full, group: 'Interface and terminal' } : full
    }),
    ...variables
  ]
}

/** The program file as searchable text; the CLIs are single files of about 300 MB. */
async function programText(program: string): Promise<{ includes(needle: string): boolean }> {
  return fs.readFile(program)
}

// Codex: the schema at the release tag, and the feature list from the program itself.

async function codexCatalog({ version, path: program }: InstalledCli): Promise<CatalogField[]> {
  const url = `https://raw.githubusercontent.com/openai/codex/rust-v${version}/codex-rs/core/config.schema.json`
  const schema = JSON.parse(text(await download(url))) as Schema
  const whole = new Set(['hooks', 'tui.keymap', 'desktop', 'experimental_thread_store'])
  const settings = flatten(schema, (p) => whole.has(p.join('.'))).filter((f) => f.path[0] !== 'features')
  const stages: Record<string, string> = {
    stable: 'Features',
    experimental: 'Experimental features',
    'under development': 'Features in development',
    deprecated: 'Deprecated features'
  }
  const features: CatalogField[] = []
  // An empty config folder, so the list shows the defaults and not what the person changed.
  const empty = await fs.mkdtemp(path.join(os.tmpdir(), 'skill-ops-codex-'))
  const list = await output(program, ['features', 'list'], { CODEX_HOME: empty }).finally(() =>
    fs.rm(empty, { recursive: true, force: true }).catch(() => {})
  )
  for (const line of list.split(/\r?\n/)) {
    const match = /^(\S+)\s{2,}(.+?)\s{2,}(true|false)\s*$/.exec(line)
    const group = match && stages[match[2]]
    if (!match || !group) continue
    features.push({
      path: ['features', ...match[1].split('.')],
      group,
      kind: 'switch',
      default: match[3] === 'true',
      ...(match[2] === 'deprecated' ? { deprecated: true } : {})
    })
  }
  return [...settings, ...features]
}

// AGY: the published schema describes the newest release, so each key is looked up in the program.

async function agyCatalog({ path: program }: InstalledCli): Promise<CatalogField[]> {
  const schema = JSON.parse(text(await download('https://antigravity.google/schemas/v1/settings.json'))) as Schema
  const source = await programText(program)
  return flatten(schema, (p) => p[0] === 'gcp' || p[0] === 'customModelsConfig')
    .filter((f) => f.path[0] !== '$schema' && !/^Not read from settings\.json/.test(f.description ?? ''))
    .filter((f) => source.includes(`json:"${f.path[0]},`) || source.includes(`json:"${f.path[0]}"`))
    .map((f) => ({ ...f, description: f.description?.replace(/\s*\/config: [^.]*\.$/, '') }))
}

const BUILDERS = { claude: claudeCatalog, codex: codexCatalog, agy: agyCatalog }

export async function buildCatalog(cli: CliId, installed: InstalledCli): Promise<Catalog> {
  const fields = finish(cli, await BUILDERS[cli](installed))
  if (fields.length < 20) throw new Error(`Only ${fields.length} settings found`)
  return { version: installed.version, fields }
}

const loaded = new Map<string, Promise<Catalog>>()

const fileOf = (cli: CliId, version: string) => `${cli}-${version}-v${FORMAT}.json`

async function newestKept(cli: CliId, cacheDir: string): Promise<Catalog | null> {
  const names = (await fs.readdir(cacheDir).catch(() => [] as string[])).filter(
    (n) => n.startsWith(`${cli}-`) && n.endsWith(`-v${FORMAT}.json`)
  )
  const newest = names.sort(new Intl.Collator('en', { numeric: true }).compare).at(-1)
  return newest ? (JSON.parse(await fs.readFile(path.join(cacheDir, newest), 'utf8')) as Catalog) : null
}

/** The list for the installed version, or the newest one kept when it cannot be made now. */
export async function catalogFor(cli: CliId, installed: InstalledCli | null, cacheDir: string): Promise<Catalog> {
  if (!installed) {
    const kept = await newestKept(cli, cacheDir)
    if (kept) return kept
    throw new Error('This CLI was not found on this computer')
  }
  const file = path.join(cacheDir, fileOf(cli, installed.version))
  let pending = loaded.get(file)
  if (!pending) {
    pending = (async () => {
      try {
        return JSON.parse(await fs.readFile(file, 'utf8')) as Catalog
      } catch {
        const built = JSON.stringify(await buildCatalog(cli, installed))
        await fs.mkdir(cacheDir, { recursive: true })
        await fs.writeFile(file, built)
        // Read back, because Orca refuses answers with fields that are undefined.
        return JSON.parse(built) as Catalog
      }
    })()
    loaded.set(file, pending)
  }
  try {
    return await pending
  } catch (error) {
    // Offline, or the vendor has not published this version yet: try again next time.
    loaded.delete(file)
    const kept = await newestKept(cli, cacheDir)
    if (kept) return kept
    const reason = error instanceof Error ? error.message : String(error)
    throw new Error(`The list of settings could not be downloaded (${reason}). Check the connection, then refresh.`)
  }
}

export function publicField({ schema: _schema, ...field }: CatalogField): SettingField {
  return field
}
