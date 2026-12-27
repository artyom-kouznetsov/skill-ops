import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import { composeInstructions } from './instructions.ts'
import {
  builtInGroups,
  isScopeVisible,
  profileControlRows,
  scopeGroups,
  searchGroups,
  skillGroups,
  visibleScopes,
  type Group
} from './panel/view-model.ts'
import * as main from './worker.ts'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) await fs.rm(dir, { recursive: true, force: true })
  }
})

async function makeFixtureHome(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'skill-ops-test-'))
  tempDirs.push(root)

  // Shared .agents
  await fs.mkdir(path.join(root, '.agents', 'skills', 'orca-cli'), { recursive: true })
  await fs.writeFile(
    path.join(root, '.agents', 'skills', 'orca-cli', 'SKILL.md'),
    '---\nname: orca-cli\ndescription: Operate Orca CLI.\n---\n# Orca CLI\n'
  )

  // Claude
  await fs.mkdir(path.join(root, '.claude', 'skills', 'clear-writing', 'references'), {
    recursive: true
  })
  await fs.writeFile(
    path.join(root, '.claude', 'CLAUDE.md'),
    '# Global Instructions\n\nKeep answers concise.\n'
  )
  await fs.writeFile(
    path.join(root, '.claude', 'settings.json'),
    JSON.stringify({
      theme: 'dark',
      autoCompactEnabled: true,
      apiKey: 'sk-ant-secret-value',
      enabledPlugins: { 'codex@openai-codex': true }
    })
  )
  await fs.writeFile(
    path.join(root, '.claude', 'skills', 'clear-writing', 'SKILL.md'),
    '---\nname: clear-writing\ndescription: Personal writing style skill.\n---\n# Clear Writing\n'
  )
  await fs.writeFile(
    path.join(root, '.claude', 'skills', 'clear-writing', 'references', 'language.md'),
    '# Language Rules\n'
  )

  // Codex (empty AGENTS.md + config.toml with secret bearer token)
  await fs.mkdir(path.join(root, '.codex', 'rules'), { recursive: true })
  await fs.writeFile(path.join(root, '.codex', 'AGENTS.md'), '')
  await fs.writeFile(
    path.join(root, '.codex', 'config.toml'),
    [
      'model = "gpt-6.2-sol"',
      'model_reasoning_effort = "low"',
      '[mcp_servers.node_repl]',
      'command = "node_repl.exe"',
      '[mcp_servers.remote]',
      'url = "https://user:pw@example.com/mcp?api_key=super-secret-token"',
      '[model_providers.custom]',
      'experimental_bearer_token = "super-secret-token"',
      '[plugins."browser@openai-bundled"]',
      'enabled = true'
    ].join('\n')
  )
  await fs.writeFile(
    path.join(root, '.codex', 'rules', 'default.rules'),
    'prefix_rule(pattern=["Get-Content"], decision="allow")\n'
  )

  // AGY / Gemini
  await fs.mkdir(path.join(root, '.gemini', 'config'), { recursive: true })
  await fs.writeFile(
    path.join(root, '.gemini', 'config', 'config.json'),
    JSON.stringify({ plugins: { swarm: { enabled: true } }, userSettings: { voiceName: 'Fola' } })
  )
  await fs.writeFile(path.join(root, '.gemini', 'config', 'mcp_config.json'), '')

  // Orca Bots
  await fs.mkdir(path.join(root, '.orca', 'bots', 'book', 'skills', 'keep-cache'), {
    recursive: true
  })
  await fs.writeFile(path.join(root, '.orca', 'bots', 'book', 'AGENTS.md'), '# Writer\n')
  await fs.writeFile(path.join(root, '.orca', 'bots', 'book', 'SOUL.md'), '# Book\n')
  await fs.writeFile(
    path.join(root, '.orca', 'bots', 'book', 'skills', 'keep-cache', 'SKILL.md'),
    '---\nname: keep-cache\ndescription: Keep cache warm.\n---\n'
  )
  await fs.writeFile(path.join(root, '.orca', 'bots', 'book', 'bot.json'), '{"name":"Writing Expert"}')

  return root
}

