import { changeProfile, editWithProfile, profileSummaries } from '../profiles.ts'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, assert, test } from 'orca/testing'
import { searchSettings, settingsGroups } from '../panel/settings-model.ts'
import type { JsonValue } from '../protocol.ts'
import { installedCli, run, withCodex } from './cli.ts'
import { interfaceToSchema } from './dts.ts'
import { check, flatten, type CatalogField } from './schema.ts'
import { hide, hideInSource, isSecretName, restore, type Hidden } from './secrets.ts'
import { loadSettings, saveSetting, saveSwitch, settingSecrets } from './store.ts'
import { scanLocalHub } from '../adapters/scanner.ts'

const homes: string[] = []
afterEach(async () => {
  for (const home of homes.splice(0)) await fs.rm(home, { recursive: true, force: true }).catch(() => {})
})

/** A short list of our own, so the tests need no download. */
const CLAUDE_FIELDS: Partial<CatalogField>[] = [
  { path: ['verbose'], kind: 'switch' },
  { path: ['idleCompaction'], kind: 'switch', default: true },
  { path: ['tui'], kind: 'choice', options: [{ value: 'default' }, { value: 'fullscreen' }] },
  { path: ['voice', 'mode'], kind: 'choice', options: [{ value: 'hold' }, { value: 'tap' }] },
  { path: ['cleanupPeriodDays'], kind: 'number', min: 1, integer: true },
  { path: ['permissions', 'allow'], kind: 'list' },
  { path: ['permissions', 'defaultMode'], kind: 'choice', options: [{ value: 'plan' }] },
  { path: ['sandbox', 'enabled'], kind: 'switch', default: false },
  { path: ['sandbox', 'network', 'allowLocalBinding'], kind: 'switch' },
  { path: ['hooks'], kind: 'json', schema: { type: 'object', additionalProperties: { type: 'array' } } },
  { path: ['env', 'ANTHROPIC_API_KEY'], kind: 'text', secret: true },
  { path: ['copyOnSelect'], kind: 'switch', default: true, global: true },
  { path: ['theme'], kind: 'text' }
]
const CODEX_FIELDS: Partial<CatalogField>[] = [
  { path: ['model'], kind: 'text' },
  { path: ['model_context_window'], kind: 'number', integer: true },
  { path: ['tui', 'animations'], kind: 'switch', default: true },
  { path: ['mcp_servers'], kind: 'json' }
]

async function makeHome(files: Record<string, string>): Promise<string> {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'skill-ops-settings-'))
  homes.push(home)
  const all = { ...files }
  for (const [cli, fields] of [['claude', CLAUDE_FIELDS], ['codex', CODEX_FIELDS]] as const) {
    const version = (await installedCli(cli))?.version ?? '1.0.0'
    all[`.skill-ops/catalogs/${cli}-${version}-v1.json`] = JSON.stringify({ version, fields: fields.map((f) => ({ group: 'Test', ...f })) })
  }
  for (const [name, text] of Object.entries(all)) {
    await fs.mkdir(path.dirname(path.join(home, name)), { recursive: true })
    await fs.writeFile(path.join(home, name), text)
  }
  return home
}

async function failure(work: Promise<unknown>): Promise<string> {
  return work.then(
    () => 'no error',
    (error: Error) => error.message
  )
}

test('reads typed settings into fields', () => {
  const schema = interfaceToSchema(
    `export declare interface Settings {
    /**
     * Color theme
     */
    theme?: ('dark' | 'light') | string;
    tui?: 'default' | 'fullscreen';
    days?: number;
    voice?: { enabled?: boolean; mode?: 'hold' | 'tap'; };
    hosts?: { name: string; command?: [string, ...string[]]; }[];
    names?: string[];
    env?: { [k: string]: string; };
}
`,
    'Settings'
  )
  const fields = flatten(schema, () => false)
  assert.deepEqual(
    fields.map((f) => `${f.path.join('.')} ${f.kind}${f.open ? ' open' : ''}`),
    ['theme choice open', 'tui choice', 'days number', 'voice.enabled switch', 'voice.mode choice', 'hosts json', 'names list', 'env json']
  )
  assert.equal(fields[0].description, 'Color theme')
  const problem = (key: string, value: JsonValue) => {
    const field = fields.find((f) => f.path.join('.') === key)
    return field ? check(field, value) : 'no field'
  }
  assert.equal(problem('tui', 'fullscreen'), null)
  assert.equal(problem('tui', 'big'), 'Must be one of: default, fullscreen')
  assert.equal(problem('theme', 'custom:mine'), null)
  assert.equal(problem('hosts', [{ name: 'a', command: ['x'] }]), null)
  assert.equal(problem('hosts', [{ command: ['x'] }]), '[0].name: is missing')
  assert.equal(problem('env', { A: 1 }), 'A: must be string')
})

