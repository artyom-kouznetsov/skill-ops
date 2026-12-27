import type {
  AgentModel,
  CliId,
  CliSettings,
  FilePreviewResult,
  HubSnapshot,
  JsonValue,
  ProfileAction,
  ProfileEditor,
  ProviderVisibility,
  ScopeId,
  SettingField,
  SkillProviderId
} from '../protocol.ts'
import { clearDrafts, el, hasDrafts, icon, textWithSecrets, trackDraft, type IconName } from './dom.ts'
import { renderMarkdown } from './markdown.ts'
import { askFirst, drawGroups, drawRow, note, section, type Actions } from './rows.ts'
import { drawSetting } from './setting-page.ts'
import { profilePage, skillActivationControls } from './profiles.ts'
import { idOf, searchSettings, settingsGroups, settingsInGroup } from './settings-model.ts'
import {
  PROVIDER_NAMES,
  SCOPE_LABELS,
  botGroups,
  builtInGroups,
  extensionGroups,
  findLiveSkill,
  formatSize,
  isScopeVisible,
  memoryFacts,
  nodeRows,
  profileControlRows,
  scopeGroups,
  searchGroups,
  skillGroups,
  visibleScopes,
  type Change,
  type Group,
  type Page
} from './view-model.ts'

const header = document.getElementById('header') as HTMLElement
const main = document.getElementById('main') as HTMLElement
const toast = document.getElementById('toast') as HTMLElement

const CLIS: CliId[] = ['claude', 'codex', 'agy']

let snapshot: HubSnapshot | null = null
/** Settings already read; emptied by a refresh. */
const settings = new Map<CliId, CliSettings>()
const suggestions = new Map<string, Promise<string[]>>()
const botModels = new Map<string, Promise<AgentModel[]>>()
let scope: ScopeId = 'claude'
/** null while the search box is closed. */
let query: string | null = null
let showVisibility = false
/** Pages opened from the tab, innermost last, with the scroll position of the page before each. */
let trail: { page: Page; cameFrom: number }[] = []
let showSource = false
/** When the person was last asked about leaving text that is not saved. */
let askedToLeave = 0
/** Rises with each draw, so an answer for a page the person has left is dropped. */
let drawId = 0

const actions: Actions = { open, apply }
const openLink = (url: string) => void orca.shell?.openExternal(url)
/** Every change names the home folder it was made for, so none can land in another one. */
const home = () => snapshot?.homeDir ?? ''

function copySecret(from: { path: string } | { cli: CliId; id: string }, tag: string): void {
  orca.plugin.request('hub.copySecret', { home: home(), tag, ...from }).then(
    () => say('Copied'),
    (error: unknown) => say(message(error), true)
  )
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

let toastTimer = 0
function say(text: string, isError = false): void {
  toast.textContent = text
  toast.className = isError ? 'show error' : 'show'
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => (toast.className = ''), isError ? 6000 : 1200) as unknown as number
}

// Drawing

function iconButton(name: IconName, label: string, onclick: () => void): HTMLButtonElement {
  const attrs = { 'aria-label': label }
  return el('button', { className: 'icon-button', title: label, onclick, attrs }, icon(name))
}

function show(groups: Group[], emptyText: string): void {
  main.replaceChildren(...drawGroups(groups, emptyText, actions))
}

const VISIBILITY_SCOPES: ScopeId[] = ['claude', 'codex', 'agy', 'dsh', 'shared', 'bots']

async function applyVisibilityUpdate(updates: Partial<ProviderVisibility>): Promise<void> {
  try {
    const next = await orca.plugin.request('hub.setVisibility', updates)
    update(next)
  } catch (error) {
    say(message(error), true)
    await redraw()
  }
}