test('scans all scopes, builds skill matrix, redacts secrets, and lists skill files', async () => {
  const home = await makeFixtureHome()
  const host = mockHost({
    settings: { homeOverride: home, showOrcaBots: true }
  })
  const worker = await mountWorker(main, { host })

  const snap = await worker.request('hub.snapshot')
  assert.equal(snap.scopes.claude.instructions[0]?.status, 'present')
  assert.equal(snap.scopes.codex.instructions[0]?.status, 'empty')
  assert.equal(snap.scopes.agy.instructions[0]?.status, 'missing')
  assert.equal(snap.scopes.claude.customSkills.length, 1)
  assert.equal(snap.scopes.claude.customSkills[0]?.name, 'clear-writing')
  assert.equal(snap.skillMatrix.length, 1)
  assert.equal(snap.skillMatrix[0]?.claude, 'real')
  assert.equal(snap.skillMatrix[0]?.codex, 'missing')
  assert.equal(snap.bots.length, 1)
  assert.equal(snap.bots[0]?.skills[0]?.name, 'keep-cache')

  // Sensitive TOML and JSON values must be redacted
  const tomlPreview = await worker.request('hub.readFile', {
    path: path.join(home, '.codex', 'config.toml')
  })
  assert.equal(tomlPreview.redacted, true)
  assert.ok(!tomlPreview.content.includes('super-secret-token'))
  assert.ok(!tomlPreview.content.includes('user:pw'))
  assert.ok(tomlPreview.content.includes('********'))

  const jsonPreview = await worker.request('hub.readFile', {
    path: path.join(home, '.claude', 'settings.json')
  })
  assert.equal(jsonPreview.redacted, true)
  assert.ok(!jsonPreview.content.includes('sk-ant-secret-value'))

  // Skill file tree
  const files = await worker.request('hub.listSkillFiles', {
    skillPath: path.join(home, '.claude', 'skills', 'clear-writing')
  })
  assert.ok(files.defaultFilePath?.endsWith('SKILL.md'))
  assert.ok(files.nodes.some((n) => n.label === 'references'))

  // Path outside allowed roots is rejected
  const outside = await worker.request('hub.readFile', {
    path: path.join(home, 'secret-outside.txt')
  })
  assert.ok(outside.error?.includes('Access denied'))

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

/** One line per row, the way the panel reads. */
test('Claude plugin skills use their namespace and only follow enabled installs inside the plugin directory', async () => {
  const home = await makeFixtureHome()
  const plugins = path.join(home, '.claude/plugins')
  const installPath = path.join(plugins, 'cache/demo/tools/1')
  const dir = path.join(installPath, 'skills/clear-writing')
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(dir, 'SKILL.md'), '# Plugin skill')
  await fs.writeFile(path.join(plugins, 'installed_plugins.json'), JSON.stringify({
    plugins: {
      'tools@demo': [{ installPath }],
      'outside@demo': [{ installPath: path.join(home, '.claude') }]
    }
  }))
  const settings = path.join(home, '.claude/settings.json')
  await fs.writeFile(settings, JSON.stringify({ enabledPlugins: { 'tools@demo': true } }))
  const worker = await mountWorker(main, { host: mockHost({ settings: { homeOverride: home } }) })
  const snap = await worker.request('hub.snapshot')
  const name = 'tools:clear-writing'
  const skills = snap.scopes.claude.customSkills
  assert.deepEqual(skills.map((s) => s.name), ['clear-writing', name])
  assert.equal(skills[1].sourceLabel, 'Plugin · tools')
  assert.ok(lines(searchGroups(snap, 'clear-writing')).some((line) => line.includes(name)))
  await worker.request('hub.switch', { home, cli: 'claude', kind: 'skill', name, value: 'off' })
  assert.deepEqual(JSON.parse(await fs.readFile(settings, 'utf8')).skillOverrides, { [name]: 'off' })
  const off = await worker.request('hub.switch', {
    home, cli: 'claude', kind: 'plugin', name: 'tools@demo', value: 'off'
  })
  assert.deepEqual(off.scopes.claude.customSkills.map((s) => s.name), ['clear-writing'])
  await worker.deactivate()
})

test('shared links do not add a Claude source in other tabs, and settings use the selected home', async () => {
  const home = await makeFixtureHome()
  const shared = path.join(home, '.agents/skills/shared-test')
  await fs.mkdir(shared, { recursive: true })
  await fs.writeFile(path.join(shared, 'SKILL.md'), '# Shared test')
  await fs.symlink(shared, path.join(home, '.claude/skills/shared-test'), 'junction')
  await fs.mkdir(path.join(home, '.dsh'))
  const settings = path.join(home, '.gemini/antigravity-cli/settings.json')
  await fs.mkdir(path.dirname(settings), { recursive: true })
  await fs.writeFile(settings, '{"apiKey":"never-render-this"}')
  const worker = await mountWorker(main, { host: mockHost({ settings: { homeOverride: home } }) })
  const snap = await worker.request('hub.snapshot')
  for (const id of ['agy', 'dsh', 'shared'] as const) {
    assert.ok(lines(scopeGroups(snap, id)).includes('  shared-test'))
  }
  assert.ok(!lines(searchGroups(snap, 'shared-test')).some((line) => line.includes('Claude, Shared')))
  const item = snap.scopes.shared.customSkills.find((s) => s.name === 'shared-test')!
  assert.ok(lines(skillGroups(snap, item, [])).includes('  Claude Linked'))
  assert.ok(snap.scopes.dsh.runtimeNote?.includes(path.join(home, '.dsh/cordis.patch.yml')))
  const row = scopeGroups(snap, 'agy').find((g) => g.title === 'Config')?.rows.find((r) => r.title === 'settings.json')
  assert.ok(row?.page?.kind === 'file' && row.page.path === settings && row.page.redact)
  const preview = await worker.request('hub.readFile', { path: settings, redact: true })
  assert.ok(!JSON.stringify(preview).includes('never-render-this'))
  await worker.deactivate()
})

function lines(groups: Group[]): string[] {
  return groups.flatMap((g) => [
    g.title,
    ...g.rows.map((r) => `  ${r.title} ${r.value ?? ''}`.trimEnd())
  ])
}

test('turns a scan into short rows, without empty groups or secrets', async () => {
  const home = await makeFixtureHome()
  const worker = await mountWorker(main, {
    host: mockHost({ settings: { homeOverride: home, showOrcaBots: true } })
  })
  const snap = await worker.request('hub.snapshot')

  const agy = lines(scopeGroups(snap, 'agy'))
  assert.deepEqual(agy.slice(0, 8), [
    'Settings',
    '  All settings',
    'Instructions',
    '  GEMINI.md Not set',
    'Skills',
    '  Built-in 1',
    'Plugins',
    '  swarm On'
  ])
  assert.ok(agy.includes('Config'))
  assert.equal(agy.at(-1), '  mcp_config.json Empty')

  const claude = lines(scopeGroups(snap, 'claude'))
  assert.ok(claude.includes('  clear-writing Claude only'))
  assert.ok(claude.includes('  codex On'))

  const codex = scopeGroups(snap, 'codex')
  assert.ok(lines(codex).includes('  AGENTS.md Empty'))
  assert.ok(lines(codex).some((l) => l.startsWith('  default.rules ')))
  assert.ok(!JSON.stringify(snap).includes('super-secret-token'))
  assert.ok(!JSON.stringify(snap).includes('user:pw'))

  assert.deepEqual(lines(scopeGroups(snap, 'shared')), ['Skills', '  Built-in 1'])
  assert.deepEqual(lines(builtInGroups(snap, 'shared')), ['Skills', '  orca-cli Orca'])
  assert.deepEqual(lines(scopeGroups(snap, 'bots')), ['Bots', '  Writing Expert'])
  assert.deepEqual(lines(searchGroups(snap, 'CACHE')), ['Bots', '  keep-cache Writing Expert'])
  assert.deepEqual(searchGroups(snap, 'no such thing'), [])

  const skill = snap.scopes.claude.customSkills[0]
  const { nodes } = await worker.request('hub.listSkillFiles', { skillPath: skill.path })
  const detail = lines(skillGroups(snap, skill, nodes)).filter((l) => !l.includes('settings.json'))
  assert.ok(detail.includes('Skill'))
  assert.ok(detail.includes('  Enabled'))
  assert.ok(detail.includes('  Invocation'))
  assert.ok(detail.includes('Available in'))
  assert.ok(detail.includes('  Claude Yes'))
  assert.ok(detail.includes('  Codex No'))
  assert.ok(detail.includes('  AGY No'))
  assert.ok(detail.includes('  Shared No'))
  assert.ok(detail.includes('  references 1 file'))
  await worker.deactivate()
})

test('persists provider visibility preferences, filters views cleanly, and restores defaults', async () => {
  const home = await makeFixtureHome()
  await fs.mkdir(path.join(home, '.agents', 'skills', 'shared-tool'), { recursive: true })
  await fs.writeFile(
    path.join(home, '.agents', 'skills', 'shared-tool', 'SKILL.md'),
    '---\nname: shared-tool\ndescription: Shared across agents\n---\n'
  )

  const sharedSettings: Record<string, unknown> = { homeOverride: home, showOrcaBots: true }
  const host = mockHost({ settings: sharedSettings as Record<string, never> })
  let worker = await mountWorker(main, { host })

  const next = await worker.request('hub.setVisibility', { claude: false, bots: false })
  assert.deepEqual(visibleScopes(next), ['codex', 'agy', 'dsh', 'shared'])
  assert.equal(isScopeVisible(next, 'claude'), false)
  assert.equal(host.data().settings.showClaude, false)
  assert.equal(host.data().settings.showOrcaBots, false)
  // Claude-specific content is excluded from search while shared skills remain visible
  assert.deepEqual(searchGroups(next, 'clear-writing'), [])
  assert.ok(searchGroups(next, 'shared-tool').some((g) => g.title === 'Shared'))
  await worker.deactivate()

  // Simulate app restart with persisted host settings
  worker = await mountWorker(main, { host: mockHost({ settings: host.data().settings as Record<string, never> }) })
  const afterRestart = await worker.request('hub.snapshot')
  assert.deepEqual(visibleScopes(afterRestart), ['codex', 'agy', 'dsh', 'shared'])

  const restored = await worker.request('hub.setVisibility', {
    claude: true,
    codex: true,
    agy: true,
    dsh: true,
    shared: true,
    bots: true
  })
  assert.deepEqual(visibleScopes(restored), ['claude', 'codex', 'agy', 'dsh', 'shared', 'bots'])
  assert.ok(searchGroups(restored, 'clear-writing').some((g) => g.title === 'Claude'))
  await worker.deactivate()
})

test('discovers project skills, toggles them globally without touching project configs, and refreshes on external edits', async () => {
  const home = await makeFixtureHome()
  const project = await fs.mkdtemp(path.join(os.tmpdir(), 'skill-ops-proj-'))
  tempDirs.push(project)

  const projSkillMd = path.join(project, '.agents', 'skills', 'repo-helper', 'SKILL.md')
  await fs.mkdir(path.dirname(projSkillMd), { recursive: true })
  await fs.writeFile(projSkillMd, '---\nname: repo-helper\ndescription: Project helper\n---\nBody\n')

  const teamSkillMd = path.join(project, 'tools', 'skills', 'team-skill', 'SKILL.md')
  await fs.mkdir(path.dirname(teamSkillMd), { recursive: true })
  await fs.writeFile(teamSkillMd, '---\nname: team-skill\ndescription: Team shared entry\n---\n')
  const projectManifest = path.join(project, '.agents', 'skills.json')
  const projectManifestBefore = JSON.stringify({ entries: [{ path: 'tools/skills' }] })
  await fs.writeFile(projectManifest, projectManifestBefore)

  const claudeProjMd = path.join(project, '.claude', 'skills', 'claude-local', 'SKILL.md')
  await fs.mkdir(path.dirname(claudeProjMd), { recursive: true })
  await fs.writeFile(claudeProjMd, '---\nname: claude-local\ndescription: Claude project skill\n---\n')

  const host = mockHost({
    settings: { homeOverride: home, showOrcaBots: false },
    results: {
      'workspace.list': {
        workspaces: [{ id: 'w1', kind: 'folder', name: 'my-repo', path: project, branch: 'main', hostId: 'local' }],
        truncated: false
      },
      'workspace.readContext': { workspaceId: 'w1', branch: 'main', displayName: 'my-repo', terminals: [] }
    }
  })

  const worker = await mountWorker(main, { host })
  const snap = await worker.request('hub.snapshot')

  const assertStrictJson = (val: unknown, trace = 'root'): void => {
    if (val === null || typeof val === 'string' || typeof val === 'boolean') return
    if (typeof val === 'number') {
      assert.ok(Number.isFinite(val), `${trace} must be finite`)
      return
    }
    if (Array.isArray(val)) {
      val.forEach((item, idx) => {
        assert.notEqual(item, undefined, `${trace}[${idx}] must not be undefined`)
        assertStrictJson(item, `${trace}[${idx}]`)
      })
      return
    }
    assert.equal(typeof val, 'object', `${trace} must be plain JSON`)
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      assert.notEqual(v, undefined, `${trace}.${k} must not be undefined`)
      assertStrictJson(v, `${trace}.${k}`)
    }
  }
  assertStrictJson(snap)

  const agyProj = snap.scopes.agy.projectSkills?.find((s) => s.name === 'repo-helper')
  assert.ok(agyProj)
  assert.equal(agyProj.activation?.state, 'on')
  assert.equal(agyProj.projectName, 'my-repo')
  const teamProj = snap.scopes.agy.projectSkills?.find((s) => s.name === 'team-skill')
  assert.ok(teamProj)
  assert.equal(teamProj.activation?.state, 'on')
  assert.equal(teamProj.projectPath, project)
  const codexProj = snap.scopes.codex.projectSkills?.find((s) => s.name === 'repo-helper')
  assert.ok(codexProj)
  assert.equal(codexProj.activation?.state, 'on')

  // Toggling project skill writes global ~/.gemini/config/skills.json and never edits project .agents/skills.json
  const disabled = await worker.request('hub.switch', {
    home,
    kind: 'skill',
    cli: 'agy',
    name: 'repo-helper',
    value: 'off',
    skillPath: agyProj.path,
    projectPath: project
  })
  assertStrictJson(disabled)
  assert.equal(disabled.scopes.agy.projectSkills?.find((s) => s.name === 'repo-helper')?.activation?.state, 'off')
  assert.equal(await fs.readFile(projectManifest, 'utf8'), projectManifestBefore)
  const globalSkillsJson = JSON.parse(
    await fs.readFile(path.join(home, '.gemini', 'config', 'skills.json'), 'utf8')
  ) as { exclude?: string[] }
  assert.ok(globalSkillsJson.exclude?.some((p) => p.includes('repo-helper')))

  // Toggling a skill declared through project .agents/skills.json entries writes global skills.json too
  const teamPreview = await worker.request('hub.readFile', { path: teamSkillMd })
  assert.equal(teamPreview.exists, true)
  assert.ok(teamPreview.content.includes('Team shared entry'))
  const teamOff = await worker.request('hub.switch', {
    home,
    kind: 'skill',
    cli: 'agy',
    name: 'team-skill',
    value: 'off',
    skillPath: teamProj.path,
    projectPath: project
  })
  assert.equal(teamOff.scopes.agy.projectSkills?.find((s) => s.name === 'team-skill')?.activation?.state, 'off')
  assert.equal(await fs.readFile(projectManifest, 'utf8'), projectManifestBefore)
  const teamOn = await worker.request('hub.switch', {
    home,
    kind: 'skill',
    cli: 'agy',
    name: 'team-skill',
    value: 'on',
    skillPath: teamProj.path,
    projectPath: project
  })
  assert.equal(teamOn.scopes.agy.projectSkills?.find((s) => s.name === 'team-skill')?.activation?.state, 'on')

  // Toggling Claude project skill writes global ~/.claude/settings.json without creating project settings.local.json
  const claudeOff = await worker.request('hub.switch', {
    home,
    kind: 'skill',
    cli: 'claude',
    name: 'claude-local',
    value: 'off',
    projectPath: project
  })
  assert.equal(claudeOff.scopes.claude.projectSkills?.find((s) => s.name === 'claude-local')?.activation?.state, 'off')
  assert.equal(
    await fs.stat(path.join(project, '.claude', 'settings.local.json')).then(() => true, () => false),
    false
  )

  // Project SKILL.md must remain untouched
  assert.equal(
    await fs.readFile(projSkillMd, 'utf8'),
    '---\nname: repo-helper\ndescription: Project helper\n---\nBody\n'
  )

  // Can also read project skill SKILL.md via safe preview
  const preview = await worker.request('hub.readFile', { path: projSkillMd })
  assertStrictJson(preview)
  assert.equal(preview.exists, true)
  assert.ok(preview.content.includes('Project helper'))

  // External config edit reflects when refreshed
  await fs.writeFile(
    path.join(home, '.claude', 'settings.json'),
    JSON.stringify({ theme: 'dark', skillOverrides: { 'clear-writing': 'off' } })
  )
  await new Promise((r) => setTimeout(r, 450))
  const refreshed = await worker.request('hub.snapshot')
  assert.equal(refreshed.scopes.claude.customSkills[0]?.activation?.state, 'off')
  await worker.deactivate()
})

