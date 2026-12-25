// Keeps secret values out of the panel. Each is shown as stars and a tag, `********3f9a1c`. The tag
// comes from the secret itself and a key made at start, so it says nothing about the secret, and an
// edited text gets exactly the right secret back however it was rearranged.
import { createHmac, randomBytes } from 'node:crypto'
import type { JsonValue } from '../protocol.ts'
import { parse as parseToml } from '../vendor/smol-toml.js'
import { parseDocument, Scalar, stringifyString, type YamlScalarTag } from '../vendor/yaml.js'

const YAML_JS_TAG: YamlScalarTag = {
  tag: 'tag:yaml.org,2002:js',
  identify: (value: unknown) =>
    typeof value === 'object' && value !== null && typeof (value as { __jsExpr?: unknown }).__jsExpr === 'string',
  resolve: (source: string) => ({ __jsExpr: source }),
  stringify: (item, ctx, onComment, onChompKeep) => {
    const raw = (item.value as { __jsExpr?: string })?.__jsExpr ?? ''
    const scalar = new Scalar(raw)
    scalar.type = item.type
    return stringifyString(scalar, ctx, onComment, onChompKeep)
  }
}

/** Secrets by the tag shown in their place. */
export type Hidden = Map<string, string>

const TAG = /\*{8}[0-9a-f]{6}/g
const key = randomBytes(32)

function conceal(secret: string, found: Hidden): string {
  if (!secret) return secret
  for (let salt = ''; ; salt += '\0') {
    const tag = `********${createHmac('sha256', key).update(secret + salt).digest('hex').slice(0, 6)}`
    // Two secrets with the same tag are next to impossible, but would swap places unseen.
    if ((found.get(tag) ?? secret) !== secret) continue
    found.set(tag, secret)
    return tag
  }
}

const SECRET_WORDS = new Set(
  'key apikey token secret password passwd passphrase bearer credential credentials cookie authorization'.split(' ')
)
/** A name ending in one of these is about a secret, such as its file or its time limit. */
const ABOUT_WORDS = new Set(
  'count enabled env file flavor helper hint id interval limit method mode ms name path scopes size store ttl type url var'.split(' ')
)

/** `API_KEY` and `AWS_BEARER_TOKEN_BEDROCK` hold secrets; `token_limit` and `apiKeyHelper` do not. */
export function isSecretName(name: string): boolean {
  if (/headers$/i.test(name)) return true
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
  return words.some((w) => SECRET_WORDS.has(w)) && !ABOUT_WORDS.has(words.at(-1) ?? '')
}

const SECRET_FLAG = /^--?[\w-]*(key|token|secret|password|passphrase|auth|header)$/i
const SECRET_PARAMETER = /^(auth|code|pass|sig|signature)$/i

