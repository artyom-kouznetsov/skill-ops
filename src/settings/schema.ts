// JSON Schema in, flat list of settings out. All three CLIs go through here.
import type { JsonValue, SettingField, SettingOption } from '../protocol.ts'

export type Schema = {
  $ref?: string
  type?: string | string[]
  enum?: JsonValue[]
  const?: JsonValue
  anyOf?: Schema[]
  oneOf?: Schema[]
  allOf?: Schema[]
  properties?: Record<string, Schema>
  required?: string[]
  additionalProperties?: boolean | Schema
  items?: Schema
  definitions?: Record<string, Schema>
  $defs?: Record<string, Schema>
  description?: string
  default?: JsonValue
  minimum?: number
  maximum?: number
  deprecated?: boolean
}

/** A field plus what is needed to check a value for it; the panel gets only the field. */
export type CatalogField = SettingField & { schema?: Schema }

/** Follows `$ref`, one-entry `allOf` and `| null`, keeping the outermost description and default. */
export function resolve(schema: Schema, root: Schema): Schema {
  let current = schema
  for (let hop = 0; hop < 20; hop++) {
    const target = current.$ref
      ? (root.definitions ?? root.$defs)?.[current.$ref.split('/').pop() ?? '']
      : current.allOf?.length === 1
        ? current.allOf[0]
        : undefined
    const union = current.anyOf ?? current.oneOf
    const real = union?.filter((s) => s.type !== 'null')
    const next = target ?? (union && real?.length === 1 ? real[0] : undefined)
    if (!next) break
    current = {
      ...next,
      description: current.description ?? next.description,
      default: current.default ?? next.default,
      deprecated: current.deprecated ?? next.deprecated
    }
  }
  return current
}

function branches(schema: Schema, root: Schema): Schema[] {
  const union = schema.anyOf ?? schema.oneOf
  return union ? union.flatMap((s) => branches(resolve(s, root), root)) : [schema]
}

function hasType(schema: Schema, type: string): boolean {
  return Array.isArray(schema.type) ? schema.type.includes(type) : schema.type === type
}

/** The fixed values a branch allows, or null when it is not a fixed list. */
function fixedValues(schema: Schema): JsonValue[] | null {
  if (schema.const !== undefined) return [schema.const]
  return schema.enum?.filter((v) => v !== null) ?? null
}

type Shape = Pick<SettingField, 'kind' | 'options' | 'open' | 'single' | 'min' | 'max' | 'integer'> & {
  /** Set when a value of another form than the control offers is fine too. */
  schema?: Schema
}

function shapeOf(schema: Schema, root: Schema): Shape {
  const all = branches(schema, root).filter((s) => !hasType(s, 'null') || Array.isArray(s.type))
  const options: SettingOption[] = []
  let text = false
  let list: Schema | undefined
  let other = false
  let booleans = 0
  let number: Schema | undefined
  for (const s of all) {
    const fixed = fixedValues(s)
    if (fixed?.every((v) => typeof v === 'string')) {
      for (const value of fixed) options.push({ value, description: s.const !== undefined || fixed.length === 1 ? s.description : undefined })
    } else if (hasType(s, 'boolean') || fixed?.every((v) => typeof v === 'boolean')) booleans++
    else if (hasType(s, 'integer') || hasType(s, 'number')) number = s
    else if (hasType(s, 'string')) text = true
    else if (hasType(s, 'array')) list = resolve(s.items ?? {}, root)
    else other = true
  }
  const plain = !list && !other && booleans === 0 && !number
  // A fixed list beside an object form (Codex approval policy) is still best picked from a list.
  if (options.length > 0 && !list && booleans === 0 && !number) {
    return { kind: 'choice', options, ...(text ? { open: true } : {}), ...(other ? { schema: inline(schema, root) } : {}) }
  }
  if (plain && text) return { kind: 'text' }
  if (booleans > 0 && all.length === booleans) return { kind: 'switch' }
  if (number && !text && !list && !other && booleans === 0) {
    return {
      kind: 'number',
      ...(number.minimum !== undefined ? { min: number.minimum } : {}),
      ...(number.maximum !== undefined ? { max: number.maximum } : {}),
      ...(all.some((s) => hasType(s, 'integer')) ? { integer: true } : {})
    }
  }
  if (list && !other && booleans === 0 && !number) {
    const item = shapeOf(list, root)
    if (item.kind === 'choice' && !item.open) return { kind: 'choices', options: item.options }
    if (item.kind === 'text' || item.kind === 'choice') return { kind: 'list', ...(text ? { single: true } : {}) }
  }
  return { kind: 'json' }
}

function isGroupOfSettings(schema: Schema): boolean {
  return Object.keys(schema.properties ?? {}).length > 0 && !schema.required?.length
}