test('named profiles isolate skill, plugin and instruction edits and survive a restart', async () => {
  const home = await makeFixtureHome()
  const host = mockHost({ settings: { homeOverride: home, showOrcaBots: false } })
  let worker = await mountWorker(main, { host })
  let snap = await worker.request('hub.snapshot')
  const cli = 'claude'
  const state = () => snap.profiles!.claude!
  const change = async (action: import('./protocol.ts').ProfileAction) => {
    snap = await worker.request('profiles.change', { home, cli, action, shown: state().revision })
  }
  const first = state().revision
  assert.deepEqual(state().names, ['Default'])
  await change({ kind: 'create', name: 'Research', from: 'Default' })
  await assert.rejects(worker.request('profiles.change', {
    home, cli, action: { kind: 'delete', name: 'Research' }, shown: first
  }), /changed/)
  await assert.rejects(change({ kind: 'create', name: ' research ', from: 'Default' }), /taken/)
  const instruction = path.join(home, '.claude', 'CLAUDE.md')
  const original = await fs.readFile(instruction, 'utf8')
  await worker.request('hub.saveFile', { home, path: instruction, before: original, after: 'Research instructions' })
  await worker.request('hub.switch', { home, cli, kind: 'skill', name: 'clear-writing', value: 'off' })
  snap = await worker.request('hub.switch', { home, cli, kind: 'plugin', name: 'codex@openai-codex', value: 'off' })
  assert.equal(state().overrides.length, 3)
  assert.equal(snap.profiles?.codex?.active, 'Default')
  const exported = await worker.request('profiles.export', { home, cli, shown: state().revision })
  assert.ok(!exported.includes('Research instructions') && !exported.includes('sk-ant-secret-value'))
  await change({ kind: 'create', from: 'Research', name: 'Copy' })
  await change({ kind: 'rename', name: 'Writing' })
  await change({ kind: 'inherit', key: 'skill:clear-writing' })
  assert.equal(snap.scopes.claude.customSkills[0].activation?.state, 'on')
  await worker.deactivate()
  worker = await mountWorker(main, { host })
  snap = await worker.request('hub.snapshot')
  assert.equal(state().active, 'Writing')
  await change({ kind: 'delete', name: 'Writing' })
  assert.equal(state().active, 'Default')
  assert.equal(await fs.readFile(instruction, 'utf8'), original)
  assert.equal(snap.scopes.claude.extensions.find((e) => e.kind === 'plugin')?.enabled, true)
  await change({ kind: 'import', name: 'Portable', text: exported })
  assert.equal(snap.scopes.claude.customSkills[0].activation?.state, 'off')
  assert.equal(await fs.readFile(instruction, 'utf8'), original)
  await change({ kind: 'activate', name: 'Research' })
  assert.equal(await fs.readFile(instruction, 'utf8'), 'Research instructions')
  await change({ kind: 'activate', name: 'Default' })
  assert.equal(snap.scopes.claude.customSkills[0].activation?.state, 'on')
  assert.match(await fs.readFile(path.join(home, '.claude/settings.json'), 'utf8'), /sk-ant-secret-value/)
  await worker.deactivate()
})

