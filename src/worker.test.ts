import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import { builtInGroups, isScopeVisible, scopeGroups, searchGroups, skillGroups, visibleScopes, type Group } from './panel/view-model.ts'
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