export function flatten(root: Schema, keepWhole: (path: string[]) => boolean): CatalogField[] {
  const fields: CatalogField[] = []
  const visit = (raw: Schema, path: string[]) => {
    const schema = resolve(raw, root)
    if (path.length < 5 && isGroupOfSettings(schema) && !keepWhole(path)) {
      for (const [key, child] of Object.entries(schema.properties ?? {})) visit(child, [...path, key])
      // A group that also takes the person's own keys (agent roles, app names) is editable whole too.
      if (typeof schema.additionalProperties !== 'object') return
    }
    const shape = shapeOf(schema, root)
    const description = schema.description?.trim()
    fields.push({
      path,
      group: '',
      ...shape,
      ...(description ? { description } : {}),
      ...(schema.default !== undefined && schema.default !== null ? { default: schema.default } : {}),
      ...(schema.deprecated || /^(deprecated|legacy)\b/i.test(description ?? '') ? { deprecated: true } : {}),
      ...(shape.kind === 'json' ? { schema: inline(schema, root) } : {})
    })
  }
  for (const [key, child] of Object.entries(root.properties ?? {})) visit(child, [key])
  return fields
}

/** Copies a schema with its references filled in and everything `check` does not read left out. */
function inline(schema: Schema, root: Schema, depth = 0): Schema {
  if (depth > 8) return {}
  const s = resolve(schema, root)
  const each = (list?: Schema[]) => list?.map((x) => inline(x, root, depth + 1))
  const out: Schema = {
    type: s.type,
    enum: s.enum,
    const: s.const,
    anyOf: each(s.anyOf ?? s.oneOf),
    required: s.required,
    items: s.items && inline(s.items, root, depth + 1),
    properties:
      s.properties &&
      Object.fromEntries(Object.entries(s.properties).map(([k, v]) => [k, inline(v, root, depth + 1)])),
    additionalProperties:
      typeof s.additionalProperties === 'object'
        ? inline(s.additionalProperties, root, depth + 1)
        : s.additionalProperties
  }
  return JSON.parse(JSON.stringify(out)) as Schema
}

/** What is wrong with a value for this field, as a short sentence, or null when it fits. */
export function check(field: CatalogField, value: JsonValue): string | null {
  const names = field.options?.map((o) => o.value) ?? []
  switch (field.kind) {
    case 'switch':
      return typeof value === 'boolean' ? null : 'Must be true or false'
    case 'flag':
    case 'text':
      return typeof value === 'string' ? null : 'Must be text'
    case 'choice':
      if (typeof value === 'string' && (field.open || names.includes(value))) return null
      if (field.schema && checkSchema(field.schema, value, '') === null) return null
      return field.open ? 'Must be text' : `Must be one of: ${names.join(', ')}`
    case 'choices':
      if (!Array.isArray(value)) return 'Must be a list'
      return value.every((v) => typeof v === 'string' && names.includes(v)) ? null : `Each must be one of: ${names.join(', ')}`
    case 'list':
      if (typeof value === 'string' && field.single) return null
      return Array.isArray(value) && value.every((v) => typeof v === 'string') ? null : 'Must be a list of text'
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) return 'Must be a number'
      if (field.integer && !Number.isInteger(value)) return 'Must be a whole number'
      if (field.min !== undefined && value < field.min) return `Must be at least ${field.min}`
      if (field.max !== undefined && value > field.max) return `Must be at most ${field.max}`
      return null
    case 'json':
      return field.schema ? checkSchema(field.schema, value, '') : null
  }
}

function checkSchema(schema: Schema, value: JsonValue, at: string): string | null {
  const where = at ? `${at}: ` : ''
  if (schema.anyOf) {
    const results = schema.anyOf.map((s) => checkSchema(s, value, at))
    // The deepest complaint comes from the form the person was most likely writing.
    return results.includes(null)
      ? null
      : (results as string[]).reduce((a, b) => (b.split(':')[0].length > a.split(':')[0].length ? b : a))
  }
  const fixed = fixedValues(schema)
  if (fixed && !fixed.includes(value)) return `${where}must be ${fixed.map((v) => JSON.stringify(v)).join(' or ')}`
  const types = schema.type === undefined ? [] : [schema.type].flat()
  const actual = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value
  const fits = (t: string) => t === actual || (t === 'integer' && Number.isInteger(value))
  if (types.length > 0 && !types.some(fits)) return `${where}must be ${types.join(' or ')}`
  if (Array.isArray(value)) {
    for (const [i, item] of value.entries()) {
      const wrong = schema.items && checkSchema(schema.items, item, `${at}[${i}]`)
      if (wrong) return wrong
    }
  } else if (value && typeof value === 'object') {
    const path = (key: string) => (at ? `${at}.${key}` : key)
    for (const key of schema.required ?? []) if (!(key in value)) return `${path(key)}: is missing`
    for (const [key, item] of Object.entries(value)) {
      const extra = schema.additionalProperties
      const child = schema.properties?.[key] ?? (typeof extra === 'object' ? extra : undefined)
      if (!child && extra === false) return `${path(key)}: is not a known key`
      const wrong = child && checkSchema(child, item, path(key))
      if (wrong) return wrong
    }
  }
  return null
}
