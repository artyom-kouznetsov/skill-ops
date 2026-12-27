import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import type { SkillActivation, SkillProviderTarget } from '../../protocol.ts'
import { inTurn, readText, replaceText } from '../../files.ts'
import { samePath } from '../../paths.ts'
import {
  isMap,
  isScalar,
  isSeq,
  parseDocument,
  Scalar,
  stringifyString,
  type YamlDocument,
  type YamlMap,
  type YamlScalarTag
} from '../../vendor/yaml.js'

/** DeepSeek Harness skill name rule (`packages/skill/skill/src/index.ts`). */
export const DSH_SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

const TOOL_SKILL_ID = 'tool-skill'
const TOOL_SKILL_PACKAGE = '@deepseek-ai/dsh-tool-skill'

interface JsExprValue {
  __jsExpr: string
}

export function isJsExprValue(value: unknown): value is JsExprValue {
  return (
    typeof value === 'object' &&
    value !== null &&
    Object.prototype.hasOwnProperty.call(value, '__jsExpr') &&
    typeof (value as JsExprValue).__jsExpr === 'string'
  )
}

export const DSH_JS_EXPR_TAG: YamlScalarTag = {
  tag: 'tag:yaml.org,2002:js',
  identify: isJsExprValue,
  resolve: (source: string): JsExprValue => ({ __jsExpr: source }),
  stringify: (item, ctx, onComment, onChompKeep) => {
    const raw = isJsExprValue(item.value) ? item.value.__jsExpr : String(item.value ?? '')
    const scalar = new Scalar(raw)
    scalar.type = item.type
    return stringifyString(scalar, ctx, onComment, onChompKeep)
  }
}

export function isValidDshSkillName(name: string): boolean {
  return DSH_SKILL_NAME_RE.test(name)
}

/**
 * Resolves the DeepSeek Harness home directory (`$DSH_HOME` when using the active user home, else `<homeDir>/.dsh`).
 */
export function dshHomeDir(homeDir: string): string {
  const envHome = samePath(homeDir, os.homedir()) ? process.env.DSH_HOME?.trim() : ''
  return envHome ? path.resolve(envHome) : path.join(homeDir, '.dsh')
}

export function dshHomePatchPath(homeDir: string): string {
  return path.join(dshHomeDir(homeDir), 'cordis.patch.yml')
}

export function dshProfilePatchPath(homeDir: string, profile = 'acp'): string {
  return path.join(dshHomeDir(homeDir), 'profiles', profile, 'cordis.patch.yml')
}

export function parseDshPatchDocument(text: string): YamlDocument {
  return parseDocument(text, { schema: 'core', customTags: [DSH_JS_EXPR_TAG] })
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && !isJsExprValue(value)
}

function scalarString(node: unknown): string | undefined {
  if (isScalar(node)) return typeof node.value === 'string' ? node.value : undefined
  return typeof node === 'string' ? node : undefined
}

function isToolSkillMap(node: unknown): node is YamlMap {
  if (!isMap(node)) return false
  if (node.has('insert')) return false
  const id = scalarString(node.get('id', true))
  if (id !== TOOL_SKILL_ID) return false
  const name = scalarString(node.get('name', true))
  return name === undefined || name === TOOL_SKILL_PACKAGE
}

function isToolSkillRecord(entry: unknown): entry is Record<string, unknown> {
  if (!isPlainRecord(entry)) return false
  if (Object.prototype.hasOwnProperty.call(entry, 'insert')) return false
  if (entry.id !== TOOL_SKILL_ID) return false
  const name = entry.name
  return name === undefined || name === TOOL_SKILL_PACKAGE
}

interface ParsedPatchLayer {
  exists: boolean
  filePath: string
  hasToolSkillConfig: boolean
  configValue?: unknown
  hasDisabled: boolean
  disabledValue?: unknown
  parseError?: string
}

