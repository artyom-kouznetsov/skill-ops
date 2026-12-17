import { afterEach, assert, test } from 'orca/testing'
import type { SkillItem } from '../protocol.ts'
import type { Change, Group } from './view-model.ts'

class FakeNode {
  tagName: string
  children: Array<FakeNode | string> = []
  attrs: Record<string, string> = {}
  className = ''
  title = ''
  type = ''
  value = ''
  selected = false
  checked = false
  disabled = false
  tabIndex = 0
  listeners = new Map<string, Array<(e: unknown) => void>>()
  onclick?: (e?: unknown) => void

  constructor(tag: string) {
    this.tagName = tag.toLowerCase()
  }

  setAttribute(name: string, val: string): void {
    this.attrs[name] = val
  }

  getAttribute(name: string): string | undefined {
    return this.attrs[name]
  }

  append(...items: Array<FakeNode | string>): void {
    this.children.push(...items)
  }

  addEventListener(event: string, fn: (e: unknown) => void): void {
    const list = this.listeners.get(event) ?? []
    list.push(fn)
    this.listeners.set(event, list)
  }

  click(): void {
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
  const heading = rendered[0].queryAll((n) => n.tagName === 'h2')[0]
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