test('knows which names hold secrets', () => {
  const secret = ['ANTHROPIC_API_KEY', 'experimental_bearer_token', 'AWS_BEARER_TOKEN_BEDROCK', 'ANTHROPIC_CUSTOM_HEADERS', 'password']
  const plain = ['model_auto_compact_token_limit', 'apiKeyHelper', 'CLAUDE_CODE_API_KEY_HELPER_TTL_MS', 'MAX_THINKING_TOKENS', 'bearer_token_env_var', 'theme']
  assert.deepEqual(secret.filter((n) => !isSecretName(n)), [])
  assert.deepEqual(plain.filter(isSecretName), [])
})

test('hides secrets and gives each one back wherever it moves', () => {
  const original = {
    one: {
      url: 'wss://user:pw-123@x.test/mcp?key=xyz-1&page=2',
      headers: { 'X-Team': 'secret-team' },
      args: ['--api-key', 'first', '--fast', '--auth-token', 'second', '--token=third', 'bearer fourth'],
      env: { API_KEY: 'xyz-2', MODE: 'a' }
    }
  }
  const found: Hidden = new Map()
  const shown = hide(original, '', found) as typeof original
  assert.ok(!/xyz|secret-team|first|second|third|fourth|pw-123/.test(JSON.stringify(shown)))
  assert.ok(JSON.stringify(shown).includes('page=2'))
  assert.deepEqual(restore(shown, found), original)

  // Removing the first pair must not give its secret to the second flag.
  const edited = structuredClone(shown)
  edited.one.args = ['--verbose', ...edited.one.args.slice(3, 5)]
  assert.deepEqual((restore(edited, found) as typeof original).one.args, ['--verbose', '--auth-token', 'second'])
  assert.throws(() => restore('********000000', found), /Open it again/)
})

test('hides secrets inside config text and leaves the rest alone', () => {
  const toml = [
    '# api_key = "old-secret"',
    "note = 'it is # fine' # don't touch",
    '[mcp_servers.a]',
    'args = ["--api-key", "SYN_ARG"]',
    'env = { API_KEY = "SYN_ENV", MODE = "x" }',
    '[mcp_servers.a.http_headers]',
    'X-Internal = "SYN_HDR"',
    'long = """',
    'bearer SYN_LONG',
    '"""'
  ].join('\n')
  const shownToml = hideInSource(toml, 'toml', new Map())
  assert.ok(!/SYN_|old-secret/.test(shownToml), shownToml)
  assert.ok(shownToml.includes("note = 'it is # fine' # don't touch\n[mcp_servers.a]\n"))
  const json = '\uFEFF{\n  "env": { "ANTHROPIC_API_KEY": "SYN_\\"q" },\n  "a":   1\n}'
  const shownJson = hideInSource(json, 'json', new Map())
  assert.ok(!shownJson.includes('SYN_'))
  assert.ok(shownJson.endsWith('"a":   1\n}'))
  assert.throws(() => hideInSource('{ "API_KEY": "SYN', 'json', new Map()))
})

