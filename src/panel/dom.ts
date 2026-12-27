type Child = Node | string | null | undefined | false

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> & { attrs?: Record<string, string> } = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const { attrs, ...rest } = props
  const node = Object.assign(document.createElement(tag), rest)
  for (const [name, value] of Object.entries(attrs ?? {})) node.setAttribute(name, value)
  node.append(...children.filter((c): c is Node | string => Boolean(c)))
  return node
}

/** Lucide outlines, the icon set Orca uses; `|` separates the paths of one icon. */
const ICONS = {
  file: 'M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z|M14 2v4a2 2 0 0 0 2 2h4|M10 9H8|M16 13H8|M16 17H8',
  folder:
    'M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z',
  package:
    'M11 21.73a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73z|M12 22V12|M3.3 7l8.7 5 8.7-5',
  layers:
    'm12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z|M22 12.65l-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65|M22 17.65l-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65',
  plug: 'M12 22v-5|M9 8V2|M15 8V2|M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z',
  blocks: 'M10 22V7a1 1 0 0 0-1-1H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-5a1 1 0 0 0-1-1H2|M15 2h6a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1h-6a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1Z',
  settings: 'M20 7h-9|M14 17H5|M20 17a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z|M10 7a3 3 0 1 1-6 0 3 3 0 0 1 6 0Z',
  zap: 'M4 14a1 1 0 0 1-.78-1.63l9.9-10.2a.5.5 0 0 1 .86.46l-1.92 6.02A1 1 0 0 0 13 10h7a1 1 0 0 1 .78 1.63l-9.9 10.2a.5.5 0 0 1-.86-.46l1.92-6.02A1 1 0 0 0 11 14z',
  terminal: 'm4 17 6-6-6-6|M12 19h8',
  bot: 'M12 8V4H8|M6 8h12a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2Z|M2 14h2|M20 14h2|M15 13v2|M9 13v2',
  info: 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0Z|M12 16v-4|M12 8h.01',
  copy: 'M10 8h10a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H10a2 2 0 0 1-2-2V10a2 2 0 0 1 2-2Z|M4 16a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2',
  edit: 'M12 20h9|M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z',
  check: 'M20 6 9 17l-5-5',
  next: 'm9 18 6-6-6-6',
  back: 'm15 18-6-6 6-6',
  search: 'M19 11a8 8 0 1 1-16 0 8 8 0 0 1 16 0Z|m21 21-4.3-4.3',
  refresh:
    'M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8|M21 3v5h-5|M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16|M8 16H3v5',
  close: 'M18 6 6 18|M6 6l12 12',
  lock: 'M7 11V7a5 5 0 0 1 10 0v4|M5 11h14a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-6a2 2 0 0 1 2-2Z',
  code: 'm16 18 6-6-6-6|m8 6-6 6 6 6',
  open: 'M15 3h6v6|M10 14 21 3|M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6'
} as const

export type IconName = keyof typeof ICONS

export function icon(name: IconName): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('aria-hidden', 'true')
  for (const d of ICONS[name].split('|')) {
    const path = document.createElementNS(ns, 'path')
    path.setAttribute('d', d)
    svg.append(path)
  }
  return svg
}

type Draft = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement
const drafts = new Map<Draft, string>()

/** Remembers what a text box says now; until it says so again, its text counts as not saved. */
export function trackDraft(box: Draft): void {
  for (const old of drafts.keys()) if (!old.isConnected && old !== box) drafts.delete(old)
  drafts.set(box, box.value)
}

export function hasDrafts(): boolean {
  return Array.from(drafts).some(([box, saved]) => box.isConnected && box.value !== saved)
}

export function clearDrafts(): void {
  drafts.clear()
}

/** A hidden value as the worker writes it: stars and a tag. */
const SECRET = /(\*{8}[0-9a-f]{6})/

export function secretTags(text: string): string[] {
  return text.split(SECRET).filter((_, i) => i % 2 === 1)
}

export function withoutTags(text: string): string {
  return text.split(SECRET).map((part, i) => (i % 2 === 1 ? '********' : part)).join('')
}

/** Text whose hidden values are stars that copy the value when pressed. */
export function textWithSecrets(text: string, copy: (tag: string) => void): (HTMLElement | string)[] {
  return text.split(SECRET).map((part, i) => {
    if (i % 2 === 0) return part
    const attrs = { 'aria-label': 'Copy hidden value' }
    return el('button', { className: 'secret', title: 'Copy', onclick: () => copy(part), attrs }, '********')
  })
}
