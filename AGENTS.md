# Skill Ops — Maintenance & Orca Upgrade Runbook

This repository implements the `skill-ops` Orca plugin (`trusted-worker` + an `html` panel), forked from `Weber-PKU/agent-orca-hub` 0.6.0.

## Architecture

- `src/adapters/sanitize.ts`: Names of credential files, file types, size limit, frontmatter. **Zero Orca dependency.**
- `src/paths.ts`: Which files the panel may read, judged by where a link really leads.
- `src/clipboard.ts`: Copies a secret from the worker.
- `src/vendor`: jsonc-parser 3.3.1 (edits), smol-toml 1.3.1 (parsing), and yaml 2.9.1 (patch YAML edits), bundled with `esbuild --bundle --format=esm` from the exports each file names.
- `src/adapters/scanner.ts`: Pure Node scanners for `~/.agents`, `~/.claude`, `~/.codex`, `~/.dsh`, `~/.gemini`, and `~/.orca/bots`. **Zero Orca dependency.**
- `src/adapters/skills/`: Provider adapters for skill activation. `codex.ts` writes `[[skills.config]]` through `codex app-server`; `claude.ts` edits `skillOverrides`; `agy.ts` edits `skills.json` manifests and tracks both `~/.gemini` and Orca's isolated Antigravity homes; `dsh.ts` edits `excludedSkills` on `tool-skill` in `~/.dsh/cordis.patch.yml` (preserving comments and `!!js` expressions); `shared.ts` coordinates mixed shared-skill states with rollback.
- `src/protocol.ts`: Shared `PluginRequests` / `PluginPanelEvents` contract and TypeScript data types.
- `src/worker.ts`: Thin Orca worker bridge (`export default function activate(orca)`).
- `src/panel/view-model.ts`: Snapshot to groups of rows, no DOM. Change what a page lists here.
- `src/panel/panel.ts`: Draws the rows, tabs, breadcrumbs, search and file pages.
- `src/panel/panel.css`: Copies the sizes of Orca's bot settings page; colours and fonts come from the `--orca-*` variables.
- `src/panel/markdown.ts`: Markdown to DOM nodes over `vendor/marked.js` (marked 15.0.12). Never use `innerHTML` with file content.
- `src/panel/rows.ts`: Rows, switches and pickers. `setting-page.ts`: the editor of one setting. `settings-model.ts`: what the settings pages list, no DOM.
- `src/settings/catalog.ts`: Builds the list of settings for one CLI version. `dts.ts` and `schema.ts` turn the vendor's types into fields and check values.
- `src/settings/store.ts`: Reads and saves config files, with backups. Codex edits go through `codex app-server`.
- `src/settings/secrets.ts`: Replaces each secret by stars and a tag, in values and in config text, and puts it back on save.

- `src/files.ts`: Which files can be edited, and the one way to write a file (backup, check, move into place).
- `src/bots.ts`: Reads Orca's profile database (never writes it) for a bot's project and model; changes go through the `orca` command.

## Bot Rules

- Orca accepts any model or effort text, so check both against what the agent offers first.
- Never try changes on real bots in tests. Its database lags a few seconds behind, so ask `orca bot list` before deleting a folder.

## Settings Rules

- Never commit a generated list of settings: its descriptions are the vendors' texts. Tests use a short list of their own.
- Never guess an option, a default or a key: take it from the vendor's schema, typings or docs for that version. Show "Not set" when the default is unknown.
- Every write goes through `saveSetting`, `saveSwitch` or `saveText`, which check, back up and keep the rest of the file. They run one at a time per file.
- A change names the home folder and the value its page showed (`home`, `shown`), so it cannot land in another home or undo a change made elsewhere.
- Nothing that can hold a secret goes to the panel or the log without `hide` or `hideInSource`. When hiding fails, show nothing.
- Text boxes call `trackDraft`; a page with unsaved text is never redrawn.
- Test writes only on a temporary home folder, as `src/settings/settings.test.ts` does.
- Provider visibility is stored in the plugin's own settings (`showClaude`, `showCodex`, `showAgy`, `showDsh`, `showShared`, `showOrcaBots`) and is UI-only; it must never alter provider configuration.

## Interface Rules

- English only. One short line per row: icon, name, value at the end. No numbering, descriptions or badges.
- Follow Orca's own settings pages. The panel is `html` because Orca's plugin components cannot draw 13px rows with an end-aligned value and chevron.
- Leave out empty groups. A healthy file shows its size; `Empty` and `Not set` mark the rest.
- No status bar item.

## When an Orca Update Breaks Something (Troubleshooting Steps)

Run these commands in order inside this directory to pinpoint the exact breakage in seconds:

1. **Refresh Orca's official typings** from the newly installed Orca build:
   ```powershell
   orca plugin types . --json
   ```
2. **Type-check against the new Orca types** (catches renamed/removed host methods, events, or component props):
   ```powershell
   npx -p typescript@5.9 tsc --noEmit -p .
   ```
   *(If `npx` is unavailable, run `orca plugin check . --json` and `orca plugin test . --json` directly.)*
3. **Validate manifest and literal `host.call` sites**:
   ```powershell
   orca plugin validate . --json
   ```
4. **Run the tests and checks**:
   ```powershell
   orca plugin test . --json
   orca plugin check . --json
   ```
5. **Inspect live worker/panel runtime logs**:
   ```powershell
   orca plugin logs local.skill-ops --json
   ```
6. **Capture visual verification screenshots**:
   ```powershell
   orca plugin shot local.skill-ops --panel hub --width 400 --json
   ```

## Common Failure Modes & Where to Look

- **Manifest / capability error after upgrade**: Check `orca plugin validate . --json` and update `engines.orca` or `contributes.*` in `orca-plugin.json` using `orca skills get orca-plugin-authoring --reference references/manifest.md`.
- **A CLI changed its version scheme, docs or schema address**: "Options are for …" stays on the settings page. Run `node scripts/check-catalogs.mjs <cli>` to see the error and fix the builder in `src/settings/catalog.ts`.
- **Bots show no project or model**: Orca changed its profile database. Compare `readOrcaBots` in `src/bots.ts` with the tables in `%APPDATA%/orca/profiles/<id>/profile-state.db`, opened read-only.
- **Panel blank**: Check `orca plugin logs local.skill-ops --json` for script errors, then the frame API in `.orca/types/orca-frame/index.d.ts`.
- **Panel no longer looks like Orca**: Compare with a bot's Settings page and adjust `src/panel/panel.css`.
- **Agent config path changed upstream (Claude / Codex / AGY)**: Only update the corresponding scanner function in `src/adapters/scanner.ts`.
- **AGY skill toggles show mixed or unsupported in Orca chat**: Check `detectAgyRuntimeRoots` in `src/adapters/skills/agy.ts` against Orca's `GEMINI_HOME` selection. Orca 1.4.x uses `~/.gemini` and may use `~/.config/orca/antigravity-agy-chat` or `~/.config/orca/antigravity-chat`; AGY reads `skills.json` from that home.
- **Sidebar placement**: Orca 1.4.308 mounts `contributes.panels` in the right-sidebar activity bar (`sidebarCards` is still reserved). If Orca adds left-sidebar panel placement in a future version, check `orca skills get orca-plugin-authoring --reference references/manifest.md` under `PanelContribution`.