test('AGY and DeepSeek can independently switch the same shared skill', async () => {
  const home = await makeFixtureHome()
  await fs.mkdir(path.join(home, '.dsh'))
  const folder = path.join(home, '.agents', 'skills', 'shared-tool')
  await fs.mkdir(folder)
  await fs.writeFile(path.join(folder, 'SKILL.md'), '---\nname: shared-tool\ndescription: Test\n---\n')
  const worker = await mountWorker(main, { host: mockHost({ settings: { homeOverride: home } }) })
  let snap = await worker.request('hub.snapshot')
  const change = async (cli: 'agy' | 'dsh', action: import('./protocol.ts').ProfileAction) => {
    const shown = snap.profiles![cli]!.revision
    snap = await worker.request('profiles.change', { home, cli, action, shown })
  }
  const state = (cli: 'agy' | 'dsh') =>
    snap.scopes[cli].customSkills.find((sk) => sk.name === 'shared-tool')?.activation?.state
  for (const cli of ['agy', 'dsh'] as const) {
    await change(cli, { kind: 'create', name: 'Minimal', from: 'Default' })
    const skill = snap.scopes.shared.customSkills.find((sk) => sk.name === 'shared-tool')!
    const target = skill.activation!.targets!.find((t) => t.cli === cli)!
    snap = await worker.request('hub.switch', {
      cli: 'shared', home, name: skill.name, kind: 'skill', value: 'off', skillPath: skill.path, targetId: target.id
    })
    assert.equal(state(cli), 'off')
  }
  await change('dsh', { kind: 'activate', name: 'Default' })
  assert.equal(state('dsh'), 'on')
  assert.equal(state('agy'), 'off')
  await change('agy', { kind: 'activate', name: 'Default' })
  assert.equal(state('agy'), 'on')
  await change('dsh', { kind: 'activate', name: 'Minimal' })
  await change('agy', { kind: 'activate', name: 'Minimal' })
  assert.equal(state('dsh'), 'off')
  assert.equal(state('agy'), 'off')
  await worker.deactivate()
})

test('Simple and Advanced restore independent skill states and compose profile instructions', async () => {
  const home = await makeFixtureHome()
  const cli = 'claude'
  const worker = await mountWorker(main, { host: mockHost({ settings: { homeOverride: home } }) })
  let snap = await worker.request('hub.snapshot')
  const input = () => ({ home, cli, shown: snap.profiles!.claude!.revision }) as const
  const editor = () => worker.request('profiles.editor', input())
  const change = async (action: import('./protocol.ts').ProfileAction) => {
    snap = await worker.request('profiles.change', { ...input(), action })
  }
  const key = 'skill:clear-writing'
  const original = (await editor()).preview
  await change({ kind: 'create', name: 'Research', from: 'Default' })
  await change({ kind: 'instructions', stamp: (await editor()).stamp, mode: 'Append', text: 'Be concise.' })
  const appended = (await editor()).preview
  assert.ok(appended.startsWith(original) && appended.includes('Be concise.'))
  const mode = async (advanced: boolean, rules: Record<string, import('./protocol.ts').Rule> = {}) =>
    change({ kind: 'policies', stamp: (await editor()).stamp, advanced, rules })
  await assert.rejects(mode(true, { [key]: { mode: 'Conditional' } }), /condition/)
  await mode(true, { [key]: { mode: 'Conditional', condition: 'editing text' } })
  const draft = await editor()
  assert.match(draft.preview, /editing text/)
  assert.equal(composeInstructions(draft.baseText, draft.text, draft.activationBlock), draft.preview)
  await mode(false)
  assert.equal((await editor()).preview, appended)
  snap = await worker.request('hub.switch', { home, cli, kind: 'skill', name: 'clear-writing', value: 'off' })
  await mode(true)
  assert.equal(snap.scopes.claude.customSkills[0].activation?.state, 'on')
  assert.equal((await editor()).preview.split('editing text').length, 2)
  await mode(true, { [key]: { mode: 'Manual' } })
  assert.equal(snap.scopes.claude.customSkills[0].use, 'user-invocable-only')
  await mode(false)
  assert.equal(snap.scopes.claude.customSkills[0].activation?.state, 'off')
  await change({ kind: 'instructions', stamp: (await editor()).stamp, mode: 'Replace', text: 'Only this.' })
  assert.equal((await editor()).preview, 'Only this.')
  await change({ kind: 'activate', name: 'Default' })
  assert.equal((await editor()).preview, original)
  assert.equal(snap.scopes.claude.customSkills[0].activation?.state, 'on')
  await worker.deactivate()
})

test('Default can enable and remove generated instructions across providers', async () => {
  const home = await makeFixtureHome()
  await fs.mkdir(path.join(home, '.dsh'), { recursive: true })
  const dir = path.join(home, '.agents', 'skills', 'sample-tool')
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(dir, 'SKILL.md'), '---\nname: sample-tool\ndescription: Sample\n---\n')
  const worker = await mountWorker(main, { host: mockHost({ settings: { homeOverride: home } }) })
  let snap = await worker.request('hub.snapshot')
  for (const cli of ['codex', 'agy', 'dsh'] as const) {
    const input = () => ({ home, cli, shown: snap.profiles![cli]!.revision })
    const editor = () => worker.request('profiles.editor', input())
    const start = await editor()
    const key = start.rules.find((r) => r.name === 'sample-tool')!.key
    for (const advanced of [true, false, true, false]) {
      snap = await worker.request('profiles.change', {
        ...input(),
        action: {
          kind: 'policies',
          advanced,
          stamp: (await editor()).stamp,
          rules: { [key]: { mode: 'Always' } }
        }
      })
      const preview = (await editor()).preview
      if (advanced) assert.equal(preview.split('sample-tool').length, 2, cli)
      else assert.equal(preview, start.preview, cli)
    }
  }
  await worker.deactivate()
})