function drawVisibilityPanel(snap: HubSnapshot): HTMLElement {
  const rows = VISIBILITY_SCOPES.map((id) => {
    const visible = isScopeVisible(snap, id)
    const checkbox = el('input', {
      className: 'visibility-checkbox',
      type: 'checkbox',
      checked: visible,
      attrs: { 'aria-label': `Show ${PROVIDER_NAMES[id]}` }
    })
    checkbox.addEventListener('change', () => {
      checkbox.disabled = true
      void applyVisibilityUpdate({ [id]: checkbox.checked })
    })
    return el(
      'label',
      { className: 'row visibility-row' },
      el('span', { className: 'row-title' }, PROVIDER_NAMES[id]),
      checkbox
    )
  })

  const restore = el(
    'button',
    {
      className: 'visibility-btn',
      onclick: () =>
        void applyVisibilityUpdate({
          claude: true,
          codex: true,
          agy: true,
          dsh: true,
          shared: true,
          bots: true
        })
    },
    'Restore defaults'
  )
  const done = el(
    'button',
    {
      className: 'visibility-btn primary',
      onclick: () => {
        showVisibility = false
        void draw()
      }
    },
    'Done'
  )

  return el(
    'div',
    { className: 'visibility-panel', attrs: { role: 'region', 'aria-label': 'Provider visibility settings' } },
    section('Visible providers', ...rows),
    el(
      'div',
      { className: 'visibility-footer' },
      el('span', { className: 'visibility-note' }, 'Hiding tabs is UI-only and never changes provider configs or sessions.'),
      el('div', { className: 'visibility-actions' }, restore, done)
    )
  )
}

function drawTabs(snap: HubSnapshot): void {
  const scopes = visibleScopes(snap)
  const tabs = scopes.map((id) => {
    const selected = id === scope
    const attrs = { role: 'tab', 'aria-selected': String(selected) }
    const onclick = () => selectScope(id)
    return el('button', { className: 'tab', tabIndex: selected ? 0 : -1, onclick, attrs }, SCOPE_LABELS[id])
  })
  const list = el(
    'div',
    { className: 'tabs', attrs: { role: 'tablist' } },
    ...(tabs.length > 0 ? tabs : [el('span', { className: 'tabs-empty' }, 'No visible providers')])
  )
  list.addEventListener('keydown', (event) => {
    if (scopes.length === 0) return
    const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0
    if (step === 0) return
    event.preventDefault()
    selectScope(scopes[(scopes.indexOf(scope) + step + scopes.length) % scopes.length])
    header.querySelector<HTMLElement>('[aria-selected="true"]')?.focus()
  })
  const settingsBtn = iconButton('settings', 'Provider settings', () => {
    showVisibility = !showVisibility
    void draw()
  })
  settingsBtn.setAttribute('aria-pressed', String(showVisibility))
  const move = (direction: number) => {
    const bounds = list.getBoundingClientRect()
    const target = direction > 0
      ? tabs.find((tab) => tab.getBoundingClientRect().right > bounds.right + 1)
      : [...tabs].reverse().find((tab) => tab.getBoundingClientRect().left < bounds.left - 1)
    target?.scrollIntoView({ inline: direction > 0 ? 'start' : 'end', block: 'nearest' })
    updateEdges()
  }
  const previous = iconButton('back', 'Previous providers', () => move(-1))
  const next = iconButton('next', 'Next providers', () => move(1))
  const strip = el('div', { className: 'provider-strip' }, previous, list, next)
  const updateEdges = () => {
    previous.disabled = list.scrollLeft < 1
    next.disabled = list.scrollLeft + list.clientWidth >= list.scrollWidth - 1
    const bounds = list.getBoundingClientRect()
    for (const tab of tabs) {
      const rect = tab.getBoundingClientRect()
      const clipped = rect.left < bounds.left - 1 || rect.right > bounds.right + 1
      tab.style.visibility = clipped && rect.width <= bounds.width ? 'hidden' : ''
    }
  }
  const fit = () => {
    strip.classList.toggle('overflowing', list.scrollWidth > strip.clientWidth)
    tabs[scopes.indexOf(scope)]?.scrollIntoView({ inline: 'nearest', block: 'nearest' })
    updateEdges()
  }
  list.addEventListener('scroll', updateEdges)
  header.replaceChildren(
    strip,
    iconButton('search', 'Search', () => {
      showVisibility = false
      setQuery('')
    }),
    iconButton('refresh', 'Refresh', () => void refresh()),
    settingsBtn
  )
  fit()
  window.onresize = fit
}

function searchInput(value: string, placeholder: string, onInput: (value: string) => void): HTMLInputElement {
  const attrs = { 'aria-label': placeholder }
  const input = el('input', { className: 'search', type: 'search', placeholder, value, attrs })
  input.addEventListener('input', () => onInput(input.value))
  return input
}

