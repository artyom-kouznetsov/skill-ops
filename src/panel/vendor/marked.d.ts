// Only what panel/markdown.ts uses from marked 15.0.12 (MIT, see marked-LICENSE.md).
export type Token = {
  type: string
  raw: string
  text?: string
  depth?: number
  href?: string
  ordered?: boolean
  start?: number | ''
  task?: boolean
  checked?: boolean
  tokens?: Token[]
  items?: Token[]
  header?: { tokens: Token[] }[]
  rows?: { tokens: Token[] }[][]
}
export function lexer(source: string): Token[]
