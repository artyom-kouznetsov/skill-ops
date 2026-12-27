import { afterEach, assert, test } from 'orca/testing'
import type { ProfileAction, ProfileEditor, ProfileSummary, SkillItem } from '../protocol.ts'
import type { Change, Group, Page } from './view-model.ts'

class FakeClassList {
  private owner: FakeNode
  constructor(owner: FakeNode) {
    this.owner = owner
  }
  toggle(name: string, force?: boolean): boolean {
    const parts = new Set(this.owner.className.split(/\s+/).filter(Boolean))
    const next = force ?? !parts.has(name)
    if (next) parts.add(name)
    else parts.delete(name)
    this.owner.className = [...parts].join(' ')
    return next
  }
  contains(name: string): boolean {
    return this.owner.className.split(/\s+/).includes(name)
  }
}

class FakeNode {
  tagName: string
  children: Array<FakeNode | string> = []
  attrs: Record<string, string> = {}
  style: Record<string, string> = {}
  classList: FakeClassList
  className = ''
  title = ''
  type = ''
  placeholder = ''
  maxLength = 0
  value = ''
  selected = false
  checked = false
  disabled = false
  readOnly = false
  focused = false
  isConnected = true
  tabIndex = 0
  listeners = new Map<string, Array<(e: unknown) => void>>()
  onclick?: (e?: unknown) => void
  onchange?: (e?: unknown) => void
  oninput?: (e?: unknown) => void
  onkeydown?: (e: { key: string }) => void

  constructor(tag: string) {
    this.tagName = tag.toUpperCase()
    this.classList = new FakeClassList(this)
  }

  get options(): FakeNode[] {
    return this.children.filter((c): c is FakeNode => c instanceof FakeNode && c.tagName === 'OPTION')
  }

  get textContent(): string {
    return this.text()
  }

  set textContent(next: string) {
    this.children = [next]
  }

  focus(): void {
    this.focused = true
  }

  setAttribute(name: string, val: string): void {
    this.attrs[name] = val
  }

  getAttribute(name: string): string | undefined {
    return this.attrs[name]
  }

  append(...items: Array<FakeNode | string>): void {
    this.children.push(...items)
    if (this.tagName === 'SELECT') {
      const selected = this.options.find((o) => o.selected) ?? this.options[0]
      if (selected) this.value = selected.value
    }
  }

  replaceChildren(...items: Array<FakeNode | string>): void {
    this.children = []
    this.append(...items)
  }

  addEventListener(event: string, fn: (e: unknown) => void): void {
    const list = this.listeners.get(event) ?? []
    list.push(fn)
    this.listeners.set(event, list)
  }

  click(): void {
    if (this.disabled) return
    this.onclick?.({})
    for (const fn of this.listeners.get('click') ?? []) fn({})
  }

  text(): string {
    return this.children.map((c) => (typeof c === 'string' ? c : c.text())).join('')
  }

  queryAll(pred: (n: FakeNode) => boolean): FakeNode[] {
    const out: FakeNode[] = []
    if (pred(this)) out.push(this)
    for (const c of this.children) {
      if (c instanceof FakeNode) out.push(...c.queryAll(pred))
    }
    return out
  }
}

const prevDocument = globalThis.document
afterEach(() => {
  globalThis.document = prevDocument
})

