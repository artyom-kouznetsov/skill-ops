import { composeInstructions } from '../instructions.ts'
import type {
  InstructionsMode,
  ProfileAction,
  ProfileEditor,
  ProfileSummary,
  Rule,
  SkillItem,
  SkillProviderId
} from '../protocol.ts'
import { el, icon, type IconName } from './dom.ts'
import { askFirst, drawRow, section } from './rows.ts'
import type { Actions } from './rows.ts'
import type { Page } from './view-model.ts'

type ProfilePage = Extract<Page, { kind: 'profiles' }>
type Submit = (action: ProfileAction) => void | Promise<boolean>
type RuleItem = ProfileEditor['rules'][number]

function picker(label: string, names: string[], selected: string): HTMLSelectElement {
  return el(
    'select',
    { attrs: { 'aria-label': label } },
    ...names.map((name) => el('option', { selected: name === selected, value: name }, name))
  )
}

function field(label: string, input: HTMLInputElement | HTMLSelectElement, lead?: IconName): HTMLElement {
  const control = input.tagName === 'SELECT' ? el('span', { className: 'select' }, input, icon('next')) : input
  return el(
    'label',
    { className: 'row' },
    lead && el('span', { className: 'row-icon' }, icon(lead)),
    el('span', { className: 'row-title' }, label),
    control
  )
}

function form(
  page: ProfilePage,
  profiles: ProfileSummary,
  submit: Submit,
  models: () => Promise<string[]>
): HTMLElement[] {
  const { mode } = page
  const rename = mode === 'rename'
  const importing = mode === 'import'
  const name = el('input', {
    placeholder: 'Profile name',
    maxLength: 64,
    value: rename ? profiles.active : '',
    attrs: { 'aria-label': 'Profile name' }
  })
  const from = picker('Based on', profiles.names, mode === 'duplicate' ? profiles.active : 'Default')
  const fallback = page.mode === 'duplicate' ? 'Keep current' : 'Inherit'
  const modelDefault = el('option', { value: '' }, 'Loading models...')
  const model = el('select', { disabled: true, attrs: { 'aria-label': 'Model' } }, modelDefault)
  const text = el('textarea', { className: 'code', placeholder: 'Paste profile JSON', spellcheck: false })
  const rows = [field('Name', name)]
  if (importing) {
    rows.push(text)
  } else if (!rename) {
    rows.push(field('Based on', from))
    if (page.provider !== 'dsh') {
      rows.push(field('Model', model))
      void models()
        .then((items) => {
          modelDefault.textContent = fallback
          for (const id of new Set(items)) model.append(el('option', { value: id }, id))
          model.disabled = false
        })
        .catch(() => {
          modelDefault.textContent = fallback + ' (models unavailable)'
        })
    }
  }
  const save = () => {
    if (rename) submit({ kind: 'rename', name: name.value })
    else if (importing) submit({ kind: 'import', name: name.value, text: text.value })
    else submit({ kind: 'create', name: name.value, from: from.value, ...(model.value ? { model: model.value } : {}) })
  }
  name.onkeydown = (event) => {
    if (event.key === 'Enter') save()
  }
  const label = rename ? 'Rename' : importing ? 'Import and activate' : 'Create and activate'
  return [section('', ...rows), section('', el('button', { className: 'row action primary-action', onclick: save }, label))]
}