test('Advanced inheritance follows Default and rejects stale instruction edits', async () => {
  const home = await makeFixtureHome()
  const cli = 'claude'
  const file = path.join(home, '.claude', 'CLAUDE.md')
  await fs.writeFile(file, 'Company rules\r\n')
  const worker = await mountWorker(main, { host: mockHost({ settings: { homeOverride: home } }) })
  let snap = await worker.request('hub.snapshot')
  const input = () => ({ home, cli, shown: snap.profiles!.claude!.revision }) as const
  const editor = () => worker.request('profiles.editor', input())
  const change = async (action: import('./protocol.ts').ProfileAction) => {
    snap = await worker.request('profiles.change', { ...input(), action })
  }
  const set = async (mode: import('./protocol.ts').Activation) =>
    change({
      kind: 'policies',
      stamp: (await editor()).stamp,
      advanced: true,
      rules: { 'skill:clear-writing': { mode } }
    })
  await set('Always')
  await change({ kind: 'create', name: 'ML', from: 'Default' })
  await set('Inherit')
  assert.match((await editor()).preview, /clear-writing/)
  await change({ kind: 'activate', name: 'Default' })
  await set('Disabled')
  await change({ kind: 'activate', name: 'ML' })
  assert.equal(snap.scopes.claude.customSkills[0].activation?.state, 'off')
  assert.equal(await fs.readFile(file, 'utf8'), 'Company rules\r\n')
  const stamp = (await editor()).stamp
  await fs.writeFile(file, 'Edited externally')
  await assert.rejects(change({ kind: 'instructions', stamp, mode: 'Replace', text: 'New' }), /changed/)
  assert.equal(await fs.readFile(file, 'utf8'), 'Edited externally')
  await worker.deactivate()
})

test('portable profiles retain both skill modes, validate rules and accept version 1', async () => {
  const home = await makeFixtureHome()
  const cli = 'claude'
  const worker = await mountWorker(main, { host: mockHost({ settings: { homeOverride: home } }) })
  let snap = await worker.request('hub.snapshot')
  const input = () => ({ home, cli, shown: snap.profiles!.claude!.revision }) as const
  const editor = () => worker.request('profiles.editor', input())
  const change = async (action: import('./protocol.ts').ProfileAction) => {
    snap = await worker.request('profiles.change', { ...input(), action })
  }
  const key = 'skill:clear-writing'
  const rules = { [key]: { mode: 'Conditional', condition: 'editing prose' } } as const
  await change({ kind: 'create', name: 'Writing', from: 'Default' })
  snap = await worker.request('hub.switch', { home, cli, kind: 'skill', name: 'clear-writing', value: 'off' })
  await change({ kind: 'instructions', stamp: (await editor()).stamp, mode: 'Append', text: 'Private instructions' })
  await change({ kind: 'policies', stamp: (await editor()).stamp, advanced: true, rules })
  const text = await worker.request('profiles.export', input())
  const data = JSON.parse(text)
  assert.equal(data.version, 2)
  assert.deepEqual(data.rules[key], rules[key])
  assert.ok(!text.includes('Private instructions') && !text.includes('sk-ant-secret-value'))
  await change({ kind: 'activate', name: 'Default' })
  for (const invalid of [{ [key]: { mode: 'Conditional' } }, { 'skill:missing': { mode: 'Always' } }]) {
    await assert.rejects(change({ kind: 'import', name: 'Invalid', text: JSON.stringify({ ...data, rules: invalid }) }))
  }
  await change({ kind: 'import', name: 'Advanced copy', text })
  assert.equal(snap.profiles!.claude!.advanced, true)
  assert.match((await editor()).preview, /editing prose/)
  await change({ kind: 'policies', stamp: (await editor()).stamp, advanced: false, rules: {} })
  const simple = await worker.request('profiles.export', input())
  await change({ kind: 'import', name: 'Simple copy', text: simple })
  assert.equal(snap.profiles!.claude!.advanced, false)
  assert.equal(snap.scopes.claude.customSkills[0].activation?.state, 'off')
  await change({ kind: 'policies', stamp: (await editor()).stamp, advanced: true, rules: {} })
  assert.match((await editor()).preview, /editing prose/)
  const legacy = JSON.stringify({ version: 1, cli, values: data.values })
  await change({ kind: 'import', name: 'Legacy', text: legacy })
  assert.equal(snap.profiles!.claude!.advanced, false)
  assert.ok(!(await editor()).preview.includes('editing prose'))
  await worker.deactivate()
})

async function profileFixture(home: string, cli: import('./protocol.ts').SkillProviderId = 'claude') {
  const worker = await mountWorker(main, { host: mockHost({ settings: { homeOverride: home } }) })
  let snap = await worker.request('hub.snapshot')
  const input = () => ({ home, cli, shown: snap.profiles![cli]!.revision })
  const editor = () => worker.request('profiles.editor', input())
  const change = async (action: import('./protocol.ts').ProfileAction) => {
    snap = await worker.request('profiles.change', { ...input(), action })
    return snap
  }
  const mode = async (advanced: boolean, rules: Record<string, import('./protocol.ts').Rule> = {}) =>
    change({ kind: 'policies', stamp: (await editor()).stamp, advanced, rules })
  const refresh = async () => { snap = await worker.request('hub.snapshot') }
  return { worker, editor, change, mode, input, refresh }
}

test('external Replace edits survive mode switches, rename and profile reactivation', async () => {
  const home = await makeFixtureHome()
  const { change, editor, mode, worker } = await profileFixture(home)
  const file = path.join(home, '.claude/CLAUDE.md')
  const original = await fs.readFile(file, 'utf8')
  await change({ kind: 'create', name: 'draft', from: 'Default' })
  await change({ kind: 'instructions', stamp: (await editor()).stamp, mode: 'Replace', text: 'First' })
  await fs.writeFile(file, 'Edited outside')
  await mode(true, { 'skill:clear-writing': { mode: 'Always' } })
  assert.match((await editor()).preview, /^Edited outside/)
  await change({ kind: 'rename', name: 'Draft' })
  await change({ kind: 'activate', name: 'Default' })
  assert.equal(await fs.readFile(file, 'utf8'), original)
  await change({ kind: 'activate', name: 'Draft' })
  await mode(false)
  assert.equal(await fs.readFile(file, 'utf8'), 'Edited outside')
  await worker.deactivate()
})

test('Default supports global edits and explicit recovery of modified generated rules', async () => {
  const home = await makeFixtureHome()
  const { change, editor, mode, worker } = await profileFixture(home)
  const file = path.join(home, '.claude/CLAUDE.md')
  await mode(true, { 'skill:clear-writing': { mode: 'Always' } })
  await change({ kind: 'instructions', stamp: (await editor()).stamp, mode: 'Replace', text: 'New base' })
  await fs.writeFile(file, 'Added\n' + (await editor()).preview)
  await mode(false)
  assert.equal(await fs.readFile(file, 'utf8'), 'Added\nNew base')
  await mode(true)
  const changed = (await editor()).preview
    .replace('Read and apply', 'Edited rule')
    .replace('skill-ops:start -->', 'skill-ops:start edited -->')
  await fs.writeFile(file, changed)
  await assert.rejects(mode(false), /block/)
  const conflict = await editor()
  assert.equal(conflict.conflict, true)
  assert.equal(await fs.readFile(file, 'utf8'), changed)
  const next = await change({ kind: 'recover', stamp: conflict.stamp })
  assert.equal(next.profiles!.claude!.advanced, false)
  assert.match((await editor()).preview, /Edited rule/)
  assert.ok(!(await editor()).preview.includes('skill-ops:'))
  const recovered = await editor()
  await change({kind:'instructions',stamp:recovered.stamp,mode:'Replace',text:recovered.text})
  await worker.deactivate()
})