/** The magnifier on the tabs: files, skills and extensions of every tab, then settings. */
function drawSearch(snap: HubSnapshot, value: string): void {
  const id = drawId
  const visibleClis = CLIS.filter((cli) => isScopeVisible(snap, cli))
  const drawResults = () => {
    const text = query ?? ''
    const found = searchGroups(snap, text)
    for (const cli of visibleClis) {
      const loaded = settings.get(cli)
      const rows = loaded ? searchSettings(loaded, text, 20) : []
      if (rows.length > 0) found.push({ title: `${SCOPE_LABELS[cli]} settings`, rows })
    }
    show(text.trim() ? found : [], text.trim() ? 'No results' : '')
  }
  const input = searchInput(value, 'Search files, skills and settings', (text) => {
    query = text
    drawResults()
  })
  header.replaceChildren(
    el('span', { className: 'row-icon' }, icon('search')),
    input,
    iconButton('close', 'Close search', () => setQuery(null))
  )
  drawResults()
  input.focus()
  for (const cli of visibleClis) {
    void loadSettings(cli).then(
      () => id === drawId && query?.trim() && drawResults(),
      () => {}
    )
  }
}

function drawCrumbs(page: Page, ...buttons: HTMLElement[]): void {
  const parent = trail.at(-2)?.page.title ?? (query === null ? SCOPE_LABELS[scope] : 'Search')
  const crumbs = el(
    'div',
    { className: 'crumbs' },
    el('button', { onclick: back }, parent),
    '/',
    el('b', { title: page.title }, page.title)
  )
  header.replaceChildren(iconButton('back', 'Back', back), crumbs, ...buttons)
}

function drawFile(page: Page, file: FilePreviewResult): void {
  const buttons: HTMLElement[] = []
  if (file.isMarkdown && file.content) {
    const toggle = iconButton('code', showSource ? 'Show formatted' : 'Show source', () => {
      showSource = !showSource
      drawFile(page, file)
    })
    toggle.setAttribute('aria-pressed', String(showSource))
    buttons.push(toggle)
  }
  if (file.canEdit) {
    buttons.push(iconButton('edit', 'Edit', () => drawFileEditor(page, file)))
  }
  if (file.canOpen) {
    buttons.push(iconButton('open', 'Open in editor', () => void openInEditor(file.path)))
  }
  drawCrumbs(page, ...buttons)

  const facts = [
    file.redacted && 'Press ******** to copy',
    file.truncated && 'Start of file only',
    file.sizeBytes > 0 && formatSize(file.sizeBytes)
  ]
  const meta = el(
    'div',
    { className: 'file-meta' },
    el('span', { className: 'path', title: file.path }, file.path),
    ...facts.map((fact) => fact && el('span', {}, fact))
  )
  main.replaceChildren(meta, fileBody(file))
}

function drawFileEditor(page: Page, file: FilePreviewResult): void {
  const before = file.exists ? file.content : ''
  const text = el('textarea', {
    className: 'code file',
    value: before.replace(/\r\n/g, '\n'),
    spellcheck: false,
    attrs: { 'aria-label': page.title }
  })
  const close = () => {
    trackDraft(text)
    void draw()
  }
  let isSaving = false
  const submit = async () => {
    if (isSaving) return
    isSaving = true
    text.readOnly = true
    try {
      const after = text.value
      await orca.plugin.request('hub.saveFile', { home: home(), path: file.path, before, after })
      say('Saved')
      close()
      await updateSnapshot()
    } catch (error) {
      say(message(error), true)
    }
    isSaving = false
    text.readOnly = false
  }
  text.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.stopPropagation()
      if (mayLeave()) close()
    }
    if (event.key.toLowerCase() !== 's' || !(event.ctrlKey || event.metaKey)) return
    event.preventDefault()
    void submit()
  })
  const button = (label: string, onclick: () => void) => el('button', { className: 'tab', onclick }, label)
  header.replaceChildren(
    el('div', { className: 'crumbs' }, el('b', {}, page.title)),
    button('Cancel', () => mayLeave() && close()),
    button('Save', () => void submit())
  )
  main.replaceChildren(el('div', { className: 'group' }, text))
  trackDraft(text)
  text.focus()
}

