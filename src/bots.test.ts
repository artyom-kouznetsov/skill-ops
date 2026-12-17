import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, assert, test } from 'orca/testing'
import { deleteLeftover, readOrcaBots } from './bots.ts'
import { listSkillFiles, readSafeFilePreview, scanLocalHub } from './adapters/scanner.ts'
import { backUp, canEdit, saveText } from './files.ts'
import { botGroups, memoryFacts } from './panel/view-model.ts'
import type { HubSnapshot } from './protocol.ts'

const folders: string[] = []
afterEach(async () => {
  for (const folder of folders.splice(0)) await fs.rm(folder, { recursive: true, force: true })
})

async function makeFolder(files: Record<string, string>): Promise<string> {
  // The real path, because the temporary folder itself can be a link.
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'skill-ops-bots-')))
  folders.push(root)
  for (const [name, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true })
    await fs.writeFile(path.join(root, name), text)
  }
  return root
}

test("reads a bot's project, workspaces and model from Orca's database", async () => {
  const dataDir = await makeFolder({ 'orca-profile-index.json': '{"activeProfileId":"p"}', 'profiles/p/x': '' })
  const db = new DatabaseSync(path.join(dataDir, 'profiles', 'p', 'profile-state.db'))
  db.prepare('create table profile_state_documents (domain text, payload text)').run()
  db.prepare('create table profile_state_document_parts (domain text, part_key text, payload text)').run()
  const add = (domain: string, value: unknown) =>
    db.prepare('insert into profile_state_documents values (?, ?)').run(domain, JSON.stringify(value))
  add('bots', [
    { id: 'b1', name: 'Writer', folder: 'book', agent: 'claude', projectId: 'repo:r1', launch: { model: 'm1', options: { effort: 'high' } }, updatedAt: 1 },
    { id: 'b2', name: 'Plain', folder: 'plain', agent: 'codex', paused: true, updatedAt: 1 }
  ])
  add('repos', [{ id: 'r1', path: '/code/books', displayName: 'Books' }])
  add('projects', [{ id: 'repo:r1', displayName: 'Books', sourceRepoIds: ['r1'] }])
  db.prepare("insert into profile_state_document_parts values ('worktreeMeta', ?, ?)").run(
    JSON.stringify(['r1::/code/books']),
    JSON.stringify({ displayName: 'Books', botOwner: { botId: 'b1' } })
  )
  db.close()

  const bots = await readOrcaBots(dataDir)
  assert.deepEqual(bots?.get('book'), {
    id: 'b1',
    agent: 'claude',
    paused: false,
    project: { name: 'Books', path: '/code/books' },
    workspaces: [{ name: 'Books', path: '/code/books' }],
    model: 'm1',
    effort: 'high'
  })
  assert.equal(bots?.get('plain')?.project, null)
  assert.equal(await readOrcaBots(path.join(dataDir, 'nothing')), null)

  const orca = bots?.get('book')
  const snapshot = { bots: [{ id: 'book', name: 'Writer', rootPath: '', docs: [], skills: [], orca }] } as unknown as HubSnapshot
  const models = [
    { id: 'm1', name: 'Model 1', efforts: ['low', 'high'] },
    { id: 'm2', name: 'Model 2', efforts: ['max'] }
  ]
  const rows = botGroups(snapshot, 'book', models)[0].rows
  const effort = rows.find((r) => r.title === 'Effort')?.control
  assert.equal(rows[0].value, 'Books')
  assert.deepEqual(effort?.choices.map((c) => c.value), ['low', 'high'])
})

test('never deletes a bot folder it cannot check with Orca', async () => {
  const home = await makeFolder({ '.orca/bots/old/bot.json': '{"id":"x"}' })
  for (const folder of ['old', '..', '../..', '.']) {
    await assert.rejects(deleteLeftover(home, folder))
  }
  assert.ok((await fs.stat(path.join(home, '.orca', 'bots', 'old'))).isDirectory())
})