export function profilePage(
  page: ProfilePage,
  profiles: ProfileSummary,
  actions: Actions,
  submit: Submit,
  models: () => Promise<string[]>,
  exported?: string,
  editor?: ProfileEditor
): HTMLElement[] {
  if (editor) {
    const nodes = editorPage(page, profiles, editor, submit, actions)
    for (const link of page.mode === 'instructions' ? (editor.links ?? []) : [])
      nodes.unshift(
        el('p', { className: 'runtime-note' }, link.file + ' links to ' + link.target),
        section(
          '',
          askFirst('Allow linked Markdown file', 'Allow edits until worker restart?', () =>
            submit({ kind: 'approve-link', ...link })
          )
        )
      )
    if (editor.warning) nodes.unshift(el('p', { className: 'runtime-note' }, editor.warning))
    if (editor.conflict)
      nodes.unshift(
        section(
          '',
          askFirst(
            'Keep edited file and switch to Simple',
            'Keep all text except the markers?',
            () => submit({ kind: 'recover', stamp: editor.stamp }),
            'recovery-action'
          )
        )
      )
    return nodes
  }
  if (page.mode === 'export') {
    const text = el('textarea', {
      className: 'code',
      readOnly: true,
      value: exported ?? '',
      attrs: { 'aria-label': 'Profile JSON' }
    })
    text.onfocus = () => text.select()
    return [section('Skill modes, switches and model settings', text)]
  }
  if (page.mode) return form(page, profiles, submit, models)
  const link = (title: string, mode: ProfilePage['mode']) => drawRow({ title, page: { ...page, title, mode } }, actions)
  const list = profiles.names.map((name) => {
    const selected = name === profiles.active
    return el(
      'button',
      {
        className: 'row profile-choice',
        disabled: selected,
        attrs: { 'aria-pressed': String(selected) },
        onclick: () => submit({ kind: 'activate', name })
      },
      el('span', { className: 'row-title' }, name),
      selected && icon('check')
    )
  })
  const manage = [link('New profile', 'create'), link('Import profile', 'import')]
  if (profiles.active !== 'Default') {
    manage.push(
      link('Duplicate', 'duplicate'),
      link('Rename', 'rename'),
      link('Export profile', 'export'),
      askFirst('Delete profile', 'Delete and return to Default?', () =>
        submit({ kind: 'delete', name: profiles.active })
      )
    )
  }
  const behavior = [link('Instructions', 'instructions')]
  const sections = [section('Active profile', ...list), section('', ...behavior), section('', ...manage)]
  if (profiles.overrides.length) {
    const rows = profiles.overrides.map(({ key, value }) => {
      const label = key.replace(/^\w+:/, '').replace(/\/SKILL\.md$/, '')
      const row = askFirst(label, 'Inherit from Default?', () => submit({ kind: 'inherit', key }))
      row.title = key + ' - reset to Default'
      row.replaceChildren(
        el('span', { className: 'row-title' }, label),
        el('span', { className: 'row-value' }, value),
        icon('refresh')
      )
      return row
    })
    sections.push(section('Overrides', ...rows))
  }
  sections.push(
    el(
      'p',
      { className: 'runtime-note' },
      'Changes stay on disk. Before uninstalling, select Default and Simple for each provider.'
    )
  )
  return sections
}

function ruleOptions(cli: SkillProviderId, profiles: ProfileSummary): string[] {
  const options = ['Auto', 'Disabled', 'Manual', 'Always', 'Conditional']
  if (cli === 'claude') options.push('Name only')
  if (profiles.active !== 'Default') options.unshift('Inherit')
  return options
}

function hasSameAgyRuntime(cli: SkillProviderId, rules: readonly RuleItem[]): boolean {
  if (cli !== 'agy' || rules.length < 2) return false
  const seen = new Set<string>()
  for (const r of rules) {
    const runtime = r.key.split(':')[1] ?? ''
    if (seen.has(runtime)) return true
    seen.add(runtime)
  }
  return false
}

function expandSameAgyHome(
  cli: SkillProviderId,
  matched: RuleItem[],
  allRules: readonly RuleItem[]
): RuleItem[] {
  if (cli !== 'agy' || matched.length === 0) return matched
  const sameHome = new Set(matched.map((r) => `${r.name}\0${r.key.split(':')[1] ?? ''}`))
  return allRules.filter((r) => sameHome.has(`${r.name}\0${r.key.split(':')[1] ?? ''}`))
}

function resolveInstructionsRow(cli: SkillProviderId, actions: Actions): HTMLElement {
  return section(
    '',
    drawRow(
      {
        icon: 'file',
        title: 'Resolve in Instructions',
        page: { kind: 'profiles', provider: cli, mode: 'instructions', title: 'Instructions' }
      },
      actions
    )
  )
}

