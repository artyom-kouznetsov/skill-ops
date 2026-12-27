// What the settings pages show, as rows with controls. No DOM, so tests can run it.
import type { CliId, CliSettings, JsonValue, SettingField, SettingProblem, Shown } from '../protocol.ts'
import { withoutTags } from './dom.ts'
import type { Control, Group, Page, Row } from './view-model.ts'

const CLI_NAMES: Record<CliId, string> = { claude: 'Claude Code', codex: 'Codex', agy: 'AGY' }

/** Groups keep the order the CLI's own reference has, except these, which go last in this order. */
const LAST_GROUPS = [
  'Other',
  'Features',
  'Experimental',
  'Experimental features',
  'Features in development',
  'Deprecated features',
  'Environment variables',
  'Managed by an organization'
]

const FIRST_GROUPS = /^(Model|Permission|Sandbox|Context|Memory|Interface)/

export const idOf = (path: readonly string[]) => path.join('.')

const ACRONYMS = new Set(
  'ai api aws cli csp gcp http https id ide iam ip json js mcp md mtls oauth os otel pr rc sdk sse ssh ssl tls ttl tui ui url uuid vm wsl'.split(' ')
)

/** `autoCompactEnabled` reads "Auto compact enabled"; variables keep their name. */
export function labelOf(path: readonly string[]): string {
  if (path[0] === 'env') return path[1] ?? 'env'
  const shown = path.length > 1 && (path[0] === 'tui' || path[0] === 'features') ? path.slice(1) : path
  return shown
    .map((key) => {
      const words = key
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
        .split(/[\s_-]+/)
        .filter(Boolean)
        .map((w) => (ACRONYMS.has(w.toLowerCase()) ? w.toUpperCase() : w.toLowerCase()))
      const text = words.join(' ')
      return text.charAt(0).toUpperCase() + text.slice(1)
    })
    .join(' › ')
}

/** A value as the short text at the end of a row. */
export function valueText(value: JsonValue | undefined): string {
  if (value === undefined) return ''
  if (typeof value === 'boolean') return value ? 'On' : 'Off'
  if (value === '') return 'Empty'
  if (Array.isArray(value)) return value.length === 1 ? '1 item' : `${value.length} items`
  if (value && typeof value === 'object') {
    const count = Object.keys(value).length
    return count === 1 ? '1 entry' : `${count} entries`
  }
  return withoutTags(String(value))
}

/** The choices of a setting that is picked rather than typed; the first always means "not set". */
export function choicesOf(field: SettingField, value: JsonValue | undefined): Control['choices'] {
  const preset = valueText(field.default).toLowerCase()
  // "Not set", because some settings have an option that is itself called "default".
  const unset = { label: preset ? `Default (${preset})` : 'Not set', value: undefined }
  if (field.kind === 'switch') return [unset, { label: 'On', value: true }, { label: 'Off', value: false }]
  if (field.kind === 'flag') return [unset, { label: 'On', value: value === 'true' ? 'true' : '1' }]
  const options = (field.options ?? []).map((o) => ({
    label: o.value === '' ? 'Empty' : o.value,
    value: o.value as JsonValue,
    description: o.description
  }))
  const known = value === undefined || options.some((o) => o.value === value)
  return [unset, ...options, ...(known ? [] : [{ label: typeof value === 'string' ? value : 'Custom', value }])]
}

/** What the panel shows for a setting now, for the worker to compare when a change arrives. */
export const shownAs = (value: JsonValue | undefined): Shown => (value === undefined ? {} : { value })

function controlOf(settings: CliSettings, field: SettingField): Control | undefined {
  if (field.managed) return undefined
  const value = settings.values[idOf(field.path)]
  const change = { kind: 'setting' as const, cli: settings.cli, path: field.path, shown: shownAs(value) }
  if (field.kind === 'flag' && (value === undefined || value === '1' || value === 'true')) {
    return { kind: 'switch', on: value !== undefined, choices: [{ label: 'On', value: '1' }, { label: 'Off', value: undefined }], change }
  }
  if (field.kind === 'switch' && (typeof value === 'boolean' || (value === undefined && typeof field.default === 'boolean'))) {
    return { kind: 'switch', on: (value ?? field.default) === true, choices: [{ label: 'On', value: true }, { label: 'Off', value: false }], change }
  }
  if (field.kind === 'switch' || field.kind === 'choice') {
    const choices = choicesOf(field, value)
    return { kind: 'select', selected: Math.max(0, choices.findIndex((c) => c.value === value)), choices, change }
  }
  return undefined
}

