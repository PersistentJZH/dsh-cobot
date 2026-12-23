<h1 align="center">
  <img src="./docs/media/readme/memory-icon.svg" width="72" alt=""><br>
  Memory Bond
</h1>

<p align="center">Cross-session memory · Proactive follow-ups · Task orchestration across workspaces</p>

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-memory-bond"><img src="https://img.shields.io/npm/v/dsh-memory-bond.svg" alt="npm version"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT license"></a>
  <a href="https://github.com/PersistentJZH/dsh-memory-bond/actions/workflows/test.yml"><img src="https://github.com/PersistentJZH/dsh-memory-bond/actions/workflows/test.yml/badge.svg" alt="Build and test status"></a>
  <a href="https://linux.do/"><img src="https://img.shields.io/badge/LINUX%20DO-community-1c1c1e.svg" alt="LINUX DO community"></a>
</p>

<p align="center">
  <a href="./README.md">简体中文</a> ·
  <a href="#feature-overview">Feature overview</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#logs-and-usage">Logs and usage</a> ·
  <a href="#architecture-and-design">Architecture and design</a> ·
  <a href="#data-and-privacy">Data and privacy</a> ·
  <a href="#development-and-contributions">Development and contributions</a>
</p>

Memory Bond is an **open-source plugin** that adds **long-term memory and a personal assistant** to DeepSeek Harness (DSH).