test('hidden Default rules stay inactive, raw collection edits are guarded and missing skills allow exit', async () => {
  const home = await makeFixtureHome()
  const { change, mode, worker, editor, input } = await profileFixture(home)
  const key = 'skill:clear-writing'
  await mode(true, { [key]: { mode: 'Always' } })
  await assert.rejects(worker.request('settings.save', {
    home, cli: 'claude', path: ['skillOverrides'], shown: {}, value: {}
  }), /individual items/)
  await mode(false)
  await change({ kind: 'create', name: 'New', from: 'Default' })
  await mode(true)
  const rule = (await editor()).rules.find(r => r.key === key)!
  assert.equal(rule.rule.mode, 'Auto')
  assert.equal(rule.inherited, 'Auto')
  const data = JSON.parse(await worker.request('profiles.export', input()))
  assert.ok(!data.rules[key])
  const oversized = JSON.stringify({ ...data, name: 'x'.repeat(262144) })
  await assert.rejects(change({ kind: 'import', name: 'Huge', text: oversized }))
  const legacy = JSON.stringify({ ...data, rules: { 'skill:unrelated': { mode: 'Auto' } } })
  await change({ kind: 'import', name: 'Legacy', text: legacy })
  await change({ kind: 'delete', name: 'Legacy' })
  await change({ kind: 'activate', name: 'New' })
  await mode(true, { [key]: { mode: 'Disabled' } })
  await fs.rm(path.join(home, '.claude/skills/clear-writing'), { recursive: true })
  await change({ kind: 'activate', name: 'Default' })
  await change({ kind: 'activate', name: 'New' })
  const next = await change({ kind: 'delete', name: 'New' })
  assert.deepEqual(next.profiles!.claude!.names, ['Default'])
  await worker.deactivate()
})

test('a corrupt provider is isolated, Append resets cleanly and secret conditions are refused', async () => {
  const home = await makeFixtureHome()
  const file = path.join(home, '.claude/CLAUDE.md')
  await fs.writeFile(file, '\uFEFFBase\r\n')
  await fs.mkdir(path.join(home, '.skill-ops/profiles'), { recursive: true })
  await fs.writeFile(path.join(home, '.skill-ops/profiles/dsh.json'), '{')
  const { worker, change, editor, mode } = await profileFixture(home)
  const snap = await change({ kind: 'create', name: 'Writer', from: 'Default' })
  assert.ok(snap.profiles!.dsh!.error?.includes(path.join(home, '.skill-ops/profiles/dsh.json')))
  await assert.rejects(mode(true, { 'skill:clear-writing': { mode: 'Conditional', condition: 'Use sk-' + 'x'.repeat(30) } }))
  const updated = await change({ kind: 'instructions', stamp: (await editor()).stamp, mode: 'Append', text: 'Extra' })
  assert.equal(await fs.readFile(file, 'utf8'), '\uFEFFBase\r\n\r\nExtra\r\n')
  assert.equal(updated.profiles!.claude!.overrides[0].key, 'instructions:Append')
  await change({ kind: 'inherit', key: 'instructions:Append' })
  assert.equal(await fs.readFile(file, 'utf8'), '\uFEFFBase\r\n')
  await worker.deactivate()
})

test('Codex reads and writes AGENTS.override.md when it takes priority', async () => {
  const home = await makeFixtureHome()
  const root = path.join(home, '.codex')
  await fs.writeFile(path.join(root, 'AGENTS.override.md'), 'Preferred')
  const { editor, change, worker } = await profileFixture(home, 'codex')
  assert.equal((await editor()).preview, 'Preferred')
  await change({ kind: 'instructions', stamp: (await editor()).stamp, mode: 'Replace', text: 'Updated' })
  assert.equal(await fs.readFile(path.join(root, 'AGENTS.override.md'), 'utf8'), 'Updated')
  await worker.deactivate()
})

test('AGY distinguishes duplicate locations, deduplicates instructions and exports stable builtin keys', async () => {
  const home = await makeFixtureHome()
  const write = async (name: string, text: string) => {
    const file = path.join(home, name)
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.writeFile(file, text)
  }
  await write('.gemini/config/config.json', '{}')
  await write('.config/orca/antigravity-agy-chat/config/skills.json', '{}')
  for (const dir of ['.agents', '.gemini']) {
    await write(dir + '/skills/dup/SKILL.md', '---\nname: dup\ndescription: copy\n---\n')
  }
  const builtin = (id: string) => write('.config/orca/agy-sessions/' + id + '/builtin/skills/workflow/SKILL.md',
    '---\nname: workflow\ndescription: builtin\n---\n')
  await builtin('session-first')
  const { worker, change, editor, mode, input } = await profileFixture(home, 'agy')
  await change({ kind: 'create', name: 'Portable', from: 'Default' })
  const rules = (await editor()).rules
  const copies = rules.filter(r => r.name === 'dup')
  assert.equal(copies.length, 4)
  assert.equal(new Set(copies.map(r => r.scope)).size, 4)
  const targets = rules.filter(r => r.name === 'workflow' || r.name === 'dup')
  assert.ok(targets.length > 4)
  await mode(true, Object.fromEntries(targets.map(r => [r.key, { mode: 'Always' }])))
  const preview = (await editor()).preview
  assert.equal(preview.split('"dup"').length, 2)
  assert.ok(!preview.includes('agy-global:') && !preview.includes('agy-orca:'))
  const text = await worker.request('profiles.export', input())
  assert.ok(text.includes('workflow') && !text.includes('session-first'))
  await builtin('session-second')
  await fs.rm(path.join(home, '.config/orca/agy-sessions/session-first'), { recursive: true })
  await change({ kind: 'import', name: 'Next', text })
  assert.match((await editor()).preview, /workflow/)
  await worker.deactivate()
})

test('Shared routes managed targets to Advanced and keeps Simple targets editable', async () => {
  const home = await makeFixtureHome()
  await fs.mkdir(path.join(home, '.dsh'), { recursive: true })
  await fs.mkdir(path.join(home, '.gemini'), { recursive: true })
  await fs.mkdir(path.join(home, '.agents/skills/multi'), { recursive: true })
  await fs.writeFile(path.join(home, '.agents/skills/multi/SKILL.md'), '---\nname: multi\ndescription: shared\n---\n')
  const { worker, mode } = await profileFixture(home, 'dsh')
  const snapshot = await mode(true)
  const builtIn = builtInGroups(snapshot, 'shared').flatMap(g => g.rows).find(r => r.title === 'orca-cli')
  const search = searchGroups(snapshot, 'orca-cli').find(g => g.title === 'Shared')?.rows.find(r => r.title === 'orca-cli')
  assert.ok(builtIn && !builtIn.control)
  assert.ok(search && !search.control)
  const skill = snapshot.scopes.shared.customSkills.find(s => s.name === 'multi')!
  const row = scopeGroups(snapshot, 'shared').flatMap(g => g.rows).find(r => r.title === 'multi')!
  assert.ok(!row.control)
  const providers = skillGroups(snapshot, skill, []).find(g => g.title === 'Providers')!.rows
  assert.ok(providers.some(r => r.page?.kind === 'profiles' && r.page.provider === 'dsh'))
  assert.ok(providers.some(r => r.control?.kind === 'switch'))
  await worker.deactivate()
})