/** The models of a bot's agent come from its CLI, which can take a few seconds. */
async function drawBot(snap: HubSnapshot, page: Page & { kind: 'bot' }): Promise<void> {
  const id = drawId
  const bot = snap.bots.find((b) => b.id === page.id)
  const folder = page.id
  const actionRows: HTMLElement[] = []
  if (bot?.leftover) {
    const remove = () =>
      void orca.plugin.request('bots.deleteLeftover', { home: home(), folder }).then(
        (next) => {
          snapshot = next
          back()
          say('Moved to ' + next.homeDir + '/.skill-ops/deleted')
        },
        (error: unknown) => say(message(error), true)
      )
    actionRows.push(askFirst('Delete folder', 'Click again to delete this folder', remove))
  } else if (bot?.orca) {
    const openBot = () =>
      void orca.plugin.request('bots.open', { folder }).catch((error: unknown) => say(message(error), true))
    const title = 'Change project, pause or delete it in the bot settings'
    actionRows.push(el('button', { className: 'row action', onclick: openBot, title }, 'Open in Orca'))
  }
  const drawAll = (models: AgentModel[]) => {
    show(botGroups(snap, page.id, models), 'This bot no longer exists')
    if (actionRows.length > 0) main.append(section('', ...actionRows))
  }
  drawAll([])
  const agent = bot?.orca?.agent
  if (!agent) return
  const pending = botModels.get(agent) ?? orca.plugin.request('bots.models', { agent })
  botModels.set(agent, pending)
  const models = await pending.catch(() => {
    botModels.delete(agent)
    return []
  })
  if (id === drawId && models.length > 0) drawAll(models)
}

/** Orca puts back a memory line that was edited out, so facts go through its own command. */
async function drawMemory(page: Page & { kind: 'memory' }): Promise<void> {
  const id = drawId
  const { folder, path, title } = page
  const file = await orca.plugin.request('hub.readFile', { path })
  if (id !== drawId) return
  const rows = memoryFacts(file.content).map((fact) => {
    const forget = async () => {
      try {
        await orca.plugin.request('bots.forget', { home: home(), folder, fact })
        say('Forgotten')
      } catch (error) {
        say(message(error), true)
      }
      await redraw()
    }
    let asked = false
    const remove = iconButton('close', 'Forget', () => {
      if (asked) return void forget()
      asked = true
      remove.replaceChildren('Forget?')
      remove.classList.add('asking')
    })
    return el('div', { className: 'row option' }, el('span', { className: 'option-text' }, fact), remove)
  })
  const open = drawRow({ title: 'Open file', page: { kind: 'file', title, path } }, actions)
  main.replaceChildren(...(rows.length > 0 ? [section('Facts', ...rows)] : [note('No facts yet')]), section('', open))
}

function fileBody(file: FilePreviewResult): HTMLElement {
  if (file.error) {
    return note(file.error.startsWith('ENOENT') ? 'This file does not exist yet' : file.error)
  }
  if (!file.content) return note('This file is empty')
  const text = file.content.replace(/\r\n/g, '\n')
  if (file.redacted) {
    const copy = (tag: string) => copySecret({ path: file.path }, tag)
    return el('pre', { className: 'wrap' }, ...textWithSecrets(text, copy))
  }
  if (!file.isMarkdown || showSource) return el('pre', { className: 'wrap' }, text)
  return renderMarkdown(text, openLink)
}

/** All settings of a CLI: a search box over the changed ones and the groups. */
function drawSettingsHome(page: Page & { kind: 'settings' }, loaded: CliSettings): void {
  const results = el('div', { className: 'stack' })
  const drawResults = () => {
    const text = page.query ?? ''
    const rows = searchSettings(loaded, text)
    const groups = text.trim() ? (rows.length > 0 ? [{ title: 'Results', rows }] : []) : settingsGroups(loaded)
    results.replaceChildren(...drawGroups(groups, 'No results', actions))
  }
  const input = searchInput(page.query ?? '', `Search ${loaded.fields.length} settings`, (text) => {
    page.query = text
    drawResults()
  })
  drawResults()
  const box = el('label', { className: 'search-box' }, icon('search'), input)
  main.replaceChildren(box, ...(loaded.error ? [note(loaded.error)] : []), results)
}