async function readPatchLayer(filePath: string): Promise<ParsedPatchLayer> {
  const exists = await fs.stat(filePath).then((s) => s.isFile(), () => false)
  if (!exists) {
    return { exists: false, filePath, hasToolSkillConfig: false, hasDisabled: false }
  }
  let text: string
  try {
    text = await readText(filePath)
  } catch (err) {
    return {
      exists: true,
      filePath,
      hasToolSkillConfig: false,
      hasDisabled: false,
      parseError: err instanceof Error ? err.message : `Unable to read ${path.basename(filePath)}.`
    }
  }
  const clean = text.replace(/^\uFEFF/, '')
  if (!clean.trim()) {
    return {
      exists: true,
      filePath,
      hasToolSkillConfig: false,
      hasDisabled: false,
      parseError: `${path.basename(filePath)} is empty; DeepSeek Harness requires a YAML list such as [].`
    }
  }
  const doc = parseDshPatchDocument(clean)
  if (doc.errors.length > 0 || doc.warnings.length > 0) {
    const first = doc.errors[0]?.message ?? doc.warnings[0]?.message ?? 'Invalid YAML'
    return {
      exists: true,
      filePath,
      hasToolSkillConfig: false,
      hasDisabled: false,
      parseError: `${path.basename(filePath)} could not be parsed (${first}). Fix it in an editor first.`
    }
  }
  if (!isSeq(doc.contents)) {
    return {
      exists: true,
      filePath,
      hasToolSkillConfig: false,
      hasDisabled: false,
      parseError: `${path.basename(filePath)} must contain a top-level YAML list of patch entries.`
    }
  }
  const parsed = doc.toJS()
  if (!Array.isArray(parsed)) {
    return {
      exists: true,
      filePath,
      hasToolSkillConfig: false,
      hasDisabled: false,
      parseError: `${path.basename(filePath)} must contain a top-level YAML list of patch entries.`
    }
  }

  let hasToolSkillConfig = false
  let configValue: unknown
  let hasDisabled = false
  let disabledValue: unknown
  for (const entry of parsed) {
    if (!isToolSkillRecord(entry)) continue
    if (Object.prototype.hasOwnProperty.call(entry, 'config')) {
      hasToolSkillConfig = true
      configValue = entry.config
    }
    if (Object.prototype.hasOwnProperty.call(entry, 'disabled')) {
      hasDisabled = true
      disabledValue = entry.disabled
    }
  }

  return {
    exists: true,
    filePath,
    hasToolSkillConfig,
    configValue,
    hasDisabled,
    disabledValue
  }
}

function extractConfigDetails(
  configValue: unknown,
  label: string
): { excluded: string[]; extra: Record<string, unknown>; error?: string } {
  if (configValue === undefined || configValue === null) {
    return { excluded: [], extra: {} }
  }
  if (isJsExprValue(configValue)) {
    return {
      excluded: [],
      extra: {},
      error: `tool-skill config in ${label} uses a dynamic !!js expression; edit cordis.patch.yml manually.`
    }
  }
  if (!isPlainRecord(configValue)) {
    return {
      excluded: [],
      extra: {},
      error: `tool-skill config in ${label} must be a YAML mapping.`
    }
  }
  const extra: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(configValue)) {
    if (k !== 'excludedSkills') extra[k] = v
  }
  if (!Object.prototype.hasOwnProperty.call(configValue, 'excludedSkills') || configValue.excludedSkills === undefined) {
    return { excluded: [], extra }
  }
  const raw = configValue.excludedSkills
  if (isJsExprValue(raw)) {
    return {
      excluded: [],
      extra,
      error: `tool-skill excludedSkills in ${label} uses a dynamic !!js expression; edit cordis.patch.yml manually.`
    }
  }
  if (!Array.isArray(raw)) {
    return {
      excluded: [],
      extra,
      error: `tool-skill excludedSkills in ${label} must be a YAML list of skill names.`
    }
  }
  const excluded: string[] = []
  for (const item of raw) {
    if (isJsExprValue(item)) {
      return {
        excluded: [],
        extra,
        error: `tool-skill excludedSkills in ${label} contains a dynamic !!js expression; edit cordis.patch.yml manually.`
      }
    }
    if (typeof item === 'string' && !excluded.includes(item)) excluded.push(item)
  }
  return { excluded, extra }
}

export interface DshSkillConfigState {
  dshHome: string
  homePatchPath: string
  profilePatchPath: string
  homePatchExists: boolean
  profilePatchExists: boolean
  excludedList: string[]
  excludedSkills: Set<string>
  profileExcludedSkills: Set<string>
  profileHasConfig: boolean
  profileExtraConfig: Record<string, unknown>
  disabledPlugin: boolean
  unsupportedReason?: string
}

