<h1 align="center">
  <img src="./docs/media/readme/memory-icon.svg" width="72" alt=""><br>
  DSH Memory Bond
</h1>

<p align="center">A plugin that adds long-term memory and a personal assistant to DeepSeek Harness</p>

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-memory-bond"><img src="https://img.shields.io/npm/v/dsh-memory-bond.svg" alt="npm version"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT license"></a>
  <a href="https://github.com/PersistentJZH/dsh-memory-bond/actions/workflows/test.yml"><img src="https://github.com/PersistentJZH/dsh-memory-bond/actions/workflows/test.yml/badge.svg" alt="Build and test status"></a>
  <a href="https://linux.do/"><img src="https://img.shields.io/badge/LINUX%20DO-community-1c1c1e.svg" alt="LINUX DO community"></a>
</p>

<p align="center">
  <a href="./README.zh-CN.md">简体中文</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#memory-system">Memory system</a> ·
  <a href="#bond-assistant">Bond assistant</a> ·
  <a href="#logs-and-usage">Logs and usage</a> ·
  <a href="#architecture-and-design">Architecture and design</a> ·
  <a href="#data-and-privacy">Data and privacy</a> ·
  <a href="#development-and-contributions">Development and contributions</a>
</p>

**With Memory Bond, each new DeepSeek Harness (DSH) chat picks up where you left off.** Your preferences follow you across projects. Each project keeps its own record of decisions and test results. Memory lives in local Markdown files, with links back to the original chats and tool output. Other local AI clients can [read the memory you authorize through MCP](#read-memory-from-an-mcp-client).

Your personal assistant **Bond** delegates work across DSH workspaces, runs tasks in parallel in separate Git worktrees and reports back in the original chat. It checks discussions, reviews and test results in connected apps and alerts you when a decision needs your attention. When you repeat a workflow, Bond can suggest [turning it into a skill](#turn-workflows-into-skills) for future project chats.

<!-- Project overview video -->

| Module | Feature | What you can do |
| --- | --- | --- |
| **Memory system** | [Memory across chats](#personal-and-project-memory) | Start a chat with your preferences and project conventions already in place. Look up commands and errors from your last investigation while background review is still running. |
| | [Memory management and sources](#managing-memory-and-tracing-sources) | Trace conclusions to chats and tool output, review suggested preferences, correct records, restore earlier summaries or forget information by source or description. |
| | [Read-only MCP](#read-memory-from-an-mcp-client) | Let other local clients read summaries and notes from personal memory or one project. Revoke access at any time. |
| | [Local storage and permissions](#data-and-privacy) | Keep memory in local Markdown files without setting up a database or vector search service. Revoke access per workspace and enable apps individually. Forgetting affects only memory managed by the plugin. |
| **Bond assistant** | [Everyday chat](#everyday-chat) | Review recent work and plan next steps using long-term memory. Get a heads-up when work stalls, something important changes or Bond needs a decision. |
| | [Skill learning](#turn-workflows-into-skills) | Ask for a draft or review suggestions from recurring tasks. Approve a workflow for one project or reuse it across projects. |
| | [Follow-ups and reminders](#bond-scheduling-wake-ups-and-notifications) | Get scheduled reminders and updates triggered by task events, with evidence and suggested next steps. Quiet hours and a daily limit govern automatic wake-ups. |
| | [Tasks across workspaces](#tasks-across-workspaces) | Keep chatting while project sessions work in parallel. Bond reports progress and results back to the same chat. |
| | [Parallel development with Git worktrees](#parallel-development-with-git-worktrees) | Give each task its own worktree and branch, build on earlier tasks and test selected changes together. Merge the result into the original local branch only after tests pass and you approve. |
| | [External integrations](#external-integrations) | Connect Feishu and GitHub for follow-ups and individually confirmed writes. Bond verifies important changes before notifying you and includes evidence and suggested next steps. |
| | [Chat avatars and desktop pet](#chat-avatars-and-desktop-pet) | Continue the same chat and track tasks in a mini window. Customize the portrait, character animations and Bond’s speaking style. |
| **Logs and usage** | [Activity log](#activity-log-and-troubleshooting) | Inspect memory updates, delegated tasks and app queries. Even without a notification, see which apps Bond checked, whether queries succeeded and whether results were truncated. |
| | [Token usage](#token-usage) | Break down usage by day, project, purpose and chat turn. See which figures are estimates and view delegated work separately. |

## Quick start

Memory Bond requires **DSH 0.3.0-rc.4** or a later compatible 0.3 release. Run `dsh --version` to check your host before installing. Building from source requires **Node.js 22.18+**. See the [development guide](./docs/development/README.md) for setup instructions, then [install from source](#install-from-source).

**Memory and the Bond assistant are on by default in new profiles.** Bond can read files and delegate tasks in all workspaces registered with DSH, including those you add later. To revoke access to a workspace, turn off **Bond access** under **Settings → Workspace permissions**. Upgrades preserve your existing workspace access list.

**Skill learning and local MCP are off by default.** You can enable each separately in Settings. Access to external apps also starts disabled. Enable Feishu or GitHub individually in **Settings → Connected apps**. Memory is stored locally in plain text. Model calls may incur charges. See [Data and privacy](#data-and-privacy).

### Install from source

Open DSH Desktop once to initialize its profile, then quit DSH completely. Run the commands below in Bash or Zsh from the repository root. If your shell cannot find `dsh` on macOS, first add the bundled CLI to your path.

```sh
export PATH="/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin:$PATH"
```

Build and install the plugin into the `desktop` profile.

```sh
dir="${DSH_HOME:-$HOME/.dsh}/local-packages/$(date +%Y%m%d-%H%M%S)"
npm ci &&
  mkdir -p "$dir" &&
  archive=$(npm pack --silent --pack-destination "$dir") &&
  dsh plugin --profile desktop add --offline "$dir/$archive"
```

`npm pack` rebuilds the plugin. Each build gets a timestamped directory. Reopen DSH after installation. Keep the active `.tgz` file in place because the desktop profile references it.

> **Upgrading from the old database format**
>
> The first run with Markdown storage skips legacy notes, tasks and settings and leaves earlier DSH conversations unindexed. Updates that use the same Markdown format reuse the data in your current profile.

## Features

### Memory system

#### Personal and project memory

- **Personal memory** keeps your communication and work preferences across projects, such as how you structure weekly reports and what you focus on in code reviews.
- **Project memory** records development conventions, technical decisions and verification results. Linked worktrees in the same Git repository share this memory.

Even during background review, [a new chat can pick up the previous discussion](#how-new-chats-pick-up-where-you-left-off) and find the errors and test results behind a technical decision.

#### Managing memory and tracing sources

The **Memory receipt** shows which records the assistant read or wrote. You can follow a conclusion from a summary back to the original chat and tool output. In the **Memory library**, you can review suggested preferences, correct records, restore an earlier version of a personal or project summary, and [forget information by source or description](#archiving-correcting-and-forgetting).

#### Read memory from an MCP client

Local AI clients can query Memory Bond over [MCP stdio](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#stdio). The first time you enable the service, no client has access until you grant it.

1. Keep DSH running. The client needs Node.js 22.18 or later on its path.
2. Open **Memory Bond → Settings → Read-only MCP** and turn on **Enable local MCP**.
3. Grant access to a single project or your personal memory. If a project is unavailable, open it in DSH and check its memory binding and settings.
4. Select **Copy configuration**. Merge the generated entry into your client's `mcpServers`, or copy its `command`, `args` and `env` into the corresponding fields. Reload the client and ask it to look up a previous project decision.

![Read-only MCP settings with separate grants for personal memory and bblog. Each has its own Copy configuration button. The dsh-memory project remains inaccessible.](./docs/media/readme/en/mcp-settings.png)

| Tool | What it reads |
| --- | --- |
| `memory_summary` | The published summary |
| `memory_search` | Literal `query` matches in the summary, session summaries and regular notes |
| `memory_read` | A document identified by a `path` returned by search or by `SUMMARY.md` |

Each configuration grants access to one scope. Queries leave memory and read counts unchanged and exclude raw chats, pending candidates and skills. If a result includes `nextOffset`, pass it as `offset` in the next request to continue.

**The configuration contains a read credential. Keep it private and out of version control.** Turning off the service preserves grants. Revoking a grant immediately cuts off all clients using that configuration.

### Bond assistant

#### Everyday chat

Bond learns how you like to communicate and work. It draws on earlier conversations and recent work to summarize progress and help you decide what to do next. **Bond lets you know when a task is blocked, something important changes or it needs your input.**

#### Turn workflows into skills

Turn on **Enable skill learning** in **Memory Bond → Settings → General**. After a release check, ask in the project chat, “Turn the checks we just ran into a skill.” Open **Skills** to review the draft.

The assistant can also spot recurring workflows. Suppose you run release checks in two separate tasks in the same project. If both tasks finish, use the same model provider and yield the same workflow name, the assistant may draft a skill or suggest an update. With Bond enabled and authorized for that workspace, you can see suggestions in chat and **Tasks and activity**. Choose **Review suggestion** to open the draft or **Dismiss** to remove it. Suggestions do not count toward task limits.

![Bond offers to learn a pre-release access check in chat. The Tasks and activity panel shows the same suggestion with actions to review or dismiss it.](./docs/media/readme/en/skill-suggestion.png)

- **Review before use.** Check the sources, trigger and steps. Approval saves a project skill by default. At first review, you can remove project-specific details and save a personal skill for use across projects. Access to the original sources is still required.
- **Use it in project chats.** In automatic mode, the assistant can load the steps on demand. To select a skill explicitly, put its full command on the first line of a project message, for example `/bond-learned-release-check`. You can switch individual skills to manual use or disable them.
- **Manage skills.** The Skills page shows load counts and lets you edit, restore, delete or export a `SKILL.md` file. Turning skill learning off pauses drafting, reminders and use. Saved skills and drafts stay in your profile.

#### Tasks across workspaces

Bond delegates subtasks to DSH project sessions in different workspaces. You can keep chatting while they run in parallel. For example, ask Bond to run frontend and backend regression tests at the same time. Bond [reports progress in the original chat](#bond-scheduling-wake-ups-and-notifications) and lists any failing tests with steps to reproduce them.

#### Parallel development with Git worktrees

Open the root of a Git repository in a DSH profile with the worktree service enabled.

Within a repository, Bond gives each parallel task its own worktree and branch. It schedules follow-up tasks according to their dependencies. Bond combines the changes you select in a fresh worktree and asks a separate project session to run the tests. The other changes stay on their own branches. **Bond merges the combined result into the original local branch only after the tests pass and you approve.**

![Bond delegates work to three project sessions. A new session tests commits A and B together. After approval, Bond merges them into the original local branch and keeps C for separate review.](./docs/media/readme/en/worktree-integration.drawio.svg)

#### External integrations

Bond uses recent chats, relevant memories and the last follow-up to decide what to investigate. **It verifies progress before notifying you.** Bond skips resolved issues and items with no meaningful change. For anything that still needs your attention, it explains the impact, cites the evidence, suggests a next step and flags what remains uncertain.

Bond includes [connectors](./src/bond-connectors.ts) for Feishu and GitHub. For Feishu, connect your account through the official DSH Feishu plugin. For GitHub, sign in with the local `gh` CLI. Then enable each app you want Bond to use in **Settings → Connected apps**. You can add connectors for **other systems** to use the same follow-up process.

**Write access is separate and off by default.** Existing grants retain their read access. Enable writes per app and ask directly in Bond chat. Review the target and content on each card before approving it. Routine checks and briefings remain read-only. Turning writes off invalidates pending requests. It cannot undo submitted changes.

- Feishu supports plain-text replies as the signed-in user. Bond fetches the original message and shows a short excerpt when available. Check its ID and the full reply.
- GitHub supports closing an issue, publishing a release for an existing remote tag, and dispatching an existing `workflow_dispatch` workflow that needs no additional inputs. For example, ask Bond to publish v1.1.0 for demo/signup and run deploy.yml at that tag. Deployment depends on your workflow. Check the result in Actions before requesting follow-up messages or issue closure.
- Your account needs permission for each operation. Cards expire after ten minutes or on host restart. If the outcome is uncertain, check the app before retrying.

![Bond checks leads from Feishu, GitHub and other connected apps. It skips a release question that someone already answered and sends evidence and advice about a permission test that still fails.](./docs/media/readme/en/external-systems.drawio.svg)

#### Chat avatars and desktop pet

The desktop pet shares Bond’s conversation, task progress and permissions. Use its mini window to chat and follow tasks while working in other apps. You can customize the chat portrait, character animations and Bond’s speaking style.

<details>
<summary>Desktop pet setup on Windows and Linux (experimental)</summary>

Install PySide6 in a dedicated Python environment before enabling the pet. Window placement, stacking and click-through depend on the desktop environment. The Qt helper lacks Dictation, speech and automatic full-screen hiding.

Linux

```sh
python3 -m venv ~/.dsh/bond-pet-venv
~/.dsh/bond-pet-venv/bin/python3 -m pip install "PySide6-Essentials>=6.8,<7"
```

Windows PowerShell

```powershell
py -3 -m venv "$HOME\.dsh\bond-pet-venv"
& "$HOME\.dsh\bond-pet-venv\Scripts\python.exe" -m pip install "PySide6-Essentials>=6.8,<7"
```

</details>

### Logs and usage

#### Activity log and troubleshooting

The **Activity log** records how the plugin processes memory, delegates tasks and follows up on work. Even when Bond sends no notification, you can check which apps it queried, whether each query succeeded and whether the results were truncated.

#### Token usage

The **Token usage** panel breaks down daily usage by project, purpose and chat turn. Project memory input is estimated from character counts. Delegated work is shown separately. Estimates for the skill catalog, loaded instructions and skill management tools are shown without adding them to the total a second time. Suggestions reuse the background review request and can add input and output tokens. Delivering skill reminders and answering local MCP queries require no extra model call.

![The Token usage panel shows seven days of memory and assistant usage, the input cache hit rate and the share of tokens used for project memory input, maintenance, follow-ups, chat and compaction.](./docs/media/readme/en/token-usage.png)

<p align="center"><sub>Daily token usage and breakdown by purpose over seven days (sample data)</sub></p>

## Architecture and design

The **memory service** gives each chat context linked to its sources. **Bond** uses that history and your current goals to plan the work. **DSH project sessions** run tasks in their own workspaces and report progress to Bond. The memory service saves results that will be useful in future chats.

![Memory Bond architecture. Authorized local MCP clients have read-only access to memory. Bond checks connected apps, delegates work and reports progress. Project sessions draft skills and load approved instructions on demand.](./docs/media/readme/en/architecture.drawio.svg)

### Local storage and incremental updates

**The plugin stores summaries, source records and job progress separately.** You can read and move the memory files directly and trace key conclusions back to the original records. There is no separate database or vector search service to deploy.

| Location | Contents | How the plugin uses them |
| --- | --- | --- |
| `SUMMARY.md` | Personal or project summary | Carries common conventions and key conclusions into new chats. |
| `notes/`, `sessions/` | Notes and session summaries with source references | Preserves corrections, exceptions and verification steps for later searches or for rebuilding the main summary. |
| `skills/`, `skill-drafts/`, `skill-history/` | Approved skills, drafts and earlier versions | Stores project and personal workflows for review and restoration. |
| `state.sqlite` | Project bindings, session index, job progress, skill approvals and MCP credentials | Resumes work after a restart and checks skill versions and access. |
| DSH session logs | Original conversations, tool calls and results | Checks exact wording, commands and errors when permissions allow. |

Under `memory-bond/` in the current profile, project skills live in `projects/<project-id>/skills/<name>/SKILL.md` and personal skills in `global/skills/<name>/SKILL.md`. Editing an approved file directly requires a new review. Copying the file alone does not transfer its approval.

![Notes and session summaries feed the main summary and new chats. The separate MCP query path returns summaries and regular notes from one authorized scope.](./docs/media/readme/en/memory-flow.drawio.svg)

- **Notes** capture agreements and corrections immediately. Background review extracts useful details only from new turns and updates personal and project summaries in batches. On the first review of a project, a single eligible session summary can serve as the main summary, saving a model call.
- **Preference learning** distinguishes explicit preferences from inferred habits. A preference you state explicitly can take effect at the next review. An inferred habit needs evidence from at least two independent tasks. Pending preferences stay out of new chats.
- **Before updating a main summary**, the plugin rechecks file versions, source permissions and records of what you asked it to forget. If a write is interrupted, the plugin first tries to roll back incomplete changes. Failed background jobs retry automatically.

### How new chats pick up where you left off

**A new chat can start before the main summary is up to date.** It can use freshly saved notes immediately and follow references to recent sessions to check details that have yet to reach the summary.

| Scenario | What happens |
| --- | --- |
| First use | Memory starts with new turns in writable sessions. The plugin skips bulk imports of older chats. New projects can use your existing personal preferences. |
| New chat | When DSH runtime context is enabled, the plugin checks permissions locally and assembles summaries, excerpts from pending notes and recent references. This requires no extra model call for retrieval. |
| Skill use | Project assistants select automatic skills from a catalog of about 500 tokens and load instructions only when needed. Project skills take priority over personal skills of the same name. Space is limited and the assistant may miss a match. |
| Growing history | The personal and project summaries each contribute up to about 2,500 tokens automatically. The assistant reads details on demand to leave room in the first turn. |
| DSH restart | The plugin resumes extraction, review and cleanup from saved progress. Bond reopens its chat by session ID and rechecks permissions. |
| Lost index | The plugin rebuilds entries only for turns covered by existing session summaries and verified against DSH logs. Conversations from periods when memory was off stay out of the index. |

### Archiving, correcting and forgetting

| Action | Effect on future chats |
| --- | --- |
| Archive | Hide session summaries for duplicates or completed work from the default list. The files and their sources remain searchable. |
| Correct | A new correction note can take effect immediately. You can still trace the earlier record. |
| Exclude from memory | The plugin blocks the specified turns and skips them during future extraction and memory searches. |
| Forget | The plugin blocks the sources it identifies, removes related records and copies from those sources, clears affected summary snapshots and rebuilds summaries as needed. |

**While the plugin processes a request to forget information, it pauses reads from the affected memory.** A search by description covers only personal memory and the current project. The plugin blocks copies from the same sources in other projects and removes them once it has access. Records from independent sources may still mention the same information.

### Bond scheduling, wake-ups and notifications

Each DSH profile has one long-lived Bond chat. Bond uses personal memory and information from authorized projects to break down a task. Each project session receives only the instructions relevant to its workspace.

By default, parallel tasks in the same workspace start from the same commit in separate worktrees. If one task depends on another, it can start from the earlier task’s commit. The combined result must include every selected commit. Once you approve the merge, the plugin rechecks the branch and workspace. It fast-forwards the original local branch only to the commit for which the project session reported passing tests.

**Task status reports require no extra model call.** When a task finishes, fails or needs confirmation, the plugin reports directly to the original chat without waiting for the next routine check. Project events can also wake Bond to verify progress. Bond sends an additional notification only when new evidence affects a decision or next step.

![Project events can trigger reports or wake Bond to verify progress. Idle checks end locally. Automatic skill drafts trigger review reminders without waking the model.](./docs/media/readme/en/bond-scheduling.drawio.svg)

- **Routine checks run hourly by default.** If no tasks or plans need follow-up and no connectors are enabled, the check ends locally without calling a model or using a wake-up credit. With connectors enabled, checks can consume tokens even when Bond sends no notification.
- **The plugin checks for duplicate assignments and notifications separately.** It stores assignment status in SQLite and checks the original project session if delivery is uncertain. It identifies duplicate task reports by session and status version, and duplicate reminders by schedule and due time.
- **Bond sends one reminder per automatic skill draft.** After quiet hours, Bond checks permissions and makes sure the draft still needs review. The desktop pet, if enabled, only announces that a draft is ready. Approving or dismissing it clears the suggestion from chat and the task panel.
- **Quiet hours and a daily limit govern automatic wake-ups.** During quiet hours, Bond defers task updates. Scheduled reminders still appear in the chat without a desktop alert. Delivering a reminder on its own requires no model call.

### Data and privacy

- **Local memory** is separate for each DSH profile. The default desktop directory is `~/.dsh/profiles/desktop/memory-bond/`. Git worktrees share project memory through their common Git directory. After you clone a repository again, the plugin can reconnect it to existing memory if its remote URL matches exactly one project.
- **Project memory and Bond access have separate controls.** In workspaces it can access, Bond can read files, review related chats and automatically delegate tasks. Tasks running in the original checkout can edit files there, subject to DSH sandbox and approval rules.
- **MCP has independent grants.** Linked worktrees share project memory. Give configurations only to trusted clients, since they may send query results to their own models.
- **Background review** uses the original chat’s model provider by default. Processing across providers requires additional permission. Results from connected apps enter the Bond chat and go to the selected model. The plugin skips automatic memory extraction for any turn that reads from multiple workspaces or queries an external system.
- **Forgetting** removes the records managed by the plugin and any skills, drafts and revisions linked to the source. Original DSH logs, exported files, results already saved by external clients and content already sent to models are outside this cleanup. See [Security and privacy](./SECURITY.md).

## Development and contributions

### Contributing code

Contributions to the memory system and Bond assistant are welcome, as are connectors for other systems. The project code is available under the [MIT license](./LICENSE).

[Development guide](./docs/development/README.md) · [Architecture (Chinese)](./docs/architecture.zh-CN.md) · [Evaluation methods (Chinese)](./docs/benchmark.zh-CN.md)

### Contributing desktop pets

We welcome original character packs and packs you have permission to distribute publicly. Each character needs a chat portrait and a desktop pet. Expressions and animations are optional.

[Character pack creation guide](./skills/bond-avatar-creator/SKILL.md) · [Ink Dot example](./avatars/inkdot/) · [Artwork credits and license (Chinese)](./NOTICE.md)
