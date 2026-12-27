// Shared Panel <-> Worker RPC contract and data models for Skill Ops.

export type ScopeId = 'claude' | 'codex' | 'agy' | 'dsh' | 'shared' | 'bots'
export type AgentScopeId = 'shared' | 'claude' | 'codex' | 'agy' | 'dsh'
export type ProviderVisibility = Record<ScopeId, boolean>

export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }

/** The CLIs whose settings can be changed. */
export type CliId = 'claude' | 'codex' | 'agy'

/** Providers that support skill management and activation toggles. */
export type SkillProviderId = CliId | 'dsh'

export interface SettingOption {
  value: string
  description?: string
}

export interface SettingField {
  /** Keys from the top of the config file. */
  path: string[]
  group: string
  /**
   * `flag` is an environment variable that is "1" or absent; `choices` picks several options;
   * `list` is free text lines; `json` is anything with a shape of its own.
   */
  kind: 'switch' | 'flag' | 'choice' | 'choices' | 'text' | 'number' | 'list' | 'json'
  options?: SettingOption[]
  /** Values besides `options` are fine too. */
  open?: boolean
  default?: JsonValue
  /** The default in words, when it is not one value. */
  defaultNote?: string
  description?: string
  min?: number
  max?: number
  integer?: boolean
  /** A `list` that may also be one plain text. */
  single?: boolean
  deprecated?: boolean
  /** Only an administrator's managed settings can set it. */
  managed?: boolean
  secret?: boolean
  /** Claude Code keeps it in ~/.claude.json instead of settings.json. */
  global?: boolean
}

export interface SettingProblem {
  path: string[]
  reason: string
}

/** What the panel showed when an edit began; no `value` means the setting was not set. */
export type Shown = { value?: JsonValue }

export interface CliState {
  writeWarning?: string
  cli: CliId
  file: string
  /** null when the CLI is not found. */
  installed: string | null
  /** The CLI version the list of settings was made for. */
  catalogVersion: string
  /** What the file sets, by dotted path; secrets are hidden. */
  values: Record<string, JsonValue>
  problems: SettingProblem[]
  error?: string
}

export interface CliSettings extends CliState {
  fields: SettingField[]
}

export type FileStatus = 'present' | 'empty' | 'missing' | 'error'

export interface InstructionItem {
  id: string
  scope: AgentScopeId | 'bots'
  title: string
  category: 'instruction' | 'rule' | 'hook' | 'script' | 'config' | 'bot-doc'
  path: string
  status: FileStatus
  sizeBytes: number
  updatedAt: number | null
  language: string
  isMarkdown: boolean
  sensitive?: boolean
}

export type SkillOrigin = 'custom' | 'linked-shared' | 'shared' | 'plugin' | 'orca' | 'system' | 'cloud-synced' | 'bot'

export type SkillActivationState = 'on' | 'off' | 'mixed' | 'unsupported'

export interface SkillProviderTarget {
  id: string
  label: string
  cli?: SkillProviderId
  state: 'on' | 'off' | 'unsupported'
  configPath?: string
  skillPath?: string
  ruleKey?: string
  reason?: string
  reloadHint?: string
}

export interface SkillActivation {
  state: SkillActivationState
  configPaths: string[]
  reason?: string
  reloadHint?: string
  targets?: SkillProviderTarget[]
}

export interface SkillItem {
  id: string
  name: string
  scope: AgentScopeId | 'bots'
  origin: SkillOrigin
  path: string
  realPath: string
  isLinked: boolean
  description: string
  fileCount: number
  updatedAt: number | null
  skillMdPath: string | null
  botName?: string
  /** How the agent may use it; absent when that cannot be changed here. */
  use?: string
  /** Source label when discovered via shared or project folder. */
  sourceLabel?: string
  /** Set when discovered inside a local project/workspace. */
  projectName?: string
  projectPath?: string
  /** Plugin name when bundled inside a plugin. */
  pluginName?: string
  /** Authoritative activation state, config target(s), and limitations. */
  activation?: SkillActivation
}

export interface ExtensionItem {
  id: string
  name: string
  kind: 'mcp' | 'plugin'
  enabled: boolean
  detail: string
  sourcePath: string
}

export interface AgentScopeSnapshot {
  id: AgentScopeId
  label: string
  rootPath: string
  exists: boolean
  instructions: InstructionItem[]
  customSkills: SkillItem[]
  systemSkills: SkillItem[]
  projectSkills?: SkillItem[]
  extensions: ExtensionItem[]
  configFiles: InstructionItem[]
  runtimeNote?: string
}

export interface BotSnapshot {
  /** Folder name under ~/.orca/bots. */
  id: string
  name: string
  rootPath: string
  docs: InstructionItem[]
  skills: SkillItem[]
  /** Absent when Orca's own records cannot be read. */
  orca?: OrcaBot
  /** The folder of a bot Orca no longer has. */
  leftover?: boolean
}

export interface OrcaBot {
  id: string
  agent: string
  paused: boolean
  project: { name: string; path: string | null } | null
  /** Workspaces the person handed to the bot. */
  workspaces: { name: string; path: string }[]
  model: string | null
  effort: string | null
}

export interface AgentModel {
  id: string
  name: string
  efforts: string[]
}

export interface SkillMatrixRow {
  name: string
  description: string
  shared: 'real' | 'linked' | 'missing'
  claude: 'real' | 'linked' | 'missing'
  codex: 'real' | 'linked' | 'missing'
  agy: 'real' | 'linked' | 'missing'
  dsh: 'real' | 'linked' | 'missing'
  primarySkillId: string
  primaryPath: string
}