async function drawSettingsPage(page: Page & { cli: CliId }): Promise<void> {
  const id = drawId
  if (!settings.has(page.cli)) main.replaceChildren(note('Reading settings. The first time after a CLI update this takes a little longer…'))
  const loaded = await loadSettings(page.cli)
  if (id !== drawId) return
  if (page.kind === 'settings') drawSettingsHome(page, loaded)
  // Without the file, every setting would look as if it were not set.
  else if (loaded.error) main.replaceChildren(note(loaded.error))
  else if (page.kind === 'settings-group') show(settingsInGroup(loaded, page.title), 'Nothing here')
  else if (page.kind === 'unknown-setting') {
    const change: Change = { kind: 'setting', cli: page.cli, path: page.path, shown: {} }
    const onclick = () => void apply(change, undefined).then((worked) => worked && back())
    main.replaceChildren(
      section('Problem', drawRow({ title: page.reason }, actions), drawRow({ title: 'Key', value: idOf(page.path) }, actions)),
      section('', el('button', { className: 'row action', onclick }, 'Remove from file'))
    )
  } else if (page.kind === 'setting') {
    const field = loaded.fields.find((f) => idOf(f.path) === page.id)
    if (!field) return main.replaceChildren(note('Not a setting in this version'))
    const profile = snapshot?.profiles?.[page.cli]
    if (profile && (profile.advanced || profile.active !== 'Default') &&
        ['skills', 'skillOverrides', 'mcp_servers', 'plugins', 'enabledPlugins'].includes(field.path[0])) {
      return main.replaceChildren(note('Edit individual items on the provider tab while a profile or Advanced is active.'))
    }
    const fail = (text: string) => say(text, true)
    const copy = (tag: string) => copySecret({ cli: page.cli, id: page.id }, tag)
    main.replaceChildren(
      ...drawSetting(loaded, field, { ...actions, fail, openLink, copySecret: copy, suggest: (f) => suggest(page.cli, f) })
    )
  }
}

let changingProfile = false

function trackPageDrafts(): void {
  main.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>('input, textarea, select').forEach((box) => {
    if (box.dataset.noDraft === 'true') return
    if (!(box instanceof HTMLTextAreaElement && box.readOnly)) trackDraft(box)
  })
}

function makeProfileSubmit(
  input: { cli: SkillProviderId; home: string; shown: string },
  options: { popOnDone: boolean }
): (action: ProfileAction) => Promise<boolean> {
  return async (action) => {
    if (changingProfile) return false
    const focus = document.activeElement?.getAttribute('data-key') ?? undefined
    changingProfile = true
    say('Applying profile...')
    main.inert = true
    header.inert = true
    try {
      const next = await orca.plugin.request('profiles.change', { ...input, action }, { timeoutMs: 120_000 })
      if (action.kind === 'approve-link') {
        clearDrafts()
        await update(next, focus)
        say('Linked file allowed until worker restart')
        return true
      }
      const pop = options.popOnDone || action.kind === 'recover'
      if (pop) {
        trail.pop()
        main.replaceChildren()
      } else {
        clearDrafts()
      }
      await update(next, pop ? undefined : focus)
      if (next.writeWarning) say(next.writeWarning, true)
      else say(action.kind === 'rename' ? 'Renamed' : 'Applied to new sessions')
      return true
    } catch (error) {
      say(message(error), true)
      return false
    } finally {
      main.inert = false
      header.inert = false
      changingProfile = false
    }
  }
}

async function drawProfiles(snap: HubSnapshot, page: Extract<Page, { kind: 'profiles' }>): Promise<void> {
  const id = drawId
  const cli = page.provider
  const profiles = snap.profiles?.[cli]
  if (!profiles) return main.replaceChildren(note('Refresh to load profiles'))
  if (profiles.error) return main.replaceChildren(note(profiles.error))
  if (page.mode) main.replaceChildren(note('Loading profile...'))
  const input = { cli, home: snap.homeDir, shown: profiles.revision }
  const editor = page.mode && ['instructions','policies'].includes(page.mode)
    ? await orca.plugin.request('profiles.editor',input) : undefined
  const exported = page.mode === 'export' ? await orca.plugin.request('profiles.export', input) : undefined
  if (id !== drawId) return
  if (page.mode === 'policies' && (!profiles.advanced || !editor?.rules.length)) {
    return main.replaceChildren(note(profiles.advanced ? 'No configurable skills' : 'Switch to Advanced on the provider tab'))
  }
  const filtered = Boolean(page.mode === 'policies' && (page.skill || page.keys?.length))
  const submit = makeProfileSubmit(input, { popOnDone: Boolean(page.mode) && !filtered })
  const models = () => cli === 'dsh' ? Promise.resolve([]) : orca.plugin.request('settings.suggest', { cli, id: 'model' })
  main.replaceChildren(...profilePage(page, profiles, actions, submit, models, exported, editor))
  trackPageDrafts()
}

