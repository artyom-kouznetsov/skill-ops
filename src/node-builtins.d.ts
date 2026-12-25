// Minimal declarations for Node built-in modules used by the trusted-worker and tests.
// Kept self-contained so `tsc --noEmit` works without external npm dependencies.

declare module 'node:os' {
  export function homedir(): string
  export function tmpdir(): string
  export function platform(): string
}

declare module 'node:path' {
  export const sep: string
  export function join(...paths: string[]): string
  export function resolve(...paths: string[]): string
  export function relative(from: string, to: string): string
  export function dirname(p: string): string
  export function basename(p: string, suffix?: string): string
  export function extname(p: string): string
  export function isAbsolute(p: string): boolean
  export function normalize(p: string): string
  export const posix: {
    sep: string
    join(...paths: string[]): string
    resolve(...paths: string[]): string
    relative(from: string, to: string): string
    dirname(p: string): string
    basename(p: string, suffix?: string): string
  }
  const pathDefault: {
    sep: string
    join: typeof join
    resolve: typeof resolve
    relative: typeof relative
    dirname: typeof dirname
    basename: typeof basename
    extname: typeof extname
    isAbsolute: typeof isAbsolute
    normalize: typeof normalize
    posix: typeof posix
  }
  export default pathDefault
}

declare module 'node:fs' {
  export interface Dirent {
    name: string
    isDirectory(): boolean
    isFile(): boolean
    isSymbolicLink(): boolean
  }
  export interface FSWatcher {
    close(): void
    on(event: 'error', listener: (error: Error) => void): void
  }
  export function watch(
    path: string,
    options: { persistent?: boolean; recursive?: boolean },
    listener: (eventType: string, filename: string | null) => void
  ): FSWatcher
  export function watch(
    path: string,
    listener: (eventType: string, filename: string | null) => void
  ): FSWatcher
}

declare module 'node:fs/promises' {
  export interface Dirent {
    name: string
    isDirectory(): boolean
    isFile(): boolean
    isSymbolicLink(): boolean
  }
  export interface Stats {
    size: number
    mode: number
    mtimeMs: number
    isDirectory(): boolean
    isFile(): boolean
    isSymbolicLink(): boolean
  }
  export function access(path: string): Promise<void>
  export function stat(path: string): Promise<Stats>
  export function lstat(path: string): Promise<Stats>
  export function realpath(path: string): Promise<string>
  export function readdir(
    path: string,
    options: { withFileTypes: true }
  ): Promise<Dirent[]>
  export function readdir(path: string): Promise<string[]>
  export function readFile(path: string, encoding: 'utf8' | 'utf-8'): Promise<string>
  export function readFile(path: string): Promise<Uint8Array & { includes(needle: string): boolean }>
  export function writeFile(
    path: string,
    data: string | Uint8Array,
    options?: 'utf8' | 'utf-8' | { mode?: number; flag?: string }
  ): Promise<void>
  export function symlink(target: string, path: string, type?: 'junction' | 'file' | 'dir'): Promise<void>
  export function rename(from: string, to: string): Promise<void>
  export function mkdir(path: string, options?: { recursive?: boolean; mode?: number }): Promise<string | undefined>
  export function mkdtemp(prefix: string): Promise<string>
  export function rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>
}

declare module 'node:zlib' {
  export function gunzipSync(data: Uint8Array): Uint8Array
}

declare module 'node:child_process' {
  interface Output {
    setEncoding(encoding: 'utf8'): void
    on(event: 'data', listener: (chunk: string) => void): void
    on(event: 'data', listener: (chunk: Buffer) => void): void
  }
  interface ChildProcess {
    stdin: { write(data: string): void; end(): void; on(event: 'error', listener: (error: Error) => void): void } | null
    stdout: Output | null
    stderr: Output | null
    kill(signal?: string): void
    on(event: 'error', listener: (error: Error) => void): void
    on(event: 'close' | 'exit', listener: (code: number | null) => void): void
  }
  export function spawn(
    command: string,
    args: string[],
    options: {
      windowsHide?: boolean
      stdio?: ('pipe' | 'ignore')[]
      env?: Record<string, string | undefined>
      cwd?: string
    }
  ): ChildProcess
}

declare const process: {
  env: Record<string, string | undefined>
  argv: string[]
  execPath: string
  platform: string
  cwd(): string
  chdir(folder: string): void
}

declare module 'node:sqlite' {
  export class DatabaseSync {
    constructor(file: string, options?: { readOnly?: boolean })
    prepare(sql: string): {
      get(...values: string[]): Record<string, unknown> | undefined
      all(...values: string[]): Record<string, unknown>[]
      run(...values: string[]): void
    }
    close(): void
  }
}

declare module 'node:crypto' {
  interface Digest {
    update(text: string): Digest
    update(data: Uint8Array): Digest
    digest(encoding: 'hex'): string
  }
  export function createHash(algorithm: 'sha256'): Digest
  export function createHmac(algorithm: 'sha256', key: Uint8Array): Digest
  export function randomBytes(size: number): Uint8Array
  export function randomUUID(): string
}

declare type Buffer = Uint8Array
declare const Buffer: { from(text: string, encoding: 'utf16le'): Uint8Array & { toString(encoding: 'base64'): string } }

declare module 'node:async_hooks' {
  export class AsyncLocalStorage<T> {
    getStore(): T | undefined
    run<R>(store: T, work: () => R): R
  }
}