export async function readDshSkillConfig(homeDir: string): Promise<DshSkillConfigState> {
  const dshHome = dshHomeDir(homeDir)
  const homePatchPath = path.join(dshHome, 'cordis.patch.yml')
  const profilePatchPath = path.join(dshHome, 'profiles', 'acp', 'cordis.patch.yml')
  const [profileLayer, homeLayer] = await Promise.all([
    readPatchLayer(profilePatchPath),
    readPatchLayer(homePatchPath)
  ])

  const base: DshSkillConfigState = {
    dshHome,
    homePatchPath,
    profilePatchPath,
    homePatchExists: homeLayer.exists,
    profilePatchExists: profileLayer.exists,
    excludedList: [],
    excludedSkills: new Set(),
    profileExcludedSkills: new Set(),
    profileHasConfig: profileLayer.hasToolSkillConfig,
    profileExtraConfig: {},
    disabledPlugin: false
  }

  if (homeLayer.parseError) {
    return { ...base, unsupportedReason: homeLayer.parseError }
  }
  if (profileLayer.parseError) {
    return { ...base, unsupportedReason: profileLayer.parseError }
  }

  const profileDetails = profileLayer.hasToolSkillConfig
    ? extractConfigDetails(profileLayer.configValue, 'profiles/acp/cordis.patch.yml')
    : { excluded: [], extra: {} }
  if (profileDetails.error && !homeLayer.hasToolSkillConfig) {
    return { ...base, unsupportedReason: profileDetails.error }
  }

  const effectiveDisabled = homeLayer.hasDisabled
    ? homeLayer.disabledValue
    : profileLayer.hasDisabled
      ? profileLayer.disabledValue
      : false
  const disabledPlugin = effectiveDisabled === true

  if (homeLayer.hasToolSkillConfig) {
    const homeDetails = extractConfigDetails(homeLayer.configValue, 'cordis.patch.yml')
    if (homeDetails.error) {
      return {
        ...base,
        profileExcludedSkills: new Set(profileDetails.excluded),
        profileExtraConfig: profileDetails.extra,
        disabledPlugin,
        unsupportedReason: homeDetails.error
      }
    }
    return {
      ...base,
      excludedList: homeDetails.excluded,
      excludedSkills: new Set(homeDetails.excluded),
      profileExcludedSkills: new Set(profileDetails.excluded),
      profileExtraConfig: profileDetails.extra,
      disabledPlugin
    }
  }

  return {
    ...base,
    excludedList: profileDetails.excluded,
    excludedSkills: new Set(profileDetails.excluded),
    profileExcludedSkills: new Set(profileDetails.excluded),
    profileExtraConfig: profileDetails.extra,
    disabledPlugin
  }
}

export function evaluateDshSkillActivation(
  config: DshSkillConfigState,
  options: { name: string; skillPath: string }
): SkillActivation {
  const configPaths = [
    config.homePatchPath,
    ...(config.profilePatchExists ? [config.profilePatchPath] : [])
  ]
  const reloadHint =
    'Writes excludedSkills for tool-skill in ' + config.homePatchPath + '; applies to new DeepSeek Harness sessions.'

  const unsupported = (reason: string): SkillActivation => ({
    state: 'unsupported',
    configPaths,
    reason,
    reloadHint,
    targets: [
      {
        id: 'dsh-global',
        label: 'DeepSeek Harness',
        cli: 'dsh',
        state: 'unsupported',
        configPath: config.homePatchPath,
        skillPath: options.skillPath,
        reason,
        reloadHint: 'Applies to new DeepSeek Harness sessions.'
      }
    ]
  })

  if (config.unsupportedReason) return unsupported(config.unsupportedReason)
  if (!isValidDshSkillName(options.name)) {
    return unsupported(
      'DeepSeek Harness requires lowercase letters, digits, and hyphens in skill names; this skill cannot be added to excludedSkills.'
    )
  }
  if (config.disabledPlugin) {
    return unsupported('tool-skill is disabled in cordis.patch.yml; enable it there to toggle individual skills.')
  }

  const state = config.excludedSkills.has(options.name) ? 'off' : 'on'
  const target: SkillProviderTarget = {
    id: 'dsh-global',
    label: 'DeepSeek Harness',
    cli: 'dsh',
    state,
    configPath: config.homePatchPath,
    skillPath: options.skillPath,
    reloadHint: 'Applies to new DeepSeek Harness sessions.'
  }
  return {
    state,
    configPaths,
    reloadHint,
    targets: [target]
  }
}

function isTrivialToolSkillEntry(entry: YamlMap): boolean {
  for (const pair of entry.items) {
    const key = scalarString(pair.key)
    if (key === 'id') continue
    if (key === 'name' && scalarString(pair.value) === TOOL_SKILL_PACKAGE) continue
    return false
  }
  return true
}