test('changes Claude settings and nothing else in the file', async () => {
  const before = '{\n    "theme": "dark",\n    "env": {\n        "MY_TOKEN": "abc"\n    },\n    "oldThing": 1,\n    "verbose": "yes"\n}'
  const home = await makeHome({ '.claude/settings.json': before, '.claude.json': '{"numStartups":3}' })
  const file = path.join(home, '.claude', 'settings.json')

  const loaded = await loadSettings(home, 'claude')
  assert.equal(loaded.fields.length, CLAUDE_FIELDS.length)
  assert.ok(!JSON.stringify(loaded.values).includes('abc'))
  assert.deepEqual(
    loaded.problems.map((p) => `${p.path.join('.')}: ${p.reason}`),
    ['oldThing: Not a setting in this version', 'verbose: Must be true or false']
  )
  assert.equal(settingsGroups(loaded)[0].title, 'Needs attention')
  assert.equal(searchSettings(loaded, 'idle compaction')[0].title, 'Idle compaction')

  const state = await saveSetting(home, 'claude', ['idleCompaction'], false)
  assert.equal(state.values.idleCompaction, false)
  assert.equal(await fs.readFile(file, 'utf8'), before.replace('"yes"\n}', '"yes",\n    "idleCompaction": false\n}'))

  assert.equal(await failure(saveSetting(home, 'claude', ['tui'], 'big')), 'Must be one of: default, fullscreen')
  assert.equal(await failure(saveSetting(home, 'claude', ['nope'], 1)), 'nope is not a setting in this version')

  await saveSetting(home, 'claude', ['voice', 'mode'], 'tap')
  await saveSetting(home, 'claude', ['voice', 'mode'], undefined)
  await saveSetting(home, 'claude', ['idleCompaction'], undefined)
  assert.equal(await fs.readFile(file, 'utf8'), before)

  await saveSetting(home, 'claude', ['copyOnSelect'], false)
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(home, '.claude.json'), 'utf8')), { numStartups: 3, copyOnSelect: false })
  await saveSwitch(home, { kind: 'plugin', cli: 'claude', name: 'a@b.c', value: 'off' })
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')).enabledPlugins, { 'a@b.c': false })
  const [folder] = await fs.readdir(path.join(home, '.skill-ops', 'backups', 'claude'))
  assert.ok((await fs.readdir(path.join(home, '.skill-ops', 'backups', 'claude', folder))).length >= 4)

  await fs.writeFile(file, '{ broken')
  assert.match(await failure(saveSetting(home, 'claude', ['verbose'], true)), /not valid JSON/)
  assert.equal(await fs.readFile(file, 'utf8'), '{ broken')
})