function settingRow(settings: CliSettings, field: SettingField): Row {
  const id = idOf(field.path)
  const value = settings.values[id]
  const title = labelOf(field.path)
  return {
    title,
    hint: id,
    changed: value !== undefined,
    value: valueText(value),
    muted: field.managed || field.deprecated,
    page: { kind: 'setting', title, cli: settings.cli, id },
    control: controlOf(settings, field)
  }
}

function problemRow(settings: CliSettings, problem: SettingProblem): Row {
  const id = idOf(problem.path)
  const title = labelOf(problem.path)
  const known = settings.fields.some((f) => idOf(f.path) === id)
  const page: Page = known
    ? { kind: 'setting', title, cli: settings.cli, id }
    : { kind: 'unknown-setting', title, cli: settings.cli, path: problem.path, reason: problem.reason }
  return { title, hint: id, value: problem.reason, page }
}

function sortedGroups(settings: CliSettings): string[] {
  const names = [...new Set(settings.fields.map((f) => f.group))]
  const rank = (name: string) =>
    LAST_GROUPS.includes(name) ? 100 + LAST_GROUPS.indexOf(name) : FIRST_GROUPS.test(name) ? 0 : 1
  return names.sort((a, b) => rank(a) - rank(b))
}

const filled = (groups: Group[]) => groups.filter((g) => g.rows.length > 0)

export function settingsGroups(settings: CliSettings): Group[] {
  const { cli, installed, catalogVersion, values } = settings
  const version: Row =
    installed === null
      ? { title: CLI_NAMES[cli], value: 'Not found' }
      : {
          title: `${CLI_NAMES[cli]} ${installed}`,
          value: installed === catalogVersion ? 'Options match' : catalogVersion ? `Options are for ${catalogVersion}` : 'No options yet'
        }
  const file = settings.file.split(/[\\/]/).pop() ?? settings.file
  return filled([
    { title: 'Needs attention', rows: settings.problems.map((p) => problemRow(settings, p)) },
    {
      title: 'Set by you',
      rows: settings.fields.filter((f) => idOf(f.path) in values).map((f) => ({ ...settingRow(settings, f), changed: false }))
    },
    {
      title: 'All settings',
      rows: sortedGroups(settings).map((group) => ({
        title: group,
        value: String(settings.fields.filter((f) => f.group === group).length),
        page: { kind: 'settings-group', title: group, cli }
      }))
    },
    {
      title: 'Version',
      rows: [version, { title: file, page: { kind: 'file', title: file, path: settings.file, redact: true } }]
    }
  ])
}

export function settingsInGroup(settings: CliSettings, group: string): Group[] {
  return filled([{ title: group, rows: settings.fields.filter((f) => f.group === group).map((f) => settingRow(settings, f)) }])
}

/** Name matches come before matches in the description. */
export function searchSettings(settings: CliSettings, query: string, limit = 60): Row[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (words.length === 0) return []
  const all = (text: string) => words.every((w) => text.toLowerCase().includes(w))
  const byName = settings.fields.filter((f) => all(`${idOf(f.path)} ${labelOf(f.path)}`))
  const byText = settings.fields.filter(
    (f) => !byName.includes(f) && all(`${idOf(f.path)} ${f.description ?? ''} ${f.options?.map((o) => o.value).join(' ') ?? ''}`)
  )
  return [...byName, ...byText].slice(0, limit).map((f) => settingRow(settings, f))
}

/** The hidden parts of a value, each with the name it goes by. */
export function hiddenParts(value: JsonValue, name: string): { name: string; text: string }[] {
  if (typeof value === 'string') return withoutTags(value) === value ? [] : [{ name, text: value }]
  if (Array.isArray(value)) {
    return value.flatMap((item, i) => {
      const flag = value[i - 1]
      return hiddenParts(item, typeof flag === 'string' && flag.startsWith('-') ? `${name} › ${flag}` : name)
    })
  }
  if (value && typeof value === 'object') {
    return Object.entries(value).flatMap(([key, item]) => hiddenParts(item, name ? `${name} › ${key}` : key))
  }
  return []
}

/** Facts under a setting's editor. */
export function settingFacts(settings: CliSettings, field: SettingField): Row[] {
  const file = field.global ? settings.file.replace(/\.claude[\\/]settings\.json$/, '.claude.json') : (settings.file.split(/[\\/]/).pop() ?? '')
  return [
    { title: 'Key', value: idOf(field.path) },
    ...(field.default !== undefined
      ? [{ title: 'Default', value: typeof field.default === 'object' ? JSON.stringify(field.default) : valueText(field.default) }]
      : []),
    ...(field.min !== undefined || field.max !== undefined
      ? [{ title: 'Range', value: `${field.min ?? 'any'} to ${field.max ?? 'any'}` }]
      : []),
    { title: 'Saved in', value: file }
  ]
}
