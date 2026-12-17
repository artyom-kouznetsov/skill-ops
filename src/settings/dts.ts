// Reads one TypeScript interface into JSON Schema. Covers the type syntax Anthropic's generated
// SDK typings use: literals, unions, arrays, tuples, objects and index signatures.
import type { Schema } from './schema.ts'

type Token = { text: string; comment?: string }

function tokenize(source: string): Token[] {
  const pattern = /\/\*\*([\s\S]*?)\*\/|\/\/[^\n]*|'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"|\.\.\.|-?\d[\d.]*|[$\w]+|[^\s]/g
  const tokens: Token[] = []
  let comment: string | undefined
  for (const match of source.matchAll(pattern)) {
    if (match[1] !== undefined) {
      comment = match[1].replace(/^[ \t]*\* ?/gm, '').replace(/\\@/g, '@').replace(/\*\* \//g, '**/').trim()
    } else if (!match[0].startsWith('//')) {
      tokens.push({ text: match[0], comment })
      comment = undefined
    }
  }
  return tokens
}

export function interfaceToSchema(source: string, name: string): Schema {
  const start = source.search(new RegExp(`interface ${name}\\b`))
  if (start < 0) throw new Error(`No interface ${name} in the typings`)
  const end = source.indexOf('\n}', start)
  const tokens = tokenize(source.slice(source.indexOf('{', start), end + 2))
  let at = 0

  const peek = () => tokens[at]?.text
  const take = (expected?: string): Token => {
    const token = tokens[at++]
    if (!token || (expected !== undefined && token.text !== expected)) {
      const before = tokens.slice(Math.max(0, at - 8), at - 1).map((t) => t.text).join(' ')
      throw new Error(`Cannot read ${name} at "${before} ${token?.text ?? ''}", wanted ${expected ?? 'a type'}`)
    }
    return token
  }
  const skip = (text: string) => {
    if (peek() !== text) return false
    at++
    return true
  }
  const unquote = (text: string) => (/^['"]/.test(text) ? text.slice(1, -1).replace(/\\(.)/g, '$1') : text)

  function parseObject(): Schema {
    take('{')
    const schema: Schema = { type: 'object', properties: {}, required: [] }
    while (!skip('}')) {
      const first = take()
      if (first.text === '[') {
        // [k: string]: T
        while (!skip(']')) take()
        take(':')
        const value = parseUnion()
        schema.additionalProperties = Object.keys(value).length > 0 ? value : true
      } else {
        const key = unquote(first.text)
        const optional = skip('?')
        take(':')
        const value = parseUnion()
        ;(schema.properties ??= {})[key] = {
          ...value,
          ...(first.comment ? { description: first.comment } : {})
        }
        if (!optional) schema.required?.push(key)
      }
      skip(';')
    }
    return schema
  }

  function parsePrimary(): Schema {
    const text = peek()
    if (text === '{') return parseObject()
    if (skip('(')) {
      const inner = parseUnion()
      take(')')
      return inner
    }
    if (skip('[')) {
      // Tuples are checked as plain arrays of their first type.
      const item = parseUnion()
      while (!skip(']')) {
        take(',')
        skip('...')
        parseUnion()
      }
      return { type: 'array', items: item }
    }
    const word = take().text
    if (/^['"]/.test(word)) return { const: unquote(word) }
    if (/^-?\d/.test(word)) return { type: 'number' }
    if (word === 'true' || word === 'false') return { type: 'boolean' }
    if (word === 'string' || word === 'number' || word === 'boolean' || word === 'null') return { type: word }
    return {}
  }

  function parsePostfix(): Schema {
    let schema = parsePrimary()
    while (peek() === '[' && tokens[at + 1]?.text === ']') {
      at += 2
      schema = { type: 'array', items: schema }
    }
    return schema
  }

  function parseUnion(): Schema {
    skip('|')
    const parts = [parsePostfix()]
    while (skip('|')) parts.push(parsePostfix())
    return parts.length === 1 ? parts[0] : { anyOf: parts }
  }

  return parseObject()
}
