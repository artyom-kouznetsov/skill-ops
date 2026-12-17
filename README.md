# Skill Ops

An [Orca](https://orca.dev) sidebar panel for the global files, skill activation toggles, and settings of your coding agents.

![Three pages of the Skill Ops panel: the Codex tab with skill switches and project skills, a Shared skill detail page with per-provider toggles, and the DeepSeek tab with provider visibility settings.](assets/cover.png)

| Tab | Folder | Shows |
| --- | --- | --- |
| Claude | `~/.claude` | `CLAUDE.md`, skills, plugins, MCP servers, settings, scripts |
| Codex | `~/.codex` | `AGENTS.md`, rules, skills, MCP servers, plugins, `config.toml`, hooks |
| AGY | `~/.gemini` | `GEMINI.md`, skills, MCP servers, plugins, config, hooks |
| DeepSeek | `~/.dsh` | Skills (user, shared and project), `cordis.patch.yml` |
| Shared | `~/.agents` | Skills and hooks shared between agents |
| Bots | `~/.orca/bots` | Each Orca bot's project, workspaces, model, memory, files and skills |

## Install

In Orca, open Settings → Plugins or run:

```text
orca-ide plugin install artyom-kouznetsov/skill-ops
```

Forked from [Agent Hub 0.6.0](https://github.com/Weber-PKU/agent-orca-hub) by [Weber-PKU](https://github.com/Weber-PKU), extended with cross-provider skill activation toggles, DeepSeek Harness support, project/shared skill controls, and provider tab visibility.

The plugin runs with full access, because it reads and changes files in your home folder. Orca shows what it asks for before it starts.

Tested on Linux Mint with Orca 1.4.311 (the upstream Agent Hub 0.6.0 base was also tested on Windows 11 with Orca 1.4.308). Windows and macOS are supported in the code; Skill Ops 0.1.0 is not yet tested on Windows or macOS.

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

```powershell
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