/** Secrets inside a longer text: URLs, command line flags and bearer tokens. */
function hideInText(text: string, found: Hidden): string {
  return text
    .replace(/\b(?:sk-|gh[pousr]_|github_pat_|AIza|xox[baprs]-|AKIA)[a-zA-Z0-9_-]{12,}/g, token => conceal(token, found))
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'`<>]+/gi, (url) =>
      url
        .replace(/:\/\/([^/?#@]*)@/, (_, user: string) => `://${conceal(user, found)}@`)
        .replace(/([?&])([^=&#]*)=([^&#]+)/g, (all, mark: string, name: string, value: string) =>
          isSecretName(name) || SECRET_PARAMETER.test(name) || /^[\w.-]{20,}$/.test(value)
            ? `${mark}${name}=${conceal(value, found)}`
            : all
        )
    )
    .replace(
      /(--?[\w-]*(?:key|token|secret|password|passphrase|auth)(?:=|\s+))(["']?)([^\s"'-][^\s"']*)/gi,
      (_, flag: string, quote: string, value: string) => `${flag}${quote}${conceal(value, found)}`
    )
    .replace(/\b(bearer\s+)([^\s"'*][^\s"']*)/gi, (_, word: string, value: string) => word + conceal(value, found))
}

export function hide(value: JsonValue, name = '', found: Hidden = new Map()): JsonValue {
  if (typeof value === 'string') return isSecretName(name) ? conceal(value, found) : hideInText(value, found)
  if (Array.isArray(value)) {
    return value.map((item, i) => {
      const flag = value[i - 1]
      const follows = typeof flag === 'string' && SECRET_FLAG.test(flag)
      return typeof item === 'string' && (follows || isSecretName(name)) ? conceal(item, found) : hide(item, '', found)
    })
  }
  if (value && typeof value === 'object') {
    const isHeaders = /headers$/i.test(name)
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [
        k,
        isHeaders && typeof v === 'string' ? conceal(v, found) : hide(v, k, found)
      ])
    )
  }
  return value
}

/** Puts the secrets back. Throws when a tag belongs to none of them. */
export function restore(value: JsonValue, found: Hidden): JsonValue {
  if (typeof value === 'string') {
    return value.replace(TAG, (tag) => {
      const secret = found.get(tag)
      if (secret === undefined) throw new Error(`${tag} is not a value of this setting any more. Open it again.`)
      return secret
    })
  }
  if (Array.isArray(value)) return value.map((item) => restore(item, found))
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, restore(v, found)]))
  }
  return value
}

/** Every string that hiding changes, with what is shown instead. */
function changedStrings(before: JsonValue, after: JsonValue, changed: Map<string, string>): void {
  if (typeof before === 'string') {
    if (typeof after === 'string' && after !== before) changed.set(before, after)
  } else if (before && after && typeof before === 'object' && typeof after === 'object') {
    for (const [k, v] of Object.entries(before)) changedStrings(v, (after as Record<string, JsonValue>)[k], changed)
  }
}

const JSON_STRING = /"(?:[^"\\\n]|\\.)*"/g
const TOML_TOKEN = /#[^\n]*|"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:[^"\\\n]|\\.)*"|'[^'\n]*'/g
const YAML_TOKEN = /#[^\n]*|"(?:[^"\\\n]|\\.)*"|'(?:''|[^'\n])*'/g

function parseYamlValue(text: string): JsonValue {
  const doc = parseDocument(text, { schema: 'core', customTags: [YAML_JS_TAG] })
  if (doc.errors.length > 0 || doc.warnings.length > 0) {
    throw new Error(doc.errors[0]?.message ?? doc.warnings[0]?.message ?? 'Invalid YAML')
  }
  return JSON.parse(JSON.stringify(doc.toJS() ?? null)) as JsonValue
}

/**
 * Hides the secrets of a config file and leaves the rest of its text as it is. Throws when the file
 * does not parse or a secret would still show, so nothing is ever shown on a guess.
 */
export function hideInSource(source: string, format: 'json' | 'toml' | 'yaml', found: Hidden): string {
  const text = source.replace(/^﻿/, '')
  if (!text.trim()) return text
  const isToml = format === 'toml'
  const isYaml = format === 'yaml'
  const plain = isYaml
    ? parseYamlValue(text)
    : (JSON.parse(JSON.stringify(isToml ? parseToml(text) : JSON.parse(text))) as JsonValue)
  const changed = new Map<string, string>()
  changedStrings(plain, hide(plain, '', found), changed)
  const decode = (literal: string): unknown => {
    try {
      if (isToml) return parseToml(`v = ${literal}`).v
      if (isYaml) return parseDocument(literal, { schema: 'core' }).toJS()
      return JSON.parse(literal)
    } catch {
      return undefined
    }
  }
  const pattern = isToml ? TOML_TOKEN : isYaml ? YAML_TOKEN : JSON_STRING
  let shown = text.replace(pattern, (token) => {
    if (token.startsWith('#')) {
      // A setting that was commented out
      const named = token.replace(
        /([\w.-]+)(\s*[=:]\s*)(["']?)([^"'\s#]+)\3/g,
        (all, name: string, sep: string, quote: string, value: string) =>
          isSecretName(name) ? `${name}${sep}${quote}${conceal(value, found)}${quote}` : all
      )
      return hideInText(named, found)
    }
    const value = decode(token)
    const instead = typeof value === 'string' ? changed.get(value) : undefined
    return instead === undefined ? token : JSON.stringify(instead)
  })
  if (isYaml && changed.size > 0) {
    for (const [before, after] of [...changed.entries()].sort((a, b) => b[0].length - a[0].length)) {
      if (before.length > 0 && shown.includes(before)) shown = shown.split(before).join(after)
    }
  }
  for (const [tag, secret] of found) if (secret.length >= 8) shown = shown.split(secret).join(tag)
  if ([...found.values()].some((secret) => secret.length >= 4 && shown.includes(secret))) {
    throw new Error('A secret in this file could not be hidden')
  }
  return shown
}