function buildInlineRuleControls(
  cli: SkillProviderId,
  profiles: ProfileSummary,
  editor: ProfileEditor,
  matched: readonly RuleItem[],
  opts: { useIcons: boolean; singleLabel?: string; blocked: boolean },
  submit: Submit
): { rows: HTMLElement[]; applySection: HTMLElement } {
  const options = ruleOptions(cli, profiles)
  const batchMode = hasSameAgyRuntime(cli, matched)

  const controls = matched.map((item) => {
    const savedMode = item.rule.mode
    const savedCondition = item.rule.condition ?? ''
    const label = matched.length === 1 && opts.singleLabel ? opts.singleLabel : item.scope || item.name
    const choice = picker(label, options, savedMode)
    choice.setAttribute('data-key', 'rule:' + item.key)
    if (options[0] === 'Inherit') choice.options[0].textContent = 'Inherit (' + item.inherited + ')'
    choice.disabled = opts.blocked
    const row = field(label, choice, opts.useIcons ? 'settings' : undefined)
    row.title = item.key
    const condition = el('input', {
      value: savedCondition,
      maxLength: 500,
      className: 'condition',
      placeholder: 'e.g. reviewing Python code',
      disabled: opts.blocked,
      attrs: { 'aria-label': 'Use when: ' + label }
    })
    const when = field('Use when', condition, opts.useIcons ? 'edit' : undefined)
    return { key: item.key, savedMode, savedCondition, choice, condition, row, when }
  })

  const saveAll = () => {
    if (opts.blocked) return
    const values: Record<string, Rule> = {}
    for (const c of controls) {
      values[c.key] = { mode: c.choice.value as Rule['mode'], condition: c.condition.value }
    }
    void submit({ kind: 'policies', stamp: editor.stamp, advanced: true, rules: values })
  }

  const applyButton = el('button', { className: 'row action primary-action', disabled: opts.blocked, onclick: saveAll }, 'Apply')
  const applySection = section('', applyButton)

  const sync = () => {
    for (const c of controls) {
      const isCond = c.choice.value === 'Conditional'
      if (!isCond) c.condition.value = c.savedCondition
      c.when.style.display = isCond ? '' : 'none'
    }
    const needsApply =
      !opts.blocked &&
      (batchMode || controls.some((c) => c.choice.value === 'Conditional' || c.choice.value !== c.savedMode))
    applySection.style.display = needsApply ? '' : 'none'
  }

  for (const c of controls) {
    c.condition.onkeydown = (event) => {
      if (event.key === 'Enter') saveAll()
    }
    c.choice.onchange = () => {
      const nextMode = c.choice.value as Rule['mode']
      sync()
      if (opts.blocked) return
      if (nextMode === 'Conditional') {
        c.condition.focus()
        return
      }
      if (batchMode) return
      const otherDirty = controls.some(
        (o) =>
          o !== c &&
          (o.choice.value !== o.savedMode ||
            (o.choice.value === 'Conditional' && o.condition.value !== o.savedCondition))
      )
      if (otherDirty || nextMode === c.savedMode) return
      const result = submit({
        kind: 'policies',
        stamp: editor.stamp,
        advanced: true,
        rules: { [c.key]: { mode: nextMode } }
      })
      void Promise.resolve(result).then((ok) => {
        if (ok === false) {
          c.choice.value = c.savedMode
          sync()
        }
      })
    }
  }

  sync()
  return { rows: controls.flatMap((c) => [c.row, c.when]), applySection }
}

/** Inline Activation controls shown directly inside a skill card when its provider is in Advanced mode. */
export function skillActivationControls(
  cli: SkillProviderId,
  profiles: ProfileSummary,
  editor: ProfileEditor,
  skill: SkillItem,
  actions: Actions,
  submit: Submit
): { before: HTMLElement[]; rows: HTMLElement[]; after: HTMLElement[] } | null {
  const keys = new Set(
    (skill.activation?.targets ?? [])
      .filter((t) => t.state !== 'unsupported' && t.ruleKey)
      .map((t) => t.ruleKey!)
  )
  let matched =
    keys.size > 0
      ? editor.rules.filter((r) => keys.has(r.key))
      : editor.rules.filter((r) => r.name === skill.name)
  matched = expandSameAgyHome(cli, matched, editor.rules)
  if (matched.length === 0) return null

  const blocked = Boolean(editor.conflict || editor.unavailable || editor.links?.length)
  const before: HTMLElement[] = []
  if (blocked) {
    if (editor.warning) before.push(el('p', { className: 'runtime-note' }, editor.warning))
    before.push(resolveInstructionsRow(cli, actions))
  }

  const { rows, applySection } = buildInlineRuleControls(
    cli,
    profiles,
    editor,
    matched,
    { useIcons: true, singleLabel: 'Activation', blocked },
    submit
  )
  return { before, rows, after: blocked ? [] : [applySection] }
}

function isCustomRule({ rule, inherited }: RuleItem): boolean {
  const effective = rule.mode === 'Inherit' ? inherited : rule.mode
  return effective !== 'Auto' || (rule.mode === 'Auto' && inherited !== 'Auto')
}