async function drawSkill(snap: HubSnapshot, page: Extract<Page, { kind: 'skill' }>, id: number): Promise<void> {
  const live = findLiveSkill(snap, page.skill)
  const cli = live.scope !== 'shared' && live.scope !== 'bots' ? live.scope : null
  const profile = cli ? snap.profiles?.[cli] : undefined
  const inlineAdvanced = Boolean(cli && profile?.advanced && !profile.error && live.activation?.state !== 'unsupported')
  const editorInput = inlineAdvanced ? { cli: cli!, home: snap.homeDir, shown: profile!.revision } : null
  if (main.dataset.skill !== live.id) main.replaceChildren()

  const [{ nodes }, editorResult] = await Promise.all([
    orca.plugin.request('hub.listSkillFiles', { skillPath: live.path }),
    editorInput
      ? orca.plugin
          .request('profiles.editor', editorInput)
          .then((editor): { editor?: ProfileEditor; error?: string } => ({ editor }))
          .catch((error): { editor?: ProfileEditor; error?: string } => ({ error: message(error) }))
      : Promise.resolve<{ editor?: ProfileEditor; error?: string }>({})
  ])
  if (id !== drawId) return

  const groups = skillGroups(snap, live, nodes)
  main.dataset.skill = live.id
  if (!inlineAdvanced) {
    show(groups, 'This skill has no files')
    return
  }

  const inline =
    editorResult.editor && cli && profile && editorInput
      ? skillActivationControls(
          cli,
          profile,
          editorResult.editor,
          live,
          actions,
          makeProfileSubmit(editorInput, { popOnDone: false })
        )
      : null

  const rendered: HTMLElement[] = []
  if (editorResult.error) rendered.push(el('p', { className: 'runtime-note' }, editorResult.error))
  if (inline) {
    rendered.push(...inline.before)
    const skillIndex = groups.findIndex((g) => g.title === 'Skill')
    if (skillIndex >= 0) {
      const skillGroup = groups[skillIndex]
      rendered.push(section(skillGroup.title, ...inline.rows, ...skillGroup.rows.map((r) => drawRow(r, actions))))
      rendered.push(...inline.after)
      for (let i = 0; i < groups.length; i++) {
        if (i === skillIndex) continue
        rendered.push(section(groups[i].title, ...groups[i].rows.map((r) => drawRow(r, actions))))
      }
    } else {
      rendered.push(section('Skill', ...inline.rows), ...inline.after, ...drawGroups(groups, '', actions))
    }
  } else {
    rendered.push(...drawGroups(groups, 'This skill has no files', actions))
  }
  main.replaceChildren(...rendered)
  trackPageDrafts()
}

/** Files and skills are read from disk each time their page is drawn. */
async function drawPage(snap: HubSnapshot, page: Page): Promise<void> {
  const id = drawId
  drawCrumbs(page)
  try {
    switch (page.kind) {
      case 'profiles':
        return await drawProfiles(snap, page)
      case 'built-in':
        return show(builtInGroups(snap, page.scope), 'No built-in skills')
      case 'bot':
        return await drawBot(snap, page)
      case 'memory':
        return await drawMemory(page)
      case 'extension':
        return show(extensionGroups(snap, page.item, page.scope), '')
      case 'folder':
        return show([{ title: 'Files', rows: nodeRows(page.nodes) }], '')
      case 'skill':
        return await drawSkill(snap, page, id)
      case 'file': {
        const input = page.redact ? { path: page.path, redact: true } : { path: page.path }
        const file = await orca.plugin.request('hub.readFile', input)
        if (id === drawId) drawFile(page, file)
        return
      }
      default:
        await drawSettingsPage(page)
    }
  } catch (error) {
    if (id === drawId) main.replaceChildren(note(message(error)))
  }
}

async function draw(scrollTop = 0): Promise<void> {
  const id = ++drawId
  if (!snapshot) return
  window.onresize = null
  const page = trail.at(-1)?.page
  if (page?.kind !== 'skill') delete main.dataset.skill
  if (page) await drawPage(snapshot, page)
  else if (query !== null) drawSearch(snapshot, query)
  else {
    drawTabs(snapshot)
    const visible = visibleScopes(snapshot)
    const nodes: HTMLElement[] = []
    if (showVisibility) nodes.push(drawVisibilityPanel(snapshot))
    if (visible.length === 0) {
      nodes.push(note('All provider tabs are hidden. Enable a provider above or restore defaults.'))
      main.replaceChildren(...nodes)
    } else {
      if (!visible.includes(scope)) scope = visible[0]
      const scopeSnap = scope !== 'bots' ? snapshot.scopes[scope] : undefined
      const missing = scopeSnap ? !scopeSnap.exists : false
      if (scope !== 'bots' && scope !== 'shared' && snapshot.profiles?.[scope] && !missing) {
        const profile = snapshot.profiles[scope]!
        if (profile.error) nodes.push(note(profile.error))
        else nodes.push(section('', ...profileControlRows(profile, scope).map((r) => drawRow(r, actions))))
      }
      nodes.push(...drawGroups(scopeGroups(snapshot, scope), missing ? 'Not installed' : 'Nothing here yet', actions))
      if (scopeSnap?.runtimeNote && !missing) {
        nodes.push(el('p', { className: 'runtime-note' }, scopeSnap.runtimeNote))
      }
      main.replaceChildren(...nodes)
    }
  }
  if (id === drawId) main.scrollTop = scrollTop
}