test('edits own files only, and only when nobody else changed them', async () => {
  const home = await makeFolder({
    '.claude/CLAUDE.md': '﻿# One\r\nTwo\r\n',
    '.claude/settings.json': '{}',
    '.claude/skills/mine/SKILL.md': 'a',
    '.claude/skills/mine/pic.png': 'a',
    '.claude/skills/synced/x/SKILL.md': 'a',
    '.claude/skills/orca-cli/SKILL.md': 'a',
    '.orca/bots/book/SOUL.md': 'a',
    '.orca/bots/book/AGENTS.md': 'a',
    '.gemini/x': ''
  })
  const at = (name: string) => path.join(home, name)
  const allowed = ['.claude/CLAUDE.md', '.claude/skills/mine/SKILL.md', '.orca/bots/book/SOUL.md', '.gemini/GEMINI.md']
  const refused = ['.claude/settings.json', '.claude/skills/mine/pic.png', '.claude/skills/synced/x/SKILL.md', '.claude/skills/orca-cli/SKILL.md', '.orca/bots/book/AGENTS.md', '.claude/skills/mine/../../settings.json', 'x.md']
  for (const name of allowed) assert.ok(await canEdit(home, at(name)), name)
  for (const name of refused) assert.ok(!(await canEdit(home, at(name))), name)

  await saveText(home, at('.claude/CLAUDE.md'), '# One\r\nTwo\r\n', '# One\nThree\n')
  assert.equal(await fs.readFile(at('.claude/CLAUDE.md'), 'utf8'), '﻿# One\r\nThree\r\n')
  await assert.rejects(saveText(home, at('.claude/CLAUDE.md'), '# One\nTwo\n', 'x'), /changed in the meantime/)
  await saveText(home, at('.gemini/GEMINI.md'), '', '# New\n')
  assert.equal(await fs.readFile(at('.gemini/GEMINI.md'), 'utf8'), '# New\n')
  assert.equal((await fs.readdir(at('.skill-ops/backups/files'))).length, 1)

  await fs.mkdir(at('.agents/.orca-skill-digests/new-orca'), { recursive: true })
  await fs.mkdir(at('.agents/skills/new-orca'), { recursive: true })
  await fs.writeFile(at('.agents/skills/new-orca/SKILL.md'), 'a')
  assert.ok(!(await canEdit(home, at('.agents/skills/new-orca/SKILL.md'))))
})

test('lists the facts of a memory', () => {
  assert.deepEqual(memoryFacts('# Memory\n\n- one\r\n- two `x`\ntext\n'), ['one', 'two `x`'])
})

test('two saves at once keep the file and every backup', async () => {
  const home = await makeFolder({ '.claude/CLAUDE.md': 'a\n', '.claude/skills/x/SKILL.md': 'x\n' })
  const file = path.join(home, '.claude', 'CLAUDE.md')
  for (let i = 0; i < 30; i++) {
    const before = await fs.readFile(file, 'utf8')
    const results = await Promise.allSettled([saveText(home, file, before, `one ${i}\n`), saveText(home, file, before, `two ${i}\n`)])
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1)
    const winner = results[0].status === 'fulfilled' ? 'one' : 'two'
    assert.equal(await fs.readFile(file, 'utf8'), `${winner} ${i}\n`)
  }
  await Promise.all([backUp(home, 'files', '/a/SKILL.md', 'one'), backUp(home, 'files', '/b/SKILL.md', 'two'), backUp(home, 'files', '/b/SKILL.md', 'three')])
  const folders = await fs.readdir(path.join(home, '.skill-ops', 'backups', 'files'))
  const counts = await Promise.all(folders.map(async (f) => (await fs.readdir(path.join(home, '.skill-ops', 'backups', 'files', f))).length))
  assert.deepEqual(counts.sort((a, b) => a - b), [1, 2, 20])
  assert.deepEqual((await fs.readdir(path.join(home, '.claude'))).sort(), ['CLAUDE.md', 'skills'])
})