test('draws skill rows with inline toggle before chevron, mixed/unsupported states, and separate click handlers', async () => {
  globalThis.document = {
    createElement: (tag: string) => new FakeNode(tag),
    createElementNS: (_ns: string, tag: string) => new FakeNode(tag)
  } as unknown as Document

  const { drawGroups } = await import('./rows.ts')

  const opened: string[] = []
  const applied: Array<{ change: Change; value: unknown }> = []
  const fakeSkill = (id: string, name: string): SkillItem => ({
    id,
    name,
    scope: 'codex',
    origin: 'shared',
    path: `/home/u/.agents/skills/${name}`,
    realPath: `/home/u/.agents/skills/${name}`,
    isLinked: false,
    description: name,
    fileCount: 1,
    updatedAt: null,
    skillMdPath: `/home/u/.agents/skills/${name}/SKILL.md`
  })

  const groups: Group[] = [
    {
      title: 'Skills',
      rows: [
        {
          icon: 'package',
          title: 'clean-output',
          value: 'Shared only',
          muted: true,
          page: { kind: 'skill', title: 'clean-output', skill: fakeSkill('1', 'clean-output') },
          control: {
            kind: 'switch',
            on: false,
            choices: [
              { label: 'On', value: 'on' },
              { label: 'Off', value: 'off' }
            ],
            change: { kind: 'use', target: { kind: 'skill', cli: 'codex', name: 'clean-output' } }
          }
        },
        {
          icon: 'package',
          title: 'combo-skill',
          value: 'Codex, Shared',
          page: { kind: 'skill', title: 'combo-skill', skill: fakeSkill('2', 'combo-skill') },
          control: {
            kind: 'switch',
            on: false,
            mixed: true,
            choices: [
              { label: 'On', value: 'on' },
              { label: 'Off', value: 'off' }
            ],
            change: { kind: 'use', target: { kind: 'skill', cli: 'shared', name: 'combo-skill' } }
          }
        },
        {
          icon: 'package',
          title: 'plug-skill',
          value: 'Plugin · demo',
          page: { kind: 'skill', title: 'plug-skill', skill: fakeSkill('3', 'plug-skill') },
          control: {
            kind: 'switch',
            on: true,
            unsupported: true,
            reason: 'Bundled in plugin',
            choices: [
              { label: 'On', value: 'on' },
              { label: 'Off', value: 'off' }
            ],
            change: { kind: 'use', target: { kind: 'skill', cli: 'agy', name: 'plug-skill' } }
          }
        }
      ]
    }
  ]

  const rendered = drawGroups(groups, 'Empty', {
    open: (page) => opened.push(page.title),
    apply: async (change, value) => {
      applied.push({ change, value })
      return true
    }
  }) as unknown as FakeNode[]

  assert.equal(rendered.length, 1)
  const heading = rendered[0].queryAll((n) => n.tagName === 'H2')[0]
  assert.equal(heading.text(), 'Skills')

  const rows = rendered[0].queryAll((n) => n.className.split(' ').includes('row'))
  assert.equal(rows.length, 3)

  // Verify order: row-main, value, switch/lock, row-chevron
  const row0Children = rows[0].children as FakeNode[]
  assert.equal(row0Children[0].className, 'row-main')
  assert.equal(row0Children[1].className, 'row-value')
  assert.equal(row0Children[1].text(), 'Shared only')
  assert.equal(row0Children[2].className, 'switch')
  assert.equal(row0Children[3].className, 'row-chevron')
  assert.equal(row0Children[2].getAttribute('aria-checked'), 'false')

  // Clicking switch toggles without opening skill detail page
  row0Children[2].click()
  assert.equal(opened.length, 0)
  assert.equal(applied.length, 1)
  assert.equal(applied[0].value, 'on')
  assert.equal(row0Children[2].getAttribute('aria-busy'), 'true')
  assert.equal(row0Children[2].disabled, true)

  // Clicking row-main or chevron opens skill detail page without toggling
  row0Children[0].click()
  row0Children[3].click()
  assert.deepEqual(opened, ['clean-output', 'clean-output'])
  assert.equal(applied.length, 1)

  // Mixed switch renders aria-checked="mixed" and transitions to ON on press
  const mixedSwitch = (rows[1].children as FakeNode[])[2]
  assert.equal(mixedSwitch.getAttribute('aria-checked'), 'mixed')
  mixedSwitch.click()
  assert.equal(applied[1].value, 'on')

  // Unsupported row renders a lock instead of a toggle and still opens detail via chevron
  const unsupportedRow = rows[2].children as FakeNode[]
  assert.equal(unsupportedRow[2].className, 'row-lock')
  assert.equal(unsupportedRow[2].getAttribute('aria-label'), 'plug-skill: not supported here')
  unsupportedRow[3].click()
  assert.deepEqual(opened, ['clean-output', 'clean-output', 'plug-skill'])
})

