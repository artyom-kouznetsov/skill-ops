import { el } from './dom.ts'
import { lexer, type Token } from './vendor/marked.js'

/**
 * Draws Markdown as DOM nodes. Raw HTML in the file is shown as text and never parsed, so a
 * downloaded skill cannot run anything in the panel. Without `openLink`, links are plain text, for
 * places that are buttons themselves.
 */
export function renderMarkdown(source: string, openLink?: (url: string) => void): HTMLElement {
  const root = el('div', { className: 'markdown' })
  const front = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(source)
  if (front) root.append(el('pre', { className: 'wrap' }, front[1]))
  root.append(...draw(lexer(front ? source.slice(front[0].length) : source)))
  return root

  function draw(tokens: Token[] = []): Node[] {
    return tokens.flatMap((t) => drawToken(t))
  }

  function inner(t: Token): Node[] {
    return t.tokens ? draw(t.tokens) : [document.createTextNode(t.text ?? t.raw)]
  }

  function drawToken(t: Token): Node[] {
    switch (t.type) {
      case 'space':
      case 'def':
        return []
      case 'heading':
        return [el('h3', { className: `level-${t.depth}` }, ...inner(t))]
      case 'paragraph':
        return [el('p', {}, ...inner(t))]
      case 'strong':
      case 'em':
      case 'del':
      case 'blockquote':
        return [el(t.type, {}, ...inner(t))]
      case 'codespan':
        return [el('code', {}, t.text)]
      case 'br':
      case 'hr':
        return [el(t.type)]
      case 'code':
        return [el('pre', {}, el('code', {}, t.text))]
      case 'list': {
        const items = (t.items ?? []).map((item) =>
          el('li', {}, item.task && (item.checked ? '☑ ' : '☐ '), ...draw(item.tokens))
        )
        return t.ordered ? [el('ol', { start: t.start || 1 }, ...items)] : [el('ul', {}, ...items)]
      }
      case 'table': {
        const head = (t.header ?? []).map((c) => el('th', {}, ...draw(c.tokens)))
        const rows = (t.rows ?? []).map((r) =>
          el('tr', {}, ...r.map((c) => el('td', {}, ...draw(c.tokens))))
        )
        return [el('div', { className: 'table' }, el('table', {}, el('tr', {}, ...head), ...rows))]
      }
      case 'link': {
        const href = t.href ?? ''
        if (!openLink || !/^https?:\/\//i.test(href)) return inner(t)
        const link = el('a', { href, title: href }, ...inner(t))
        link.addEventListener('click', (event) => {
          event.preventDefault()
          openLink(href)
        })
        return [link]
      }
      case 'image':
        return [document.createTextNode(`[${t.text || t.href || 'image'}]`)]
      case 'html':
        return [document.createTextNode(t.raw)]
      default:
        return inner(t)
    }
  }
}