function editorPage(
  page: ProfilePage,
  profiles: ProfileSummary,
  editor: ProfileEditor,
  submit: Submit,
  actions: Actions
): HTMLElement[] {
  const { stamp } = editor
  const apply = (onclick: () => void) => section('', el('button', { className: 'row action primary-action', onclick }, 'Apply'))
  if (page.mode === 'instructions') {
    return instructionPage(profiles, editor, submit)
  }
  if (!profiles.advanced || !editor.rules.length) return []

  const blocked = Boolean(editor.conflict || editor.unavailable || editor.links?.length)

  if (page.skill || page.keys?.length) {
    const keySet = page.keys?.length ? new Set(page.keys) : null
    let matched = keySet
      ? editor.rules.filter((r) => keySet.has(r.key))
      : page.skill
        ? editor.rules.filter((r) => r.name === page.skill)
        : []
    matched = expandSameAgyHome(page.provider, matched, editor.rules)
    if (matched.length === 0) return [el('p', { className: 'note' }, 'No activation rules for this skill')]
    const { rows, applySection } = buildInlineRuleControls(
      page.provider,
      profiles,
      editor,
      matched,
      { useIcons: false, singleLabel: 'Activation', blocked },
      submit
    )
    const nodes: HTMLElement[] = []
    if (blocked) nodes.push(resolveInstructionsRow(page.provider, actions))
    nodes.push(section('Activation', ...rows))
    if (!blocked) nodes.push(applySection)
    if (editor.rules.length > matched.length) {
      nodes.push(
        section(
          '',
          drawRow(
            {
              icon: 'settings',
              title: 'All activation rules',
              page: { kind: 'profiles', provider: page.provider, mode: 'policies', title: 'Activation rules' }
            },
            actions
          )
        )
      )
    }
    return nodes
  }

  const options = ruleOptions(page.provider, profiles)
  const makeControl = ({ key, name, scope, rule, inherited }: RuleItem) => {
    const savedCondition = rule.condition ?? ''
    const choice = picker(name, options, rule.mode)
    choice.disabled = blocked
    const label = scope ? name + ' (' + scope + ')' : name
    const row = field(label, choice)
    row.title = key
    if (options[0] === 'Inherit') choice.options[0].textContent = 'Inherit (' + inherited + ')'
    const condition = el('input', {
      value: savedCondition,
      maxLength: 500,
      className: 'condition',
      placeholder: 'e.g. reviewing Python code',
      disabled: blocked,
      attrs: { 'aria-label': 'Use when: ' + name }
    })
    const when = field('Use when', condition)
    const refresh = () => {
      const isCond = choice.value === 'Conditional'
      if (!isCond) condition.value = savedCondition
      when.style.display = row.style.display !== 'none' && isCond ? '' : 'none'
    }
    choice.onchange = refresh
    refresh()
    return { key, name, scope, inherited, choice, condition, row, when }
  }

  const customItems = editor.rules.filter(isCustomRule)
  const defaultItems = editor.rules.filter((r) => !isCustomRule(r))
  const customControls = customItems.map(makeControl)
  const defaultControls = defaultItems.map(makeControl)
  const controls = [...customControls, ...defaultControls]

  const save = () => {
    if (blocked) return
    const values: Record<string, Rule> = {}
    for (const c of controls) values[c.key] = { mode: c.choice.value as Rule['mode'], condition: c.condition.value }
    void submit({ kind: 'policies', stamp, advanced: true, rules: values })
  }
  for (const c of controls) {
    c.condition.onkeydown = (event) => {
      if (event.key === 'Enter') save()
    }
  }

  const groupDefs: Array<{ title: string; items: typeof controls }> = []
  if (customControls.length > 0 && defaultControls.length > 0) {
    groupDefs.push(
      { title: 'Custom rules', items: customControls },
      { title: profiles.active === 'Default' ? 'Auto' : 'Auto & Inherit', items: defaultControls }
    )
  } else if (customControls.length > 0) {
    groupDefs.push({ title: 'Custom rules', items: customControls })
  } else {
    groupDefs.push({ title: 'Activation', items: defaultControls })
  }
  const groupViews = groupDefs.map((g) => ({
    items: g.items,
    node: section(g.title, ...g.items.flatMap((c) => [c.row, c.when]))
  }))

  const placeholder = `Search ${controls.length} ${controls.length === 1 ? 'skill' : 'skills'}`
  const search = el('input', {
    className: 'search',
    type: 'search',
    placeholder,
    attrs: { 'aria-label': placeholder, 'data-no-draft': 'true' }
  })
  const searchBox = el('label', { className: 'search-box' }, icon('search'), search)
  const empty = el('p', { className: 'note' }, 'No matching skills')
  const topApply = blocked ? null : apply(save)
  const bottomApply = blocked ? null : apply(save)

  const filter = () => {
    const needle = search.value.trim().toLowerCase()
    let totalShown = 0
    for (const group of groupViews) {
      let first = true
      let groupShown = 0
      for (const c of group.items) {
        const cond = c.choice.value === 'Conditional' ? c.condition.value : ''
        const hay = `${c.name} ${c.scope} ${c.choice.value} ${c.inherited} ${cond}`.toLowerCase()
        const match = !needle || hay.includes(needle)
        c.row.style.display = match ? '' : 'none'
        c.row.classList.toggle('first-shown', match && first)
        if (match) first = false
        c.when.style.display = match && c.choice.value === 'Conditional' ? '' : 'none'
        if (match) groupShown++
      }
      group.node.style.display = groupShown > 0 ? '' : 'none'
      totalShown += groupShown
    }
    empty.style.display = totalShown === 0 ? '' : 'none'
    if (bottomApply) bottomApply.style.display = totalShown > 6 ? '' : 'none'
  }
  search.oninput = filter
  filter()

  return [
    ...(blocked ? [resolveInstructionsRow(page.provider, actions)] : []),
    searchBox,
    ...(topApply ? [topApply] : []),
    ...groupViews.map((g) => g.node),
    empty,
    ...(bottomApply ? [bottomApply] : [])
  ]
}

