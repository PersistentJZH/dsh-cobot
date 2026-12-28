import { toolKind } from '../cobot-progress.ts'

// An unrecognized tool identifier can contain a private connector or project
// name. Share only fixed names, including common DSH and CLI equivalents.
function kind(name: string): ReturnType<typeof toolKind> {
  switch (name) {
    case 'exec_command': case 'write_stdin': case 'run_command': case 'shell_command': return 'shell'
    case 'list_dir': case 'list_files': case 'view_image': case 'read_session': return 'read'
    case 'patch': case 'replace_string_in_file': case 'multi_edit': return 'edit'
    case 'grep_files': case 'find_files': case 'search_files': return 'search'
    case 'update_plan': case 'close_agent': case 'resume_agent': case 'send_input': return 'team'
    default: return toolKind(name)
  }
}

export function mobileTool(name?: string) {
  const detail = name ? kind(name) : 'other'
  return { name: name && detail !== 'other' ? name : 'other', detail }
}
