// The page of one setting: every option with what it does, or an input that fits its type.
import type { CliSettings, JsonValue, SettingField } from '../protocol.ts'
import { el, icon, secretTags, trackDraft, withoutTags } from './dom.ts'
import { renderMarkdown } from './markdown.ts'
import { askFirst, drawRow, section, type Actions } from './rows.ts'
import { choicesOf, hiddenParts, idOf, settingFacts, shownAs, valueText } from './settings-model.ts'
import type { Choice } from './view-model.ts'

type Tools = Actions & {
  fail(message: string): void
  /** Known good values for a free-text setting, such as model names. */
  suggest(field: SettingField): Promise<string[]>
  openLink(url: string): void
  copySecret(tag: string): void
}

/** Saves a value; `saved` runs when it worked. */
type Save = (next: JsonValue | undefined, saved?: () => void) => void

export function drawSetting(settings: CliSettings, field: SettingField, tools: Tools): HTMLElement[] {
  const value = settings.values[idOf(field.path)]
  const save: Save = (next, saved) =>
    void tools.apply({ kind: 'setting', cli: settings.cli, path: field.path, shown: shownAs(value) }, next, saved)
  const hidden = value === undefined ? [] : hiddenParts(value, typeof value === 'string' ? 'Value' : '')

  const about = field.description
    ? [renderMarkdown(field.description, tools.openLink)]
    : []
  if (field.defaultNote && field.default === undefined) {
    about.push(renderMarkdown(`Default: ${field.defaultNote}`, tools.openLink))
  }
  const editors = field.managed
    ? [section('Value', drawRow({ title: 'Only an administrator can set this', muted: true }, tools))]
    : drawEditor(field, value, save, tools)
  return [
    ...about,
    ...editors,
    ...(hidden.length > 0 ? [section('Hidden values', ...hidden.flatMap((part) => secretRows(part, tools)))] : []),
    ...(value !== undefined && !field.managed ? [section('', resetRow(value, () => save(undefined)))] : []),
    section('Details', ...settingFacts(settings, field).map((row) => drawRow(row, tools)))
  ]
}

function secretRows({ name, text }: { name: string; text: string }, tools: Tools): HTMLElement[] {
  return secretTags(text).map((tag) => {
    const attrs = { 'aria-label': `Copy ${name}` }
    const copy = el('button', { className: 'icon-button', title: 'Copy', onclick: () => tools.copySecret(tag), attrs }, icon('copy'))
    const title = el('span', { className: 'row-title', title: name }, name)
    return el('div', { className: 'row' }, title, el('span', { className: 'row-value' }, '********'), copy)
  })
}

/** Clearing a list or an object can lose a lot, so that asks first. */
function resetRow(value: JsonValue, reset: () => void): HTMLElement {
  const label = 'Reset to default'
  if (typeof value === 'object') return askFirst(label, `Click again to remove ${valueText(value)}`, reset)
  return el('button', { className: 'row action', onclick: reset }, label)
}

function drawEditor(
  field: SettingField,
  value: JsonValue | undefined,
  save: Save,
  tools: Tools
): HTMLElement[] {
  switch (field.kind) {
    case 'switch':
    case 'flag':
    case 'choice': {
      const choices = choicesOf(field, value)
      const picked = choices.findIndex((c) => c.value === value)
      const options = section(
        'Value',
        ...choices.map((c, i) => optionRow(c, i === picked, 'radio', () => save(c.value)))
      )
      return field.open || (field.kind === 'flag' && picked < 0)
        ? [options, section('Other value', textInput(field, '', save))]
        : [options]
    }
    case 'choices': {
      const on = Array.isArray(value) ? value : Array.isArray(field.default) ? field.default : []
      return [
        section(
          'Value',
          ...(field.options ?? []).map((o) => {
            const isOn = on.includes(o.value)
            const next = isOn ? on.filter((v) => v !== o.value) : [...on, o.value]
            return optionRow({ label: o.value, ...o }, isOn, 'checkbox', () => save(next))
          })
        )
      ]
    }
    case 'number': {
      const input = el('input', {
        type: 'number',
        value: typeof value === 'number' ? String(value) : '',
        placeholder: field.default === undefined ? 'Default' : valueText(field.default),
        step: field.integer ? '1' : 'any',
        attrs: { 'aria-label': 'Value' }
      })
      trackDraft(input)
      input.addEventListener('change', () =>
        save(input.value === '' ? undefined : Number(input.value), () => trackDraft(input))
      )
      return [section('Value', el('label', { className: 'row' }, input))]
    }
    case 'text': {
      const text = typeof value === 'string' ? value : ''
      const isHidden = secretTags(text).length === 1 && withoutTags(text) === '********'
      const editor = section('Value', textInput(field, isHidden ? '' : text, save, isHidden))
      const suggestions = el('div', { className: 'late' })
      void tools.suggest(field).then(
        (names) => {
          if (names.length === 0) return
          suggestions.append(
            section(
              'Suggestions',
              ...names.map((name) => optionRow({ label: name, value: name }, name === value, 'radio', () => save(name)))
            )
          )
        },
        () => {}
      )
      return [editor, suggestions]
    }
    case 'list':
      return [drawList(value, save)]
    case 'json':
      return [drawJson(field, value, save, tools)]
  }
}

