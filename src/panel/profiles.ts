import { composeInstructions } from '../instructions.ts'
import type { ProfileEditor, Rule, InstructionsMode, ProfileAction, ProfileSummary } from '../protocol.ts'
import { el, icon } from './dom.ts'
import { askFirst, drawRow, section } from './rows.ts'
import type { Actions } from './rows.ts'
import type { Page } from './view-model.ts'

type ProfilePage = Extract<Page, { kind: 'profiles' }>
type Submit = (action: ProfileAction) => void

function picker(label: string, names: string[], selected: string): HTMLSelectElement {
  return el(
    'select',
    { attrs: { 'aria-label': label } },
    ...names.map((name) => el('option', { selected: name === selected, value: name }, name))
  )
}

function field(label: string, input: HTMLInputElement | HTMLSelectElement): HTMLElement {
  const control = input.tagName === 'SELECT' ? el('span', { className: 'select' }, input, icon('next')) : input
  return el('label', { className: 'row' }, el('span', { className: 'row-title' }, label), control)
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
  const model = el(
    'select',
    { attrs: { 'aria-label': 'Model' } },
    el('option', { value: '' }, page.mode === 'duplicate' ? 'Keep current' : 'Inherit')
  )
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
          for (const id of new Set(items)) model.append(el('option', { value: id }, id))
        })
        .catch(() => {
          model.disabled = true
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
  return [section('', ...rows), section('', el('button', { className: 'row action', onclick: save }, label))]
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
    const nodes = editorPage(page, profiles, editor, submit)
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
          askFirst('Keep edited file and switch to Simple', 'Keep all text except the markers?', () =>
            submit({ kind: 'recover', stamp: editor.stamp })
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

function editorPage(page: ProfilePage, profiles: ProfileSummary, editor: ProfileEditor, submit: Submit): HTMLElement[] {
  const { stamp } = editor
  const apply = (onclick: () => void) => section('', el('button', { className: 'row action', onclick }, 'Apply'))
  if (page.mode === 'instructions') {
    return instructionPage(profiles, editor, submit)
  }
  if (!profiles.advanced || !editor.rules.length) return []
  const options = ['Auto', 'Disabled', 'Manual', 'Always', 'Conditional']
  if (page.provider === 'claude') options.push('Name only')
  if (profiles.active !== 'Default') options.unshift('Inherit')
  const controls = editor.rules.map(({ key, name, scope, rule, inherited }) => {
    const choice = picker(name, options, rule.mode)
    const label = scope ? name + ' (' + scope + ')' : name
    const row = field(label, choice)
    row.title = key
    if (options[0] === 'Inherit') choice.options[0].textContent = 'Inherit (' + inherited + ')'
    const condition = el('input', {
      value: rule.condition ?? '',
      maxLength: 500,
      placeholder: 'Enter a condition',
      attrs: { 'aria-label': 'Use when: ' + name }
    })
    const when = field('Use when', condition)
    const refresh = () => {
      when.style.display = choice.value === 'Conditional' ? '' : 'none'
    }
    choice.onchange = refresh
    refresh()
    return { key, choice, condition, row, when }
  })
  const rules = section('Activation', ...controls.flatMap((c) => [c.row, c.when]))
  const save = () => {
    const values: Record<string, Rule> = {}
    for (const c of controls) values[c.key] = { mode: c.choice.value as Rule['mode'], condition: c.condition.value }
    submit({ kind: 'policies', stamp, advanced: true, rules: values })
  }
  return controls.length > 6 ? [apply(save), rules, apply(save)] : [apply(save), rules]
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
        className: 'row action',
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