The memory system is designed to keep **long-term memory clear and traceable** while minimizing token use. Drawing on [**Claude Code’s auto memory design**](https://code.claude.com/docs/en/memory#auto-memory), it organizes memory in a hierarchy of local Markdown files and reads detailed records on demand.

Memory Bond builds on this approach with **automatic memory consolidation, summary length limits and source tracking**. The [architecture](#system-architecture) is intentionally simple. Each component has a clear role, and the plugin avoids hard-coding workflows that would limit the model’s ability to **reason, plan and choose tools**.

Memory Bond offers a lightweight alternative to multi-agent frameworks that require a separate runtime. It **schedules work in native DSH project sessions** and uses DSH worktrees and agent teams. Developers can coordinate several projects in their existing DSH workflow and **inspect, guide or take over individual tasks** directly in the sessions where they run.

Bond, the personal assistant, can **follow up on activity in systems you authorize**, such as Feishu, GitHub and DingTalk. It identifies requirements in group discussions and issues, checks project memory and the codebase, and proposes an implementation plan that accounts for the affected components and task dependencies.

<!-- Add the Bilibili demo thumbnail and video link here after publication. -->

## Feature overview

- **[Long-term memory](#personal-and-project-memory)** carries preferences and project conventions across sessions. [Incremental updates and on-demand retrieval](#managing-memory-and-tracing-sources) keep token use low.
- **[Proactive follow-ups](#proactive-follow-ups-and-scheduled-reminders)** let Bond alert you through the [desktop pet](#chat-avatars-and-desktop-pet) and suggest next steps when work stalls or you need to make a decision.
- **[External integrations](#external-integrations)** track Feishu messages and GitHub activity. With permission and individual approval, Bond can reply to messages, close issues or publish releases.
- **[Cross-workspace scheduling](#tasks-across-workspaces)** coordinates native DSH project sessions by dependency and collects their results. Agent teams collaborate within a single session.
- **[Task center](#task-center)** lets you save, assign and review work. You can also manage tasks entirely in chat.
- **[Parallel development](#parallel-development-with-git-worktrees)** gives each task its own worktree. Bond merges selected changes into the original local branch only after integration tests pass and you approve.
- **[Skill learning](#turn-workflows-into-skills)** turns recurring workflows into draft skills. Once approved, a skill can be reused in one or more projects.
- **[Read-only MCP access](#read-memory-from-an-mcp-client)** lets other local AI clients read summaries and notes from the personal or project memory you authorize.
- **[Activity logs](#activity-log-and-troubleshooting) and [token usage](#token-usage)** show how Bond updates memory, delegates tasks and queries apps, with token counts by project, purpose and chat turn.

## Quick start

### Install in DSH Desktop

1. Open DeepSeek Harness Desktop and select **Plugins → Add plugin** in the sidebar.
2. Enter `dsh-memory-bond` in **Package name or address** and set **Registry** to **Official npm registry**.
3. Select **Install**, then **Enable now**. Restart DSH if prompted.
4. Select **Memory Bond** in the sidebar to open the plugin.

### Install with the DSH Desktop CLI

Launch DSH Desktop once to initialize the `desktop` profile, then quit the app completely. Run the following command with the [CLI bundled with DSH Desktop](https://github.com/deepseek-ai/deepseek-harness/blob/master/apps/desktop/README.md), then reopen DSH.

```sh
dsh plugin --profile desktop add dsh-memory-bond --registry=https://registry.npmjs.org
```

On macOS, if your shell cannot find `dsh` or uses a separately installed CLI, run this command in the same terminal before installing.

```sh
export PATH="/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin:$PATH"
```

<details>
<summary>Install the current branch from source in DSH Desktop (Bash or Zsh)</summary>

Use **Node.js 22.18 or later**. After launching DSH Desktop at least once, quit it completely. From the repository root, run the following commands to build the plugin with npm and install it into the `desktop` profile using the bundled `dsh` CLI.

```sh
dir="${DSH_HOME:-$HOME/.dsh}/local-packages/$(date +%Y%m%d-%H%M%S)"
npm ci &&
  mkdir -p "$dir" &&
  archive=$(npm pack --silent --pack-destination "$dir") &&
  dsh plugin --profile desktop add --offline "$dir/$archive"
```

Reopen DSH. Keep the generated `.tgz` file in place because the desktop profile references it. See the [development guide](./docs/development/README.md) for environment requirements.

When upgrading from the legacy database format, the plugin skips old notes, tasks and settings and leaves earlier DSH conversations unindexed. Versions that use the same Markdown format reuse the data in your current profile.

</details>

## Features

### Bond assistant

In the main DSH window, Bond shows the current action, step and elapsed time as it works. Expand the progress row to see the status and duration of web searches, memory lookups, project assignments and other tool calls. The summary stays with the reply and counts all calls. Details cover the latest 50 calls and omit arguments, results and model reasoning.

#### Proactive follow-ups and scheduled reminders

Bond uses recent conversations, long-term memory and task status to track progress. When a task finishes, runs into a problem or needs your approval, Bond reports back in the original chat. You can also ask Bond to remind you about a specific task at a particular time. [Quiet hours and daily limits](#bond-scheduling-wake-ups-and-notifications) govern automatic wake-ups and desktop notifications.

#### External integrations

Authorize apps in **Settings → Connected apps**. Bond checks Feishu messages and GitHub activity, verifies important changes and suggests next steps. Feishu uses the official DSH connector. The built-in GitHub connector uses your local GitHub CLI (`gh`) account. You can add [custom connectors](./src/bond-connectors.ts) for other systems.

Each routine check looks for Feishu mentions, GitHub review requests and issues involving you in the apps you enabled. Bond can follow a lead back to its discussion and inspect authorized workspace code. Queries have independent checkpoints and large result sets can take several checks to process. Activity distinguishes skipped checks, searches with no matches and failed reads.

**Background checks are read-only.** To reply to a Feishu message, close a GitHub issue, publish a release or trigger a workflow, enable write access separately for that app and confirm each action in chat.

Once you review the cards for a request, Bond considers the results together with the original conversation and decides whether to draft a reply or ask for a decision. Drafts stay in Bond. Automatic follow-ups respect quiet hours and your daily limit. If you ask a question first, Bond uses the results already available.

When GitHub returns a run ID, Bond checks that exact run on subsequent routine checks and watches for issue feedback in the repository for seven days. Verify live behavior separately. If the dispatch has no run ID, check Actions manually.

#### Tasks across workspaces

Bond plans work around the task goal, project memory and workspace permissions. The model identifies which tasks can run in parallel and which depend on earlier results. Each project session receives only the instructions relevant to its workspace. The model selects authorized DSH tools and adjusts its plan as results come in.

**Bond coordinates work across sessions.** It schedules project sessions in different workspaces, uses DSH worktrees for parallel development in the same repository and collects the results. **DSH agent teams coordinate work within a session.** When the host supports Team mode, you can ask Bond to enable the shared task board for a new assignment. The setting applies only to that project session.

#### Task center

**You can manage tasks entirely in chat.** Tell Bond “Test sorting and filtering together. Leave search separate for now.” Ask for progress, stop an assignment or continue work. Say “Show me the sorting changes” to open a diff from chat. Merging, discarding changes and manual cleanup each require your confirmation.

With access to Feishu or GitHub, Bond can identify items that need your attention. Ordinary notifications stay in chat. Bond deduplicates updates from the same source and can group related messages and issues. New items await confirmation or follow-up. Recording an item never delegates work or writes to an external app. Try “Remind me tomorrow” or “Track these two together.” You can also ignore an item, mark it as resolved or explicitly ask Bond to take it on.

Open **Task center** at the top of chat to see what needs your attention, what’s in progress and what Bond is following up on. Each task counts once, even with several branches awaiting review. Search, filter by source, switch to a list or expand the board. Chat and the board share the available space. Drag the divider to resize them or double-click to restore the default split. In narrow windows, Task center fills the chat area and keeps your draft ready when you return.

- Choose **＋ New task**, describe the work and select **Save for later**. You can also tell Bond “Save a to-do to check the installation guide. Don’t start yet.” The same item is available in chat and on the board.
- **Ask Bond** to coordinate work across projects and report results in chat. **Open in workspace** fills a new session with an editable draft. Pick a workspace if you have more than one authorized. Edit the instructions or attach files, then send the message to start work. Bond receives the result. For completed tasks, check the individual results, then continue with Bond or start new work in a workspace.
- Hover over a card and open **···** to cancel a task. Bond stops its assignments and keeps existing changes. The task stays under **In progress** while stopping and moves to **Finished** once confirmed. To stop just one assignment, use its details or say “Stop search and keep working on sorting and filters.” Pausing an eligible goal lets its current round finish.
- Panel actions leave a short record in chat. Cancelling from the board requires no model call. Next, you can say “Test the two finished changes together.” Bond can check the retained results and start a separate integration task. The original task stays cancelled and merging still requires your confirmation.

- Open a task link in chat to check sources, progress and results, select branches to **Integrate and test** or cancel the task. **View in chat** takes you to the original message. **Quote in chat** adds a removable task reference to your draft. See the [Activity log](#activity-log-and-troubleshooting) for background checks.
- Bond archives items without assignments **seven days after you ignore or resolve them**. For delegated tasks, the seven days start when the results are delivered. Bond hides eligible sessions that nobody has taken over. Task and chat history stay available and the native DSH archive stays unchanged. Search and restore tasks in chat or under **Archived**.
- Cleanup only removes unchanged or merged temporary worktrees managed by Bond and temporary branches it can safely delete. Bond keeps anything it cannot verify for your review. Restoring a session to the sidebar does not recreate removed worktrees or branches.

#### Parallel development with Git worktrees

Bond schedules parallel tasks within a repository through the native DSH worktree service. Enable the service in DSH and open the root of the Git repository as a workspace. DSH creates and assigns each branch. Describe the changes and acceptance tests in the brief. If a worker moves off its branch, preserve its edits and bring the intended commits back to the assigned branch before refreshing the review.

- **Parallel tasks** start from the same commit by default. Each gets its own worktree and branch so tasks can edit files independently.
- **Dependent tasks** can start from a prerequisite task’s commit and build on its changes.
- **Integration testing** lets you select multiple committed changes from the same task and workspace. Select **Integrate and test** to combine them in a fresh worktree. Bond delegates testing to a separate session and leaves unselected branches available for review.

Bond merges the result into the original local branch only after the tests pass and you approve.

<p align="center">
  <a href="./docs/media/readme/en/worktree-integration.drawio.svg">
    <img src="./docs/media/readme/en/worktree-integration.drawio.svg" width="760" alt="Bond delegates work to three project sessions. A new session tests commits A and B together. After approval, Bond merges them into the original local branch and keeps C for separate review.">
  </a>
</p>

#### Chat avatars and desktop pet

The chat portrait and desktop pet default to [Whale Girl](./NOTICE.md) (CC BY-NC-SA 4.0, noncommercial use only). The pet starts automatically in the desktop app. Use **Settings → Appearance** to turn it off or switch to Ink Dot or another character. Saved preferences are preserved.

The desktop pet shares Bond’s conversation, task progress and permissions with the main DSH window. A small label shows activities such as “Checking tasks” and “Reading a file” and turns amber when Bond needs your approval. Completion alerts appear on the label for three seconds. The label hides when idle and never includes file names, search terms or message text. Use the mini window to receive reminders, continue the conversation and check on tasks. Hover over a source link in a reply or briefing to see the URL, then click to open it.

For follow-ups, briefings and progress updates, the model can write a short desktop preview in the same call as the full message. The pet uses a generic alert if the preview is missing, too long or flagged as sensitive. **Others may see previews when you share your screen.** Turn off **Show message previews in bubbles** under **Settings → Appearance** to keep the full messages in chat and show only generic alerts on the desktop.

Use the [`bond-avatar-creator` skill](./skills/bond-avatar-creator/SKILL.md) to create chat avatars and desktop pets from reference images. With an image generation tool, you can also start from a text prompt. Import a character pack and switch characters in **Settings → Appearance**. Windows and Linux support is experimental and requires PySide6.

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

### Memory system

#### Personal and project memory

- **Personal memory** carries communication preferences, work habits and general review criteria across projects.
- **Project memory** stores development conventions, technical decisions and verification results for each project. Linked worktrees in the same Git repository share project memory.

While background processing is still underway, a new chat can use [references to recent sessions](#how-new-chats-pick-up-where-you-left-off) to look up earlier discussions, command errors and test results.

#### Managing memory and tracing sources

Memory Bond organizes local Markdown files in a directory tree. It periodically extracts useful information from new conversations, updates the main summaries and archives session summaries for duplicate or completed work. A new session automatically loads up to about 2,500 tokens each from the personal and project summaries. For more detail, the assistant searches notes, session summaries and original records on demand. Keyword searches with `memory_search` also cover the current `SUMMARY.md` and prioritize individual records with precise sources.

The **Memory receipt** shows which records the assistant read or wrote. You can follow a conclusion from a summary back to the original chat and tool output. In the **Memory library**, you can review suggested preferences, correct records, restore an earlier version of a personal or project summary, and [forget information by source or description](#archiving-correcting-and-forgetting).

#### Read memory from an MCP client

Other local AI clients can use [MCP stdio](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#stdio) for read-only access to personal memory or a single project. When you first enable the service, no client has access until you grant it.

<details>
<summary>Connect a local client, check permissions and explore the available tools</summary>

1. Keep DSH running. The client needs Node.js 22.18 or later on its path.
2. Open **Memory Bond → Settings → Read-only MCP** and turn on **Enable local MCP**.
3. Grant access to a single project or your personal memory. If a project is unavailable, open it in DSH and check its memory binding and settings.
4. Select **Copy configuration**. Merge the generated entry into your client's `mcpServers`, or copy its `command`, `args` and `env` into the corresponding fields. Reload the client and ask it to look up a previous project decision.

<p align="center">
  <a href="./docs/media/readme/en/mcp-settings.png">
    <img src="./docs/media/readme/en/mcp-settings.png" width="760" alt="Read-only MCP settings with separate grants for personal memory and bblog. Each has its own Copy configuration button. The dsh-memory project remains inaccessible.">
  </a>
</p>

| Tool | What it reads |
| --- | --- |
| `memory_summary` | The published summary |
| `memory_search` | Literal `query` matches in the summary, session summaries and regular notes |
| `memory_read` | A document identified by a `path` returned by search or by `SUMMARY.md` |

Each configuration grants access to one scope. Queries leave memory and read counts unchanged and exclude raw chats, pending candidates and skills. If a result includes `nextOffset`, pass it as `offset` in the next request to continue.

**The configuration contains a read credential. Keep it private and out of version control.** Turning off the service preserves grants. Revoking a grant immediately cuts off all clients using that configuration.

</details>

#### Turn workflows into skills

Turn on **Enable skill learning** in **Settings → General**. In a project session, ask the assistant to turn a completed workflow into a skill. Bond can also recognize recurring workflows, draft skills automatically and remind you to review them.

**Skills take effect only after you approve them.** By default, a skill is available only in the current project. At the first review, you can remove project-specific details and save it as a personal skill for use across projects.

### Logs and usage

#### Activity log and troubleshooting

The **Activity log** records how the plugin processes memory, delegates tasks and follows up on work. Even when Bond sends no notification, you can check which apps it queried, whether each query succeeded and whether the results were truncated.

Open a failed memory task to see the known cause, the provider and model attempted, and the retry plan. The log keeps error categories and omits raw provider errors and credentials. Temporary failures such as timeouts retry automatically. Missing provider setup, expired sign-in, insufficient permissions or an unavailable model pause automatic retries for the affected task. After fixing the issue, select **Retry** in the **Memory library**. Changing the memory model or getting a successful reply from the same provider and model can also resume processing.

#### Token usage

The **Token usage** panel breaks down consumption by day, project, purpose and chat turn. It distinguishes memory maintenance, proactive follow-ups and everyday conversations, and lists work delegated to project sessions separately.

<p align="center">
  <a href="./docs/media/readme/en/token-usage.png">
    <img src="./docs/media/readme/en/token-usage.png" width="640" alt="The Token usage panel shows seven days of memory and assistant usage, the input cache hit rate and the share of tokens used for project memory input, maintenance, follow-ups, chat and compaction.">
  </a><br>
  <sub>Daily token usage and breakdown by purpose over seven days (sample data)</sub>
</p>

The plugin estimates project memory input from character counts. It also estimates the input tokens for the skill catalog, loaded instructions and skill management tools without counting them twice. Automatic skill suggestions reuse the session review request and may add input and output tokens. Delivering skill reminders and answering local MCP queries require no additional model calls.

## Architecture and design

### Design principles

1. **Follow the native DSH architecture.** Schedule work in project sessions so developers can keep their existing workspaces, conversations and review process.
2. **Reuse DSH capabilities first.** Build on the worktree service, agent teams and connectors that DSH already provides.
3. **Keep the design simple.** Use only as many sessions and coordination steps as the task and its dependencies require.
4. **Let the model reason and plan.** The plugin sets permission and approval boundaries. Within them, the model selects tools and adjusts its plan based on code changes, test results and other feedback.
5. **Keep improving memory management.** Use incremental updates, bounded summaries and on-demand retrieval to reduce token use while preserving memory quality.

### System architecture

<p align="center">
  <a href="./docs/media/readme/en/architecture.drawio.svg">
    <img src="./docs/media/readme/en/architecture.drawio.svg" width="800" alt="Memory Bond architecture. Authorized local MCP clients have read-only access to memory. Bond checks connected apps, delegates work and reports progress. Project sessions draft skills and load approved instructions on demand.">
  </a>
</p>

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

<p align="center">
  <a href="./docs/media/readme/en/memory-flow.drawio.svg">
    <img src="./docs/media/readme/en/memory-flow.drawio.svg" width="760" alt="Notes and session summaries feed the main summary and new chats. The separate MCP query path returns summaries and regular notes from one authorized scope.">
  </a>
</p>

- **Notes** capture agreements and corrections immediately. Background review extracts useful details only from new turns and updates personal and project summaries in batches. If a turn ends in error with no assistant reply, tool activity or notification, the plugin preserves the original chat record and skips extraction for that turn. On the first review of a project, a single eligible session summary can serve as the main summary, saving a model call.
- **Preference learning** distinguishes explicit preferences from inferred habits. A preference you state explicitly can take effect at the next review. An inferred habit needs evidence from at least two independent tasks. Pending preferences stay out of new chats.
- **Before updating a main summary**, the plugin rechecks file versions, source permissions and records of what you asked it to forget. If a write is interrupted, the plugin first tries to roll back incomplete changes.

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

<p align="center">
  <a href="./docs/media/readme/en/bond-scheduling.drawio.svg">
    <img src="./docs/media/readme/en/bond-scheduling.drawio.svg" width="760" alt="Project events can trigger reports or wake Bond to verify progress. Idle checks end locally. Automatic skill drafts trigger review reminders without waking the model.">
  </a>
</p>

- **Routine checks run hourly by default.** If no tasks or plans need follow-up and no connectors are enabled, the check ends locally without calling a model or using a wake-up credit. With connectors enabled, checks can consume tokens even when Bond sends no notification.
- **The plugin checks for duplicate assignments and notifications separately.** It stores assignment status in SQLite and checks the original project session if delivery is uncertain. It identifies duplicate task reports by session and status version, and duplicate reminders by schedule and due time.
- **Bond sends one reminder per automatic skill draft.** After quiet hours, Bond checks permissions and makes sure the draft still needs review. The desktop pet, if enabled, only announces that a draft is ready. Approving or dismissing it clears the suggestion from chat and Task center.
- **Quiet hours and a daily limit govern automatic wake-ups.** During quiet hours, Bond defers task updates. Scheduled reminders still appear in the chat without a desktop alert. Delivering a reminder on its own requires no model call.

### Data and privacy

- **Local memory** is separate for each DSH profile. The default desktop directory is `~/.dsh/profiles/desktop/memory-bond/`. Git worktrees share project memory through their common Git directory. After you clone a repository again, the plugin can reconnect it to existing memory if its remote URL matches exactly one project.
- **Project memory and Bond access have separate controls.** In workspaces it can access, Bond can read files, review related chats and automatically delegate tasks. Tasks running in the original checkout can edit files there, subject to DSH sandbox and approval rules.
- **MCP has independent grants.** Linked worktrees share project memory. Give configurations only to trusted clients, since they may send query results to their own models.
- **Memory extraction** uses the original chat’s model by default. You can choose a separate memory model in **Settings → Models & limits**. Unless you authorize cross-provider processing, chats from other providers keep their original model for extraction. Switching Bond’s chat model leaves extraction for existing chats unchanged.
- **Results from connected apps** enter the Bond chat and go to the selected model. The plugin skips automatic memory extraction for any turn that reads from multiple workspaces or queries an external system.
- **Forgetting** removes the records managed by the plugin and any skills, drafts and revisions linked to the source. Original DSH logs, exported files, results already saved by external clients and content already sent to models are outside this cleanup. See [Security and privacy](./SECURITY.md).

## Development and contributions

### Contributing code

Contributions to the memory system and Bond assistant are welcome, as are connectors for other systems. The project code is available under the [MIT license](./LICENSE).

[Development guide](./docs/development/README.md) · [Architecture (Chinese)](./docs/architecture.zh-CN.md) · [Evaluation methods (Chinese)](./docs/benchmark.zh-CN.md)

### Contributing desktop pets

We welcome original character packs and packs you have permission to distribute publicly. Each character needs a chat portrait and a desktop pet. Expressions and animations are optional.

[Character pack creation guide](./skills/bond-avatar-creator/SKILL.md) · [Ink Dot example](./avatars/inkdot/) · [Artwork credits and license (Chinese)](./NOTICE.md)