function optionRow(
  choice: Choice,
  picked: boolean,
  role: 'radio' | 'checkbox',
  onclick: () => void
): HTMLElement {
  const name = el('span', { className: 'option-name' }, choice.label)
  // The whole row is a button, so a link inside it would pick the option too.
  const meaning = choice.description && renderMarkdown(choice.description)
  const mark = el('span', { className: 'row-icon' }, picked && icon('check'))
  const attrs = { role, 'aria-checked': String(picked), 'data-key': `option ${choice.label}` }
  return el('button', { className: 'row option', onclick, attrs }, el('span', { className: 'option-text' }, name, meaning), mark)
}

/** Enter saves and Shift+Enter starts a new line; leaving the box saves too. */
function textInput(
  field: SettingField,
  text: string,
  save: Save,
  isHidden = false
): HTMLElement {
  const preset = typeof field.default === 'string' ? field.default : ''
  const box = el('textarea', {
    value: text,
    rows: 1,
    spellcheck: false,
    placeholder: isHidden ? '********' : preset || 'Not set',
    attrs: { 'aria-label': 'Value' }
  })
  trackDraft(box)
  let sent = text
  let stored = text
  const commit = () => {
    const next = box.value
    sent = next
    save(next === '' ? undefined : next, () => {
      stored = next
      trackDraft(box)
    })
  }
  box.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return
    event.preventDefault()
    if (box.value !== stored) commit()
  })
  // Enter can try a refused text again; leaving the box does not repeat it.
  box.addEventListener('blur', () => {
    if (box.value !== sent) commit()
  })
  return el('label', { className: 'row' }, box)
}

function drawList(value: JsonValue | undefined, save: Save): HTMLElement {
  const items = (Array.isArray(value) ? value : value === undefined ? [] : [value]).map(String)
  const saveItems = (next: string[], saved?: () => void) => save(next.length > 0 ? next : undefined, saved)
  const rows = items.map((item, i) => {
    const input = el('input', { value: item, spellcheck: false, attrs: { 'aria-label': `Item ${i + 1}` } })
    trackDraft(input)
    input.addEventListener('change', () =>
      saveItems(items.map((old, at) => (at === i ? input.value.trim() : old)).filter(Boolean), () => trackDraft(input))
    )
    const remove = el(
      'button',
      {
        className: 'icon-button',
        title: 'Remove',
        onclick: () => saveItems(items.filter((_, at) => at !== i)),
        attrs: { 'aria-label': `Remove ${item}` }
      },
      icon('close')
    )
    return el('div', { className: 'row' }, input, remove)
  })
  const add = el('input', { placeholder: 'Add an item', spellcheck: false, attrs: { 'aria-label': 'Add an item' } })
  trackDraft(add)
  add.addEventListener('change', () => {
    if (add.value.trim()) saveItems([...items, add.value.trim()], () => trackDraft(add))
  })
  return section('Value', ...rows, el('div', { className: 'row' }, add))
}

function drawJson(
  field: SettingField,
  value: JsonValue | undefined,
  save: Save,
  tools: Tools
): HTMLElement {
  const shown = value ?? field.default
  const box = el('textarea', {
    className: 'code',
    value: shown === undefined ? '' : JSON.stringify(shown, null, 2),
    placeholder: 'JSON',
    spellcheck: false,
    attrs: { 'aria-label': 'Value as JSON' }
  })
  trackDraft(box)
  const submit = () => {
    if (!box.value.trim()) return save(undefined, () => trackDraft(box))
    try {
      save(JSON.parse(box.value) as JsonValue, () => trackDraft(box))
    } catch (error) {
      tools.fail(`Not valid JSON: ${error instanceof Error ? error.message : error}`)
    }
  }
  return section('Value', box, el('button', { className: 'row action', onclick: submit }, 'Save'))
}