test('profile editing creates provider folders and pins approval to a specific Markdown target', async () => {
  const home = await makeFixtureHome()
  const { worker, editor, change } = await profileFixture(home, 'dsh')
  await change({ kind: 'instructions', stamp: (await editor()).stamp, mode: 'Replace', text: 'New instructions' })
  assert.equal(await fs.readFile(path.join(home, '.dsh/AGENTS.md'), 'utf8'), 'New instructions')
  await worker.deactivate()
  if (process.platform === 'win32') return
  const target = path.join(home, 'original.md')
  const file = path.join(home, '.claude/CLAUDE.md')
  await fs.rename(file, target)
  await fs.symlink(target, file)
  const linked = await profileFixture(home)
  const view = await linked.editor()
  assert.match(view.warning!, /symlink/)
  await assert.rejects(
    linked.change({ kind: 'instructions', stamp: view.stamp, mode: 'Replace', text: 'Edited' }),
    /symlink/
  )
  assert.ok((await fs.lstat(file)).isSymbolicLink())
  assert.deepEqual(view.links, [{ file, target }])
  await linked.change({ kind: 'approve-link', file, target })
  assert.equal((await linked.worker.request('hub.readFile', { path: file })).canEdit, true)
  const before = await fs.readFile(target, 'utf8')
  await linked.change({ kind: 'create', name: 'Linked', from: 'Default' })
  await linked.change({
    kind: 'instructions',
    stamp: (await linked.editor()).stamp,
    mode: 'Replace',
    text: 'Linked instructions'
  })
  assert.equal(await fs.readFile(target, 'utf8'), 'Linked instructions')
  await linked.change({ kind: 'activate', name: 'Default' })
  assert.equal(await fs.readFile(target, 'utf8'), before)
  assert.ok((await fs.lstat(file)).isSymbolicLink())
  const other = path.join(home, 'other.md')
  await fs.writeFile(other, 'Unrelated')
  await fs.rm(file)
  await fs.symlink(other, file)
  await assert.rejects(linked.change({ kind: 'approve-link', file, target }), /changed/)
  await assert.rejects(linked.change({ kind: 'activate', name: 'Linked' }), /symlink/)
  assert.equal(await fs.readFile(other, 'utf8'), 'Unrelated')
  await fs.rm(file)
  const config = path.join(home, '.claude/settings.json')
  await fs.symlink(config, file)
  await assert.rejects(linked.change({ kind: 'approve-link', file, target: config }))
  await linked.worker.deactivate()
})