/** Draws the same page again and gives the focus back to the control that had it. */
async function redraw(key = document.activeElement?.getAttribute('data-key')): Promise<void> {
  await draw(main.scrollTop)
  if (!key) return
  const same = Array.from(main.querySelectorAll<HTMLElement>('[data-key]')).find((e) => e.dataset.key === key)
  same?.focus({ preventScroll: true })
}

// Moving around

/** Asks once before text that is not saved is lost; doing it again within a few seconds means yes. */
function mayLeave(): boolean {
  if (!hasDrafts() || Date.now() - askedToLeave < 4000) return true
  askedToLeave = Date.now()
  say('Not saved yet. Do it again to discard your changes', true)
  return false
}

function open(page: Page): void {
  if (!mayLeave()) return
  trail.push({ page, cameFrom: main.scrollTop })
  showSource = false
  void draw()
}

function back(): void {
  if (!mayLeave()) return
  const left = trail.pop()
  showSource = false
  void draw(left?.cameFrom)
}

function setQuery(next: string | null): void {
  query = next
  void draw()
}

function selectScope(id: ScopeId): void {
  scope = id
  void draw()
  void orca.storage.set('scope', id).catch(() => {})
}

document.addEventListener('keydown', (event) => {
  if (changingProfile || event.key !== 'Escape') return
  if (trail.length > 0) back()
  else if (query !== null) setQuery(null)
  else if (showVisibility) {
    showVisibility = false
    void draw()
  }
})

// Settings

async function loadSettings(cli: CliId): Promise<CliSettings> {
  const known = settings.get(cli)
  if (known) return known
  // Right after a CLI update the list of its settings is made anew, which takes longer.
  const loaded = await orca.plugin.request('settings.load', { cli }, { timeoutMs: 120_000 })
  if (!loaded.error) settings.set(cli, loaded)
  return loaded
}

function suggest(cli: CliId, field: SettingField): Promise<string[]> {
  const id = idOf(field.path)
  const key = `${cli} ${id}`
  const pending = suggestions.get(key) ?? orca.plugin.request('settings.suggest', { cli, id })
  suggestions.set(key, pending)
  pending.catch(() => suggestions.delete(key))
  return pending
}

/** Settings the tabs show too, as switches of plugins, servers and skills. */
const SHOWN_ON_TABS = /^(enabledPlugins|skillOverrides|plugins|mcp_servers|skills)$/