test('inline skill activation controls auto-save simple modes, reveal Use when for Conditional, and batch same-home AGY copies', async () => {
  globalThis.document = {
    createElement: (tag: string) => new FakeNode(tag),
    createElementNS: (_ns: string, tag: string) => new FakeNode(tag)
  } as unknown as Document

  const { skillActivationControls } = await import('./profiles.ts')
  const { clearDrafts, hasDrafts, trackDraft } = await import('./dom.ts')
  clearDrafts()

  const opened: Page[] = []
  const actions = {
    open: (page: Page) => opened.push(page),
    apply: async () => true
  }
  const submitted: ProfileAction[] = []
  let nextResult = true
  const submit = async (action: ProfileAction) => {
    submitted.push(action)
    return nextResult
  }

  const profiles: ProfileSummary = {
    active: 'Work',
    advanced: true,
    names: ['Default', 'Work'],
    overrides: [],
    revision: 'rev1'
  }
  const editor: ProfileEditor = {
    baseText: '',
    activationBlock: '',
    unavailable: false,
    stamp: 'stamp1',
    mode: 'Inherit',
    text: '',
    preview: '',
    rules: [
      {
        key: 'skill:.agents/skills/hf-cli/SKILL.md',
        name: 'hf-cli',
        scope: '',
        rule: { mode: 'Disabled' },
        inherited: 'Auto'
      },
      {
        key: 'skill:.agents/skills/other/SKILL.md',
        name: 'other',
        scope: '',
        rule: { mode: 'Auto' },
        inherited: 'Auto'
      }
    ]
  }
  const skill: SkillItem = {
    id: 'codex:hf-cli',
    name: 'hf-cli',
    scope: 'codex',
    origin: 'shared',
    path: '/home/u/.agents/skills/hf-cli',
    realPath: '/home/u/.agents/skills/hf-cli',
    isLinked: false,
    description: 'HF CLI',
    fileCount: 1,
    updatedAt: null,
    skillMdPath: '/home/u/.agents/skills/hf-cli/SKILL.md',
    activation: {
      state: 'off',
      configPaths: [],
      targets: [
        {
          id: 'codex-0',
          label: 'Codex',
          cli: 'codex',
          state: 'off',
          ruleKey: 'skill:.agents/skills/hf-cli/SKILL.md'
        }
      ]
    }
  }

  const inline = skillActivationControls('codex', profiles, editor, skill, actions, submit)!
  assert.ok(inline)
  assert.equal(inline.before.length, 0)
  const rows = inline.rows as unknown as FakeNode[]
  const after = inline.after as unknown as FakeNode[]
  const select = rows[0].queryAll((n) => n.tagName === 'SELECT')[0]
  const whenRow = rows[1]
  const condInput = whenRow.queryAll((n) => n.tagName === 'INPUT')[0]
  const applySection = after[0]
  const applyBtn = applySection.queryAll((n) => n.tagName === 'BUTTON')[0]

  // Named profile shows Inherit (Auto) first; simple mode hides Use when and Apply initially
  assert.equal(select.options[0].textContent, 'Inherit (Auto)')
  assert.equal(select.value, 'Disabled')
  assert.equal(select.getAttribute('data-key'), 'rule:skill:.agents/skills/hf-cli/SKILL.md')
  assert.equal(whenRow.style.display, 'none')
  assert.equal(applySection.style.display, 'none')
  trackDraft(select as unknown as HTMLSelectElement)
  trackDraft(condInput as unknown as HTMLInputElement)
  assert.equal(hasDrafts(), false)

  // Switching to Conditional reveals Use when + Apply and focuses input without submitting
  select.value = 'Conditional'
  select.onchange?.()
  assert.equal(whenRow.style.display, '')
  assert.equal(applySection.style.display, '')
  assert.equal(condInput.focused, true)
  assert.equal(submitted.length, 0)

  // Typing into Use when then returning to saved mode clears the draft and makes zero RPCs
  condInput.value = 'temporary text'
  assert.equal(hasDrafts(), true)
  select.value = 'Disabled'
  select.onchange?.()
  assert.equal(whenRow.style.display, 'none')
  assert.equal(applySection.style.display, 'none')
  assert.equal(condInput.value, '')
  assert.equal(hasDrafts(), false)
  assert.equal(submitted.length, 0)

  // Selecting Always submits immediately with only this skill's key
  select.value = 'Always'
  select.onchange?.()
  assert.equal(submitted.length, 1)
  assert.deepEqual(submitted[0], {
    kind: 'policies',
    stamp: 'stamp1',
    advanced: true,
    rules: { 'skill:.agents/skills/hf-cli/SKILL.md': { mode: 'Always' } }
  })

  // Failed auto-save reverts select back to saved mode and leaves no dirty draft
  nextResult = false
  select.value = 'Conditional'
  select.onchange?.()
  condInput.value = 'abandoned'
  select.value = 'Manual'
  select.onchange?.()
  await Promise.resolve()
  assert.equal(select.value, 'Disabled')
  assert.equal(condInput.value, '')
  assert.equal(hasDrafts(), false)

  // Conditional + Enter/Apply submits condition
  nextResult = true
  select.value = 'Conditional'
  select.onchange?.()
  condInput.value = 'when publishing models'
  applyBtn.click()
  assert.deepEqual(submitted.at(-1), {
    kind: 'policies',
    stamp: 'stamp1',
    advanced: true,
    rules: { 'skill:.agents/skills/hf-cli/SKILL.md': { mode: 'Conditional', condition: 'when publishing models' } }
  })

  // Same-home AGY duplicates keep Apply visible and batch changes together
  const agySubmitted: ProfileAction[] = []
  const agyEditor: ProfileEditor = {
    ...editor,
    rules: [
      {
        key: 'skill:agy-global:.agents/skills/dup',
        name: 'dup',
        scope: 'Global: .agents',
        rule: { mode: 'Auto' },
        inherited: 'Auto'
      },
      {
        key: 'skill:agy-global:.gemini/antigravity/skills/dup',
        name: 'dup',
        scope: 'Global: .gemini/antigravity',
        rule: { mode: 'Auto' },
        inherited: 'Auto'
      }
    ]
  }
  const agySkill: SkillItem = {
    ...skill,
    name: 'dup',
    scope: 'agy',
    activation: {
      state: 'on',
      configPaths: [],
      // Only one target key (e.g. global skill while a same-named project copy shares agy-global)
      targets: [{ id: 'agy-global::a', label: 'A', cli: 'agy', state: 'on', ruleKey: agyEditor.rules[0].key }]
    }
  }
  const agyInline = skillActivationControls('agy', profiles, agyEditor, agySkill, actions, (a) => {
    agySubmitted.push(a)
  })!
  const agySelects = (agyInline.rows as unknown as FakeNode[]).flatMap((r) => r.queryAll((n) => n.tagName === 'SELECT'))
  const agyInputs = (agyInline.rows as unknown as FakeNode[]).flatMap((r) => r.queryAll((n) => n.tagName === 'INPUT'))
  const agyApplySection = (agyInline.after as unknown as FakeNode[])[0]
  assert.equal(agySelects.length, 2)
  assert.equal(agyApplySection.style.display, '')
  // Selecting Conditional in batchMode still focuses Use when
  agySelects[0].value = 'Conditional'
  agySelects[0].onchange?.()
  assert.equal(agyInputs[0].focused, true)
  agySelects[0].value = 'Always'
  agySelects[0].onchange?.()
  agySelects[1].value = 'Always'
  agySelects[1].onchange?.()
  assert.equal(agySubmitted.length, 0)
  agyApplySection.queryAll((n) => n.tagName === 'BUTTON')[0].click()
  assert.equal(agySubmitted.length, 1)
  assert.deepEqual(agySubmitted[0], {
    kind: 'policies',
    stamp: 'stamp1',
    advanced: true,
    rules: {
      [agyEditor.rules[0].key]: { mode: 'Always', condition: '' },
      [agyEditor.rules[1].key]: { mode: 'Always', condition: '' }
    }
  })

  // Explicit ruleKey that is missing from editor.rules must not fall back to another same-named skill
  const staleProjectSkill: SkillItem = {
    ...skill,
    activation: {
      state: 'on',
      configPaths: [],
      targets: [{ id: 'codex-0', label: 'Codex', cli: 'codex', state: 'on', ruleKey: 'skill:../deleted/hf-cli/SKILL.md' }]
    }
  }
  assert.equal(skillActivationControls('codex', profiles, editor, staleProjectSkill, actions, submit), null)
  clearDrafts()

  // Blocked conflict editor disables controls and adds Resolve in Instructions link
  const blockedInline = skillActivationControls(
    'codex',
    profiles,
    { ...editor, conflict: true, warning: 'Conflict detected' },
    skill,
    actions,
    submit
  )!
  assert.equal(blockedInline.after.length, 0)
  const blockedSelect = (blockedInline.rows as unknown as FakeNode[])[0].queryAll((n) => n.tagName === 'SELECT')[0]
  assert.equal(blockedSelect.disabled, true)
  const resolveBtn = (blockedInline.before as unknown as FakeNode[])
    .flatMap((n) => n.queryAll((c) => c.tagName === 'BUTTON'))[0]
  resolveBtn.click()
  assert.equal(opened.at(-1)?.kind, 'profiles')
  assert.equal((opened.at(-1) as Extract<Page, { kind: 'profiles' }>).mode, 'instructions')
})