function instructionPage(profiles: ProfileSummary, editor: ProfileEditor, submit: Submit): HTMLElement[] {
  const global = profiles.active === 'Default'
  const mode = picker('Mode', global ? ['Replace'] : ['Inherit', 'Append', 'Replace'], global ? 'Replace' : editor.mode)
  const text = el('textarea', {
    className: 'code file',
    value: editor.text,
    placeholder: 'Enter instructions',
    spellcheck: false,
    attrs: { 'aria-label': 'Instruction text' }
  })
  const output = el('textarea', {
    className: 'code file',
    readOnly: true,
    attrs: { 'aria-label': 'Instruction preview' }
  })
  const runtimes = (editor.runtimeFiles ?? []).map((file) =>
    section(
      file.title,
      el('textarea', { className: 'code file', value: file.text, readOnly: true, attrs: { 'aria-label': file.title } })
    )
  )
  const preview = section('Global file', output)
  if (editor.conflict || editor.unavailable || editor.links?.length) {
    output.value = editor.preview
    return [preview, ...runtimes]
  }
  const edit = section('', ...(global ? [] : [field('Mode', mode)]), text)
  const count = el('p', { className: 'runtime-note' })
  const apply = section(
    '',
    el(
      'button',
      {
        className: 'row action primary-action',
        onclick: () =>
          submit({
            kind: 'instructions',
            stamp: editor.stamp,
            mode: mode.value as InstructionsMode,
            text: text.value
          })
      },
      'Apply'
    )
  )
  const editButton = el('button', { onclick: () => show(false) }, 'Edit')
  const previewButton = el('button', { onclick: () => show(true) }, 'Preview')
  const tabs = el(
    'div',
    { className: 'instruction-tabs', attrs: { role: 'group', 'aria-label': 'Instruction view' } },
    editButton,
    previewButton
  )
  const show = (previewing: boolean) => {
    editButton.setAttribute('aria-pressed', String(!previewing))
    previewButton.setAttribute('aria-pressed', String(previewing))
    edit.style.display = previewing ? 'none' : ''
    for (const node of [preview, ...runtimes]) node.style.display = previewing ? '' : 'none'
  }
  const refresh = () => {
    text.style.display = mode.value === 'Inherit' ? 'none' : ''
    const base = mode.value === 'Replace' ? text.value : editor.baseText
    const append = mode.value === 'Append' ? text.value : undefined
    output.value = composeInstructions(base, append, editor.activationBlock)
    count.textContent = 'Estimated tokens: ' + Math.ceil(new TextEncoder().encode(output.value).length / 4)
  }
  text.oninput = mode.onchange = refresh
  refresh()
  show(false)
  const simple = global && !profiles.advanced && !runtimes.length && editor.text === editor.preview
  return [...(simple ? [] : [tabs]), edit, preview, count, ...runtimes, apply]
}