async function apply(change: Change, value: JsonValue | undefined, saved?: () => void): Promise<boolean> {
  let worked = false
  let warning: string | undefined
  const focus =
    change.kind === 'skill-mode'
      ? main.querySelector('[aria-busy="true"][data-key]')?.getAttribute('data-key')
      : change.kind === 'profile'
        ? JSON.stringify([change.kind, change.cli])
        : undefined
  try {
    if (change.kind === 'profile') {
      if (typeof value !== 'string' || changingProfile) return false
      changingProfile = true
      say('Applying profile...')
      main.inert = header.inert = true
      try {
        const input = { home: home(), cli: change.cli, shown: change.shown }
        const action: ProfileAction = { kind: 'activate', name: value }
        snapshot = await orca.plugin.request('profiles.change', { ...input, action }, { timeoutMs: 120_000 })
        warning = snapshot.writeWarning
        settings.clear()
        suggestions.clear()
      } finally {
        main.inert = header.inert = false
        changingProfile = false
      }
    } else if (change.kind === 'skill-mode') {
      if (changingProfile) return false
      changingProfile = true
      say('Applying skill mode...')
      main.inert = header.inert = true
      try {
        const input = { home: home(), cli: change.cli, shown: change.shown }
        const { stamp } = await orca.plugin.request('profiles.editor', input)
        const action: ProfileAction = { kind: 'policies', stamp, advanced: value === true, rules: {} }
        snapshot = await orca.plugin.request('profiles.change', { ...input, action }, { timeoutMs: 120_000 })
        warning = snapshot.writeWarning
        settings.clear()
      } finally {
        main.inert = header.inert = false
        changingProfile = false
      }
    } else if (change.kind === 'setting') {
      const { cli, path, shown } = change
      const input = { home: home(), cli, path, shown }
      const state = await orca.plugin.request('settings.save', value === undefined ? input : { ...input, value })
      warning = state.writeWarning
      const known = settings.get(cli)
      if (known) settings.set(cli, { ...known, ...state })
      if (cli === 'codex' && path[0] === 'model') suggestions.clear() // Effort levels depend on it
      if (SHOWN_ON_TABS.test(path[0]) || snapshot?.profiles?.[cli]?.active !== 'Default') await updateSnapshot()
    } else if (change.kind === 'bot') {
      if (typeof value !== 'string') return false
      const input = { home: home(), folder: change.folder, [change.field]: value }
      snapshot = await orca.plugin.request('bots.set', input)
    } else {
      snapshot = await orca.plugin.request('hub.switch', { home: home(), ...change.target, value: String(value) })
      warning = snapshot.writeWarning
      if (change.target.cli === 'shared') settings.clear()
      else if (CLIS.includes(change.target.cli as CliId)) settings.delete(change.target.cli as CliId)
    }
    worked = true
    saved?.()
    if (warning) say(warning, true)
    else
      say(
        change.kind === 'profile' || change.kind === 'skill-mode'
          ? 'Applied to new sessions'
          : change.kind === 'use' && change.target.kind === 'skill'
            ? 'Saved · applies to new agent sessions'
            : 'Saved'
      )
  } catch (error) {
    say(message(error), true)
  }
  // Text that was refused, or typed meanwhile, stays in its box.
  if (!hasDrafts()) await redraw(focus)
  return worked
}

async function updateSnapshot(): Promise<void> {
  // The tabs only; what was saved is saved even when this fails.
  snapshot = await orca.plugin.request('hub.snapshot').catch(() => snapshot)
}

// Talking to Orca

async function openInEditor(path: string): Promise<void> {
  try {
    const result = await orca.plugin.request('hub.openInOrca', { path })
    if (!result.opened) say(result.reason ?? 'Could not open this file', true)
  } catch (error) {
    say(message(error), true)
  }
}

function update(next: HubSnapshot, focus?: string): Promise<void> {
  const isOtherHome = snapshot !== null && snapshot.homeDir !== next.homeDir
  snapshot = next
  settings.clear()
  suggestions.clear()
  botModels.clear()
  const visible = visibleScopes(next)
  if (!visible.includes(scope)) {
    const nextScope = visible[0] ?? 'shared'
    scope = nextScope
    if (visible.length > 0) void orca.storage.set('scope', nextScope).catch(() => {})
  }
  if (isOtherHome) {
    // Open pages belong to files of the old home folder.
    trail = []
    return draw()
  }
  if (!hasDrafts()) return redraw(focus)
  return Promise.resolve()
}

async function refresh(selectInstalled = false): Promise<void> {
  const button = header.querySelector<HTMLButtonElement>('[aria-label="Refresh"]')
  if (button) button.disabled = true
  try {
    const next = await orca.plugin.request('hub.snapshot')
    if (selectInstalled) {
      scope = visibleScopes(next).find((id) => id !== 'bots' && id !== 'shared' && next.scopes[id].exists) ?? scope
    }
    update(next)
  } catch (error) {
    if (button) button.disabled = false
    const retry = el('button', { className: 'tab', onclick: () => void refresh() }, 'Try again')
    main.replaceChildren(note(message(error)), retry)
  }
}

async function start(): Promise<void> {
  const saved = await orca.storage.get('scope').catch(() => null)
  if (typeof saved === 'string' && saved in SCOPE_LABELS) scope = saved as ScopeId
  await refresh(!saved)
}

let lastFocusSync = 0
window.addEventListener('focus', () => {
  if (changingProfile || Date.now() - lastFocusSync < 3000 || hasDrafts() || trail.at(-1)?.page.kind === 'file') return
  lastFocusSync = Date.now()
  const previous = snapshot
  void orca.plugin.request('hub.snapshot').then((next) => {
    if (!changingProfile && snapshot === previous && !hasDrafts()) void update(next)
  }, () => {})
})

orca.plugin.on('hub.refreshed', () => {
  if (changingProfile) return
  const previous = snapshot
  void orca.plugin.request('hub.snapshot').then((next) => {
    if (!changingProfile && snapshot === previous && !hasDrafts()) void update(next)
  }, () => {})
})
void start()