test('AGY profile model picker shows loading and restores the empty choice after discovery', async () => {
  globalThis.document = {
    createElement: (tag: string) => new FakeNode(tag),
    createElementNS: (_ns: string, tag: string) => new FakeNode(tag)
  } as unknown as Document
  const { profilePage } = await import('./profiles.ts')
  const models = Promise.resolve(['first', 'second', 'first'])
  const nodes = profilePage(
    { kind: 'profiles', title: 'New profile', provider: 'agy', mode: 'create' },
    { active: 'Default', names: ['Default'], overrides: [], revision: '1' },
    { open: () => {}, apply: async () => true },
    () => {},
    () => models
  ) as unknown as FakeNode[]
  const picker = nodes[0].queryAll((node) => node.getAttribute('aria-label') === 'Model')[0]
  assert.equal(picker.disabled, true)
  assert.equal(picker.text(), 'Loading models...')
  await models
  assert.equal(picker.disabled, false)
  assert.equal(picker.value, '')
  assert.deepEqual(picker.options.map((option) => option.text()), ['Inherit', 'first', 'second'])
})

test('Activation rules page lifts custom rules, filters live without losing hidden edits, and supports single-skill view', async () => {
  globalThis.document = {
    createElement: (tag: string) => new FakeNode(tag),
    createElementNS: (_ns: string, tag: string) => new FakeNode(tag)
  } as unknown as Document

  const { profilePage } = await import('./profiles.ts')

  const opened: Page[] = []
  const submitted: ProfileAction[] = []
  const actions = {
    open: (page: Page) => opened.push(page),
    apply: async () => true
  }
  const profiles: ProfileSummary = {
    active: 'Default',
    advanced: true,
    names: ['Default'],
    overrides: [],
    revision: 'rev1'
  }
  const editor: ProfileEditor = {
    baseText: '',
    activationBlock: '',
    unavailable: false,
    stamp: 'stamp2',
    mode: 'Replace',
    text: '',
    preview: '',
    rules: [
      { key: 'skill:alpha', name: 'alpha', scope: '', rule: { mode: 'Auto' }, inherited: 'Auto' },
      { key: 'skill:beta', name: 'beta', scope: '', rule: { mode: 'Disabled' }, inherited: 'Disabled' },
      { key: 'skill:gamma', name: 'gamma', scope: '', rule: { mode: 'Always' }, inherited: 'Always' }
    ]
  }

  const nodes = profilePage(
    { kind: 'profiles', title: 'Activation rules', provider: 'dsh', mode: 'policies' },
    profiles,
    actions,
    (a) => {
      submitted.push(a)
    },
    async () => [],
    undefined,
    editor
  ) as unknown as FakeNode[]

  // Search box is marked data-no-draft so filtering never triggers unsaved warnings
  const searchInput = nodes.flatMap((n) => n.queryAll((c) => c.type === 'search'))[0]
  assert.equal(searchInput.getAttribute('data-no-draft'), 'true')

  // Custom rules section appears above Auto section
  const sections = nodes.filter((n) => n.tagName === 'SECTION' && n.queryAll((c) => c.tagName === 'H2').length > 0)
  assert.deepEqual(
    sections.map((s) => s.queryAll((c) => c.tagName === 'H2')[0].text()),
    ['Custom rules', 'Auto']
  )

  // Edit beta -> Conditional (type secret word) -> Manual: hidden condition is reset and ignored by search
  const betaSelect = sections[0].queryAll((c) => c.tagName === 'SELECT')[0]
  const betaInput = sections[0].queryAll((c) => c.tagName === 'INPUT')[0]
  betaSelect.value = 'Conditional'
  betaSelect.onchange?.()
  betaInput.value = 'phantom-needle'
  betaSelect.value = 'Manual'
  betaSelect.onchange?.()
  assert.equal(betaInput.value, '')
  searchInput.value = 'phantom-needle'
  searchInput.oninput?.()
  assert.equal(sections[0].style.display, 'none')
  assert.equal(sections[1].style.display, 'none')

  searchInput.value = 'alpha'
  searchInput.oninput?.()
  assert.equal(sections[0].style.display, 'none')
  assert.equal(sections[1].style.display, '')

  const applyBtn = nodes.flatMap((n) => n.queryAll((c) => c.tagName === 'BUTTON' && c.text() === 'Apply'))[0]
  applyBtn.click()
  assert.equal(submitted.length, 1)
  assert.deepEqual(submitted[0], {
    kind: 'policies',
    stamp: 'stamp2',
    advanced: true,
    rules: {
      'skill:beta': { mode: 'Manual', condition: '' },
      'skill:gamma': { mode: 'Always', condition: '' },
      'skill:alpha': { mode: 'Auto', condition: '' }
    }
  })

  // Filtered single-skill page shows only that skill, omits search, and links to all rules
  const filteredNodes = profilePage(
    {
      kind: 'profiles',
      title: 'DeepSeek Harness',
      provider: 'dsh',
      mode: 'policies',
      skill: 'beta',
      keys: ['skill:beta']
    },
    profiles,
    actions,
    (a) => {
      submitted.push(a)
    },
    async () => [],
    undefined,
    editor
  ) as unknown as FakeNode[]
  assert.equal(filteredNodes.flatMap((n) => n.queryAll((c) => c.type === 'search')).length, 0)
  const filteredSelects = filteredNodes.flatMap((n) => n.queryAll((c) => c.tagName === 'SELECT'))
  assert.equal(filteredSelects.length, 1)
  assert.equal(filteredSelects[0].value, 'Disabled')
  filteredSelects[0].value = 'Always'
  filteredSelects[0].onchange?.()
  assert.deepEqual(submitted.at(-1), {
    kind: 'policies',
    stamp: 'stamp2',
    advanced: true,
    rules: { 'skill:beta': { mode: 'Always' } }
  })
  const allRulesBtn = filteredNodes.flatMap((n) =>
    n.queryAll((c) => c.tagName === 'BUTTON' && c.text().includes('All activation rules'))
  )[0]
  allRulesBtn.click()
  const reopened = opened.at(-1) as Extract<Page, { kind: 'profiles' }>
  assert.equal(reopened.mode, 'policies')
  assert.equal(reopened.skill, undefined)

  // Blocked global and filtered policies pages disable controls, omit Apply, and offer Resolve in Instructions
  const blockedGlobal = profilePage(
    { kind: 'profiles', title: 'Activation rules', provider: 'dsh', mode: 'policies' },
    profiles,
    actions,
    (a) => {
      submitted.push(a)
    },
    async () => [],
    undefined,
    { ...editor, unavailable: true, warning: 'Cannot edit file' }
  ) as unknown as FakeNode[]
  assert.equal(blockedGlobal.flatMap((n) => n.queryAll((c) => c.tagName === 'BUTTON' && c.text() === 'Apply')).length, 0)
  assert.ok(blockedGlobal.flatMap((n) => n.queryAll((c) => c.tagName === 'SELECT')).every((s) => s.disabled))
  assert.ok(
    blockedGlobal.some((n) => n.queryAll((c) => c.tagName === 'BUTTON' && c.text().includes('Resolve in Instructions')).length > 0)
  )
})

