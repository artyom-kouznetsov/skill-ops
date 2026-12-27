# Skill Ops

An [Orca](https://orca.dev) sidebar panel for the global files, skill activation toggles, and settings of your coding agents.

![Skill Ops showing Simple switches, a list of profiles and Advanced activation rules.](assets/cover.png)

| Tab | Folder | Shows |
| --- | --- | --- |
| Claude | `~/.claude` | `CLAUDE.md`, skills, plugins, MCP servers, settings, scripts |
| Codex | `~/.codex` | `AGENTS.md`, rules, skills, MCP servers, plugins, `config.toml`, hooks |
| AGY | `~/.gemini` | `GEMINI.md`, skills, MCP servers, plugins, config, hooks |
| DeepSeek | `$DSH_HOME` (default `~/.dsh`) | `AGENTS.md`, skills (user, shared and project), `cordis.patch.yml` |
| Shared | `~/.agents` | Skills and hooks shared between agents |
| Bots | `~/.orca/bots` | Each Orca bot's project, workspaces, model, memory, files and skills |

## Install

In Orca, open Settings → Plugins or run:

```bash
# macOS / Windows (and inside Orca terminals)
orca plugin install artyom-kouznetsov/skill-ops

# Linux (outside Orca, where `orca` is the GNOME screen reader)
orca-ide plugin install artyom-kouznetsov/skill-ops
```

Forked from [Agent Hub 0.6.0](https://github.com/Weber-PKU/agent-orca-hub) by [Weber-PKU](https://github.com/Weber-PKU), extended with cross-provider skill activation toggles, DeepSeek Harness support, project/shared skill controls, and provider tab visibility.

The plugin runs with full access, because it reads and changes files in your home folder. Orca shows what it asks for before it starts.

Tested on Linux Mint with Orca 1.4.312 (the upstream Agent Hub 0.6.0 base was also tested on Windows 11 with Orca 1.4.308). Windows and macOS are supported in the code; Skill Ops 0.2.0 is not yet tested on Windows or macOS.

## Profiles

Open **Profile** on the Claude, Codex, AGY or DeepSeek tab. Choose **New profile**, enter a name and select **Create and activate**. Once you have more than one profile, you can switch directly from the **Profile** picker on the tab or press the row to manage profiles. The model is optional where the CLI offers model selection. DeepSeek profiles control skills and instructions.

- **Default** uses your existing configuration. A new profile inherits it. Choose another profile under **Based on** to copy its overrides once.
- Edit the active profile with the usual controls. Skill Ops remembers skill, plugin and Codex MCP switches, editable instruction files, and supported settings. Secrets, environment variables and raw provider collections stay global. Select an override twice to return it to Default.
- Switching writes to that provider's shared configuration. Start a new agent session to pick up changes. Profiles do not isolate concurrent sessions.
- Duplicate, rename or delete the active named profile. Deleting it restores Default. Profiles are stored under `~/.skill-ops/profiles`.
- **Export profile** includes Simple overrides, saved Advanced rules and conditions, the active mode, switches, model, effort and context limits. Copy it into **Import profile** for the same provider. Review it first. Imports are limited to 256 KiB. Install the referenced tools and skills first. Unchanged Auto rules, project-specific skill paths, plugin cache paths, instructions and hook commands are omitted. AGY built-in skills use stable keys across sessions. Existing version 2 exports may contain extra Auto entries for absent skills. These do not block import.

### Skill mode and instructions

Toggle **Skill mode** on the provider tab to switch immediately. In Advanced, each skill shows its active mode and can be edited directly inside its skill card, or in bulk via the chevron beside **Skill mode**. **Simple** keeps the usual provider switches. On the first **Advanced** save, the editor starts with those switches. Each profile remembers its mode and keeps both sets separately. Switching to Simple restores its switches and removes generated rules. Model, effort, MCP, hooks and profile instructions are shared across modes. Version 2 exports retain Advanced rules even in Simple mode. Review conditions before sharing or importing. Inherit uses the destination provider’s Default. Older version 1 profiles open in Simple mode.

In Advanced choose Auto, Disabled, Manual, Always or Conditional. Enter one short condition for Conditional. Inherit follows Default's current mode. Hidden rules in Simple have no effect. Claude also supports Name only. Its Simple skill card exposes the native Invocation setting. Manual maps to Only when I ask. When a shared skill has an Advanced provider, open its card to change each provider separately. Other Manual rules, Always and Conditional are instructions for the agent, so compliance depends on the model. Skill files are unchanged. Hover a duplicate row to check its full target.

Open **Profile > Instructions**. Edit the global text in Default. Named profiles offer three modes. Inherit uses the global text, Append adds to it and Replace substitutes it. **Preview** shows your draft with generated rules before you apply it. Switching views preserves your draft. Default in Simple mode hides the switch when the views are identical. The token estimate uses four UTF-8 bytes per token and excludes project instructions and other context. Select **Apply** to save and start a new session. Instruction edits are limited to 128 KiB. Skill Ops preserves edits outside its generated block. If the block itself changes, review **Instructions**. The recovery action keeps the text, removes the markers and switches to Simple. Remove any unwanted activation instructions from the retained text before turning Advanced back on.

### Instruction paths and linked files

- Codex uses a nonempty `AGENTS.override.md` ahead of `AGENTS.md`.
- DeepSeek uses `$DSH_HOME/AGENTS.md` when the worker sees `DSH_HOME` for the current user. An alternate home configured in Skill Ops stays isolated and uses its own `.dsh/AGENTS.md`.
- To edit a symlink, open **Profile > Instructions**. Check the source and resolved path, then confirm **Allow linked Markdown file**. Permission lasts until the worker restarts and applies to that specific link and target. A changed destination requires new approval. The target must be an existing regular Markdown file. Skill Ops backs up and writes the target, preserving the link. A shared target can affect other tools.
- AGY keeps the main profile text in its global file and applies activation rules separately to the global home and detected Orca homes (`antigravity-agy-chat` and `antigravity-chat`). Each home uses `GEMINI.md` or its existing `config/GEMINI.md` if the root file is absent. **Instructions** shows each file. Copies of a skill in one home must agree on the rule when enabled. Different homes can have different rules. If a new runtime appears, review and apply its rules. The panel verifies files on disk, not which home the running agent loaded.

### Before disabling or uninstalling

Select **Default** and then **Simple** on each provider tab. Check the files before removing the plugin. Disabling Skill Ops leaves provider settings and generated instructions on disk. For recovery, check `~/.skill-ops/backups/` and the displaced values in `base` in `~/.skill-ops/profiles/<provider>.json`. Keep these files private. A damaged profile file affects its provider. Restore a working copy with the plugin closed.


## Settings

Claude Code, Codex and AGY each have an **All settings** page with every setting the installed version knows, as switches, pickers and text boxes.

| CLI | Settings come from | Saved in |
| --- | --- | --- |
| Claude Code | The Agent SDK release for the same version, plus the settings and variables reference | `~/.claude/settings.json`, a few in `~/.claude.json` |
| Codex | The config schema at the release tag, plus `codex features list` | `~/.codex/config.toml`, written by Codex itself |
| AGY | The published schema, keys checked against the program | `~/.gemini/antigravity-cli/settings.json` |

- The first time a CLI version is seen, its list of settings is downloaded from the vendor and made on your computer, which takes up to about 20 seconds. After that it is read from `~/.skill-ops/catalogs`.
- A value the installed version would refuse is not saved. Settings it does not know are listed under "Needs attention".
- Only the changed value is touched; the rest of the file keeps every character. List items that a CLI added meanwhile are kept, and any other change made elsewhere stops the save.
- The file as it was before each change is kept in `~/.skill-ops/backups`, the last 20 of every file.

## Other changes

- **Files**: global `CLAUDE.md`, `AGENTS.md` and `GEMINI.md`, Codex rules, a bot's `SOUL.md`, and text files of your own skills, as long as they are UTF-8. Files that Orca or claude.ai writes are view only.
- **Switches** for plugins, Codex MCP servers, and skills in every provider tab, including project skills and shared skills in `~/.agents/skills`. Skill activation changes are stored in the global provider configs: Codex writes `[[skills.config]]` to `~/.codex/config.toml` through `codex app-server`, Claude Code writes `skillOverrides` to `~/.claude/settings.json`, AGY writes `skills.json` (`exclude`, `include_only` and `inherits`) in `~/.gemini` and Orca's isolated Antigravity homes, and DeepSeek Harness writes `excludedSkills` for `tool-skill` in `~/.dsh/cordis.patch.yml`. Shared skills show per-provider states and can be changed globally or per provider; original `SKILL.md` files are never modified.
- **Provider visibility**: the settings button in the Skills header lets you hide or restore the Claude, Codex, AGY, DeepSeek, Shared and Bots tabs. Visibility is saved in the plugin's own settings and is UI-only; it never changes provider configuration or running sessions.
- **Bots**: model and effort, and single facts of a bot's memory, through the `orca` command. Orca has no command to delete, pause or rebind a bot; "Open in Orca" opens the bot's workspace, and the rest is in its settings there.
- **Leftover folders** of bots deleted in Orca can be deleted here. They move to `~/.skill-ops/deleted`.

## Privacy

- Nothing is collected or sent. The plugin only downloads the lists of settings, from `registry.npmjs.org`, `code.claude.com`, `raw.githubusercontent.com` and `antigravity.google`. The address contains the CLI version and nothing about you.
- Passwords, tokens and keys in config files show as `********` and never reach the panel. Press the stars, or the copy button of a setting, to copy one: the worker puts it on the clipboard itself, and on Windows keeps it out of the clipboard history. A config file with a syntax error is not shown, because its secrets could not be hidden.
- Credential files such as `.credentials.json`, `.credentials.yaml` and `auth.json` are never read.
- To show a bot's project and model, the plugin reads Orca's own profile database. It never writes to it.

## Development

```bash
# Use `orca-ide` instead of `orca` in an external Linux shell
orca plugin types . --json                        # typings of the installed Orca
npx -p typescript@5.9 tsc --noEmit -p .
orca plugin test . --json
orca plugin dev load . --json
node scripts/check-catalogs.mjs                   # makes the lists of settings and checks them
```

[AGENTS.md](AGENTS.md) explains the structure and what to check after an Orca or CLI update.

## License

[MIT](LICENSE). Includes [marked](https://github.com/markedjs/marked) (MIT), [jsonc-parser](https://github.com/microsoft/node-jsonc-parser) (MIT), [smol-toml](https://github.com/squirrelchat/smol-toml) (BSD-3-Clause) and [yaml](https://github.com/eemeli/yaml) (ISC), each with its license beside it.

Skill Ops is an independent project forked from Weber-PKU's Agent Hub. Claude, Codex, Antigravity, DeepSeek and Orca belong to their owners, who do not endorse it.