test('changes Codex settings through Codex, keeping comments', async () => {
  if (!(await installedCli('codex'))) return
  const before = '# mine\nmodel = "gpt-6-sol" # keep\n\n[mcp_servers.a]\ncommand = "x"\n'
  const home = await makeHome({ '.codex/config.toml': before })
  const text = () => fs.readFile(path.join(home, '.codex', 'config.toml'), 'utf8')

  const state = await saveSetting(home, 'codex', ['tui', 'animations'], false)
  assert.equal(state.values['tui.animations'], false)
  assert.match(await text(), /# mine\nmodel = "gpt-6-sol" # keep[\s\S]*animations = false/)
  assert.match(await failure(saveSetting(home, 'codex', ['model_context_window'], 1.5)), /whole number/)
  await saveSwitch(home, { kind: 'mcp', cli: 'codex', name: 'a', value: 'off' })
  assert.match(await text(), /command = "x"\nenabled = false/)
})

test('keeps byte order mark, line endings and large numbers in JSON', async () => {
  const before = '\uFEFF{\r\n\t"big": 12345678901234567890,\r\n\t"verbose": true,\r\n\t"list": [1,2]\r\n}\r\n'
  const home = await makeHome({ '.claude/settings.json': before })
  const file = path.join(home, '.claude', 'settings.json')
  await saveSetting(home, 'claude', ['verbose'], false)
  assert.equal(await fs.readFile(file, 'utf8'), before.replace('true', 'false'))
  await saveSetting(home, 'claude', ['permissions', 'defaultMode'], 'plan')
  await saveSetting(home, 'claude', ['permissions', 'defaultMode'], undefined)
  await saveSetting(home, 'claude', ['verbose'], true)
  assert.equal(await fs.readFile(file, 'utf8'), before)

  // New entries look like the rest of the file: in a group, in an empty file, in a one-line file.
  await saveSetting(home, 'claude', ['sandbox', 'network', 'allowLocalBinding'], true)
  assert.ok((await fs.readFile(file, 'utf8')).endsWith('"list": [1,2],\r\n\t"sandbox": {\r\n\t\t"network": {\r\n\t\t\t"allowLocalBinding": true\r\n\t\t}\r\n\t}\r\n}\r\n'))
  await fs.rm(file)
  await saveSetting(home, 'claude', ['verbose'], true)
  assert.equal(await fs.readFile(file, 'utf8'), '{\n  "verbose": true\n}\n')
  await fs.writeFile(file, '{"verbose":true}')
  await saveSetting(home, 'claude', ['tui'], 'fullscreen')
  assert.equal(await fs.readFile(file, 'utf8'), '{"verbose":true,"tui": "fullscreen"}')
})

test('never removes a value that stands where a group belongs', async () => {
  const home = await makeHome({ '.claude/settings.json': '{"sandbox":false}' })
  const file = path.join(home, '.claude', 'settings.json')
  await saveSetting(home, 'claude', ['sandbox', 'enabled'], undefined)
  assert.match(await failure(saveSetting(home, 'claude', ['sandbox', 'enabled'], true)), /holds something else/)
  assert.equal(await fs.readFile(file, 'utf8'), '{"sandbox":false}')
})

test('merges list edits with changes made elsewhere and refuses the rest', async () => {
  const home = await makeHome({ '.claude/settings.json': '{"permissions":{"allow":["A","B","FROM_CLI"]},"hooks":{"Stop":[]}}' })
  const file = path.join(home, '.claude', 'settings.json')
  const read = async () => JSON.parse(await fs.readFile(file, 'utf8'))
  await saveSetting(home, 'claude', ['permissions', 'allow'], ['A', 'MINE'], { value: ['A', 'B'] })
  assert.deepEqual((await read()).permissions.allow, ['A', 'FROM_CLI', 'MINE'])
  assert.match(await failure(saveSetting(home, 'claude', ['hooks'], {}, {})), /changed somewhere else/)
  assert.match(await failure(saveSetting(home, 'claude', ['permissions', 'allow'], undefined, { value: ['A'] })), /changed somewhere else/)
  assert.deepEqual((await read()).hooks, { Stop: [] })
})

test('refuses values the documentation rules out', async () => {
  const home = await makeHome({ '.claude/settings.json': '{}' })
  const save = (at: string[], value: JsonValue) => failure(saveSetting(home, 'claude', at, value))
  assert.equal(await save(['cleanupPeriodDays'], -5), 'Must be at least 1')
  assert.equal(await save(['cleanupPeriodDays'], 1.5), 'Must be a whole number')
  assert.match(await save(['tui'], null), /Must be one of/)
  assert.match(await save(['tui'], {}), /Must be one of/)
  assert.equal(await save(['permissions', 'allow'], 'Bash'), 'Must be a list of text')
  assert.equal(await save(['cleanupPeriodDays'], 7), 'no error')
})

test('finds the secret behind a tag of a setting', async () => {
  const home = await makeHome({ '.claude/settings.json': '{"env":{"ANTHROPIC_API_KEY":"SYN_KEY"}}' })
  const { values } = await loadSettings(home, 'claude')
  const tag = String(values['env.ANTHROPIC_API_KEY'])
  assert.match(tag, /^\*{8}[0-9a-f]{6}$/)
  assert.equal((await settingSecrets(home, 'claude', 'env.ANTHROPIC_API_KEY')).get(tag), 'SYN_KEY')
})

test('ignores notices Codex prints between its answers', async () => {
  const home = await makeHome({
    'fake.mjs': `console.log('NOTICE: not JSON')
let text = ''
process.stdin.on('data', (d) => {
  text += d
  for (let i; (i = text.indexOf('\\n')) >= 0; text = text.slice(i + 1)) {
    const { id } = JSON.parse(text.slice(0, i))
    if (id) console.log('another notice\\n' + JSON.stringify({ id, result: { ok: true } }))
  }
})`
  })
  // The app server is started as "<program> app-server", so a script of that name stands in.
  await fs.rename(path.join(home, 'fake.mjs'), path.join(home, 'app-server'))
  const cwd = process.cwd()
  process.chdir(home)
  try {
    assert.deepEqual(await withCodex(process.execPath, home, (call) => call('x', {})), { ok: true })
  } finally {
    process.chdir(cwd)
  }
})

test('a linked Codex skill can be turned off and on again', async () => {
  if (!(await installedCli('codex'))) return
  const home = await fs.realpath(
    await makeHome({
      '.agents/skills/shared/SKILL.md': '---\nname: shared\n---\nx',
      '.codex/config.toml': '[mcp_servers."my.srv"]\ncommand = "x"\nenabled = false # off\n[mcp_servers."my.srv".http_headers]\nA = "b"\n'
    })
  )
  await fs.mkdir(path.join(home, '.codex', 'skills'))
  await fs.symlink(path.join(home, '.agents', 'skills', 'shared'), path.join(home, '.codex', 'skills', 'shared'), 'junction')
  const scan = async () => (await scanLocalHub({ homeOverride: home, showOrcaBots: false })).scopes.codex
  const first = await scan()
  assert.deepEqual(first.extensions.map((e) => [e.name, e.enabled]), [['my.srv', false]])
  const name = first.customSkills[0].skillMdPath ?? ''
  assert.equal(first.customSkills[0].use, 'on')
  await saveSwitch(home, { kind: 'skill', cli: 'codex', name, value: 'off' })
  assert.equal((await scan()).customSkills[0].use, 'off')
  await saveSwitch(home, { kind: 'skill', cli: 'codex', name, value: 'on' })
  assert.equal((await scan()).customSkills[0].use, 'on')
})

test('says why a command failed', async () => {
  const { code, stderr } = await run(process.execPath, ['-e', 'console.error("no such model"); process.exit(3)'])
  assert.equal(code, 3)
  assert.equal(stderr.trim(), 'no such model')
})

test('Codex profiles apply optional models, inherit new defaults and reject unusable imports', async () => {
  if (!(await installedCli('codex'))) return
  const home = await makeHome({
    '.codex/config.toml': '# keep\nmodel = "gpt-6-sol"\n[mcp_servers.example]\ncommand = "example"\n',
    '.codex/skills/research/SKILL.md': '---\nname: research\ndescription: Test\n---\n'
  })
  const scan = () => scanLocalHub({ homeOverride: home, showOrcaBots: false, workspaces: [] })
  const change = async (action: import('../protocol.ts').ProfileAction) => {
    const shown = (await profileSummaries(home))!.codex!.revision
    await changeProfile(await scan(), 'codex', shown, action)
  }
  const model = async () => (await loadSettings(home, 'codex')).values.model
  await change({ kind: 'create', from: 'Default', name: 'ML', model: 'gpt-6.3-astra' })
  assert.equal(await model(), 'gpt-6.3-astra')
  await editWithProfile(home, 'codex', scan, { kind: 'mcp', name: 'example' }, () =>
    saveSwitch(home, { cli: 'codex', kind: 'mcp', name: 'example', value: 'off' }))
  const skill = (await scan()).scopes.codex.customSkills.find((s) => s.name === 'research')!
  await editWithProfile(home, 'codex', scan, { kind: 'skill', name: skill.name }, () =>
    saveSwitch(home, { cli: 'codex', kind: 'skill', name: skill.name, skillPath: skill.path, value: 'off' }))
  await editWithProfile(home, 'codex', scan, 'setting:model_context_window', () =>
    saveSetting(home, 'codex', ['model_context_window'], 200000))
  await change({ kind: 'create', from: 'Default', name: 'SWE' })
  assert.equal(await model(), 'gpt-6-sol')
  assert.equal((await loadSettings(home, 'codex')).values.model_context_window, undefined)
  assert.equal((await scan()).scopes.codex.extensions[0].enabled, true)
  assert.equal((await scan()).scopes.codex.customSkills[0].activation?.state, 'on')
  await change({ kind: 'activate', name: 'Default' })
  await saveSetting(home, 'codex', ['model'], 'gpt-6.2-sol')
  await change({ kind: 'activate', name: 'ML' })
  assert.equal((await scan()).scopes.codex.extensions[0].enabled, false)
  assert.equal((await loadSettings(home, 'codex')).values.model_context_window, 200000)
  // Restore the model and server first, then reject the bad window and roll both back.
  const text = JSON.stringify({ version: 1, cli: 'codex', values: {
    'setting:model_context_window': { value: 1.5 }
  } })
  await assert.rejects(change({ kind: 'import', name: 'Broken', text }), /whole number/)
  assert.equal((await profileSummaries(home))!.codex!.active, 'ML')
  assert.equal((await scan()).scopes.codex.customSkills[0].activation?.state, 'off')
  assert.equal(await model(), 'gpt-6.3-astra')
  assert.equal((await scan()).scopes.codex.extensions[0].enabled, false)
  await change({ kind: 'activate', name: 'SWE' })
  assert.equal(await model(), 'gpt-6.2-sol')
  assert.match(await fs.readFile(path.join(home, '.codex/config.toml'), 'utf8'), /# keep/)
})

test('a failed post-edit scan restores the previous file and leaves profile storage intact', async () => {
  const home = await makeHome({ '.claude/CLAUDE.md': 'Original' })
  const scan = () => scanLocalHub({ homeOverride: home, showOrcaBots: false, workspaces: [] })
  const shown = (await profileSummaries(home))!.claude!.revision
  await changeProfile(await scan(), 'claude', shown, { kind: 'create', name: 'One', from: 'Default' })
  const revision = (await profileSummaries(home))!.claude!.revision
  const file = path.join(home, '.claude/CLAUDE.md')
  let edited = false
  const unstable = async () => {
    if (edited) throw new Error('Scan failed')
    return scan()
  }
  await assert.rejects(editWithProfile(home, 'claude', unstable, 'file:.claude/CLAUDE.md', async () => {
    await fs.writeFile(file, 'Changed')
    edited = true
  }), /Scan failed/)
  assert.equal(await fs.readFile(file, 'utf8'), 'Original')
  assert.equal((await profileSummaries(home))!.claude!.revision, revision)
})