test('Profile row stays plain with only Default and renders inline select + chevron with multiple profiles', async () => {
  globalThis.document = {
    createElement: (tag: string) => new FakeNode(tag),
    createElementNS: (_ns: string, tag: string) => new FakeNode(tag)
  } as unknown as Document

  const { drawRow } = await import('./rows.ts')
  const { profileControlRows } = await import('./view-model.ts')

  const opened: Page[] = []
  const applied: Array<{ change: Change; value: unknown }> = []
  const actions = {
    open: (page: Page) => opened.push(page),
    apply: async (change: Change, value: unknown) => {
      applied.push({ change, value })
      return true
    }
  }

  // Only Default: plain button row without a select picker
  const singleRows = profileControlRows(
    { active: 'Default', advanced: false, names: ['Default'], overrides: [], revision: 'r1' },
    'codex'
  )
  assert.equal(singleRows[0].control, undefined)
  assert.equal(singleRows[0].value, 'Default')
  const plainNode = drawRow(singleRows[0], actions) as unknown as FakeNode
  assert.equal(plainNode.queryAll((n) => n.tagName === 'SELECT').length, 0)
  plainNode.click()
  assert.equal(opened.length, 1)
  assert.equal(opened[0].kind, 'profiles')

  // Multiple profiles: inline select + chevron + separate row-main click
  const multiRows = profileControlRows(
    {
      active: 'ML Research',
      advanced: true,
      names: ['Default', 'ML Research', 'SWE'],
      overrides: [],
      revision: 'r2'
    },
    'codex'
  )
  assert.equal(multiRows[0].value, undefined)
  assert.equal(multiRows[0].control?.kind, 'select')
  const multiNode = drawRow(multiRows[0], actions) as unknown as FakeNode
  const select = multiNode.queryAll((n) => n.tagName === 'SELECT')[0]
  assert.equal(select.value, '1')
  assert.equal(select.getAttribute('data-key'), JSON.stringify(['profile', 'codex']))
  assert.deepEqual(
    select.options.map((o) => o.text()),
    ['Default', 'ML Research', 'SWE']
  )

  // Selecting SWE fires apply with profile change without opening Profiles page
  select.value = '2'
  for (const fn of select.listeners.get('change') ?? []) fn({})
  assert.equal(applied.length, 1)
  assert.deepEqual(applied[0], {
    change: { kind: 'profile', cli: 'codex', shown: 'r2' },
    value: 'SWE'
  })
  assert.equal(opened.length, 1)

  // Clicking row-main or chevron opens Profiles management page
  const rowMain = multiNode.queryAll((n) => n.className === 'row-main')[0]
  const chevron = multiNode.queryAll((n) => n.className === 'row-chevron')[0]
  rowMain.click()
  chevron.click()
  assert.equal(opened.length, 3)
  assert.equal(opened[2].kind, 'profiles')
})
