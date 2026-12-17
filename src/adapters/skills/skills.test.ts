import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, assert, test } from 'orca/testing'
import { collectAllowedExtraRoots, listSkillFiles, readSafeFilePreview, scanLocalHub } from '../scanner.ts'
import { installedCli, withCodex } from '../../settings/cli.ts'
import { inTurn } from '../../files.ts'
import { skillGroups } from '../../panel/view-model.ts'
import {
  loadAgyManifest,
  matchesAgyPattern,
  orcaDataDirFor,
  saveSkillSwitch,
  setAgySkillEnabled
} from './index.ts'

function restoreEnv(key: string, prev: string | undefined): void {
  if (prev === undefined) delete process.env[key]
  else process.env[key] = prev
}

const cleanups: string[] = []

afterEach(async () => {
  for (const dir of cleanups.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

async function makeTempHome(files: Record<string, string> = {}): Promise<string> {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'hub-skills-test-')))
  cleanups.push(dir)
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel)
    await fs.mkdir(path.dirname(abs), { recursive: true })
    await fs.writeFile(abs, content)
  }
  return dir
}

async function sha256(file: string): Promise<string> {
  return createHash('sha256').update(await fs.readFile(file)).digest('hex')
}

async function queryAgyAcpSkills(binPath: string, homeDir: string, cwd: string): Promise<string[] | null> {
  return new Promise((resolve) => {
    const child = spawn(binPath, ['acp', '--gemini-dir', path.join(homeDir, '.gemini')], {
      cwd,
      env: {
        ...process.env,
        HOME: homeDir,
        GEMINI_API_KEY: 'test-offline-key',
        GEMINI_CLI_HOME: ''
      },
      stdio: ['pipe', 'pipe', 'ignore']
    })

    let buf = ''
    let done = false
    const finish = (res: string[] | null) => {
      if (done) return
      done = true
      clearTimeout(timer)
      try {
        child.kill('SIGTERM')
      } catch {
        // ignore
      }
      resolve(res)
    }

    const timer = setTimeout(() => finish(null), 6000)

    child.stdout?.on('data', (chunk: Buffer) => {
      buf += chunk.toString()
      const lines = buf.split('\n')
      buf = lines.pop() ?? ''
      for (const line of lines) {
        if (!line.trim()) continue
        let msg: { id?: number; method?: string; params?: { update?: { sessionUpdate?: string; availableCommands?: { name: string }[] } } }
        try {
          msg = JSON.parse(line)
        } catch {
          continue
        }
        if (msg.id === 1) {
          child.stdin?.write(
            `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'authenticate', params: { methodId: 'gemini-api-key' } })}\n`
          )
        } else if (msg.id === 2) {
          child.stdin?.write(
            `${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'session/new', params: { cwd, mcpServers: [] } })}\n`
          )
        } else if (
          msg.method === 'session/update' &&
          msg.params?.update?.sessionUpdate === 'available_commands_update'
        ) {
          finish((msg.params.update.availableCommands ?? []).map((c) => c.name))
        }
      }
    })

    child.on('error', () => finish(null))
    child.stdin?.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {} } })}\n`
    )
  })
}

test('AGY skills.json handles global, shared, duplicate, symlink, builtin, and plugin limitations', async () => {
  const sharedMd = '---\nname: shared-alpha\ndescription: Shared alpha skill\n---\nAlpha\n'
  const home = await makeTempHome({
    '.agents/skills/shared-alpha/SKILL.md': sharedMd,
    '.agents/skills/dup-skill/SKILL.md': '---\nname: dup-skill\ndescription: Shared dup\n---\n',
    '.gemini/skills/dup-skill/SKILL.md': '---\nname: dup-skill\ndescription: Gemini dup\n---\n',
    '.gemini/antigravity-cli/skills/cli-skill/SKILL.md': '---\nname: cli-skill\ndescription: CLI skill\n---\n',
    '.gemini/config/config.json': JSON.stringify({
      plugins: { bundle: { enabled: true }, stopped: { enabled: false } },
      ui: { theme: 'system' }
    }),
    '.gemini/config/plugins/bundle/skills/plug-one/SKILL.md': '---\nname: plug-one\ndescription: Plugin skill\n---\n',
    '.gemini/config/plugins/stopped/skills/plug-off/SKILL.md':
      '---\nname: plug-off\ndescription: Disabled plugin skill\n---\n',
    '.gemini/antigravity/builtin/skills/built-one/SKILL.md': '---\nname: built-one\ndescription: Builtin skill\n---\n',
    '.gemini/config/skills.json': JSON.stringify({ unrelatedSetting: 42 }, null, 2)
  })
  const project = await makeTempHome({
    '.agents/skills/dup-skill/SKILL.md': '---\nname: dup-skill\ndescription: Project dup\n---\n'
  })

  // Symlinked skill in ~/.gemini/skills pointing to ~/.agents/skills/link-beta
  await fs.mkdir(path.join(home, '.agents', 'skills', 'link-beta'), { recursive: true })
  await fs.writeFile(
    path.join(home, '.agents', 'skills', 'link-beta', 'SKILL.md'),
    '---\nname: link-beta\ndescription: Linked beta\n---\n'
  )
  await fs.symlink(
    path.join(home, '.agents', 'skills', 'link-beta'),
    path.join(home, '.gemini', 'skills', 'link-beta'),
    'junction'
  )

  const sharedHashBefore = await sha256(path.join(home, '.agents', 'skills', 'shared-alpha', 'SKILL.md'))
  const scan = () =>
    scanLocalHub({
      homeOverride: home,
      showOrcaBots: false,
      workspaces: [{ name: path.basename(project), path: project }]
    })

  const snap1 = await scan()
  const agy = snap1.scopes.agy

  const plugItem = agy.customSkills.find((s) => s.name === 'plug-one')
  assert.equal(plugItem?.origin, 'plugin')
  assert.equal(plugItem?.activation?.state, 'unsupported')
  await assert.rejects(
    saveSkillSwitch(home, { cli: 'agy', name: 'plug-one', value: 'off', skillPath: plugItem!.path }),
    /cannot be toggled individually/i
  )
  const stoppedPluginSkill = agy.customSkills.find((s) => s.name === 'plug-off')
  assert.equal(stoppedPluginSkill?.origin, 'plugin')
  assert.equal(stoppedPluginSkill?.activation?.state, 'unsupported')
  assert.ok(stoppedPluginSkill?.activation?.reason?.includes('cannot be enabled individually'))
  await assert.rejects(
    saveSkillSwitch(home, { cli: 'agy', name: 'plug-off', value: 'on', skillPath: stoppedPluginSkill!.path }),
    /cannot be toggled individually/i
  )

  // Turn off duplicate skill globally (disables both ~/.gemini/skills/dup-skill and ~/.agents/skills/dup-skill, not project)
  const dupGlobal = agy.customSkills.find((s) => s.name === 'dup-skill')!
  assert.equal(dupGlobal.activation?.targets?.length, 2)
  await saveSkillSwitch(home, {
    cli: 'agy',
    name: 'dup-skill',
    value: 'off',
    skillPath: dupGlobal.path,
    skillPaths: dupGlobal.activation!.targets!.map((t) => t.skillPath!)
  })

  const snap2 = await scan()
  assert.equal(snap2.scopes.agy.customSkills.find((s) => s.name === 'dup-skill')?.activation?.state, 'off')
  assert.equal(snap2.scopes.agy.projectSkills?.find((s) => s.name === 'dup-skill')?.activation?.state, 'on')

  // Unrelated key in skills.json and SKILL.md stay preserved + backup created
  const skillsJsonRaw = await fs.readFile(path.join(home, '.gemini', 'config', 'skills.json'), 'utf8')
  const parsedSkillsJson = JSON.parse(skillsJsonRaw) as { unrelatedSetting?: number; exclude?: string[] }
  assert.equal(parsedSkillsJson.unrelatedSetting, 42)
  assert.ok(Array.isArray(parsedSkillsJson.exclude) && parsedSkillsJson.exclude.length === 2)
  const backups = await fs.readdir(path.join(home, '.skill-ops', 'backups', 'agy-config'))
  assert.ok(backups.length >= 1)

  // Turn off symlinked skill + shared-alpha + a real AGY builtin ('plan' via /builtin/skills/plan), then verify live AGY runtime
  const alpha = agy.customSkills.find((s) => s.name === 'shared-alpha')!
  const linked = agy.customSkills.find((s) => s.name === 'link-beta')!
  await saveSkillSwitch(home, { cli: 'agy', name: 'shared-alpha', value: 'off', skillPath: alpha.path })
  await saveSkillSwitch(home, {
    cli: 'agy',
    name: 'link-beta',
    value: 'off',
    skillPath: linked.path,
    skillPaths: linked.activation!.targets!.map((t) => t.skillPath!)
  })
  assert.equal(await sha256(path.join(home, '.agents', 'skills', 'shared-alpha', 'SKILL.md')), sharedHashBefore)

  const agyBin = await installedCli('agy')
  if (agyBin) {
    const cmdsOff = await queryAgyAcpSkills(agyBin.path, home, project)
    assert.ok(cmdsOff !== null, 'AGY ACP session initialized offline')
    assert.ok(!cmdsOff.includes('shared-alpha'), 'Disabled skill must be excluded from AGY ACP runtime')
    assert.ok(!cmdsOff.includes('link-beta'), 'Disabled symlinked skill must be excluded from AGY ACP runtime')
    assert.ok(cmdsOff.includes('dup-skill'), 'Project copy of dup-skill stays enabled when only global dup-skill is excluded')
    assert.ok(cmdsOff.includes('cli-skill'))

    // Re-enable shared-alpha and verify AGY restores it
    await saveSkillSwitch(home, { cli: 'agy', name: 'shared-alpha', value: 'on', skillPath: alpha.path })
    const cmdsOn = await queryAgyAcpSkills(agyBin.path, home, project)
    assert.ok(cmdsOn?.includes('shared-alpha'), 'Re-enabled skill must be restored in AGY ACP runtime')
  }
})

test('AGY manifest evaluator handles include_only and inherits chains accurately', async () => {
  const teamDir = await makeTempHome({
    'team/team-a/SKILL.md': '---\nname: team-a\n---\n',
    'team/team-b/SKILL.md': '---\nname: team-b\n---\n',
    'team/skills.json': JSON.stringify({ entries: [{ path: './team' }] })
  })
  const proj = await makeTempHome({
    '.agents/skills.json': JSON.stringify({
      inherits: [{ path: path.join(teamDir, 'team', 'skills.json'), include_only: ['team-a'], exclude: ['team-b'] }]
    })
  })
  const manifest = await loadAgyManifest(path.join(proj, '.agents', 'skills.json'), teamDir, proj)
  assert.equal(manifest.inherits.length, 1)
  assert.equal(matchesAgyPattern(path.join(teamDir, 'team', 'team-a'), 'team-a'), true)
  assert.equal(matchesAgyPattern(path.join(teamDir, 'team', 'team-a'), '/other/team-a'), false)
})

test('AGY enabling a skill excluded by an inherited manifest fails clearly', async () => {
  const home = await makeTempHome({
    '.agents/skills/locked/SKILL.md': '---\nname: locked\ndescription: Locked\n---\n'
  })
  await fs.mkdir(path.join(home, '.gemini'), { recursive: true })
  const inheritedFile = path.join(home, '.gemini', 'team-skills.json')
  await fs.writeFile(
    inheritedFile,
    JSON.stringify({
      entries: [{ path: path.join(home, '.agents', 'skills') }],
      exclude: ['locked']
    })
  )
  const manifestPath = path.join(home, '.gemini', 'config', 'skills.json')
  await fs.mkdir(path.dirname(manifestPath), { recursive: true })
  await fs.writeFile(manifestPath, JSON.stringify({ inherits: [{ path: inheritedFile }] }))

  const snap = await scanLocalHub({ homeOverride: home, showOrcaBots: false })
  const locked = snap.scopes.agy.customSkills.find((s) => s.name === 'locked')!
  assert.equal(locked.activation?.state, 'off')
  await assert.rejects(
    saveSkillSwitch(home, { cli: 'agy', name: 'locked', value: 'on', skillPath: locked.path }),
    /still excluded/i
  )
  assert.equal(await fs.readFile(manifestPath, 'utf8'), JSON.stringify({ inherits: [{ path: inheritedFile }] }))
})

test('AGY tracks Orca isolated runtime (antigravity-agy-chat) mixed state and per-runtime toggling', async () => {
  const home = await makeTempHome({
    '.agents/skills/orca-shared/SKILL.md': '---\nname: orca-shared\n---\n',
    '.gemini/config/skills.json': '{}'
  })
  const orcaConfig = path.join(orcaDataDirFor(home), 'antigravity-agy-chat', 'config', 'skills.json')
  await fs.mkdir(path.dirname(orcaConfig), { recursive: true })
  await fs.writeFile(orcaConfig, JSON.stringify({ exclude: ['orca-shared'] }))
  const snap1 = await scanLocalHub({ homeOverride: home, showOrcaBots: false })
  const item1 = snap1.scopes.agy.customSkills.find((s) => s.name === 'orca-shared')!
  assert.equal(item1.activation?.state, 'mixed')
  assert.equal(item1.activation?.targets?.length, 2)

  // Enable only antigravity-agy-chat target
  await setAgySkillEnabled(home, {
    name: 'orca-shared',
    skillPath: item1.path,
    enabled: true,
    targetId: 'agy-orca'
  })
  const snap2 = await scanLocalHub({ homeOverride: home, showOrcaBots: false })
  assert.equal(snap2.scopes.agy.customSkills.find((s) => s.name === 'orca-shared')?.activation?.state, 'on')
})

test('AGY tracks both Orca isolated homes, including antigravity-chat', async () => {
  const home = await makeTempHome({
    '.agents/skills/iso-skill/SKILL.md': '---\nname: iso-skill\ndescription: Iso\n---\n',
    '.gemini/config/skills.json': '{}'
  })
  const agyChatConfig = path.join(orcaDataDirFor(home), 'antigravity-agy-chat', 'config', 'skills.json')
  const chatConfig = path.join(orcaDataDirFor(home), 'antigravity-chat', 'config', 'skills.json')
  await fs.mkdir(path.dirname(agyChatConfig), { recursive: true })
  await fs.mkdir(path.dirname(chatConfig), { recursive: true })
  await fs.writeFile(agyChatConfig, '{}')
  await fs.writeFile(chatConfig, JSON.stringify({ exclude: ['iso-skill'] }))
  const snap1 = await scanLocalHub({ homeOverride: home, showOrcaBots: false })
  const item1 = snap1.scopes.agy.customSkills.find((s) => s.name === 'iso-skill')!
  assert.equal(item1.activation?.state, 'mixed')
  assert.deepEqual(
    item1.activation?.targets?.map((t) => t.id),
    ['agy-global', 'agy-orca', 'agy-orca-chat']
  )

  await setAgySkillEnabled(home, {
    name: 'iso-skill',
    skillPath: item1.path,
    enabled: true,
    targetId: 'agy-orca-chat'
  })
  const snap2 = await scanLocalHub({ homeOverride: home, showOrcaBots: false })
  assert.equal(snap2.scopes.agy.customSkills.find((s) => s.name === 'iso-skill')?.activation?.state, 'on')
})

test('AGY isolated runtime follows platform env only for the default home and stays isolated for homeOverride', async () => {
  if (process.platform !== 'linux') return
  const home = await makeTempHome({
    '.agents/skills/iso-env/SKILL.md': '---\nname: iso-env\ndescription: Iso env\n---\n',
    '.gemini/config/skills.json': '{}'
  })
  const dataRoot = await makeTempHome({
    'orca/antigravity-agy-chat/config/skills.json': JSON.stringify({ exclude: ['iso-env'] })
  })
  const prevXdg = process.env.XDG_CONFIG_HOME
  const prevHome = process.env.HOME
  process.env.XDG_CONFIG_HOME = dataRoot
  try {
    // When homeOverride differs from os.homedir(), host XDG_CONFIG_HOME must be ignored.
    const isolatedSnap = await scanLocalHub({ homeOverride: home, showOrcaBots: false })
    const isolatedItem = isolatedSnap.scopes.agy.customSkills.find((s) => s.name === 'iso-env')!
    assert.equal(isolatedItem.activation?.targets?.some((t) => t.id === 'agy-orca'), false)

    // When home matches os.homedir(), XDG_CONFIG_HOME is followed.
    process.env.HOME = home
    const defaultSnap = await scanLocalHub({ homeOverride: home, showOrcaBots: false })
    const defaultItem = defaultSnap.scopes.agy.customSkills.find((s) => s.name === 'iso-env')!
    assert.equal(defaultItem.activation?.state, 'mixed')
    const target = defaultItem.activation?.targets?.find((t) => t.id === 'agy-orca')
    assert.equal(
      target?.configPath,
      path.join(dataRoot, 'orca', 'antigravity-agy-chat', 'config', 'skills.json')
    )
  } finally {
    restoreEnv('XDG_CONFIG_HOME', prevXdg)
    restoreEnv('HOME', prevHome)
  }
})

test('AGY isolated runtime skills linked to an external repository stay readable', async () => {
  const external = await makeTempHome({
    'linked-skill/SKILL.md': '---\nname: linked-skill\ndescription: Linked external skill\n---\nBody\n'
  })
  const home = await makeTempHome({
    '.gemini/config/skills.json': '{}'
  })
  const isolatedSkills = path.join(orcaDataDirFor(home), 'antigravity-agy-chat', 'config', 'skills')
  await fs.mkdir(isolatedSkills, { recursive: true })
  await fs.symlink(
    path.join(external, 'linked-skill'),
    path.join(isolatedSkills, 'linked-skill'),
    'junction'
  )

  const snap = await scanLocalHub({ homeOverride: home, showOrcaBots: false })
  const item = snap.scopes.agy.customSkills.find((s) => s.name === 'linked-skill')!
  assert.equal(item.description, 'Linked external skill')
  assert.ok(item.skillMdPath?.endsWith('SKILL.md'))
  assert.ok(item.fileCount >= 1)

  const extraRoots = await collectAllowedExtraRoots(home, [])
  const files = await listSkillFiles({ skillPath: item.path, homeDir: home, extraRoots })
  assert.ok(files.defaultFilePath?.endsWith('SKILL.md'))
  assert.ok(files.nodes.some((node) => node.label === 'SKILL.md'))
})

test('AGY CLI builtin skills are read from antigravity-cli builtin skills', async () => {
  const home = await makeTempHome({
    '.gemini/config/skills.json': '{}',
    '.gemini/antigravity-cli/builtin/skills/cli-builtin/SKILL.md':
      '---\nname: cli-builtin\ndescription: CLI builtin\n---\n'
  })
  const scan = () => scanLocalHub({ homeOverride: home, showOrcaBots: false })
  const item = (await scan()).scopes.agy.systemSkills.find((s) => s.name === 'cli-builtin')
  assert.ok(item)
  assert.equal(item.activation?.state, 'on')

  await saveSkillSwitch(home, {
    cli: 'agy',
    name: 'cli-builtin',
    value: 'off',
    skillPath: item.path
  })
  const after = (await scan()).scopes.agy.systemSkills.find((s) => s.name === 'cli-builtin')
  assert.equal(after?.activation?.state, 'off')
})

test('Shared skills track mixed cross-provider states and roll back on failed multi-provider update', async () => {
  const home = await makeTempHome({
    '.agents/skills/combo/SKILL.md': '---\nname: combo\ndescription: Combo\n---\n',
    '.claude/settings.json': JSON.stringify({ theme: 'dark' }),
    '.codex/config.toml': '# preserve comment\nmodel = "gpt-5"\n',
    '.gemini/config/skills.json': JSON.stringify({ exclude: ['combo'] })
  })
  await fs.mkdir(path.join(home, '.claude', 'skills'), { recursive: true })
  await fs.symlink(
    path.join(home, '.agents', 'skills', 'combo'),
    path.join(home, '.claude', 'skills', 'combo'),
    'junction'
  )

  const snap1 = await scanLocalHub({ homeOverride: home, showOrcaBots: false })
  const sharedItem = snap1.scopes.shared.customSkills.find((s) => s.name === 'combo')!
  // Claude=on, Codex=on, AGY=off => mixed
  assert.equal(sharedItem.activation?.state, 'mixed')
  assert.equal(sharedItem.activation?.targets?.length, 3)
  const hiddenSnap = await scanLocalHub({
    homeOverride: home,
    showOrcaBots: false,
    visibility: { claude: false, codex: true, agy: true, dsh: true, shared: true, bots: false }
  })
  const hiddenItem = hiddenSnap.scopes.shared.customSkills.find((s) => s.name === 'combo')!
  assert.equal(hiddenItem.activation?.state, 'mixed')
  assert.equal(hiddenItem.activation?.targets?.length, 3)

  // Simulate broken AGY skills.json (unparseable? replaceText writes cleanly unless directory blocks write):
  // Make ~/.gemini/config/skills.json a directory so writing to AGY fails AFTER Codex succeeded!
  await fs.rm(path.join(home, '.gemini', 'config', 'skills.json'))
  await fs.mkdir(path.join(home, '.gemini', 'config', 'skills.json'))

  const codexBefore = await fs.readFile(path.join(home, '.codex', 'config.toml'), 'utf8')
  await assert.rejects(
    saveSkillSwitch(home, {
      cli: 'shared',
      name: 'combo',
      value: 'off',
      skillPath: sharedItem.path
    })
  )
  // Codex config.toml must be rolled back intact after AGY failed!
  const codexAfter = await fs.readFile(path.join(home, '.codex', 'config.toml'), 'utf8')
  assert.equal(codexAfter, codexBefore)
})

test('Codex adapter disables and re-enables shared skills in live codex app-server runtime', async () => {
  const codexBin = await installedCli('codex')
  if (!codexBin) return

  const skillMdContent = '---\nname: live-codex-skill\ndescription: Live Codex test\n---\n'
  const home = await makeTempHome({
    '.agents/skills/live-codex-skill/SKILL.md': skillMdContent,
    '.codex/config.toml': '# keep comment\nmodel = "gpt-5"\n'
  })
  const proj = await makeTempHome({
    '.agents/skills/proj-codex/SKILL.md': '---\nname: proj-codex\ndescription: Proj\n---\n'
  })

  const scan = () =>
    scanLocalHub({
      homeOverride: home,
      showOrcaBots: false,
      workspaces: [{ name: 'ws', path: proj }]
    })

  const s1 = await scan()
  const sharedSkill = s1.scopes.codex.customSkills.find((s) => s.name === 'live-codex-skill')!
  assert.equal(sharedSkill.activation?.state, 'on')

  await saveSkillSwitch(home, {
    cli: 'codex',
    name: 'live-codex-skill',
    value: 'off',
    skillPath: sharedSkill.path
  })

  // Check real Codex app-server skills/list against isolated HOME + CODEX_HOME
  const prevHome = process.env.HOME
  process.env.HOME = home
  try {
    const listOff = (await withCodex(codexBin.path, path.join(home, '.codex'), (call) =>
      call('skills/list', { cwds: [proj], forceReload: true })
    )) as { data?: { skills?: { name: string; enabled: boolean }[] }[] }
    const reportedOff = listOff.data?.[0]?.skills?.find((s) => s.name === 'live-codex-skill')
    assert.equal(reportedOff?.enabled, false, 'Codex app-server must report live-codex-skill enabled=false')
    assert.equal(
      await fs.readFile(path.join(home, '.agents', 'skills', 'live-codex-skill', 'SKILL.md'), 'utf8'),
      skillMdContent
    )
    assert.ok((await fs.readFile(path.join(home, '.codex', 'config.toml'), 'utf8')).includes('# keep comment'))

    // Re-enable and verify
    await saveSkillSwitch(home, {
      cli: 'codex',
      name: 'live-codex-skill',
      value: 'on',
      skillPath: sharedSkill.path
    })
    const listOn = (await withCodex(codexBin.path, path.join(home, '.codex'), (call) =>
      call('skills/list', { cwds: [proj], forceReload: true })
    )) as { data?: { skills?: { name: string; enabled: boolean }[] }[] }
    const reportedOn = listOn.data?.[0]?.skills?.find((s) => s.name === 'live-codex-skill')
    assert.equal(reportedOn?.enabled, true, 'Codex app-server must report live-codex-skill restored enabled=true')
  } finally {
    restoreEnv('HOME', prevHome)
  }
})

test('Claude Code adapter uses global settings.json for global and project skills and marks cloud-synced unsupported', async () => {
  const home = await makeTempHome({
    '.claude/settings.json': JSON.stringify({ theme: 'light' }, null, 2),
    '.claude/skills/my-claude/SKILL.md': '---\nname: my-claude\n---\n',
    '.claude/skills/synced/b1/cloud-one/SKILL.md': '---\nname: cloud-one\n---\n'
  })
  const project = await makeTempHome({
    '.claude/skills/repo-claude/SKILL.md': '---\nname: repo-claude\n---\n'
  })

  const snap1 = await scanLocalHub({
    homeOverride: home,
    showOrcaBots: false,
    workspaces: [{ name: 'claude-ws', path: project }]
  })

  assert.equal(snap1.scopes.claude.systemSkills.find((s) => s.name === 'cloud-one')?.activation?.state, 'unsupported')

  // Toggle project Claude skill off -> writes global ~/.claude/settings.json and never creates project settings.local.json
  await saveSkillSwitch(home, {
    cli: 'claude',
    name: 'repo-claude',
    value: 'off',
    projectPath: project
  })
  const globalAfter = JSON.parse(await fs.readFile(path.join(home, '.claude', 'settings.json'), 'utf8')) as {
    theme?: string
    skillOverrides?: Record<string, string>
  }
  assert.equal(globalAfter.theme, 'light')
  assert.equal(globalAfter.skillOverrides?.['repo-claude'], 'off')

  const localExists = await fs
    .stat(path.join(project, '.claude', 'settings.local.json'))
    .then(() => true, () => false)
  assert.equal(localExists, false)

  const snap2 = await scanLocalHub({
    homeOverride: home,
    showOrcaBots: false,
    workspaces: [{ name: 'claude-ws', path: project }]
  })
  assert.equal(snap2.scopes.claude.projectSkills?.find((s) => s.name === 'repo-claude')?.activation?.state, 'off')

  await saveSkillSwitch(home, {
    cli: 'claude',
    name: 'repo-claude',
    value: 'on',
    projectPath: project
  })
  const globalRestored = JSON.parse(await fs.readFile(path.join(home, '.claude', 'settings.json'), 'utf8')) as {
    theme?: string
    skillOverrides?: Record<string, string>
  }
  assert.equal(globalRestored.theme, 'light')
  assert.equal(globalRestored.skillOverrides, undefined)
})

test('Codex activation reads path and name selectors from an inline skills.config array', async () => {
  const home = await makeTempHome({
    '.agents/skills/inline-path/SKILL.md': '---\nname: inline-path\ndescription: Inline path\n---\n',
    '.agents/skills/inline-name/SKILL.md': '---\nname: inline-name\ndescription: Inline name\n---\n'
  })
  const pathSkill = path.join(home, '.agents', 'skills', 'inline-path', 'SKILL.md')
  await fs.mkdir(path.join(home, '.codex'), { recursive: true })
  await fs.writeFile(
    path.join(home, '.codex', 'config.toml'),
    `[skills]\nconfig = [\n  { path = ${JSON.stringify(pathSkill)}, enabled = false },\n  { name = "inline-name", enabled = false },\n]\n`
  )

  const snap = await scanLocalHub({ homeOverride: home, showOrcaBots: false })
  assert.equal(snap.scopes.codex.customSkills.find((s) => s.name === 'inline-path')?.activation?.state, 'off')
  assert.equal(snap.scopes.codex.customSkills.find((s) => s.name === 'inline-name')?.activation?.state, 'off')
})

test('Codex project skills toggle via global ~/.codex/config.toml by exact path without affecting other projects', async () => {
  const home = await makeTempHome({ '.codex/config.toml': '# original\n' })
  const projSkillMd = '---\nname: proj-only\ndescription: Project only\n---\n'
  const project1 = await makeTempHome({
    '.codex/skills/proj-only/SKILL.md': projSkillMd
  })
  const project2 = await makeTempHome({
    '.codex/skills/proj-only/SKILL.md': '---\nname: proj-only\ndescription: Other project copy\n---\n'
  })

  const scan = () =>
    scanLocalHub({
      homeOverride: home,
      showOrcaBots: false,
      workspaces: [
        { name: 'ws1', path: project1 },
        { name: 'ws2', path: project2 }
      ]
    })

  const snap = await scan()
  const item1 = snap.scopes.codex.projectSkills?.find((s) => s.name === 'proj-only' && s.projectPath === project1)
  const item2 = snap.scopes.codex.projectSkills?.find((s) => s.name === 'proj-only' && s.projectPath === project2)
  assert.ok(item1 && item2)
  assert.equal(item1.activation?.state, 'on')
  assert.equal(item2.activation?.state, 'on')

  const codexBin = await installedCli('codex')
  if (!codexBin) return

  await saveSkillSwitch(home, {
    cli: 'codex',
    name: 'proj-only',
    value: 'off',
    skillPath: item1.path,
    projectPath: project1
  })

  const afterOff = await scan()
  assert.equal(
    afterOff.scopes.codex.projectSkills?.find((s) => s.name === 'proj-only' && s.projectPath === project1)?.activation?.state,
    'off'
  )
  assert.equal(
    afterOff.scopes.codex.projectSkills?.find((s) => s.name === 'proj-only' && s.projectPath === project2)?.activation?.state,
    'on'
  )
  assert.equal(
    await fs.stat(path.join(project1, '.codex', 'config.toml')).then(() => true, () => false),
    false
  )
  assert.equal(await fs.readFile(path.join(project1, '.codex', 'skills', 'proj-only', 'SKILL.md'), 'utf8'), projSkillMd)
  assert.ok((await fs.readFile(path.join(home, '.codex', 'config.toml'), 'utf8')).includes('# original'))

  const prevHome = process.env.HOME
  process.env.HOME = home
  try {
    const list1 = (await withCodex(codexBin.path, path.join(home, '.codex'), (call) =>
      call('skills/list', { cwds: [project1], forceReload: true })
    )) as { data?: { skills?: { name: string; enabled: boolean }[] }[] }
    assert.equal(list1.data?.[0]?.skills?.find((s) => s.name === 'proj-only')?.enabled, false)

    const list2 = (await withCodex(codexBin.path, path.join(home, '.codex'), (call) =>
      call('skills/list', { cwds: [project2], forceReload: true })
    )) as { data?: { skills?: { name: string; enabled: boolean }[] }[] }
    assert.equal(list2.data?.[0]?.skills?.find((s) => s.name === 'proj-only')?.enabled, true)
  } finally {
    restoreEnv('HOME', prevHome)
  }

  await saveSkillSwitch(home, {
    cli: 'codex',
    name: 'proj-only',
    value: 'on',
    skillPath: item1.path,
    projectPath: project1
  })
  const afterOn = await scan()
  assert.equal(
    afterOn.scopes.codex.projectSkills?.find((s) => s.name === 'proj-only' && s.projectPath === project1)?.activation?.state,
    'on'
  )
})

test('AGY project duplicate copies toggle through global manifest and respect project-manifest excludes', async () => {
  const home = await makeTempHome({ '.gemini/config/skills.json': '{}' })
  const project = await makeTempHome({
    '.agents/skills/sample/SKILL.md': '---\nname: sample\ndescription: Shared copy\n---\n',
    '.agent/skills/sample/SKILL.md': '---\nname: sample\ndescription: Agent copy\n---\n'
  })
  const agentsPath = path.join(project, '.agents', 'skills', 'sample')
  const agentPath = path.join(project, '.agent', 'skills', 'sample')
  const projectAgentManifest = path.join(project, '.agent', 'skills.json')
  const projectManifestContent = JSON.stringify({ exclude: [`/${path.basename(project)}/.agent/skills/sample`] })
  await fs.writeFile(projectAgentManifest, projectManifestContent)

  const scan = () =>
    scanLocalHub({
      homeOverride: home,
      showOrcaBots: false,
      workspaces: [{ name: 'ws', path: project }]
    })
  const states = (item: NonNullable<Awaited<ReturnType<typeof scan>>['scopes']['agy']['projectSkills']>[number]) =>
    new Map((item.activation?.targets ?? []).map((t) => [path.resolve(t.skillPath ?? ''), t.state]))

  let snap = await scan()
  let item = snap.scopes.agy.projectSkills!.find((s) => s.name === 'sample')!
  assert.equal(states(item).get(path.resolve(agentsPath)), 'on')
  assert.equal(states(item).get(path.resolve(agentPath)), 'off')

  // Toggling off writes only to global ~/.gemini/config/skills.json, never modifying project manifests.
  await saveSkillSwitch(home, {
    cli: 'agy',
    name: 'sample',
    value: 'off',
    skillPath: item.path,
    skillPaths: item.activation!.targets!.map((t) => t.skillPath!),
    projectPath: project
  })
  assert.equal(await fs.readFile(projectAgentManifest, 'utf8'), projectManifestContent)
  assert.equal(
    await fs.stat(path.join(project, '.agents', 'skills.json')).then(() => true, () => false),
    false
  )
  snap = await scan()
  item = snap.scopes.agy.projectSkills!.find((s) => s.name === 'sample')!
  assert.equal(states(item).get(path.resolve(agentsPath)), 'off')
  assert.equal(states(item).get(path.resolve(agentPath)), 'off')
  assert.equal(item.activation?.state, 'off')

  // Enabling fails clearly while project .agent/skills.json still excludes one copy, and rolls back global change.
  const globalBefore = await fs.readFile(path.join(home, '.gemini', 'config', 'skills.json'), 'utf8')
  await assert.rejects(
    saveSkillSwitch(home, {
      cli: 'agy',
      name: 'sample',
      value: 'on',
      skillPath: item.path,
      skillPaths: item.activation!.targets!.map((t) => t.skillPath!),
      projectPath: project
    }),
    /excluded by project manifest/i
  )
  assert.equal(await fs.readFile(path.join(home, '.gemini', 'config', 'skills.json'), 'utf8'), globalBefore)

  // Once the project manifest no longer excludes it, global toggle enables both copies cleanly.
  await fs.rm(projectAgentManifest)
  await saveSkillSwitch(home, {
    cli: 'agy',
    name: 'sample',
    value: 'on',
    skillPath: item.path,
    skillPaths: item.activation!.targets!.map((t) => t.skillPath!),
    projectPath: project
  })
  snap = await scan()
  item = snap.scopes.agy.projectSkills!.find((s) => s.name === 'sample')!
  assert.equal(states(item).get(path.resolve(agentsPath)), 'on')
  assert.equal(states(item).get(path.resolve(agentPath)), 'on')
  assert.equal(item.activation?.state, 'on')
})

test('AGY enabling one duplicate copy keeps its sibling copy excluded', async () => {
  const home = await makeTempHome({
    '.gemini/config/skills.json': JSON.stringify({ exclude: ['dup'] }),
    '.gemini/config/skills/dup/SKILL.md': '---\nname: dup\ndescription: Gemini copy\n---\n',
    '.agents/skills/dup/SKILL.md': '---\nname: dup\ndescription: Shared copy\n---\n'
  })
  const scan = () => scanLocalHub({ homeOverride: home, showOrcaBots: false })
  const targetRow = (
    snap: Awaited<ReturnType<typeof scan>>,
    item: NonNullable<ReturnType<typeof snap.scopes.agy.customSkills.find>>,
    targetId: string
  ) => {
    const row = skillGroups(snap, item, [])
      .flatMap((g) => g.rows)
      .find((r) => r.control?.change.kind === 'use' && r.control.change.target.targetId === targetId)
    assert.ok(row?.control?.change.kind === 'use')
    return row.control.change.target
  }

  let snap = await scan()
  let item = snap.scopes.agy.customSkills.find((s) => s.name === 'dup')!
  assert.equal(item.activation?.targets?.length, 2)
  const geminiPath = path.resolve(path.join(home, '.gemini', 'config', 'skills', 'dup'))
  const sharedPath = path.resolve(path.join(home, '.agents', 'skills', 'dup'))
  const chosen = item.activation!.targets!.find((t) => path.resolve(t.skillPath ?? '') === geminiPath)!
  const sibling = item.activation!.targets!.find((t) => path.resolve(t.skillPath ?? '') === sharedPath)!
  assert.ok(chosen && sibling)

  await saveSkillSwitch(home, { ...targetRow(snap, item, chosen.id), value: 'on' })
  snap = await scan()
  item = snap.scopes.agy.customSkills.find((s) => s.name === 'dup')!
  let states = new Map((item.activation?.targets ?? []).map((t) => [path.resolve(t.skillPath ?? ''), t.state]))
  assert.equal(states.get(geminiPath), 'on')
  assert.equal(states.get(sharedPath), 'off')
  const afterOne = JSON.parse(await fs.readFile(path.join(home, '.gemini', 'config', 'skills.json'), 'utf8')) as {
    exclude?: string[]
  }
  assert.ok(!afterOne.exclude?.includes('dup'))
  assert.ok((afterOne.exclude ?? []).length > 0)

  await saveSkillSwitch(home, { ...targetRow(snap, item, sibling.id), value: 'on' })
  snap = await scan()
  item = snap.scopes.agy.customSkills.find((s) => s.name === 'dup')!
  states = new Map((item.activation?.targets ?? []).map((t) => [path.resolve(t.skillPath ?? ''), t.state]))
  assert.equal(states.get(geminiPath), 'on')
  assert.equal(states.get(sharedPath), 'on')
  const afterBoth = JSON.parse(await fs.readFile(path.join(home, '.gemini', 'config', 'skills.json'), 'utf8')) as {
    exclude?: string[]
  }
  assert.equal(afterBoth.exclude, undefined)
})

test('Shared skill ignores an independent Claude skill with the same name', async () => {
  const home = await makeTempHome({
    '.agents/skills/other/SKILL.md': '---\nname: other\ndescription: Shared copy\n---\n',
    '.claude/skills/other/SKILL.md': '---\nname: other\ndescription: Independent Claude copy\n---\n',
    '.claude/settings.json': JSON.stringify({ theme: 'light' }),
    '.codex/config.toml': '# keep\n',
    '.gemini/config/skills.json': '{}'
  })
  const claudeFile = path.join(home, '.claude', 'settings.json')
  const before = await fs.readFile(claudeFile, 'utf8')

  const snap = await scanLocalHub({ homeOverride: home, showOrcaBots: false })
  const shared = snap.scopes.shared.customSkills.find((s) => s.name === 'other')!
  assert.ok(!(shared.activation?.targets ?? []).some((t) => t.cli === 'claude'))

  await saveSkillSwitch(home, { cli: 'shared', name: 'other', value: 'off', skillPath: shared.path })
  assert.match(await fs.readFile(claudeFile, 'utf8'), /"theme":\s*"light"/)
  assert.equal(JSON.parse(await fs.readFile(claudeFile, 'utf8')).skillOverrides, undefined)

  await assert.rejects(
    saveSkillSwitch(home, {
      cli: 'shared',
      name: 'other',
      value: 'off',
      skillPath: shared.path,
      targetId: 'claude'
    }),
    /provider|target/i
  )
  assert.equal(JSON.parse(await fs.readFile(claudeFile, 'utf8')).skillOverrides, undefined)
  assert.notEqual(before, '')
})

test('Shared rollback preserves concurrent edits to provider config files', async () => {
  const codexBin = await installedCli('codex')
  if (!codexBin) return
  const home = await makeTempHome()
  const skillMd = path.join(home, '.agents', 'skills', 'combo', 'SKILL.md')
  await fs.mkdir(path.dirname(skillMd), { recursive: true })
  await fs.writeFile(skillMd, '---\nname: combo\ndescription: Combo\n---\n')
  await fs.mkdir(path.join(home, '.codex'), { recursive: true })
  await fs.mkdir(path.join(home, '.gemini', 'config'), { recursive: true })
  const codexFile = path.join(home, '.codex', 'config.toml')
  const initialCodex = [
    '# keep',
    'model = "gpt-5"',
    '[[skills.config]]',
    `path = ${JSON.stringify(skillMd)}`,
    'enabled = false',
    ''
  ].join('\n')
  await fs.writeFile(codexFile, initialCodex)
  await fs.writeFile(
    path.join(home, '.gemini', 'team.json'),
    JSON.stringify({ entries: [{ path: path.join(home, '.agents', 'skills') }], exclude: ['combo'] })
  )
  await fs.writeFile(
    path.join(home, '.gemini', 'config', 'skills.json'),
    JSON.stringify({ inherits: [{ path: path.join(home, '.gemini', 'team.json') }] })
  )

  const scan = () => scanLocalHub({ homeOverride: home, showOrcaBots: false })
  const snap = await scan()
  const shared = snap.scopes.shared.customSkills.find((s) => s.name === 'combo')!
  assert.equal(shared.activation?.state, 'off')

  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const held = inTurn('settings agy', () => gate)
  const saving = saveSkillSwitch(home, {
    cli: 'shared',
    name: 'combo',
    value: 'on',
    skillPath: shared.path
  }).then(
    () => null,
    (error: unknown) => (error instanceof Error ? error : new Error(String(error)))
  )
  for (let i = 0; i < 300 && (await fs.readFile(codexFile, 'utf8')) === initialCodex; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.notEqual(await fs.readFile(codexFile, 'utf8'), initialCodex)
  // Wait until the Codex step has fully finished before another process edits its config.
  await inTurn('settings codex', async () => {})
  await fs.writeFile(codexFile, `${await fs.readFile(codexFile, 'utf8')}\n[features]\nmemories = false\n`)
  release()
  await held

  const error = await saving
  assert.match(error?.message ?? '', /still excluded/i)
  const after = await fs.readFile(codexFile, 'utf8')
  assert.ok(after.includes('memories = false'))
  const snapAfter = await scan()
  const codexTarget = snapAfter.scopes.shared.customSkills
    .find((s) => s.name === 'combo')
    ?.activation?.targets?.find((t) => t.cli === 'codex')
  assert.equal(codexTarget?.state, 'off')
})

test('project skills in workspaces with the same name keep distinct ids and toggle targets', async () => {
  const home = await makeTempHome({ '.claude/settings.json': '{}' })
  const p1 = await makeTempHome({
    '.claude/skills/sample/SKILL.md': '---\nname: sample\ndescription: One\n---\n'
  })
  const p2 = await makeTempHome({
    '.claude/skills/sample/SKILL.md': '---\nname: sample\ndescription: Two\n---\n'
  })
  const snap = await scanLocalHub({
    homeOverride: home,
    showOrcaBots: false,
    workspaces: [
      { name: 'repo', path: p1 },
      { name: 'repo', path: p2 }
    ]
  })
  const items = snap.scopes.claude.projectSkills ?? []
  assert.equal(items.length, 2)
  assert.notEqual(items[0].id, items[1].id)
  for (const item of items) {
    const row = skillGroups(snap, item, [])
      .find((group) => group.title === 'Skill')
      ?.rows.find((r) => r.title === 'Enabled')
    assert.ok(row?.control?.change.kind === 'use')
    assert.equal(row.control.change.target.projectPath, item.projectPath)
  }
})

test('Claude project skill writes to global settings.json even when project local settings is symlinked', async () => {
  const home = await makeTempHome({
    '.claude/settings.json': JSON.stringify({ theme: 'light' }, null, 2)
  })
  const project = await makeTempHome({
    '.claude/skills/repo-claude/SKILL.md': '---\nname: repo-claude\ndescription: Project\n---\n'
  })
  const globalFile = path.join(home, '.claude', 'settings.json')
  await fs.symlink(globalFile, path.join(project, '.claude', 'settings.local.json'))

  await saveSkillSwitch(home, {
    cli: 'claude',
    name: 'repo-claude',
    value: 'off',
    projectPath: project
  })
  const parsed = JSON.parse(await fs.readFile(globalFile, 'utf8')) as {
    theme?: string
    skillOverrides?: Record<string, string>
  }
  assert.equal(parsed.theme, 'light')
  assert.equal(parsed.skillOverrides?.['repo-claude'], 'off')
})

test('hidden providers do not leak shared skill target toggles or config paths', async () => {
  const home = await makeTempHome({
    '.agents/skills/shared-tool/SKILL.md': '---\nname: shared-tool\ndescription: Shared tool\n---\n',
    '.codex/config.toml': '# codex\n',
    '.gemini/config/skills.json': '{}',
    '.claude/settings.json': JSON.stringify({ theme: 'light' })
  })
  await fs.mkdir(path.join(home, '.claude', 'skills'), { recursive: true })
  await fs.symlink(
    path.join(home, '.agents', 'skills', 'shared-tool'),
    path.join(home, '.claude', 'skills', 'shared-tool'),
    'junction'
  )
  const scan = (visibility: {
    claude: boolean
    codex: boolean
    agy: boolean
    dsh: boolean
    shared: boolean
    bots: boolean
  }) => scanLocalHub({ homeOverride: home, showOrcaBots: false, visibility })

  const full = await scan({ claude: true, codex: true, agy: true, dsh: true, shared: true, bots: false })
  const fullItem = full.scopes.shared.customSkills.find((s) => s.name === 'shared-tool')!
  assert.deepEqual(
    new Set((fullItem.activation?.targets ?? []).map((t) => t.cli)),
    new Set(['claude', 'codex', 'agy'])
  )

  const onlyShared = await scan({ claude: false, codex: false, agy: false, dsh: false, shared: true, bots: false })
  const sharedItem = onlyShared.scopes.shared.customSkills.find((s) => s.name === 'shared-tool')!
  const groups = skillGroups(onlyShared, sharedItem, [])
  const text = JSON.stringify(groups)
  assert.ok(!text.includes('.codex/config.toml'))
  assert.ok(!text.includes('.gemini/config/skills.json'))
  assert.ok(!text.includes('.claude/settings.json'))
  assert.equal(groups.find((g) => g.title === 'Providers'), undefined)
  assert.equal(groups.find((g) => g.title === 'Configured in'), undefined)

  const hideClaude = await scan({ claude: false, codex: true, agy: true, dsh: true, shared: true, bots: false })
  const hiddenClaudeItem = hideClaude.scopes.shared.customSkills.find((s) => s.name === 'shared-tool')!
  const partial = skillGroups(hideClaude, hiddenClaudeItem, [])
  const partialText = JSON.stringify(partial)
  assert.ok(!partialText.includes('.claude/settings.json'))
  assert.ok(!partialText.includes('Claude Code'))
  const providerTitles = partial.find((g) => g.title === 'Providers')?.rows.map((r) => r.title) ?? []
  assert.ok(providerTitles.includes('Codex'))
  assert.ok(providerTitles.includes('Antigravity (AGY)'))
})

test('AGY project toggle writes global skills.json by exact path and does not disable same-named skill in another project', async () => {
  const home = await makeTempHome({
    '.gemini/config/skills.json': JSON.stringify({ unrelatedSetting: 42 }, null, 2)
  })
  const project1 = await makeTempHome({
    '.agents/skills/same-proj/SKILL.md': '---\nname: same-proj\ndescription: P1\n---\n'
  })
  const project2 = await makeTempHome({
    '.agents/skills/same-proj/SKILL.md': '---\nname: same-proj\ndescription: P2\n---\n'
  })

  const scan = () =>
    scanLocalHub({
      homeOverride: home,
      showOrcaBots: false,
      workspaces: [
        { name: 'repo', path: project1 },
        { name: 'repo', path: project2 }
      ]
    })

  const snap1 = await scan()
  const item1 = snap1.scopes.agy.projectSkills?.find((s) => s.name === 'same-proj' && s.projectPath === project1)
  const item2 = snap1.scopes.agy.projectSkills?.find((s) => s.name === 'same-proj' && s.projectPath === project2)
  assert.ok(item1 && item2)

  await saveSkillSwitch(home, {
    cli: 'agy',
    name: 'same-proj',
    value: 'off',
    skillPath: item1.path,
    projectPath: project1
  })
  assert.equal(
    await fs.stat(path.join(project1, '.agents', 'skills.json')).then(() => true, () => false),
    false
  )
  const snap2 = await scan()
  assert.equal(
    snap2.scopes.agy.projectSkills?.find((s) => s.name === 'same-proj' && s.projectPath === project1)?.activation?.state,
    'off'
  )
  assert.equal(
    snap2.scopes.agy.projectSkills?.find((s) => s.name === 'same-proj' && s.projectPath === project2)?.activation?.state,
    'on'
  )

  const agyBin = await installedCli('agy')
  if (agyBin) {
    const cmds1 = await queryAgyAcpSkills(agyBin.path, home, project1)
    assert.ok(cmds1 !== null && !cmds1.includes('same-proj'))
    const cmds2 = await queryAgyAcpSkills(agyBin.path, home, project2)
    assert.ok(cmds2?.includes('same-proj'))
  }
})

test('Codex preserves inline skills.config entries and re-enables name rules through the live app server', async () => {
  const codexBin = await installedCli('codex')
  if (!codexBin) return
  const alphaMd = '---\nname: alpha-test\ndescription: Alpha test\n---\nAlpha\n'
  const betaMd = '---\nname: beta-test\ndescription: Beta test\n---\nBeta\n'
  const home = await makeTempHome({
    '.agents/skills/alpha-test/SKILL.md': alphaMd,
    '.agents/skills/beta-test/SKILL.md': betaMd
  })
  const project = await makeTempHome()
  const config = path.join(home, '.codex', 'config.toml')
  await fs.mkdir(path.dirname(config), { recursive: true })
  await fs.writeFile(
    config,
    '# keep comment\nmodel = "gpt-5"\n[skills]\nconfig = [{ name = "alpha-test", enabled = false }]\n'
  )
  const alphaPath = path.join(home, '.agents', 'skills', 'alpha-test')
  const betaPath = path.join(home, '.agents', 'skills', 'beta-test')

  const prevHome = process.env.HOME
  process.env.HOME = home
  try {
    const list = async () => {
      const result = (await withCodex(codexBin.path, path.join(home, '.codex'), (call) =>
        call('skills/list', { cwds: [project], forceReload: true })
      )) as { data?: { skills?: { name: string; enabled: boolean }[] }[] }
      return new Map(
        (result.data?.[0]?.skills ?? [])
          .filter((s) => s.name === 'alpha-test' || s.name === 'beta-test')
          .map((s) => [s.name, s.enabled])
      )
    }

    assert.equal((await list()).get('alpha-test'), false)
    assert.equal((await list()).get('beta-test'), true)

    await saveSkillSwitch(home, { cli: 'codex', name: 'beta-test', value: 'off', skillPath: betaPath })
    let states = await list()
    assert.equal(states.get('alpha-test'), false, 'Inline exclusion of alpha-test must survive disabling beta-test')
    assert.equal(states.get('beta-test'), false)
    const afterDisable = await fs.readFile(config, 'utf8')
    assert.ok(afterDisable.includes('# keep comment'))
    assert.ok(afterDisable.includes('model = "gpt-5"'))
    assert.ok(afterDisable.includes('alpha-test'))
    assert.ok(afterDisable.includes('beta-test'))

    await saveSkillSwitch(home, { cli: 'codex', name: 'alpha-test', value: 'on', skillPath: alphaPath })
    states = await list()
    assert.equal(states.get('alpha-test'), true, 'Enabling a skill disabled by name must restore it')
    assert.equal(states.get('beta-test'), false)
    assert.equal(await fs.readFile(path.join(alphaPath, 'SKILL.md'), 'utf8'), alphaMd)
    assert.equal(await fs.readFile(path.join(betaPath, 'SKILL.md'), 'utf8'), betaMd)

    await fs.writeFile(config, '[[skills.config]]\nname = "alpha-test"\nenabled = false\n')
    await saveSkillSwitch(home, { cli: 'codex', name: 'alpha-test', value: 'on', skillPath: alphaPath })
    states = await list()
    assert.equal(states.get('alpha-test'), true)
  } finally {
    restoreEnv('HOME', prevHome)
  }
})

test('Shared AGY toggle does not enable an independent same-name AGY copy', async () => {
  const home = await makeTempHome({
    '.gemini/config/skills.json': JSON.stringify({ exclude: ['dup'] }, null, 2),
    '.gemini/config/skills/dup/SKILL.md': '---\nname: dup\ndescription: Gemini copy\n---\n',
    '.agents/skills/dup/SKILL.md': '---\nname: dup\ndescription: Shared copy\n---\n'
  })
  const scan = () => scanLocalHub({ homeOverride: home, showOrcaBots: false })

  const snap = await scan()
  const shared = snap.scopes.shared.customSkills.find((s) => s.name === 'dup')
  assert.ok(shared)
  const row = skillGroups(snap, shared, [])
    .flatMap((group) => group.rows)
    .find((r) => r.control?.change.kind === 'use' && r.control.change.target.targetId === 'agy-global')
  assert.ok(row?.control?.change.kind === 'use')

  await saveSkillSwitch(home, { ...row.control.change.target, value: 'on' })
  const after = await scan()
  const agy = after.scopes.agy.customSkills.find((s) => s.name === 'dup')
  const states = new Map(
    (agy?.activation?.targets ?? []).map((t) => [path.resolve(t.skillPath ?? ''), t.state])
  )
  assert.equal(states.get(path.resolve(home, '.agents', 'skills', 'dup')), 'on')
  assert.equal(states.get(path.resolve(home, '.gemini', 'config', 'skills', 'dup')), 'off')

  const manifest = JSON.parse(await fs.readFile(path.join(home, '.gemini', 'config', 'skills.json'), 'utf8')) as {
    exclude?: string[]
  }
  assert.ok(!(manifest.exclude ?? []).includes('dup'))
  assert.ok(
    (manifest.exclude ?? []).some((pattern) =>
      matchesAgyPattern(path.join(home, '.gemini', 'config', 'skills', 'dup'), pattern)
    )
  )
})

test('AGY project enable removes global exclude and fails clearly when a project manifest excludes the skill', async () => {
  const home = await makeTempHome({
    '.gemini/config/skills.json': JSON.stringify({ exclude: ['both'] })
  })
  const project = await makeTempHome({
    '.agents/skills/both/SKILL.md': '---\nname: both\ndescription: Both\n---\n',
    '.agents/skills.json': JSON.stringify({ exclude: ['both'] })
  })
  const scan = () =>
    scanLocalHub({
      homeOverride: home,
      showOrcaBots: false,
      workspaces: [{ name: 'ws', path: project }]
    })
  const item = (await scan()).scopes.agy.projectSkills?.find((s) => s.name === 'both')
  assert.ok(item)
  assert.equal(item.activation?.state, 'off')
  const localFile = path.join(project, '.agents', 'skills.json')
  const beforeLocal = await fs.readFile(localFile, 'utf8')
  const globalFile = path.join(home, '.gemini', 'config', 'skills.json')
  const beforeGlobal = await fs.readFile(globalFile, 'utf8')

  await assert.rejects(
    saveSkillSwitch(home, {
      cli: 'agy',
      name: 'both',
      value: 'on',
      skillPath: item.path,
      skillPaths: item.activation?.targets?.map((t) => t.skillPath!),
      projectPath: project
    }),
    /excluded by project manifest/i
  )
  assert.equal(await fs.readFile(localFile, 'utf8'), beforeLocal)
  assert.equal(await fs.readFile(globalFile, 'utf8'), beforeGlobal)
  assert.equal((await scan()).scopes.agy.projectSkills?.find((s) => s.name === 'both')?.activation?.state, 'off')

  // Removing the project exclude leaves only the global exclude, which global toggle removes cleanly.
  await fs.rm(localFile)
  await saveSkillSwitch(home, {
    cli: 'agy',
    name: 'both',
    value: 'on',
    skillPath: item.path,
    skillPaths: item.activation?.targets?.map((t) => t.skillPath!),
    projectPath: project
  })
  assert.equal((await scan()).scopes.agy.projectSkills?.find((s) => s.name === 'both')?.activation?.state, 'on')
})

test('Claude project enable clears global override and fails clearly when project settings override it', async () => {
  const home = await makeTempHome({
    '.claude/settings.json': JSON.stringify({ skillOverrides: { double: 'off' }, theme: 'light' }, null, 2)
  })
  const project = await makeTempHome({
    '.claude/skills/double/SKILL.md': '---\nname: double\ndescription: Double\n---\n'
  })
  const globalFile = path.join(home, '.claude', 'settings.json')
  const scan = () =>
    scanLocalHub({
      homeOverride: home,
      showOrcaBots: false,
      workspaces: [{ name: 'ws', path: project }]
    })
  assert.equal(
    (await scan()).scopes.claude.projectSkills?.find((s) => s.name === 'double')?.activation?.state,
    'off'
  )

  // Enabling clears the global override in ~/.claude/settings.json.
  await saveSkillSwitch(home, { cli: 'claude', name: 'double', value: 'on', projectPath: project })
  assert.equal(
    (await scan()).scopes.claude.projectSkills?.find((s) => s.name === 'double')?.activation?.state,
    'on'
  )
  assert.equal(JSON.parse(await fs.readFile(globalFile, 'utf8')).skillOverrides, undefined)

  // If a project-level settings file overrides it off, enabling fails clearly without touching global settings.json.
  const localFile = path.join(project, '.claude', 'settings.local.json')
  await fs.writeFile(localFile, JSON.stringify({ skillOverrides: { double: 'off' } }, null, 2))
  assert.equal(
    (await scan()).scopes.claude.projectSkills?.find((s) => s.name === 'double')?.activation?.state,
    'off'
  )
  await assert.rejects(
    saveSkillSwitch(home, { cli: 'claude', name: 'double', value: 'on', projectPath: project }),
    /disabled in project/i
  )
  assert.equal(JSON.parse(await fs.readFile(globalFile, 'utf8')).skillOverrides, undefined)

  await fs.rm(localFile)
  await fs.writeFile(
    path.join(project, '.claude', 'settings.json'),
    JSON.stringify({ skillOverrides: { double: 'off' } }, null, 2)
  )
  await assert.rejects(
    saveSkillSwitch(home, { cli: 'claude', name: 'double', value: 'on', projectPath: project }),
    /disabled in project/i
  )
})

test('DeepSeek Harness discovers user, shared, and project skills and toggles excludedSkills in cordis.patch.yml', async () => {
  const home = await makeTempHome({
    '.dsh/skills/dsh-local/SKILL.md': '---\nname: dsh-local\ndescription: Local DSH skill\n---\n',
    '.dsh/skills/.system/hidden-sys/SKILL.md': '---\nname: hidden-sys\ndescription: Skipped by DSH\n---\n',
    '.agents/skills/shared-one/SKILL.md': '---\nname: shared-one\ndescription: Shared skill\n---\n'
  })
  const project = await makeTempHome({
    '.dsh/skills/proj-dsh/SKILL.md': '---\nname: proj-dsh\ndescription: Project DSH skill\n---\n',
    '.agents/skills/proj-shared/SKILL.md': '---\nname: proj-shared\ndescription: Project shared skill\n---\n'
  })
  const scan = () =>
    scanLocalHub({
      homeOverride: home,
      showOrcaBots: false,
      workspaces: [{ name: 'demo', path: project }]
    })

  const snap1 = await scan()
  assert.equal(snap1.scopes.dsh.exists, true)
  const customNames = snap1.scopes.dsh.customSkills.map((s) => s.name)
  assert.deepEqual(customNames, ['dsh-local', 'shared-one'])
  assert.equal(snap1.scopes.dsh.customSkills.find((s) => s.name === 'hidden-sys'), undefined)
  assert.deepEqual(
    (snap1.scopes.dsh.projectSkills ?? []).map((s) => s.name),
    ['proj-dsh', 'proj-shared']
  )
  assert.equal(snap1.skillMatrix.find((r) => r.name === 'dsh-local')?.dsh, 'real')
  assert.equal(snap1.scopes.dsh.customSkills.find((s) => s.name === 'dsh-local')?.activation?.state, 'on')

  // Disable dsh-local -> creates ~/.dsh/cordis.patch.yml
  await saveSkillSwitch(home, { cli: 'dsh', name: 'dsh-local', value: 'off' })
  const patchFile = path.join(home, '.dsh', 'cordis.patch.yml')
  const offText = await fs.readFile(patchFile, 'utf8')
  assert.match(offText, /id:\s*tool-skill/)
  assert.match(offText, /excludedSkills:/)
  assert.match(offText, /dsh-local/)
  assert.equal((await scan()).scopes.dsh.customSkills.find((s) => s.name === 'dsh-local')?.activation?.state, 'off')

  // Disable a project skill too -> appended to excludedSkills
  await saveSkillSwitch(home, { cli: 'dsh', name: 'proj-dsh', value: 'off', projectPath: project })
  const snap2 = await scan()
  assert.equal(snap2.scopes.dsh.customSkills.find((s) => s.name === 'dsh-local')?.activation?.state, 'off')
  assert.equal(snap2.scopes.dsh.projectSkills?.find((s) => s.name === 'proj-dsh')?.activation?.state, 'off')

  // Re-enable both -> cleans up entry and leaves valid YAML list `[]` (never blank)
  await saveSkillSwitch(home, { cli: 'dsh', name: 'dsh-local', value: 'on' })
  await saveSkillSwitch(home, { cli: 'dsh', name: 'proj-dsh', value: 'on', projectPath: project })
  const finalText = await fs.readFile(patchFile, 'utf8')
  assert.equal(finalText.trim(), '[]')
  const snap3 = await scan()
  assert.equal(snap3.scopes.dsh.customSkills.find((s) => s.name === 'dsh-local')?.activation?.state, 'on')
  assert.equal(snap3.scopes.dsh.projectSkills?.find((s) => s.name === 'proj-dsh')?.activation?.state, 'on')
})

test('DeepSeek Harness preserves comments, !!js expressions, unrelated entries, and sibling config keys', async () => {
  const original = [
    '# Machine-local DSH overrides',
    '- id: tool-plugin-manager',
    '  disabled: !!js "!ctx.get(\'profileContext\')"',
    '- id: tool-skill # keep inline comment',
    '  config:',
    '    catalogDescriptionMaxLength: 500',
    '- id: custom-hook',
    '  config:',
    '    enabled: true',
    ''
  ].join('\n')
  const home = await makeTempHome({
    '.dsh/cordis.patch.yml': original,
    '.dsh/skills/alpha/SKILL.md': '---\nname: alpha\ndescription: Alpha\n---\n'
  })
  const patchFile = path.join(home, '.dsh', 'cordis.patch.yml')

  await saveSkillSwitch(home, { cli: 'dsh', name: 'alpha', value: 'off' })
  const afterOff = await fs.readFile(patchFile, 'utf8')
  assert.ok(afterOff.includes('# Machine-local DSH overrides'))
  assert.ok(afterOff.includes('!!js "!ctx.get(\'profileContext\')"'))
  assert.ok(afterOff.includes('catalogDescriptionMaxLength: 500'))
  assert.ok(afterOff.includes('custom-hook'))
  assert.ok(afterOff.includes('alpha'))

  await saveSkillSwitch(home, { cli: 'dsh', name: 'alpha', value: 'on' })
  const afterOn = await fs.readFile(patchFile, 'utf8')
  assert.ok(afterOn.includes('# Machine-local DSH overrides'))
  assert.ok(afterOn.includes('!!js "!ctx.get(\'profileContext\')"'))
  assert.ok(afterOn.includes('catalogDescriptionMaxLength: 500'))
  assert.ok(!afterOn.includes('excludedSkills'))
  assert.ok(!afterOn.includes('alpha'))
})

test('DeepSeek Harness respects profiles/acp/cordis.patch.yml and overrides it via home patch without editing profile', async () => {
  const profileYaml = [
    '- id: tool-skill',
    '  config:',
    '    catalogDescriptionMaxLength: 420',
    '    excludedSkills:',
    '      - from-profile',
    ''
  ].join('\n')
  const home = await makeTempHome({
    '.dsh/profiles/acp/cordis.patch.yml': profileYaml,
    '.dsh/skills/from-profile/SKILL.md': '---\nname: from-profile\ndescription: Profile excluded\n---\n'
  })
  const profileFile = path.join(home, '.dsh', 'profiles', 'acp', 'cordis.patch.yml')
  const homeFile = path.join(home, '.dsh', 'cordis.patch.yml')

  const snap1 = await scanLocalHub({ homeOverride: home, showOrcaBots: false })
  assert.equal(snap1.scopes.dsh.customSkills.find((s) => s.name === 'from-profile')?.activation?.state, 'off')

  // Enabling writes home patch with explicit empty excludedSkills and preserves catalogDescriptionMaxLength
  await saveSkillSwitch(home, { cli: 'dsh', name: 'from-profile', value: 'on' })
  assert.equal(await fs.readFile(profileFile, 'utf8'), profileYaml)
  const homeText = await fs.readFile(homeFile, 'utf8')
  assert.ok(homeText.includes('catalogDescriptionMaxLength: 420'))
  assert.ok(homeText.includes('excludedSkills: []'))

  const snap2 = await scanLocalHub({ homeOverride: home, showOrcaBots: false })
  assert.equal(snap2.scopes.dsh.customSkills.find((s) => s.name === 'from-profile')?.activation?.state, 'on')
})

test('DeepSeek Harness refuses invalid skill names, dynamic !!js excludedSkills, disabled tool-skill, and broken YAML', async () => {
  // 1. Invalid skill name
  const home1 = await makeTempHome({
    '.dsh/skills/Bad_Name/SKILL.md': '---\nname: Bad_Name\ndescription: Invalid DSH name\n---\n'
  })
  const snap1 = await scanLocalHub({ homeOverride: home1, showOrcaBots: false })
  const bad = snap1.scopes.dsh.customSkills.find((s) => s.name === 'Bad_Name')!
  assert.equal(bad.activation?.state, 'unsupported')
  await assert.rejects(saveSkillSwitch(home1, { cli: 'dsh', name: 'Bad_Name', value: 'off' }), /naming rules/i)

  // 2. Dynamic !!js excludedSkills
  const jsYaml = '- id: tool-skill\n  config:\n    excludedSkills: !!js "[\'alpha\']"\n'
  const home2 = await makeTempHome({
    '.dsh/cordis.patch.yml': jsYaml,
    '.dsh/skills/alpha/SKILL.md': '---\nname: alpha\ndescription: Alpha\n---\n'
  })
  const snap2 = await scanLocalHub({ homeOverride: home2, showOrcaBots: false })
  assert.equal(snap2.scopes.dsh.customSkills.find((s) => s.name === 'alpha')?.activation?.state, 'unsupported')
  await assert.rejects(saveSkillSwitch(home2, { cli: 'dsh', name: 'alpha', value: 'off' }), /!!js/i)
  assert.equal(await fs.readFile(path.join(home2, '.dsh', 'cordis.patch.yml'), 'utf8'), jsYaml)

  // 3. Disabled tool-skill
  const disabledYaml = '- id: tool-skill\n  disabled: true\n'
  const home3 = await makeTempHome({
    '.dsh/cordis.patch.yml': disabledYaml,
    '.dsh/skills/alpha/SKILL.md': '---\nname: alpha\ndescription: Alpha\n---\n'
  })
  const snap3 = await scanLocalHub({ homeOverride: home3, showOrcaBots: false })
  assert.equal(snap3.scopes.dsh.customSkills.find((s) => s.name === 'alpha')?.activation?.state, 'unsupported')
  await assert.rejects(saveSkillSwitch(home3, { cli: 'dsh', name: 'alpha', value: 'off' }), /disabled/i)

  // 4. Broken YAML
  const brokenYaml = '- id: [broken\n'
  const home4 = await makeTempHome({
    '.dsh/cordis.patch.yml': brokenYaml,
    '.dsh/skills/alpha/SKILL.md': '---\nname: alpha\ndescription: Alpha\n---\n'
  })
  const snap4 = await scanLocalHub({ homeOverride: home4, showOrcaBots: false })
  assert.equal(snap4.scopes.dsh.customSkills.find((s) => s.name === 'alpha')?.activation?.state, 'unsupported')
  await assert.rejects(saveSkillSwitch(home4, { cli: 'dsh', name: 'alpha', value: 'off' }), /could not be parsed/i)
  assert.equal(await fs.readFile(path.join(home4, '.dsh', 'cordis.patch.yml'), 'utf8'), brokenYaml)
})

test('Shared skills coordinate DeepSeek Harness alongside Codex and AGY and roll back cleanly on failure', async () => {
  const home = await makeTempHome({
    '.agents/skills/shared-dsh/SKILL.md': '---\nname: shared-dsh\ndescription: Shared across Codex, AGY, and DSH\n---\n',
    '.agents/skills/Invalid_Shared/SKILL.md': '---\nname: Invalid_Shared\ndescription: Bad name for DSH\n---\n',
    '.codex/config.toml': '# Codex config\n',
    '.gemini/config/skills.json': JSON.stringify({}),
    '.dsh/cordis.patch.yml': '[]\n'
  })

  const snap1 = await scanLocalHub({ homeOverride: home, showOrcaBots: false })
  const sharedItem = snap1.scopes.shared.customSkills.find((s) => s.name === 'shared-dsh')!
  assert.equal(sharedItem.activation?.state, 'on')
  assert.ok(sharedItem.activation?.targets?.some((t) => t.cli === 'dsh'))
  assert.ok(sharedItem.activation?.targets?.some((t) => t.cli === 'agy'))

  // Unsupported DSH target on Invalid_Shared must NOT make shared state falsely mixed or block AGY toggle
  const invalidShared = snap1.scopes.shared.customSkills.find((s) => s.name === 'Invalid_Shared')!
  assert.equal(invalidShared.activation?.state, 'on')
  assert.equal(invalidShared.activation?.targets?.find((t) => t.cli === 'dsh')?.state, 'unsupported')

  // Toggle only DSH off -> shared state becomes mixed
  await saveSkillSwitch(home, {
    cli: 'shared',
    name: 'shared-dsh',
    value: 'off',
    skillPath: sharedItem.path,
    targetId: 'dsh'
  })
  const snap2 = await scanLocalHub({ homeOverride: home, showOrcaBots: false })
  assert.equal(snap2.scopes.shared.customSkills.find((s) => s.name === 'shared-dsh')?.activation?.state, 'mixed')

  // Toggle globally off -> both AGY and DSH off
  await saveSkillSwitch(home, {
    cli: 'shared',
    name: 'shared-dsh',
    value: 'off',
    skillPath: sharedItem.path
  })
  const snap3 = await scanLocalHub({ homeOverride: home, showOrcaBots: false })
  assert.equal(snap3.scopes.shared.customSkills.find((s) => s.name === 'shared-dsh')?.activation?.state, 'off')
  assert.equal(snap3.scopes.dsh.customSkills.find((s) => s.name === 'shared-dsh')?.activation?.state, 'off')

  // Force DSH write failure by replacing cordis.patch.yml with a directory -> AGY change must roll back!
  const agyBefore = await fs.readFile(path.join(home, '.gemini', 'config', 'skills.json'), 'utf8')
  await fs.rm(path.join(home, '.dsh', 'cordis.patch.yml'))
  await fs.mkdir(path.join(home, '.dsh', 'cordis.patch.yml'))
  await assert.rejects(
    saveSkillSwitch(home, {
      cli: 'shared',
      name: 'shared-dsh',
      value: 'on',
      skillPath: sharedItem.path
    })
  )
  assert.equal(await fs.readFile(path.join(home, '.gemini', 'config', 'skills.json'), 'utf8'), agyBefore)
})

test('DeepSeek Harness blocks .credentials.yaml and redacts secrets in cordis.patch.yml previews', async () => {
  const home = await makeTempHome({
    '.dsh/.credentials.yaml': 'deepseek:\n  apiKey: sk-super-secret-cred\n',
    '.dsh/cordis.patch.yml': [
      '- id: llm-custom',
      '  config:',
      '    apiKey: sk-unquoted-secret-123456',
      '    token: "tok-quoted-secret-654321"',
      '    model: deepseek-reasoner',
      ''
    ].join('\n')
  })

  const credPreview = await readSafeFilePreview({
    filePath: path.join(home, '.dsh', '.credentials.yaml'),
    homeDir: home
  })
  assert.equal(credPreview.redacted, true)
  assert.ok(!credPreview.content.includes('sk-super-secret-cred'))
  assert.match(credPreview.content, /Preview blocked/i)

  const patchPreview = await readSafeFilePreview({
    filePath: path.join(home, '.dsh', 'cordis.patch.yml'),
    homeDir: home,
    forceRedact: true
  })
  assert.equal(patchPreview.exists, true)
  assert.equal(patchPreview.redacted, true)
  assert.ok(!patchPreview.content.includes('sk-unquoted-secret-123456'))
  assert.ok(!patchPreview.content.includes('tok-quoted-secret-654321'))
  assert.ok(patchPreview.content.includes('deepseek-reasoner'))
})

test('Shared detects antigravity-chat alone and extraRoots allow secret lookup in isolated AGY config', async () => {
  const home = await makeTempHome({
    '.agents/skills/chat-only-skill/SKILL.md': '---\nname: chat-only-skill\ndescription: Chat only\n---\n'
  })
  const chatConfigDir = path.join(orcaDataDirFor(home), 'antigravity-chat', 'config')
  await fs.mkdir(chatConfigDir, { recursive: true })
  await fs.writeFile(path.join(chatConfigDir, 'skills.json'), JSON.stringify({ exclude: ['chat-only-skill'] }))
  const secretFile = path.join(chatConfigDir, 'config.json')
  await fs.writeFile(secretFile, JSON.stringify({ apiKey: 'sk-isolated-agy-secret-999' }, null, 2))

  const snap = await scanLocalHub({ homeOverride: home, showOrcaBots: false })
  const shared = snap.scopes.shared.customSkills.find((s) => s.name === 'chat-only-skill')!
  assert.ok(shared.activation?.targets?.some((t) => t.id === 'agy-orca-chat' && t.state === 'off'))

  const extraRoots = await collectAllowedExtraRoots(home, [])
  const found = new Map<string, string>()
  const preview = await readSafeFilePreview({
    filePath: secretFile,
    homeDir: home,
    extraRoots,
    forceRedact: true,
    found
  })
  assert.equal(preview.exists, true)
  assert.equal(preview.redacted, true)
  assert.ok(!preview.content.includes('sk-isolated-agy-secret-999'))
  assert.ok([...found.values()].includes('sk-isolated-agy-secret-999'))
})