test('custom DSH_HOME supports profile edits, native editor changes and restoration', async () => {
  if (process.platform === 'win32') return
  const home = await makeFixtureHome()
  const custom = await fs.mkdtemp(path.join(os.tmpdir(), 'skill-ops-dsh-'))
  tempDirs.push(custom)
  const file = path.join(custom, 'AGENTS.md')
  const prev = { HOME: process.env.HOME, DSH_HOME: process.env.DSH_HOME }
  try {
    process.env.HOME = home
    process.env.DSH_HOME = custom
    await fs.writeFile(file, 'DSH base')
    const { editor, worker, change, refresh } = await profileFixture(home, 'dsh')
    assert.equal((await editor()).preview, 'DSH base')
    await change({ kind: 'create', name: 'Custom', from: 'Default' })
    await worker.request('hub.saveFile', { home, path: file, before: 'DSH base', after: 'Custom text' })
    await refresh()
    await change({ kind: 'activate', name: 'Default' })
    assert.equal(await fs.readFile(file, 'utf8'), 'DSH base')
    await change({ kind: 'activate', name: 'Custom' })
    assert.equal((await editor()).preview, 'Custom text')
    await change({ kind: 'instructions', stamp: (await editor()).stamp, mode: 'Append', text: 'Appendix' })
    assert.equal(await fs.readFile(file, 'utf8'), 'DSH base\n\nAppendix\n')
    await change({ kind: 'activate', name: 'Default' })
    assert.equal(await fs.readFile(file, 'utf8'), 'DSH base')
    await assert.rejects(fs.stat(path.join(home, '.dsh/AGENTS.md')))
    await worker.deactivate()
  } finally {
    for (const [key, value] of Object.entries(prev)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('AGY writes independent rules to both Orca homes and restores each original', async () => {
  const home = await makeFixtureHome()
  const global = path.join(home, '.gemini/GEMINI.md')
  const isolated = path.join(home, '.config/orca/antigravity-agy-chat/GEMINI.md')
  const other = path.join(home, '.config/orca/antigravity-chat/config/GEMINI.md')
  const skill = path.join(home, '.agents/skills/runtime-test/SKILL.md')
  for (const file of [global, isolated, other, skill]) await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(global, 'Global')
  await fs.writeFile(isolated, 'Isolated\r\n')
  await fs.writeFile(other, 'Other')
  await fs.writeFile(skill, '---\nname: runtime-test\ndescription: example\n---\n')
  const { worker, mode, editor } = await profileFixture(home, 'agy')
  const items = (await editor()).rules.filter((r) => r.name === 'runtime-test')
  assert.equal(items.length, 3)
  const rules = Object.fromEntries(
    items.map(({ key }) => [
      key,
      { mode: 'Conditional' as const, condition: 'for ' + key.split(':')[1].replace('agy-', '') }
    ])
  )
  await mode(true, rules)
  const view = await editor()
  assert.equal(view.runtimeFiles?.length, 2)
  assert.match(view.preview, /for global/)
  assert.ok(!view.preview.includes('for orca'))
  assert.match(await fs.readFile(isolated, 'utf8'), /for orca\r\n/)
  assert.match(await fs.readFile(other, 'utf8'), /for orca-chat/)
  const changed = (await fs.readFile(other, 'utf8')).replace('Other', 'User edit')
  await fs.writeFile(other, changed)
  await mode(false)
  assert.equal(await fs.readFile(global, 'utf8'), 'Global')
  assert.equal(await fs.readFile(isolated, 'utf8'), 'Isolated\r\n')
  assert.equal(await fs.readFile(other, 'utf8'), 'User edit')
  // Block the profile backup only. All three instruction files have already
  // been written when persistence fails and must be restored together.
  const backups = path.join(home, '.skill-ops/backups/profiles')
  await fs.rename(backups, backups + '-saved')
  await fs.writeFile(backups, 'blocked')
  await assert.rejects(mode(true, rules))
  assert.equal(await fs.readFile(global, 'utf8'), 'Global')
  assert.equal(await fs.readFile(isolated, 'utf8'), 'Isolated\r\n')
  assert.equal(await fs.readFile(other, 'utf8'), 'User edit')
  await worker.deactivate()
})

test('deleted Codex rule and override files do not trap a profile or reappear on exit', async () => {
  const home = await makeFixtureHome()
  const rule = path.join(home, '.codex/rules/temp.rules')
  const override = path.join(home, '.codex/AGENTS.override.md')
  await fs.writeFile(rule, 'Base')
  await fs.writeFile(override, 'Preferred')
  const { worker, change, refresh, editor } = await profileFixture(home, 'codex')
  await change({ kind: 'create', name: 'Temp', from: 'Default' })
  await worker.request('hub.saveFile', { home, path: rule, before: 'Base', after: 'Changed' })
  await refresh()
  await change({ kind: 'instructions', stamp: (await editor()).stamp, mode: 'Append', text: 'More' })
  await fs.rm(rule)
  await fs.rm(override)
  await change({ kind: 'activate', name: 'Default' })
  const restored = await change({ kind: 'activate', name: 'Temp' })
  assert.match(restored.writeWarning!, /temp.rules/)
  await change({ kind: 'delete', name: 'Temp' })
  await assert.rejects(fs.stat(rule))
  await assert.rejects(fs.stat(override))
  assert.equal(await fs.readFile(path.join(home, '.codex/AGENTS.md'), 'utf8'), '')
  await worker.deactivate()
})

test('removing an isolated AGY home allows deleting the active profile without recreating it', async () => {
  const home = await makeFixtureHome()
  const root = path.join(home, '.config/orca/antigravity-agy-chat')
  await fs.mkdir(root, { recursive: true })
  await fs.mkdir(path.join(home, '.agents/skills/extra'), { recursive: true })
  await fs.writeFile(path.join(home, '.agents/skills/extra/SKILL.md'), '---\nname: extra\ndescription: Extra\n---\n')
  const { worker, change, mode, editor } = await profileFixture(home, 'agy')
  await change({ kind: 'create', name: 'Temp', from: 'Default' })
  const item = (await editor()).rules.find((r) => r.name === 'extra' && r.key.startsWith('skill:agy-orca:'))!
  await mode(true, { [item.key]: { mode: 'Always' } })
  assert.match(await fs.readFile(path.join(root, 'GEMINI.md'), 'utf8'), /extra/)
  await fs.rm(root, { recursive: true })
  await change({ kind: 'delete', name: 'Temp' })
  await assert.rejects(fs.stat(root))
  // Secondary AGY GEMINI.md that is unreadable/not a regular file marks editor unavailable
  await fs.mkdir(path.join(root, 'GEMINI.md'), { recursive: true })
  const broken = await editor()
  assert.equal(broken.unavailable, true)
  assert.match(broken.warning ?? '', /Cannot edit/)
  await worker.deactivate()
})

test('obsolete settings are skipped on activation and Claude invocation overrides stay visible', async () => {
  const home = await makeFixtureHome()
  const catalogs = path.join(home, '.skill-ops/catalogs')
  await fs.mkdir(catalogs, { recursive: true })
  await fs.writeFile(
    path.join(catalogs, 'claude-1.0.0-v1.json'),
    JSON.stringify({
      version: '1.0.0',
      fields: [{ path: ['theme'], group: 'UI', kind: 'text' }]
    })
  )
  const { worker, change, refresh } = await profileFixture(home)
  await change({ kind: 'create', name: 'Old', from: 'Default' })
  for (const value of ['name-only', 'user-invocable-only']) {
    const snapshot = await worker.request('hub.switch', {
      home,
      cli: 'claude',
      kind: 'skill',
      name: 'clear-writing',
      value
    })
    assert.equal(snapshot.profiles!.claude!.overrides.find((o) => o.key === 'skill:clear-writing')?.value, value)
  }
  await refresh()
  await change({ kind: 'activate', name: 'Default' })
  const file = path.join(home, '.skill-ops/profiles/claude.json')
  const store = JSON.parse(await fs.readFile(file, 'utf8'))
  store.profiles[0].values['setting:removedOption'] = { value: 'old' }
  await fs.writeFile(file, JSON.stringify(store))
  await refresh()
  const result = await change({ kind: 'activate', name: 'Old' })
  assert.match(result.writeWarning!, /removedOption/)
  assert.ok(result.profiles!.claude!.overrides.some((o) => o.key === 'setting:removedOption'))
  await change({ kind: 'delete', name: 'Old' })
  await worker.deactivate()
})

test('Advanced lists show effective skill modes, mute Disabled, detect Mixed copies, and route Shared targets to single skill', async () => {
  const home = await makeFixtureHome()
  await fs.mkdir(path.join(home, '.codex/skills/dup-skill'), { recursive: true })
  await fs.writeFile(
    path.join(home, '.codex/skills/dup-skill/SKILL.md'),
    '---\nname: dup-skill\ndescription: codex copy\n---\n'
  )
  await fs.mkdir(path.join(home, '.agents/skills/dup-skill'), { recursive: true })
  await fs.writeFile(
    path.join(home, '.agents/skills/dup-skill/SKILL.md'),
    '---\nname: dup-skill\ndescription: shared copy\n---\n'
  )
  await fs.mkdir(path.join(home, '.agents/skills/only-shared'), { recursive: true })
  await fs.writeFile(
    path.join(home, '.agents/skills/only-shared/SKILL.md'),
    '---\nname: only-shared\ndescription: shared skill\n---\n'
  )

  const { worker, mode, editor, change } = await profileFixture(home, 'codex')
  const allRules = (await editor()).rules
  const sharedRule = allRules.find((r) => r.name === 'only-shared')!
  const dupCodex = allRules.find((r) => r.name === 'dup-skill' && r.key.includes('.codex'))!
  const dupAgents = allRules.find((r) => r.name === 'dup-skill' && r.key.includes('.agents'))!
  const builtInRule = allRules.find((r) => r.name === 'orca-cli')!
  assert.ok(sharedRule && dupCodex && dupAgents && builtInRule)

  const snap = await mode(true, {
    [sharedRule.key]: { mode: 'Disabled' },
    [dupCodex.key]: { mode: 'Disabled' },
    [dupAgents.key]: { mode: 'Always' },
    [builtInRule.key]: { mode: 'Manual' }
  })

  // Main Codex skill list shows effective Advanced modes and mutes Disabled
  const codexRows = scopeGroups(snap, 'codex').flatMap((g) => g.rows)
  const sharedRow = codexRows.find((r) => r.title === 'only-shared')!
  const dupRow = codexRows.find((r) => r.title === 'dup-skill')!
  assert.equal(sharedRow.value, 'Disabled')
  assert.equal(sharedRow.muted, true)
  assert.equal(sharedRow.control, undefined)
  assert.equal(dupRow.value, 'Mixed')
  assert.equal(dupRow.muted, false)

  // Built-in list and Search show effective Advanced modes
  const builtInRow = builtInGroups(snap, 'codex').flatMap((g) => g.rows).find((r) => r.title === 'orca-cli')!
  assert.equal(builtInRow.value, 'Manual')
  const searchRow = searchGroups(snap, 'only-shared').find((g) => g.title === 'Codex')?.rows[0]
  assert.equal(searchRow?.value, 'Disabled')
  assert.equal(searchRow?.muted, true)

  // Skill card in Advanced mode omits the old full-list Activation redirect row
  const codexSkill = snap.scopes.codex.customSkills.find((s) => s.name === 'only-shared')!
  const cardRows = skillGroups(snap, codexSkill, []).flatMap((g) => g.rows)
  assert.ok(!cardRows.some((r) => r.title === 'Activation' && r.page?.kind === 'profiles'))

  // Shared skill card shows the actual Advanced mode per provider and opens filtered single-skill rules
  const sharedItem = snap.scopes.shared.customSkills.find((s) => s.name === 'only-shared')!
  const providerRows = skillGroups(snap, sharedItem, []).find((g) => g.title === 'Providers')!.rows
  const codexProvider = providerRows.find((r) => r.page?.kind === 'profiles' && r.page.provider === 'codex')!
  assert.equal(codexProvider.value, 'Disabled')
  assert.equal(codexProvider.muted, true)
  assert.equal(codexProvider.page?.kind, 'profiles')
  if (codexProvider.page?.kind === 'profiles') {
    assert.equal(codexProvider.page.skill, 'only-shared')
    assert.deepEqual(codexProvider.page.keys, [sharedRule.key])
  }

  // Named profile inheriting Disabled from Default also displays effective Disabled mode
  await change({ kind: 'create', name: 'Review', from: 'Default' })
  const inherited = await mode(true, { [sharedRule.key]: { mode: 'Inherit' } })
  const inheritedRow = scopeGroups(inherited, 'codex').flatMap((g) => g.rows).find((r) => r.title === 'only-shared')!
  assert.equal(inheritedRow.value, 'Disabled')
  assert.equal(inheritedRow.muted, true)

  // Multiple profiles expose inline Profile select picker with active profile selected
  const headerRows = profileControlRows(inherited.profiles!.codex!, 'codex')
  assert.equal(headerRows[0].control?.kind, 'select')
  if (headerRows[0].control?.kind === 'select') {
    assert.deepEqual(
      headerRows[0].control.choices.map((c) => c.value),
      ['Default', 'Review']
    )
    assert.equal(headerRows[0].control.selected, 1)
  }

  // Returning to Simple clears skillModes and restores switches
  const backToSimple = await mode(false)
  assert.equal(backToSimple.profiles!.codex!.skillModes, undefined)
  const simpleRow = scopeGroups(backToSimple, 'codex').flatMap((g) => g.rows).find((r) => r.title === 'only-shared')!
  assert.equal(simpleRow.control?.kind, 'switch')

  // Deleting the named profile returns the Profile row to a plain Default row
  const afterDelete = await change({ kind: 'delete', name: 'Review' })
  assert.equal(profileControlRows(afterDelete.profiles!.codex!, 'codex')[0].control, undefined)

  await worker.deactivate()
})