test('leaves files that are not UTF-8 alone', async () => {
  const home = await makeFolder({ '.claude/CLAUDE.md': '' })
  const file = path.join(home, '.claude', 'CLAUDE.md')
  await fs.writeFile(file, Buffer.from('\uFEFF# 中文\n', 'utf16le'))
  const before = await fs.readFile(file)
  assert.equal((await readSafeFilePreview({ filePath: file, homeDir: home })).content, '# 中文\n')
  assert.ok(!(await canEdit(home, file)))
  await assert.rejects(saveText(home, file, '# 中文\n', 'x'))
  assert.deepEqual(await fs.readFile(file), before)
})

test('follows links only where a skill may lead', async () => {
  const outside = await makeFolder({ 'secret.md': 'OUTSIDE', 'repo-skill/SKILL.md': '# Mine', 'repo-skill/a.md': 'A' })
  const home = await makeFolder({
    '.claude/skills/evil/SKILL.md': 'x',
    '.claude/.credentials.json': '{"t":"SYN"}',
    '.claude/scripts/.env': 'TOKEN=SYN_ENVFILE',
    '.orca/bots/b/bot.json': '{}',
    '.orca/bots/b/skills/x': ''
  })
  const link = (to: string, from: string) => fs.symlink(to, path.join(home, from), 'junction')
  await link(outside, '.claude/skills/evil/out')
  await link(outside, '.claude/skills/not-a-skill')
  await link(path.join(outside, 'repo-skill'), '.claude/skills/repo')
  await link(path.join(outside, 'repo-skill'), '.orca/bots/b/skills/linked')
  const read = (file: string) => readSafeFilePreview({ filePath: path.join(home, file), homeDir: home })

  assert.match((await read('.claude/skills/evil/out/secret.md')).error ?? '', /Access denied/)
  assert.match((await read('.claude/skills/not-a-skill/secret.md')).error ?? '', /Access denied/)
  assert.equal((await read('.claude/skills/repo/a.md')).content, 'A')
  assert.ok(!(await canEdit(home, path.join(home, '.claude/skills/repo/a.md'))))
  const { nodes } = await listSkillFiles({ skillPath: path.join(home, '.claude/skills/evil'), homeDir: home })
  assert.deepEqual(nodes.map((n) => n.label), ['SKILL.md'])
  const snapshot = await scanLocalHub({ homeOverride: home, showOrcaBots: true })
  assert.deepEqual(snapshot.bots[0].skills.map((s) => s.name), ['linked'])
  assert.ok(!/SYN|OUTSIDE/.test(JSON.stringify(snapshot)))
})

test('config previews hide every kind of secret or show nothing', async () => {
  const home = await makeFolder({
    '.gemini/config/mcp_config.json': JSON.stringify({ mcpServers: { a: { args: ['--api-key', 'SYN_ARG'], headers: { 'X-Internal': 'SYN_HDR' } } } }, null, 2),
    '.claude/settings.json': '\uFEFF{"env":{"ANTHROPIC_API_KEY":"SYN_BOM"}}',
    '.codex/config.toml': '[mcp_servers.a]\nargs = ["--api-key", "SYN_ARG"]\n[mcp_servers.a.http_headers]\nX-Internal = "SYN_HDR"\n',
    '.claude.json': '{"mcpServers": {"a": {"env": {"KEY": "SYN_BROKEN"'
  })
  for (const name of ['.gemini/config/mcp_config.json', '.claude/settings.json', '.codex/config.toml']) {
    const found = new Map<string, string>()
    const preview = await readSafeFilePreview({ filePath: path.join(home, name), homeDir: home, found })
    assert.ok(preview.redacted && preview.content.includes('********') && !preview.content.includes('SYN_'), name)
    assert.ok([...found.values()].every((secret) => secret.startsWith('SYN_')))
  }
  const broken = await readSafeFilePreview({ filePath: path.join(home, '.claude.json'), homeDir: home })
  assert.ok(!JSON.stringify(broken).includes('SYN_'))
  assert.match(broken.error ?? '', /cannot be hidden/)
})
