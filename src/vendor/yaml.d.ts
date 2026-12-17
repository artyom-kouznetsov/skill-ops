export interface YamlScalarTag {
  tag: string
  identify: (value: unknown) => boolean
  resolve: (source: string) => unknown
  stringify?: (
    item: Scalar<unknown>,
    ctx: unknown,
    onComment?: () => void,
    onChompKeep?: () => void
  ) => string
}

export interface ParseOptions {
  schema?: 'core' | 'failsafe' | 'json' | 'yaml-1.1'
  customTags?: Array<string | YamlScalarTag>
}

export interface ToStringOptions {
  aliasDuplicateObjects?: boolean
  lineWidth?: number
  singleQuote?: boolean
}

export interface YamlPair {
  key: unknown
  value: unknown
}

export class Scalar<T = unknown> {
  value: T
  type?: string
  constructor(value: T)
}

export interface YamlSeq {
  items: unknown[]
  flow?: boolean
  add(value: unknown): void
  delete(index: number): boolean
  toJSON(): unknown[]
}

export interface YamlMap {
  items: YamlPair[]
  flow?: boolean
  get(key: unknown, keepScalar?: boolean): unknown
  has(key: unknown): boolean
  set(key: unknown, value: unknown): void
  delete(key: unknown): boolean
  toJSON(): Record<string, unknown>
}

export interface YamlDocument {
  contents: unknown
  errors: Array<{ message: string }>
  warnings: Array<{ message: string }>
  createNode(value: unknown): unknown
  toJS(): unknown
  toString(options?: ToStringOptions): string
}

export function parseDocument(source: string, options?: ParseOptions): YamlDocument
export function isSeq(node: unknown): node is YamlSeq
export function isMap(node: unknown): node is YamlMap
export function isScalar(node: unknown): node is Scalar
export function stringifyString(
  item: Scalar<unknown>,
  ctx: unknown,
  onComment?: () => void,
  onChompKeep?: () => void
): string
