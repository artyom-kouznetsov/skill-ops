// Draws grouped rows, with a switch or a picker at the end where a row can be changed in place.
import type { JsonValue } from '../protocol.ts'
import { el, icon } from './dom.ts'
import type { Change, Control, Group, Page, Row } from './view-model.ts'

export type Actions = {
  open(page: Page): void
  /**
   * Saves one change; the value undefined goes back to the default. Answers whether it worked.
   * `saved` runs before the page is drawn again.
   */
  apply(change: Change, value: JsonValue | undefined, saved?: () => void): Promise<boolean>
}

export function note(text: string): HTMLElement {
  return el('p', { className: 'note' }, text)
}

export function section(title: string, ...content: HTMLElement[]): HTMLElement {
  return el('section', {}, title && el('h2', {}, title), el('div', { className: 'group' }, ...content))
}

/** Names a control across redraws, so the keyboard focus can return to it. */
function keyOf(change: Change): string {
  if (change.kind === 'skill-mode' || change.kind === 'profile') return JSON.stringify([change.kind, change.cli])
  return JSON.stringify(change.kind === 'setting' ? [change.cli, change.path] : change)
}

function drawControl(control: Control, label: string, actions: Actions): HTMLElement {
  const attrs = { 'aria-label': label, 'data-key': keyOf(control.change) }
  if (control.kind === 'switch') {
    const { on, mixed, unsupported, reason, choices, change } = control
    if (unsupported) {
      return el(
        'span',
        {
          className: 'row-lock',
          title: reason ?? 'Cannot be disabled here',
          attrs: { role: 'img', 'aria-label': `${label}: not supported here` }
        },
        icon('lock')
      )
    }
    const checked = mixed ? 'mixed' : String(on)
    const button = el('button', {
      className: 'switch',
      title: reason ?? (mixed ? 'Mixed across providers' : on ? `Disable ${label}` : `Enable ${label}`),
      attrs: { ...attrs, role: 'switch', 'aria-checked': checked, 'aria-busy': 'false' },
      onclick: () => {
        const nextOn = mixed ? true : !on
        button.setAttribute('aria-checked', String(nextOn))
        button.setAttribute('aria-busy', 'true')
        button.disabled = true
        void actions.apply(change, choices[nextOn ? 0 : 1].value)
      }
    })
    return button
  }
  const { choices, selected, change } = control
  const options = choices.map((c, i) =>
    el('option', { value: String(i), selected: i === selected, title: c.description ?? '' }, c.label)
  )
  const select = el('select', { attrs }, ...options)
  select.addEventListener('change', () => {
    select.disabled = true
    void actions.apply(change, choices[Number(select.value)].value)
  })
  return el('span', { className: 'select' }, select, icon('next'))
}

export function drawRow(row: Row, actions: Actions): HTMLElement {
  const { page, control } = row
  const fullClass = row.muted ? 'row muted' : 'row'
  const title = el('span', { className: 'row-title', title: row.hint ?? row.title }, row.title)
  const lead = row.icon && el('span', { className: 'row-icon' }, icon(row.icon))
  const dot = row.changed && el('span', { className: 'dot', title: 'Set by you' })
  const body = [lead, title, dot]
  const value = row.value
    ? el('span', { className: 'row-value', title: row.value }, row.value)
    : undefined

  if (control) {
    const main = page
      ? el('button', { className: 'row-main', onclick: () => actions.open(page) }, ...body)
      : el('span', { className: 'row-main' }, ...body)
    const chevron =
      page &&
      el(
        'button',
        {
          className: 'row-chevron',
          title: `Inspect ${row.title}`,
          attrs: { 'aria-label': `Open ${row.title}` },
          onclick: () => actions.open(page)
        },
        icon('next')
      )
    return el(
      'div',
      { className: fullClass },
      main,
      value,
      drawControl(control, row.title, actions),
      chevron
    )
  }
  const valueNode = el('span', { className: 'row-value', title: row.value ?? '' }, row.value)
  if (!page) return el('div', { className: fullClass }, ...body, valueNode)
  return el('button', { className: fullClass, onclick: () => actions.open(page) }, ...body, valueNode, icon('next'))
}

export function drawGroups(groups: Group[], emptyText: string, actions: Actions): HTMLElement[] {
  if (groups.length === 0) return emptyText ? [note(emptyText)] : []
  return groups.map((g) => section(g.title, ...g.rows.map((row) => drawRow(row, actions))))
}

/** A row that does something hard to undo, so the first press only asks. */
export function askFirst(label: string, question: string, run: () => void, style = ''): HTMLElement {
  let asked = false
  const onclick = () => {
    if (asked) return run()
    asked = true
    button.textContent = question
  }
  const button = el('button', { className: style ? 'row action ' + style : 'row action', onclick }, label)
  return button
}
