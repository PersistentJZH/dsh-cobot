<h1 align="center">
  <img src="./client/cobot-icon.svg" width="108" alt=""><br>
  DSH CoBot
</h1>

<p align="center">Cross-session memory · Proactive follow-ups · Task orchestration across workspaces</p>

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-cobot"><img src="https://img.shields.io/npm/v/dsh-cobot.svg" alt="npm version"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT license"></a>
  <a href="https://github.com/PersistentJZH/dsh-cobot/actions/workflows/test.yml"><img src="https://github.com/PersistentJZH/dsh-cobot/actions/workflows/test.yml/badge.svg" alt="Build and test status"></a>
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

DSH CoBot is an **open-source plugin** that adds **long-term memory and a personal assistant** to DeepSeek Harness (DSH).

The memory system is designed to keep **long-term memory clear and traceable** while minimizing token use. Drawing on [**Claude Code’s auto memory design**](https://code.claude.com/docs/en/memory#auto-memory), it organizes memory in a hierarchy of local Markdown files and reads detailed records on demand.

DSH CoBot builds on this approach with **automatic memory consolidation, summary length limits and source tracking**. The [architecture](#system-architecture) is intentionally simple. Each component has a clear role, and the plugin avoids hard-coding workflows that would limit the model’s ability to **reason, plan and choose tools**.

DSH CoBot offers a lightweight alternative to multi-agent frameworks that require a separate runtime. It **schedules work in native DSH project sessions** and uses DSH worktrees and agent teams. Developers can coordinate several projects in their existing DSH workflow and **inspect, guide or take over individual tasks** directly in the sessions where they run.

CoBot, the personal assistant, can **follow up on activity in systems you authorize**, such as Feishu, GitHub and DingTalk. It identifies requirements in group discussions and issues, checks project memory and the codebase, and proposes an implementation plan that accounts for the affected components and task dependencies.

<!-- Add the Bilibili demo thumbnail and video link here after publication. -->

## Feature overview

- **[Long-term memory](#personal-and-project-memory)** carries preferences and project conventions across sessions. [Incremental updates and on-demand retrieval](#managing-memory-and-tracing-sources) keep token use low.
- **[Proactive follow-ups](#proactive-follow-ups-and-scheduled-reminders)** let CoBot alert you through the [desktop pet](#chat-avatars-and-desktop-pet) and suggest next steps when work stalls or you need to make a decision.
- **[External integrations](#external-integrations)** track Feishu messages and GitHub activity. With permission and individual approval, CoBot can reply to messages, close issues or publish releases.
- **[Cross-workspace scheduling](#tasks-across-workspaces)** coordinates native DSH project sessions by dependency and collects their results. Agent teams collaborate within a single session.
- **[Task center](#task-center)** lets you save, assign and review work. You can also manage tasks entirely in chat.
- **[Parallel development](#parallel-development-with-git-worktrees)** uses separate worktrees. CoBot combines and checks changes as needed and requires your approval before merging into the original local branch.
- **[Skill learning](#turn-workflows-into-skills)** turns recurring workflows into draft skills. Once approved, a skill can be reused in one or more projects.
- **[Read-only MCP access](#read-memory-from-an-mcp-client)** lets other local AI clients read summaries and notes from the personal or project memory you authorize.
- **[Activity logs](#activity-log-and-troubleshooting) and [token usage](#token-usage)** show how CoBot updates memory, delegates tasks and queries apps, with token counts by project, purpose and chat turn.

## Quick start

Install `dsh-cobot` from DSH Desktop or its CLI. If the previous plugin is active in the same DSH profile, disable it first so only one plugin handles your sessions.

CoBot stores its data in the current DSH profile’s `cobot/` directory. It does not import memories, tasks or settings from the previous plugin or index conversations from before activation.

### Install in DSH Desktop

1. Open DeepSeek Harness Desktop and select **Plugins → Add plugin** in the sidebar.
2. Enter `dsh-cobot` in **Package name or address** and set **Registry** to **Official npm registry**.
3. Select **Install**, then **Enable now**. Restart DSH if prompted.
4. Select **CoBot** in the sidebar to open the plugin.

### Install with the DSH Desktop CLI

Launch DSH Desktop once to initialize the `desktop` profile, then quit the app completely. Run the following command with the [CLI bundled with DSH Desktop](https://github.com/deepseek-ai/deepseek-harness/blob/master/apps/desktop/README.md), then reopen DSH.

```sh
dsh plugin --profile desktop add dsh-cobot --registry=https://registry.npmjs.org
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
  archive=$(npm pack --silent --foreground-scripts=false --pack-destination "$dir") &&
  dsh plugin --profile desktop add --offline "$dir/$archive"
```

Reopen DSH. Keep the generated `.tgz` file in place because the desktop profile references it. See the [development guide](./docs/development/README.md) for environment requirements.

</details>

## Features

Open **CoBot** in the DSH sidebar to see **Overview**. Choose a page from the left sidebar or press `⌘K` or `Ctrl+K` to search settings, memory files and the last 30 days of activity.

| Sidebar group | Pages |
| --- | --- |
| Workspace | Overview, Memory library, Skills |
| Activity and usage | Activity log, Token usage |
| Preferences | Assistant settings, Memory settings |
| Connections and access | Connected apps, Read-only MCP, Mobile access |

### CoBot assistant

In the main DSH window, CoBot shows the current action, step and elapsed time as it works. Expand the progress row to see the status and duration of web searches, memory lookups, project assignments and other tool calls. The summary stays with the reply and counts all calls. Details cover the latest 50 calls and omit arguments, results and model reasoning.

#### Bots and group chats

Use **+** next to the assistant heading in the DSH sidebar to create a bot or start a group. The **Main** badge identifies CoBot at the top of the list. Your direct and group chats scroll below it. You can also ask CoBot to create a reviewer and invite it to a release group with you and CoBot.

In chats with the main assistant or a bot, **Conversation overview** opens on the right by default when the chat area is at least 744 pixels wide. In narrower windows, the panel starts closed. Use the sidebar button at the top right to open it. If you close the panel, CoBot remembers that choice for each bot until you reconnect. Select the gear, avatar or name in the sidebar to open that assistant’s settings. The main chat also has a **Task center** icon in the header for quick access to the full board.

**Bot settings** has two tabs. **Profile** lets you edit the bot’s details and tags and view its groups. **Bot memory** lets you edit the note and control automatic organization. Each tab saves separately. Expand **Permissions & capabilities** to manage workspaces, connectors, skills and automations in place.

- **Track tasks.** Select **All tasks** to expand or collapse the list in place. Open a task to see its details. Your search and filters stay in place when you go back. To start a task, describe it in chat. The **Dispatch tree** appears below **Permissions & capabilities** even when no sessions are running. Expand a task and its workspaces to see each session’s assignment and status. Each session shows whether it runs in the workspace root or a worktree. Worktrees show their branch, and integration worktrees also list their sources. Select **View task** in chat to locate a task. Open the project session for DSH approvals.
- **Review delivered work.** Delivered tasks move to the finished group under **All tasks**. Search, filter, check the archive or expand the panel for the board view. Select **View task** under a final report to reopen its tree and results.
- **Add tags.** Use Enter or a comma to separate tags during setup or in the bot profile or **Group details**. Each bot can have up to 3 tags and each group up to 24. The sidebar shows tags beside the bot’s name. A count such as `+2` indicates hidden tags. Hover over the row to see them all.
- **Filter and pin chats.** The first tag reveals a horizontally scrollable filter in the sidebar. The selected tag appears first beside each bot’s name. Select it again or choose **All** to reset the filter. Hover over a chat and click the pin to pin or unpin it.
- **Find bots and groups.** Click the magnifying glass to search names, roles, group goals and tags. Enter `#testing` to search tags only, or ask CoBot which bots have the testing tag. Groups and members have independent tags. Tags leave permissions, memories and automations unchanged.

- **Choose a model and reasoning effort.** In the main assistant or a direct bot chat, click the model name at the bottom right of the message box. The same menu lists models and the reasoning levels supported by the current model. Choosing an effort pins the current model. Switching models resets the effort. Select **Use the DSH default** to follow DSH again. Each bot uses its choice for future direct and group replies, consultations and scheduled briefings. Workspace sessions keep their own selections.
- **Attach images and reference files.** Click **+** at the bottom left or type `@` to reference a file. In a bot or group chat, you can also add images from **+** or paste them directly, up to four per message (8 MiB total). Each direct recipient needs a model that supports image input. Groups can reference files in workspaces all members can access. Only files selected in that message are available for group reads.
- **Talk to the group.** All 2–6 members can see group messages. For an open message, a model uses the conversation and member roles to decide who should reply. One or more members can answer, and a simple update may need no response. If you use `@`, only the members you mention reply. Use `@all` to hear from everyone. To assign project work, mention just one member. Up to three members can answer at once. **Retry** asks only those who failed.
- **Manage memory.** Each private bot chat and group has its own Markdown note. When the chat is idle, the memory service extracts lasting preferences and decisions from your new messages. Manual edits are preserved. Select **Bot settings → Bot memory** or open **Group details** to edit the full note and manage automatic organization. You can also save a message to memory. In the memory library, open **Bots & groups** to search by name or content and edit the same file. Groups have no access to private conversations or notes. Forward a message to share selected text with another room.
- **Manage workspaces.** In **Assistant settings → Assistants and access**, select the main assistant or a bot. Open **Permissions & capabilities → Workspaces**. You can also open these controls in the conversation sidebar for either the main assistant or a bot. Changes to the main assistant’s switches take effect immediately. New bots start with no workspace grants. For a bot, select workspaces allowed by DSH and save. Upgrades preserve each assistant’s existing access. Changing one assistant’s grants leaves the others unchanged.
- **Assign work.** Ask a bot directly or address one member in a group, for example “@Reviewer fix the navigation in a separate worktree in the website workspace and run the tests.” You can also ask the main assistant to consult a specialist. Consultations share only the question and sources both assistants can access. Scheduled tasks check access at run time. Revoking access interrupts replies involving that bot. Tasks stay in the chat where you assigned them, including group chats. Project sessions remain in the DSH sidebar.
- **Manage connectors.** Enable the account in **Connections and access → Connected apps**, then open **Connectors** under that assistant’s **Permissions & capabilities** or in **Group details**. The main assistant keeps its existing grants. Bots and groups start with no access. Group reads require permission for both the speaker and the group. Bots and groups have read access only. Disconnecting an account clears its grants.

#### Proactive follow-ups and scheduled reminders

CoBot uses recent conversations, long-term memory and task status to track progress. When a task finishes, runs into a problem or needs your approval, CoBot reports back in the original chat. You can also ask CoBot to remind you about a specific task at a particular time. Automatic wake-ups have a [daily limit](#cobot-scheduling-wake-ups-and-notifications).

In the main assistant’s or a bot’s sidebar, the **Automations** row under **Permissions & capabilities** shows the next run. Expand it to create, edit or pause schedules. Select a schedule name to see its instructions and history. In a group, open **Group details**. All chats support one-time and recurring reminders that deliver the original text. Choose **Generate a briefing** in the main chat or **Read and report** in a direct bot chat to check authorized sources on a schedule. These briefings cannot dispatch project work. For example, enable GitHub for a research bot and ask it to check for DSH bot plugin updates every day at 9 AM and include links. Results appear in that chat. Expand **Routine follow-up** to turn off individual app checks while keeping access for manual queries.

Pausing a schedule leaves the current run in progress. You can stop a bot’s current run or a single automation running on its own in the main chat. Project progress stays in the task center. **Memory settings → Memory service → Organize memory automatically** controls idle extraction and organization for personal, project, bot and group memory. You can read, edit and clear existing memories while paused.

The limits in **Assistant settings → Task limits** apply to the main assistant, bots and groups. Wakeups and autonomous delegations have separate daily limits. All workspaces in a task share its execution rounds. Memory organization uses none of these allowances.

#### External integrations

Authorize apps in **Connections and access → Connected apps**. CoBot checks Feishu messages and GitHub activity, verifies important changes and suggests next steps. Feishu uses the official DSH connector. The built-in GitHub connector uses your local GitHub CLI (`gh`) account. You can add [custom connectors](./src/cobot-connectors.ts) for other systems.

Each routine check looks for Feishu mentions, GitHub review requests and issues involving you in the apps you enabled. CoBot can follow a lead back to its discussion and inspect authorized workspace code. Queries have independent checkpoints and large result sets can take several checks to process. Activity distinguishes skipped checks, searches with no matches and failed reads.

**Background checks are read-only.** To reply to a Feishu message, close a GitHub issue, publish a release or trigger a workflow, enable write access separately for that app and confirm each action in chat.

Once you review the cards for a request, CoBot considers the results together with the original conversation and decides whether to draft a reply or ask for a decision. Drafts stay in CoBot. Automatic follow-ups count toward your daily limit. If you ask a question first, CoBot uses the results already available.

When GitHub returns a run ID, CoBot checks that exact run on subsequent routine checks and watches for issue feedback in the repository for seven days. Verify live behavior separately. If the dispatch has no run ID, check Actions manually.

#### Tasks across workspaces

CoBot uses your goal, workspace permissions and dependencies to decide whether to answer directly, continue an existing task or split the work. When delegating or continuing work, the model chooses which parts each project needs. For example, one session can receive a screenshot and a design brief, while another gets only its review checklist. Project sessions choose how to implement and verify their work.

**CoBot coordinates work across sessions.** It schedules project sessions in different workspaces, uses DSH worktrees for parallel development in the same repository and collects the results. **DSH agent teams coordinate work within a session** using a shared task board.

Ask CoBot, message a bot directly or address one member in a group. A bot can independently split one request into several assignments under a single task, each with its own brief. Sessions can run in parallel across workspaces or in separate worktrees of one repository. Each session can use its own model, reasoning effort and team mode. Unspecified options follow DSH defaults. The bot explains the assignments in the original chat. Select **View task** to see each project session.

**Track progress in a direct bot chat.** Progress and follow-up reports stay linked to your original request. The bot’s updates stay in order. Consecutive tool calls collapse into one row with action counts and indicators for running, failed, interrupted or retried calls. Expand the row to see tool names and outcomes in order. Open an individual call to inspect available redacted arguments, instructions and result excerpts. Parallel project sessions stay separate.

- **View progress.** Check the status under the latest reply. When you change topics, scroll up or have several tasks running, progress is also available above the message box. The sidebar flags tasks waiting for a reply and failed reports. Select **View progress** to open the dispatch trees, starting with tasks that need your input. The status disappears when all tasks end.
- **Send messages anytime.** Background project work leaves the bot free to respond. If the bot is already replying, new messages wait in a local queue. You can withdraw a queued message. When the reply ends, the bot handles the remaining messages in order.
- **Refer to a task or session.** Ask directly or select **Reference task** on an active or completed task in a private chat. To pick one session, expand it in the dispatch tree and select **Reference session**. The reference applies to your next message only. Removing it keeps your draft. Your message tells the bot whether to check progress, continue the work or use the result as a starting point for a separate task. Running sessions keep their current instructions. The bot considers updates at the next follow-up.
- **Answer a question.** Select **Waiting for your reply** in the tree to return to the question in chat, or select **Reply to task** below the question. The composer links your reply to that task. Removing the link keeps your draft.
- **Continue completed work.** Ask in chat, for example, “Make a dark version of that prototype too.” Even while other work runs, the bot can find the earlier result and continue in its original session. It checks workspace access and checkout availability first. The task keeps its remaining automatic execution budget. If you’ve taken over the project session, the bot leaves it alone.
- **Retry a report.** If the project finished but the summary failed, select **Retry report only**. The bot uses existing results without rerunning the project. If the project model ran out of credits, ask the bot to continue once credits are available.
- **Stopping a reply** interrupts the bot’s current response. Assigned work continues in the background. To stop the entire task, select **Stop** next to the progress indicator or **Cancel task** in Task center and confirm. Finish or cancel outstanding work before deleting its original request or conversation.

As results arrive, the bot checks them against your goal and any updates. It can continue a session, assign more checks or verify changes together as soon as their prerequisites are ready. It can wait quietly when there’s nothing to do. Once the work settles, the bot summarizes the results, checks and open issues in the original chat. Automatic follow-ups count toward your daily limit. Additional automatic assignments use the task’s remaining rounds.

In a direct bot chat, you can make a follow-up conditional. For example, “Check the API response format. Only if the fields have changed, update the types and tests in the frontend workspace.” The bot checks the report before assigning the frontend work. It can add work only in workspaces you specified up front that still point to the same directories and remain authorized.

#### Task center

In the DSH workspace sidebar, a gray tree icon follows the timestamp of each delegated session. Hover over the row to see who assigned it. DSH keeps its activity and notification indicators on the left.

Open the task details to see sessions grouped by workspace, including the original directory, worktrees, dependencies and integrations. Expand a session to see its model, reasoning effort and team mode. Selections are marked as pending until the first model request. Older sessions without recorded settings are labeled accordingly. Review results in chat or in the results section of task details.

**You can manage tasks entirely in chat.** Tell CoBot “Test sorting and filtering together. Leave search separate for now.” Ask for progress, stop an assignment or continue work. Say “Show me the sorting changes” to open a diff from chat. Merging, discarding changes and manual cleanup each require your confirmation.

With access to Feishu or GitHub, CoBot can identify items that need your attention. Ordinary notifications stay in chat. CoBot deduplicates updates from the same source and can group related messages and issues. New items await confirmation or follow-up. Recording an item never delegates work or writes to an external app. Try “Remind me tomorrow” or “Track these two together.” You can also ignore an item, mark it as resolved or explicitly ask CoBot to take it on.

The main assistant’s **Task center** includes bot and group tasks. Select a bot or group task to return to its original message and take action there. Conversation overview stays scoped to the open chat.

Open **Task center** at the top of chat to see what needs your attention, what’s in progress and what CoBot is following up on. Each task counts once. Ordinary worktree changes appear in the task details without creating extra to-dos. Search, filter by source, switch to a list or expand the board. Chat and the board share the available space. Drag the divider to resize them or double-click to restore the default split. In narrow windows, Task center fills the chat area and keeps your draft ready when you return.

- Choose **＋ New task**, describe the work and select **Save for later**. You can also tell CoBot “Save a to-do to check the installation guide. Don’t start yet.” The same item is available in chat and on the board.
- **Ask CoBot** to coordinate work across projects and report results in chat. **Open in workspace** fills a new session with an editable draft. Pick a workspace if you have more than one authorized. Edit the instructions or attach files, then send the message to start work. CoBot receives the result. For completed tasks, check the individual results, then continue with CoBot or start new work in a workspace.
- Hover over a card and open **···** to cancel a task. CoBot stops its assignments and keeps existing changes. The task stays under **In progress** while stopping and moves to **Finished** once confirmed. To stop just one assignment, tell the main assistant “Stop search and keep working on sorting and filters.” Pausing an eligible goal lets its current round finish.
- Panel actions leave a short record in chat. Cancelling from the board requires no model call. Next, you can say “Test the two finished changes together.” CoBot can check the retained results and start a separate integration task. The original task stays cancelled and merging still requires your confirmation.
- Open a task link in chat to check sources, progress and changes. **View in chat** takes you to the original message. **Quote in chat** adds a removable task reference to your draft. See the [Activity log](#activity-log-and-troubleshooting) for background checks.
- **Private bot chats.** After delivery, CoBot automatically archives idle sessions created exclusively for that task. Sessions you take over or pin, and those with pending input, stay visible. Archiving hides sessions from the sidebar and preserves the conversation, branches, worktrees and uncommitted changes. The native DSH archive stays unchanged.
- In task details, open **···** to **Archive execution sessions** or **Restore execution sessions**. Private bot tasks are exempt from automatic cleanup after seven days. To remove temporary worktrees and branches, select **Clean up development files** and confirm separately. The menu shows only available actions.
- **Other tasks.** CoBot archives unassigned items **seven days after you ignore or resolve them**. For tasks delegated by the main assistant or a group chat, CoBot checks sessions seven days after delivery and hides eligible sessions that nobody has taken over. Search and restore tasks in chat or under **Archived**.
- Cleanup only removes unchanged or merged temporary worktrees managed by CoBot and temporary branches it can safely delete. CoBot keeps anything it cannot verify for your review. Restoring a session to the sidebar does not recreate removed worktrees or branches.

#### Parallel development with Git worktrees

CoBot schedules parallel tasks within a repository through the native DSH worktree service. Enable the service in DSH and open the root of the Git repository as a workspace. DSH creates and assigns each branch. Describe the changes and acceptance criteria in the brief. If a worker moves off its branch, preserve its edits and bring the intended commits back to the assigned branch before refreshing the review.

- **Choose where edits belong.** Tell the bot if you want edits on the current branch. One assignment can use the original directory at a time. Others can run in parallel in separate worktrees. These start from committed code and omit uncommitted edits in the original directory.
- **Bring changes back.** Tell the bot which result you want to merge. Select **Review task changes** in its reply to inspect the diff and confirm. Select **View local changes** to compare any uncommitted work in the original directory. If the paths are separate and other checks pass, the merge preserves your edits and their staging status. The bot can explain overlapping paths, conflicts or a busy workspace and follow up on checks for open tasks.
- **Dependent tasks** can start from a prerequisite task’s commit and build on its changes.
- **Changes that belong together** can be checked in a fresh worktree. CoBot combines related commits from the same task and workspace. You can also specify the scope in chat, for example “Verify these two changes together.”

The project session chooses checks based on your instructions and the actual changes. For example, when updating README translations, it can compare the steps, terminology and links, then explain why tests don’t apply. If you or the project require tests, merging requires a reported passing run on the current commit. Review the report and diff before approving the merge into the original local branch.

In this example, CoBot tests code changes A and B together and keeps documentation change C separate for review.

<p align="center">
  <a href="./docs/media/readme/en/worktree-integration.drawio.svg">
    <img src="./docs/media/readme/en/worktree-integration.drawio.svg" width="760" alt="CoBot delegates work to three project sessions. A new session tests commits A and B together. After approval, CoBot merges them into the original local branch and keeps C for separate review.">
  </a>
</p>

#### Chat avatars and desktop pet

The chat portrait and desktop pet default to [Whale Girl](./NOTICE.md) (CC BY-NC-SA 4.0, noncommercial use only). The pet starts automatically in the desktop app. Use **Assistant settings → Appearance** to turn it off or switch to Ink Dot or another character. Saved preferences are preserved.

The desktop pet shares CoBot’s conversation, task progress and permissions with the main DSH window. A small label shows activities such as “Checking tasks” and “Reading a file” and turns amber when CoBot needs your approval. Completion alerts appear on the label for three seconds. The label hides when idle and never includes file names, search terms or message text. Use the mini window to receive reminders, continue the conversation and check on tasks. Hover over a source link in a reply or briefing to see the URL, then click to open it.

**Bot and group tasks** also update the pet. Hover to see how many tasks are active or waiting for you. When a task needs your input, runs into a problem or finishes, click its bubble to open the task in the original chat. If several tasks finish close together, select **View latest** on the combined alert to open the most recent one. Clicking the pet itself still opens CoBot’s mini window.

Task bubbles show only the bot’s name and status. Turn off message previews to hide names. To mute one bot, turn off **Desktop pet task alerts** under **Bot settings → Profile**. This also covers tasks the bot takes in groups.

For follow-ups, briefings and progress updates, the model can write a short desktop preview in the same call as the full message. The pet uses a generic alert if the preview is missing, too long or flagged as sensitive. **Others may see previews when you share your screen.** Turn off **Show message previews in bubbles** under **Assistant settings → Appearance** to keep the full messages in chat and show only generic alerts on the desktop.

Use the [`cobot-avatar-creator` skill](./skills/cobot-avatar-creator/SKILL.md) to create chat avatars and desktop pets from reference images. With an image generation tool, you can also start from a text prompt. Import a character pack and switch characters in **Assistant settings → Appearance**. Windows and Linux support is experimental and requires PySide6.

<details>
<summary>Desktop pet setup on Windows and Linux (experimental)</summary>

Install PySide6 in a dedicated Python environment before enabling the pet. Window placement, stacking and click-through depend on the desktop environment. The Qt helper lacks Dictation, speech and automatic full-screen hiding.

Linux

```sh
python3 -m venv ~/.dsh/cobot-pet-venv
~/.dsh/cobot-pet-venv/bin/python3 -m pip install "PySide6-Essentials>=6.8,<7"
```

Windows PowerShell

```powershell
py -3 -m venv "$HOME\.dsh\cobot-pet-venv"
& "$HOME\.dsh\cobot-pet-venv\Scripts\python.exe" -m pip install "PySide6-Essentials>=6.8,<7"
```

</details>

#### Mobile access

Open CoBot in **DSH Desktop**, then go to **CoBot → Connections and access → Mobile access**. Choose a connection method and follow the illustrated steps. Keep DSH and the computer running. All connections start off and require fresh pairing after a restart.

- **Self-hosted relay (development)** connects one phone to one computer per instance. The project operates no public relay and never switches to a public service automatically. Update the desktop plugin, relay and phone client together.
  - **Deploy** — Run `npm run pack:relay` at the repository root to create the relay-only package `cobot-relay-0.1.0.tgz` and the separate PWA package `cobot-web-0.1.0.tgz`. Follow the [relay guide](./relay/README.md) to deploy it with Docker Compose or Node.js. On the desktop, enter the deployment token and a WSS URL with your domain or public IPv4 address and the path `/v1/link`.
  - **Connect** — On your phone, open the independently hosted trusted HTTPS app. You can add it to your Home Screen before pairing. Scan the code inside the page, take a photo or paste the one-time pairing text. You can also scan in the [CoBot app](./mobile/README.md). Messages are end-to-end encrypted. When using the web client, you must also trust the server that supplies its code.
- **LAN over HTTPS** works on a shared, trusted network. Check the suggested address and start LAN access. CoBot manages certificates locally and shows the first pairing code automatically. Advanced settings let you change the address or supply an existing PEM certificate chain and key.
  - **First connection** — Expand the setup guide, show the public `.cer` file in the file manager and transfer it to the phone using AirDrop or USB. Verify its source and SHA-256 fingerprint before following the instructions to install and trust it. A trusted root affects the phone's system trust. Only trust a computer you manage and remove the root when you stop using CoBot. Never share private keys or bypass certificate warnings.
  - **Later connections** — Scan directly while the same root remains trusted. Restart LAN access if the computer's IP changes. Verify the new root when changing DSH profiles or replacing an expired root.
- **Temporary public access on macOS** requires a recent [cloudflared installation](https://developers.cloudflare.com/tunnel/downloads/) in `/opt/homebrew/bin` or `/usr/local/bin`. Confirm each time you start it. **Cloudflare processes pages, credentials and chat content.** Keep this off for confidential workspaces. The [Quick Tunnel](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/) address expires when the tunnel closes.

For LAN or temporary public access, scan with your phone's camera to open the browser. All web clients work without an Expo server. With global CoBot access, the phone opens **Chats**. Use **Tasks** to filter by source or jump back to a conversation. **Workspaces** lists shared projects. **Me** shows connection details, pending task counts, token usage and display preferences.

**iPhone Home Screen** — Add the LAN page or your independently hosted web app to your Home Screen. The app pairs separately from Safari. Open the icon, select **Create pairing code** on the computer and choose one of these options.

- Tap **Scan pairing code** and point the camera at the QR code on your computer.
- If the live scan stalls, tap **Scan a photo** and take a picture of the code with the system camera. The browser reads the photo locally. CoBot never uploads it, but iOS may keep a copy in Photos.
- To skip the camera on LAN, select **Show pairing link** → **Copy link** on the computer, then tap **Paste pairing link** on your phone. For the relay, copy the one-time pairing text from your computer and tap **Paste pairing text** on your phone. Transfer invitations only between your own devices and check where clipboard sync or history might save them.

The QR code and its matching link or text share a single-use invitation, valid for up to 90 seconds. Select **Create pairing code** if the code is missing or expired. Check that the address on your phone matches the one on your computer, then tap **Request access** or **Confirm and request access** on the relay page.

**After unlocking** — Return to the same tab or Home Screen app after locking the phone or briefly losing network access. It reconnects automatically while the grant is valid. Keep the computer connected to your relay. If that link drops, reconnect on the desktop and pair again.

Pair again if you disconnect, lose the tab session, restart DSH or lose access after a permissions change. LAN reuses its port when possible. Add a new icon if the computer’s IP changes. Temporary tunnel URLs change between launches.

Enter the six digits from your phone on the computer. Each pairing starts with **View CoBot**, which includes up to 24 recent chat messages and 30 recent tasks in the current CoBot session. These can span projects. **Chat with CoBot** adds permission to message the main assistant. **Bots and groups** also shares workspaces, task sources and team chats, and lets the phone create bots and groups. Choose **Custom permissions** for individual grants or selected workspaces. After pairing, select the shield next to a phone under **Authorized devices** to inspect its permissions.

- **Workspaces** shares project names, CoBot topics and up to 100 main assistant tasks, prioritizing active work, plus the latest 20 visible archives. Each workspace shows its own progress on shared tasks. CoBot topics still share the assistant’s context.
- **Share bots and group chats** requires global CoBot access and workspace sharing. It includes team chats and read-only task summaries with links to their sources. Enabling **Send messages to CoBot** also allows sending team messages and creating bots and groups from the plus menu in Chats. New bots have no workspace access unless you select shared workspaces during creation.
- **Share DSH sessions** requires workspace sharing. Open **Workspaces → project → DSH sessions** to read up to 24 recent text messages from an existing conversation. A separate **Send messages to original DSH sessions** grant lets you reply in the original context.
- **Statistics** shares the workspace count and daily token usage for the last seven days in the computer’s time zone. Totals include all topics in the current session, follow-ups and compaction. They exclude delegated project work.

**Selected workspaces** lets you share only the projects and individual DSH sessions checked on the desktop. The phone opens Workspaces and omits global CoBot messages, avatar, usage and task summaries. Session text can still refer to other projects. Future sessions are excluded.

**Actions** require separate grants for sending to CoBot, replying in DSH, stopping a CoBot reply and cancelling a task. The relay allows only the first two. Sending to sessions already running with full access requires an additional opt-in. Desktop DSH retains control of tool and file access. Prompts may incur fees or trigger tools and delegation.

**Remembered devices** on the relay require opt-in on both ends and a macOS or Linux desktop. For 30 days, select the phone on the computer and the computer on the phone to skip the QR scan. Check a fresh six-digit code and approve each new grant. **Mobile access** lists the last 200 access events and lets you revoke an active grant or forget a device.

All three methods have no idle timeout or fixed duration. To disconnect one phone, open **Me**, tap the computer name and choose **Disconnect**. You can also select **Disconnect** next to the phone on the desktop. This ends a relay link. LAN and public access stay open for other devices, so select **Close access** on the computer when you finish.

If a phone is lost or you notice unexpected activity, choose **Close all mobile access** on the computer, forget any lost device and check the chat, tasks and schedules. Work already accepted by DSH can continue. See [security and privacy](./SECURITY.md#mobile-access).

### Memory system

#### Personal and project memory

- **Personal memory** carries communication preferences, work habits and general review criteria across projects.
- **Project memory** stores development conventions, technical decisions and verification results for each project. Linked worktrees in the same Git repository share project memory.

While background processing is still underway, a new chat can use [references to recent sessions](#how-new-chats-pick-up-where-you-left-off) to look up earlier discussions, command errors and test results.

#### Managing memory and tracing sources

DSH CoBot organizes local Markdown files in a directory tree. It periodically extracts useful information from new conversations, updates the main summaries and archives session summaries for duplicate or completed work. A new session automatically loads up to about 2,500 tokens each from the personal and project summaries. For more detail, the assistant searches notes, session summaries and original records on demand. Keyword searches with `memory_search` also cover the current `SUMMARY.md` and prioritize individual records with precise sources.

The **Memory receipt** shows which records the assistant read or wrote. You can follow a conclusion from a summary back to the original chat and tool output. In the **Memory library**, you can review suggested preferences, correct records, restore an earlier version of a personal or project summary, and [forget information by source or description](#archiving-correcting-and-forgetting).

#### Read memory from an MCP client

Other local AI clients can use [MCP stdio](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#stdio) for read-only access to personal memory or a single project. When you first enable the service, no client has access until you grant it.

<details>
<summary>Connect a local client, check permissions and explore the available tools</summary>

1. Keep DSH running. The client needs Node.js 22.18 or later on its path.
2. Open **CoBot → Connections and access → Read-only MCP** and turn on **Enable local MCP**.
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

Turn on **Enable skill learning** in **Memory settings → Skill learning**, then open **Workspace → Skills** on desktop.

- **Create a skill.** Choose personal skills or a project, click **New skill**, and enter a name, when to use it and the steps. For example, use `release-check` for release reviews and ask the bot to check test results, list open issues and recommend whether to ship. Saving a skill you wrote confirms it.
- **Learn from a conversation.** Ask the assistant in a project session to turn a completed workflow into a skill. CoBot can also draft suggestions from recurring tasks. Review and approve drafts before use. During the first review, you can remove project-specific details and save a personal skill for reuse across projects.
- **Assign skills to a bot.** In a private chat, open **Permissions & capabilities → Skills**, select skills and save. Bots start with none selected. Choose automatic personal skills or automatic skills from authorized workspaces. The bot matches the request to the descriptions and loads relevant steps as needed. In groups, a project skill requires a file reference from that project in the current message. Skills grant no additional tool permissions.

### Logs and usage

#### Activity log and troubleshooting

Open **Activity and usage → Activity log** to filter model calls by assistant, conversation and date. Expand an activity to inspect individual calls, duration and usage. Choose **Memory and operations** to see how the plugin processes memory, delegates tasks and follows up on work. Even when CoBot sends no notification, you can check which apps it queried, whether each query succeeded and whether the results were truncated.

On the activity log page, open **Log settings** and turn **Log activity** on or off. When recording is off, background tasks and token tracking continue. The log retains entries from today and the previous 29 days, based on local time.

Open a failed memory task to see the known cause, the provider and model attempted, and the retry plan. The log keeps error categories and omits raw provider errors and credentials. Temporary failures such as timeouts retry automatically. Missing provider setup, expired sign-in, insufficient permissions or an unavailable model pause automatic retries for the affected task. After fixing the issue, select **Retry** in the **Memory library**. Changing the memory model or getting a successful reply from the same provider and model can also resume processing.

#### Token usage

Open **Activity and usage → Token usage** to group usage by assistant, purpose, conversation or task. Select a bar to narrow the time range. Open related activity to keep the same filters in the log.

Overview and Token usage count reported input and output for assistant calls, standalone memory upkeep and delegated project work. System covers group coordination. Replies count towards the assistant that made the call. Calls without reports only affect call counts. The cache rate uses known input tokens, including confirmed zero hits. Earlier aggregates with no reliable owner appear under Unassigned.

<p align="center">
  <a href="./docs/media/readme/en/token-usage.png">
    <img src="./docs/media/readme/en/token-usage.png" width="640" alt="The Token usage panel shows seven days of memory and assistant usage, the input cache hit rate and the share of tokens used for project memory input, maintenance, follow-ups, chat and compaction.">
  </a><br>
  <sub>Project memory estimates and diagnostics (sample data)</sub>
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
    <img src="./docs/media/readme/en/architecture.drawio.svg" width="800" alt="DSH CoBot architecture. Authorized local MCP clients have read-only access to memory. CoBot checks connected apps, delegates work and reports progress. Project sessions draft skills and load approved instructions on demand.">
  </a>
</p>

### Local storage and incremental updates

**The plugin stores summaries, source records and job progress separately.** You can read and move the memory files directly and trace key conclusions back to the original records. There is no separate database or vector search service to deploy.

| Location | Contents | How the plugin uses them |
| --- | --- | --- |
| `SUMMARY.md` | Personal or project summary | Carries common conventions and key conclusions into new chats. |
| `notes/`, `sessions/` | Notes and session summaries with source references | Preserves corrections, exceptions and verification steps for later searches or for rebuilding the main summary. |
| `skills/`, `skill-drafts/`, `skill-history/` | Approved skills, drafts and earlier versions | Stores project and personal workflows for review and restoration. |
| `crew/<room ID>.md` | Long-term memory for one bot conversation or group | Supplies notes to that conversation only. |
| `state.sqlite` | Bot profiles and private and group messages, project bindings, session index, job progress, skill approvals and MCP credentials | Restores conversations and progress after a restart and checks skill versions and access. |
| DSH session logs | Original conversations, tool calls and results | Checks exact wording, commands and errors when permissions allow. |

Under `cobot/` in the current profile, project skills live in `projects/<project-id>/skills/<name>/SKILL.md` and personal skills in `global/skills/<name>/SKILL.md`. Editing an approved file directly requires a new review. Copying the file alone does not transfer its approval.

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
| DSH restart | The plugin resumes extraction, review and cleanup from saved progress. CoBot reopens its chat by session ID and rechecks permissions. |
| Lost index | The plugin rebuilds entries only for turns covered by existing session summaries and verified against DSH logs. Conversations from periods when memory was off stay out of the index. |

### Archiving, correcting and forgetting

| Action | Effect on future chats |
| --- | --- |
| Archive | Hide session summaries for duplicates or completed work from the default list. The files and their sources remain searchable. |
| Correct | A new correction note can take effect immediately. You can still trace the earlier record. |
| Exclude from memory | The plugin blocks the specified turns and skips them during future extraction and memory searches. |
| Forget | The plugin blocks the sources it identifies, removes related records and copies from those sources, clears affected summary snapshots and rebuilds summaries as needed. |

**While the plugin processes a request to forget information, it pauses reads from the affected memory.** A search by description covers only personal memory and the current project. The plugin blocks copies from the same sources in other projects and removes them once it has access. Records from independent sources may still mention the same information.

### CoBot scheduling, wake-ups and notifications

Each DSH profile has one long-lived CoBot chat. CoBot uses personal memory and information from authorized projects to break down a task. Each project session receives only the instructions relevant to its workspace.

One assignment can occupy the original directory at a time. Parallel worktrees start from the same commit by default. If one task depends on another, it can start from the earlier task’s commit. The combined result must include every selected commit. Once you approve the merge, the plugin rechecks the branch and workspace. It fast-forwards the original local branch only to the exact commit covered by the report.

**Project events can wake CoBot before the next routine check.** When multiple assignments finish, the model uses authorized project reports to summarize the results in the original chat. The plugin records each report independently, so you can still see results, failures and requests for approval if the model cannot produce a summary.

<p align="center">
  <a href="./docs/media/readme/en/cobot-scheduling.drawio.svg">
    <img src="./docs/media/readme/en/cobot-scheduling.drawio.svg" width="760" alt="Project events can trigger reports or wake CoBot to verify progress. Idle checks end locally. Automatic skill drafts trigger review reminders without waking the model.">
  </a>
</p>

- **Routine checks run hourly by default.** If no tasks or plans need follow-up and no connectors are enabled, the check ends locally without calling a model or using a wake-up credit. With connectors enabled, checks can consume tokens even when CoBot sends no notification.
- **The plugin checks for duplicate assignments and notifications separately.** It stores assignment status in SQLite and checks the original project session if delivery is uncertain. It identifies duplicate task reports by session and status version, and duplicate reminders by schedule and due time.
- **CoBot sends one reminder per automatic skill draft.** Before sending it, CoBot checks permissions and makes sure the draft still needs review. The desktop pet, if enabled, only announces that a draft is ready. Approving or dismissing it clears the suggestion from chat and Task center.
- **Automatic wake-ups have a daily limit.** CoBot delivers reminders at the scheduled time. Delivering a reminder on its own uses no model call or wake-up credit.

### Data and privacy

- **Local memory** is separate for each DSH profile. The default desktop directory is `~/.dsh/profiles/desktop/cobot/`. Git worktrees share project memory through their common Git directory. After you clone a repository again, the plugin can reconnect it to existing memory if its remote URL matches exactly one project.
- **Project memory and CoBot access have separate controls.** Choose which projects use memory under **Memory settings → Workspace memory**. Grant each assistant workspace access under **Assistant settings → Assistants and access**. In workspaces it can access, CoBot can read files, review related chats and automatically delegate tasks. Tasks running in the original checkout can edit files there, subject to DSH sandbox and approval rules.
- **MCP has independent grants.** Linked worktrees share project memory. Give configurations only to trusted clients, since they may send query results to their own models.
- **Memory extraction** uses the original chat’s model by default. In groups, the first responder supplies the model for each owner message, even if several bots reply. Auto-organization covers new, answered text messages while enabled. It skips images, file references, dispatches and scheduled work. You can choose a separate memory model in **Memory settings → Memory service**. Unless you authorize cross-provider processing, chats from other providers keep their original model for extraction. Switching CoBot’s chat model leaves extraction for existing chats unchanged.
- **Results from connected apps** enter the CoBot chat and go to the selected model. The plugin skips automatic memory extraction for any turn that reads from multiple workspaces or queries an external system.
- **Forgetting** removes the records managed by the plugin and any skills, drafts and revisions linked to the source. Original DSH logs, exported files, results already saved by external clients and content already sent to models are outside this cleanup. See [Security and privacy](./SECURITY.md).

## Development and contributions

### Contributing code

Contributions to the memory system and CoBot assistant are welcome, as are connectors for other systems. The project code is available under the [MIT license](./LICENSE).

[Development guide](./docs/development/README.md) · [Architecture (Chinese)](./docs/architecture.zh-CN.md) · [Evaluation methods (Chinese)](./docs/benchmark.zh-CN.md)

### Contributing desktop pets

We welcome original character packs and packs you have permission to distribute publicly. Each character needs a chat portrait and a desktop pet. Expressions and animations are optional.

[Character pack creation guide](./skills/cobot-avatar-creator/SKILL.md) · [Ink Dot example](./avatars/inkdot/) · [Artwork credits and license (Chinese)](./NOTICE.md)