export async function setDshSkillEnabled(
  homeDir: string,
  options: { name: string; enabled: boolean }
): Promise<void> {
  if (!isValidDshSkillName(options.name)) {
    throw new Error(
      `Skill "${options.name}" does not match DeepSeek Harness naming rules (lowercase letters, digits, hyphens).`
    )
  }

  await inTurn('settings dsh', async () => {
    const config = await readDshSkillConfig(homeDir)
    if (config.unsupportedReason) {
      throw new Error(config.unsupportedReason)
    }
    if (config.disabledPlugin) {
      throw new Error('tool-skill is disabled in cordis.patch.yml; enable it there before toggling individual skills.')
    }

    const currentlyExcluded = config.excludedSkills.has(options.name)
    if (currentlyExcluded === !options.enabled) return

    const nextExcluded = options.enabled
      ? config.excludedList.filter((name) => name !== options.name)
      : [...config.excludedList, options.name]

    const beforeText = await readText(config.homePatchPath)
    const bom = beforeText.startsWith('\uFEFF') ? '\uFEFF' : ''
    const rawBody = beforeText.slice(bom.length)
    const usesCrlf = rawBody.includes('\r\n')
    const normalizedBody = rawBody.replace(/\r\n/g, '\n')
    const doc = parseDshPatchDocument(normalizedBody.trim() ? normalizedBody : '[]\n')

    if (doc.errors.length > 0 || doc.warnings.length > 0 || !isSeq(doc.contents)) {
      throw new Error('cordis.patch.yml could not be parsed as a YAML list. Fix it in an editor first.')
    }

    const seq = doc.contents
    let matchIndex = -1
    for (let i = seq.items.length - 1; i >= 0; i--) {
      if (isToolSkillMap(seq.items[i])) {
        matchIndex = i
        break
      }
    }

    const hasEarlierToolSkillConfig =
      matchIndex > 0 &&
      seq.items.slice(0, matchIndex).some((item) => isToolSkillMap(item) && item.has('config'))
    const mustKeepEmptyList = config.profileExcludedSkills.size > 0 || hasEarlierToolSkillConfig
    const mustKeepEmptyConfig = config.profileHasConfig || hasEarlierToolSkillConfig

    if (matchIndex >= 0) {
      const entry = seq.items[matchIndex] as YamlMap
      const existingConfig = entry.get('config', true)
      if (existingConfig !== undefined && !isMap(existingConfig)) {
        throw new Error('tool-skill config in cordis.patch.yml must be a YAML mapping.')
      }
      if (nextExcluded.length > 0 || mustKeepEmptyList) {
        let cfgMap: YamlMap
        if (isMap(existingConfig)) {
          cfgMap = existingConfig
        } else {
          const seeded = { ...config.profileExtraConfig }
          cfgMap = doc.createNode(seeded) as YamlMap
          entry.set('config', cfgMap)
        }
        cfgMap.set('excludedSkills', doc.createNode(nextExcluded))
      } else if (isMap(existingConfig)) {
        existingConfig.delete('excludedSkills')
        if (existingConfig.items.length === 0 && !mustKeepEmptyConfig) {
          entry.delete('config')
        }
      }
      if (isTrivialToolSkillEntry(entry)) {
        seq.delete(matchIndex)
      }
    } else {
      const cfg: Record<string, unknown> = {
        ...config.profileExtraConfig,
        excludedSkills: nextExcluded
      }
      const newEntry = doc.createNode({ id: TOOL_SKILL_ID, config: cfg })
      seq.flow = false
      seq.add(newEntry)
    }

    seq.flow = seq.items.length === 0
    let rendered = doc.toString({ aliasDuplicateObjects: false, lineWidth: 0 })
    if (!rendered.endsWith('\n')) rendered += '\n'

    // Round-trip verify before touching disk.
    const verifyDoc = parseDshPatchDocument(rendered)
    if (verifyDoc.errors.length > 0 || verifyDoc.warnings.length > 0 || !isSeq(verifyDoc.contents)) {
      throw new Error('Failed to serialize a valid cordis.patch.yml update.')
    }
    const verifyList = verifyDoc.toJS()
    if (!Array.isArray(verifyList)) {
      throw new Error('Failed to serialize a valid cordis.patch.yml patch list.')
    }
    let verifyHasConfig = false
    let verifyConfig: unknown
    for (const item of verifyList) {
      if (isToolSkillRecord(item) && Object.prototype.hasOwnProperty.call(item, 'config')) {
        verifyHasConfig = true
        verifyConfig = item.config
      }
    }
    const verifyExcluded = verifyHasConfig
      ? extractConfigDetails(verifyConfig, 'cordis.patch.yml').excluded
      : [...config.profileExcludedSkills]
    const verifiedExcluded = verifyExcluded.includes(options.name)
    if (verifiedExcluded !== !options.enabled) {
      throw new Error(`Verification failed while saving DeepSeek Harness skill "${options.name}".`)
    }

    const finalText = bom + (usesCrlf ? rendered.replace(/\n/g, '\r\n') : rendered)
    if (finalText === beforeText) return
    await replaceText(homeDir, 'dsh', config.homePatchPath, beforeText, finalText)
  })
}
