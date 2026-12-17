// Sorts settings into the pages of the settings view. The first pattern that matches the key wins;
// a setting a new CLI version adds lands in "Other" until a pattern covers it.
import type { CliId } from '../protocol.ts'

const RULES: Record<CliId, [group: string, pattern: RegExp][]> = {
  // Claude's settings reference already sorts them by topic.
  claude: [],
  codex: [
    ['Experimental', /^(experimental|realtime)/],
    ['Permissions and safety', /^(approval|approvals|sandbox|permissions|default_permissions|shell_env|allow_|auto_review|projects|windows|project_root)/],
    ['Context and memory', /(compact|context_window|^history|^memories|project_doc|instructions|^include_|token_limit|thread_unload)/],
    ['Model', /^(model|review_model|service_tier|plan_mode|daybreak|personality|oss_provider|profile|web_search)/],
    ['Plugins, skills and MCP', /^(mcp|plugins|marketplaces|apps|skills|hooks|orchestrator|tool_suggest)/],
    ['Interface', /^(tui|file_opener|hide_agent|show_raw|notify|disable_paste|suppress|audio|desktop|check_for_update)/],
    ['Tools', /^(tools|agents|goals|browser_use|computer_use|background|code_mode|ghost|responses$)/],
    ['Sign-in and API', /(auth|login|base_url|workspace_id|otel|analytics|feedback|metadata)/]
  ],
  agy: [
    ['Model and agent', /^(agentMode|model|customModels|useG1|queued|artifact)/],
    ['Permissions and safety', /^(permissions|toolPermission|allowNon|enableTerminalSandbox|sandbox|trusted)/],
    ['Sign-in and API', /^gcp/],
    ['Interface', /./]
  ]
}

export function groupFor(cli: CliId, path: string[]): string {
  return RULES[cli].find(([, pattern]) => pattern.test(path[0]))?.[0] ?? 'Other'
}