export interface ProjectWorkspaceInfo {
  name: string
  path: string
  focused?: boolean
}

export type Activation = 'Name only' | 'Auto' | 'Disabled' | 'Manual' | 'Always' | 'Conditional' | 'Inherit'
export type Rule = { mode: Activation; condition?: string }
export type InstructionsMode = 'Inherit' | 'Append' | 'Replace'

export interface ProfileEditor {
  baseText: string
  activationBlock: string
  unavailable: boolean
  links?: { file: string; target: string }[]
  runtimeFiles?: { title: string; text: string }[]
  conflict?: boolean
  warning?: string
  stamp: string
  rules: { key: string; name: string; scope: string; rule: Rule; inherited: string }[]
  mode: InstructionsMode
  text: string
  preview: string
}

export interface ProfileSummary {
  error?: string
  advanced?: boolean
  active: string
  names: string[]
  overrides: { key: string; value?: string }[]
  /** Effective Advanced mode per skill rule key when `advanced` is true. */
  skillModes?: Record<string, string>
  revision: string
}

export type ProfileAction =
  | { kind: 'approve-link'; file: string; target: string }
  | { kind: 'recover'; stamp: string }
  | { kind: 'policies'; stamp: string; advanced: boolean; rules: Record<string, Rule> }
  | { kind: 'instructions'; stamp: string; mode: InstructionsMode; text: string }
  | { kind: 'create'; name: string; from: string; model?: string }
  | { kind: 'activate' | 'rename' | 'delete'; name: string }
  | { kind: 'inherit'; key: string }
  | { kind: 'import'; name: string; text: string }

export interface HubSnapshot {
  writeWarning?: string
  profiles?: Partial<Record<SkillProviderId, ProfileSummary>>
  scannedAt: number
  showOrcaBots: boolean
  visibility?: ProviderVisibility
  scopes: Record<AgentScopeId, AgentScopeSnapshot>
  bots: BotSnapshot[]
  skillMatrix: SkillMatrixRow[]
  projects?: ProjectWorkspaceInfo[]
  homeDir: string
}

export interface FilePreviewResult {
  path: string
  title: string
  exists: boolean
  sizeBytes: number
  updatedAt: number | null
  language: string
  isMarkdown: boolean
  redacted: boolean
  truncated: boolean
  content: string
  /** The file is inside an Orca workspace, so Orca's editor can open it. */
  canOpen?: boolean
  /** The person may change it in the panel. */
  canEdit?: boolean
  error?: string
}

export interface SkillTreeNode {
  key: string
  label: string
  description?: string
  kind: 'dir' | 'file'
  path: string
  children?: SkillTreeNode[]
}

export interface SkillFilesResult {
  rootPath: string
  nodes: SkillTreeNode[]
  defaultFilePath: string | null
}

export interface OpenInOrcaResult {
  opened: boolean
  reason?: string
}

declare module 'orca' {
  interface PluginRequests {
    'profiles.change': {
      input: { home: string; cli: SkillProviderId; shown: string; action: ProfileAction }
      output: HubSnapshot
    }
    'profiles.editor': {
      input: { home: string; cli: SkillProviderId; shown: string }
      output: ProfileEditor
    }
    'profiles.export': {
      input: { home: string; cli: SkillProviderId; shown: string }
      output: string
    }
    'hub.snapshot': { input?: { force?: boolean }; output: HubSnapshot }
    'hub.readFile': { input: { path: string; redact?: boolean }; output: FilePreviewResult }
    'hub.listSkillFiles': { input: { skillPath: string }; output: SkillFilesResult }
    'settings.load': { input: { cli: CliId }; output: CliSettings }
    /** Leave out `value` to go back to the default. */
    'settings.save': {
      input: { home: string; cli: CliId; path: string[]; value?: JsonValue; shown: Shown }
      output: CliState
    }
    'settings.suggest': { input: { cli: CliId; id: string }; output: string[] }
    'hub.switch': {
      input: {
        home: string
        kind: 'plugin' | 'mcp' | 'skill'
        cli: SkillProviderId | 'shared'
        name: string
        value: string
        skillPath?: string
        skillPaths?: string[]
        projectPath?: string
        targetId?: string
        preserveOtherCopies?: string[]
      }
      output: HubSnapshot
    }
    /** `before` is the text the edit started from; saving stops when the file no longer says that. */
    'hub.saveFile': { input: { home: string; path: string; before: string; after: string }; output: null }
    /** Copies the secret behind a tag, from the file or the setting that shows it. */
    'hub.copySecret': {
      input: { home: string; tag: string; path?: string; cli?: CliId; id?: string }
      output: null
    }
    'bots.models': { input: { agent: string }; output: AgentModel[] }
    'bots.set': { input: { home: string; folder: string; model?: string; effort?: string }; output: HubSnapshot }
    'bots.forget': { input: { home: string; folder: string; fact: string }; output: null }
    'bots.open': { input: { folder: string }; output: null }
    'bots.deleteLeftover': { input: { home: string; folder: string }; output: HubSnapshot }
    'hub.openInOrca': { input: { path: string }; output: OpenInOrcaResult }
    'hub.setVisibility': { input: Partial<ProviderVisibility>; output: HubSnapshot }
  }
  interface PluginPanelEvents {
    'hub.refreshed': Record<string, never>
  }
}
