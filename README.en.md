<h1 align="center">
  <img src="./client/cobot-icon.svg" width="80" alt=""><br>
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
  <a href="#feature-overview">Overview</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#features">Features</a> ·
  <a href="#contributing">Contributing</a>
</p>

DSH CoBot is a **personal assistant plugin** for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH). It supports long-term memory, multi-bot collaboration, task orchestration and scheduling, proactive task follow-up, and remote control from your phone.

<p align="center">
  <a href="./docs/media/readme/en/cobot-overview.png">
    <img src="./docs/media/readme/en/cobot-overview.png" width="960" alt="In this example, CoBot builds CSV export for orders across two workspaces. The desktop pet signals completion. The user checks the test results on their phone and asks for a sample row.">
  </a><br>
  <sub>Start a task on your computer. When your <a href="#chat-avatars-and-desktop-pet">desktop pet</a> alerts you, follow up <a href="#mobile-access">on your phone</a>.</sub>
</p>

DSH supports Git worktrees, parallel development across workspaces, agent teams, and connectors. The hard part is deciding how to combine these capabilities for a given task. An expensive model can drive up costs on routine work, while a less capable one can lead to rework on complex tasks. When dependencies are unclear, it’s easy to run tasks one after another even when they could run in parallel.

**Large language models are good at breaking down work, identifying dependencies, and matching each task to a suitable model.** That’s why CoBot adds an [AI scheduling layer](#dispatch-architecture) to DSH. Tell CoBot your goal and acceptance criteria. It chooses models based on task complexity and your [dispatch preferences](#dispatch-preferences), runs independent tasks in parallel, and uses the results to decide what to do next. The aim is to save time and tokens while maintaining quality.

CoBot’s [long-term memory](#long-term-memory-and-skills) draws on [Claude Code’s auto memory design](https://code.claude.com/docs/en/memory#auto-memory). It stores project conventions and past decisions in a hierarchy of local Markdown files. CoBot builds on this design with **automatic consolidation, summary length limits, and source tracing**. New sessions look up details only when needed to keep token use low and provide relevant memories you can trace back to their sources.

With your permission, CoBot also uses connectors and other tools to [track changes in external systems](#external-integrations), such as new Feishu messages and updates to GitHub issues. Whether you start a new session or [take over from your phone](#mobile-access), you can pick up where you left off without having to explain the project or recap recent progress.

From your initial request through release, CoBot tracks progress, sends updates, and flags decisions that need your attention.

<!-- Add the Bilibili demo thumbnail and video link here after publication. -->

## Feature overview

- **[Native DSH scheduling](#dispatch-architecture)** — Schedule sessions by dependency, [run tasks in parallel across workspaces](#cross-workspace-scheduling), isolate changes in Git worktrees and use agent teams within a session.
- **[Dispatch preferences](#dispatch-preferences)** — Choose Economy, Smart or Quality for each bot. Limit the available models or pick a fixed model for new project sessions.
- **[Progress reports](#dispatch-architecture)** — Get alerts when work is blocked and a summary of changes, tests and open issues in the original chat.
- **[Task center](#task-center)** — See tasks that need your attention across assistants and groups. Follow a source link back to the original message.
- **[Task handoff](#task-center)** — Turn a DSH session into a to-do with the goal, previous attempts and next steps. Resume with another assistant or workspace.
- **[Cross-session memory](#memory-architecture)** — Carry personal preferences and project conventions into new sessions. Look up original records on demand to save tokens.
- **[Skill library](#skill-library)** — Find, add or teach workflows. Choose skills for the main assistant and each bot separately.
- **[Custom bots](#bots-and-group-chats)** — Give each bot a role, model, skills and permissions. Each private chat has its own memory.
- **[Group chats](#bots-and-group-chats)** — Each member decides whether to speak. Mention one bot to assign work and get the results in the group.
- **[Connected apps](#external-integrations)** — Cross-check Feishu messages against GitHub issues and pull requests to verify progress and identify next steps.
- **[Reminders and briefings](#proactive-follow-ups-and-scheduled-reminders)** — Deliver simple reminders without a model call. Schedule briefings that cite sources you’ve authorized.
- **[Mobile access](#mobile-access)** — Check progress, assign work or resume DSH sessions from your phone within the permissions you grant.
- **[Desktop pet](#chat-avatars-and-desktop-pet)** — Click the pet to open a mini chat window or a task bubble to jump to the original bot or group chat.

## Quick start

1. In DSH Desktop, open **Plugins → Add plugin**.
2. Enter `dsh-cobot`, choose **Official npm registry** and select **Install**.
3. Select **Enable now** and follow the prompt to restart DSH Desktop.

<details>
<summary>Install with the DSH Desktop CLI</summary>

Launch DSH Desktop once, then quit it completely. Run the following command with the [CLI bundled with DSH Desktop](https://github.com/deepseek-ai/deepseek-harness/blob/master/apps/desktop/README.md), then reopen DSH.

```sh
dsh plugin --profile desktop add dsh-cobot --registry=https://registry.npmjs.org
```

On macOS, if your shell can’t find the bundled `dsh`, run this command in the same terminal before installing.

```sh
export PATH="/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin:$PATH"
```

</details>

<details>
<summary>Install the current branch from source (some features may not be on npm yet)</summary>

Use **Node.js 22.18 or later**. Launch DSH Desktop at least once, then quit it completely. From the repository root, run these commands in Bash or Zsh to install the plugin into the `desktop` profile with the bundled `dsh` CLI.

```sh
dir="${DSH_HOME:-$HOME/.dsh}/local-packages/$(date +%Y%m%d-%H%M%S)"
npm ci &&
  mkdir -p "$dir" &&
  archive=$(npm pack --silent --foreground-scripts=false --pack-destination "$dir") &&
  dsh plugin --profile desktop add --offline "$dir/$archive"
```

Reopen DSH. Keep the generated `.tgz` file in place because the desktop profile references it. See the [development guide](./docs/development/README.md) for environment details.

When developing inside DSH, follow the host's instructions for using the plugin manager. Check which package the target profile references, then reload and verify the change. Replacing only the installed client files gives you a temporary preview that a reinstall can overwrite.

</details>

## Architecture

<p align="center">
  <a href="./docs/media/readme/en/architecture.drawio.svg">
    <img src="./docs/media/readme/en/architecture.drawio.svg" width="680" alt="CoBot uses long-term memory and information from authorized apps to delegate tasks to DSH project sessions across workspaces, track progress and summarize results.">
  </a>
</p>

### Dispatch architecture

**CoBot schedules work in native DSH project sessions.** A single task can run across several workspaces in parallel. With **Auto-select**, the assistant picks a model for each new session based on the work and the assigned bot’s [dispatch preference](#dispatch-preferences). Resuming a session keeps its original model.

<p align="center">
  <a href="./docs/media/readme/en/native-scheduling.svg">
    <img src="./docs/media/readme/en/native-scheduling.svg" width="680" alt="Each bot can use Economy, Smart or Quality. CoBot selects models for new sessions and schedules native DSH project sessions across workspaces in dependency order. Sessions can use multi-turn goals, agent teams and Git worktrees, then report results to CoBot.">
  </a>
</p>

**The model combines native DSH capabilities as needed.** It breaks down the task and identifies dependencies. Before delegating, CoBot checks permissions, working directories and the remaining execution rounds. A session can pursue a goal over several rounds, divide work among an agent team or use Git worktrees to isolate parallel changes. Every session uses DSH’s tools, sandbox and approval process. You can check progress or take over at any time.

**Each session reports its results separately.** CoBot checks the results against your acceptance criteria and decides whether to resume a session or assign more work. Even if the final summary fails, you can still review each session’s changes and test results.

CoBot saves task progress in SQLite and checks the original sessions after a restart to avoid assigning the same work twice. It checks status when a project session ends and every 10 seconds. The main assistant also runs an hourly check by default. If nothing needs follow-up and automatic app checks are off, it skips the model call.

### Memory architecture

**New sessions start with key decisions and look up details as needed.** CoBot organizes new conversations into local Markdown files. There’s no vector database to deploy. Each new session automatically loads a personal summary and a project summary, each capped at about 2,500 tokens. Even before the summaries update, the assistant can use fresh notes and references to recent sessions. When you explicitly change an existing default, the assistant can save the correction immediately. One-time exceptions leave the default in place.

<p align="center">
  <a href="./docs/media/readme/en/memory-flow.drawio.svg">
    <img src="./docs/media/readme/en/memory-flow.drawio.svg" width="680" alt="Notes and session summaries feed into the main summaries. New sessions can also use pending notes and recent references. Local MCP clients can query only the summaries and notes you authorize.">
  </a>
</p>

[Task wake-up flow](./docs/media/readme/en/cobot-scheduling.drawio.svg) · [Architecture guide (Chinese)](./docs/architecture.zh-CN.md)

## Features

### Cross-workspace scheduling

- **Conditional tasks.** In a private bot chat, try “Check the backend registration API first. Only if the response fields have changed, update the types and tests in the frontend workspace.” The bot checks the result before deciding whether to assign work to the frontend workspace you specified and authorized.
- **Separate worktrees.** Enable the worktree service in DSH and open the root of a Git repository as a workspace. New worktrees start from committed code by default. You can also start from a previous task’s commit. If you choose the original directory, the session can edit your current files directly.
- **Selective integration.** Test commits from the same task and workspace together in a fresh worktree. Try “Test sorting and filtering together. Leave search separate for now.” Review the diff and decide whether to merge into the original local branch. [See a worktree example](./docs/media/readme/en/worktree-integration.drawio.svg)

### Dispatch preferences

In a private chat with the main assistant or a bot, open **Conversation overview** and click the gear next to **Dispatch tree**. The default setting, **Auto-select**, uses the bot’s **Dispatch preference** to choose a model for each new project session.

- **Economy** favors lower-cost models that meet the task’s requirements.
- **Smart** (default) chooses a model based on the task and results so far.
- **Quality** prioritizes the outcome and may use a more expensive model.

Expand **Available models** to narrow the selection. All models are selected by default. Choose **Fixed model** to use the same model for every new session. CoBot shows an error if that model is unavailable. **Restore defaults** switches back to Smart and selects all models.

The assistant chooses the reasoning effort for each task. In group chats, the assigned bot’s settings apply. These preferences leave the chat model and existing sessions unchanged.

### Bots and group chats

Click **＋** next to **CoBot assistant** to create a bot or group chat. Give each bot its own role, model, reasoning effort, skills and permissions. Private and group chats keep separate memories. Group members can’t see each other’s private chats.

To share your current profile with one bot, open **Bot settings → Bot memory → Read personal memory** on desktop. This is off by default. In private chats, the bot’s model can read your personal summary and recent notes awaiting consolidation. Access is read-only and excludes group chats. You can still give the bot a local preference such as “Call me Alex only in this chat.”

Messages without an @mention, such as “Hi everyone,” go to every member whose model can process them. Each member decides whether to reply based on their personality, role, interests and the group conversation. Even members who stay quiet use tokens.

To share a group update without calling any models, select **Post only** in the desktop or phone composer. The message stays in the group history, even if it contains @mentions. The next message returns to normal after a successful send.

For individual replies, try “@all Please introduce yourselves” or mention a few members by name. To have one member lead and consult others, try “@QA Ask our analyst to check the error rate, then tell me if we can launch.” To assign project work, mention exactly one member.

On desktop, you can send updates while the main assistant is working. It reads them at the next step. In bot and group chats, new messages and forwards wait for the current reply to finish. Pending messages appear at the bottom of the chat. Select **Withdraw** to cancel an individual message before processing starts.

Before deleting a bot, remove it from all groups and settle outstanding tasks. The confirmation shows counts for messages, automations, tasks, DSH sessions and temporary worktrees. Deletion clears the bot’s private memory, grants and finished task records. CoBot also reclaims dedicated execution sessions, worktrees and branches when it can verify ownership and safety. **Project sessions stay in DSH by default.** Select the checkbox to delete eligible project sessions too. Group history, shared files and unmerged changes are preserved.

Open **… → Bot cleanup** on the main assistant to check results and review resources left by past deletions. Failed operations retry automatically. You can also retry them manually.

### Task center

Open **Task center** at the top of the main assistant’s chat to see tasks from all conversations under **Needs your attention**, **In progress** and **Following up**. Select a source to return to the original message. Expand the **Dispatch tree** to review branches, dependencies and results by **task → workspace → session**.

- **Hand off a task.** In the upper-right corner of a DSH session, select **… → Hand off task**. The model summarizes the goal, what you’ve tried, the results and next steps in a to-do under **Needs your attention**. Select **View task** to review the summary or reopen the original session. Work starts only when you delegate it.
- **Delegate task** lets you choose an assistant and workspace. A handoff defaults to the original workspace. Choose another workspace the assistant can access or leave the choice to the assistant. Only the task description goes to the new workspace. Uncommitted changes stay in the original one. If you choose a bot, follow progress and results in its private chat.
- **Save for later** adds a new task to your list without starting it. To edit the instructions or add attachments first, choose **Draft in workspace**, review the draft in a new session and send it when ready.
- **Continue the work.** Use **Reference task** or **Reference session** in a private bot chat to add instructions.
- **View results.** In a private bot chat, a single project can deliver its final answer directly. If a report encounters a temporary error, the bot retries once and shows available project replies if the retry fails. You can also say “Summarize the existing results again.”
- **Approvals.** When a project requests permission, review the DSH card above the composer in the chat where you started the task. Choose **Allow once** or **Reject**. If only a session link appears, open it to review the request in DSH.
- **Stop work.** Stopping a reply interrupts only the current response. Choose **Cancel task** to stop the whole task and keep the changes already made.

### External integrations

Enable Feishu or GitHub under **Bot → Connected apps**. Feishu uses the official DSH connector. GitHub uses the account signed in to your local GitHub CLI (`gh`).

CoBot can cross-check Feishu messages that mention you against GitHub issues and pull requests, verify progress and suggest to-dos. Work starts once you confirm the assignment. **Background checks are read-only.** To reply in Feishu, close an issue, publish a release or trigger a workflow, grant the main assistant write access separately and confirm each action.

### Proactive follow-ups and scheduled reminders

Manage schedules under **Conversation overview → Permissions & capabilities → Automations**. In a group chat, start from **Group details**.

- **Reminders** deliver your exact message without a model call. Try “Remind me on Friday at 4 p.m. to check the registration list.”
- **Scheduled briefings** can use sources the assistant has permission to read when the briefing runs. In a private chat with the main assistant or a bot, try “Every day at 9 a.m., list the pull requests waiting for my review. Include links and test status.”

Adjust the limits under **Assistant settings → Task limits**. By default, CoBot allows 24 automatic wake-ups and 24 autonomous delegations per day, counted separately. All project sessions for a task share a default budget of 12 execution rounds.

### Long-term memory and skills

- **Personal memory** carries preferences across projects. **Project memory** captures technical decisions and verification results. Linked worktrees of the same repository share project memory.
- **Memory library** lets you trace a memory receipt back to its source, correct records, restore summaries or forget specific entries. Under **Memory → Memory settings → Memory service**, you can toggle **Organize memory automatically** and choose a memory model.
- **Read-only MCP** lets other local AI clients query the summaries and notes you authorize. Under **Connections and access → Read-only MCP**, grant access to each source and copy the configuration. Keep it private because it contains credentials. [Setup guide (Chinese)](./docs/architecture.zh-CN.md#本机只读-mcp)

#### Skill library

Open **Bot → Skill library** to search across your personal skills and all visible projects. Filter by source or workspace. The built-in commands `/cobot-avatar-creator` and `/cobot-relay-deploy` create an avatar and desktop pet or deploy a mobile relay. Enter either command on the first line of a local DSH workspace chat.

Click **＋ Add skill**. Skills default to your personal library. To save skills to a project, select its workspace in the library first.

- In the native DSH desktop window, **Local skills** shows skills in common folders. Search, preview and select several at once. Choose a workspace to include project skills. To use another folder, choose **From file → Link folder** and select the folder containing `SKILL.md`.
- A **Local link** uses the original folder. Supporting files such as `references/` are read on demand. Only link folders you trust. Changes take effect on next use. If the file moves or the skill name changes, restore the original path and name to resume use. Unlinking removes all assistant assignments and leaves the files intact.

- **From file** with a single `SKILL.md`, a public **GitHub** file link, a folder selected in a browser, or a standalone DSH Markdown file imports text only. CoBot stores these editable copies and skills you **Create manually** independently.

Skill files can be up to 64 KiB, with up to 1,024 characters in the description and 32,000 in the body. Existing skills and drafts with the same name are preserved.

Deleting a copy from **My skills** also deletes its draft, history and assistant assignments. The original files and chats remain. To switch an existing copy to a link, check the original folder and export any local edits first. Then delete the copy, link the folder and assign it again.

- **Assign skills.** New skills start unassigned. Select the main assistant or a bot under **Assistant settings → Assistants and access**. Open **Permissions & capabilities → Skills**, check the skills and save. Set personal and project skills to **Automatic** first. Project skills also require a separate grant for that workspace. To use a manual skill in a DSH project chat, enter its full command on the first line, such as `/cobot-learned-release-check`.
- **Teach a workflow.** Skill learning is off by default. Turn it on and ask “Learn this workflow as a skill” after a task such as a pre-release check. CoBot can also draft recurring workflows for your review. [See a draft skill](./docs/media/readme/en/skill-suggestion.png)

Turning off learning pauses drafting and reminders only. You can still manage and use saved skills while the relevant memory is enabled and their sources remain accessible. Built-in skills work independently of memory and skill learning.

### Chat avatars and desktop pet

Click the desktop pet to open a mini chat window. Click a bot or group task bubble to return to the original conversation. When sharing your screen, turn off **Show message previews in bubbles** under **Assistant settings → Appearance**. Desktop pet support on Windows and Linux is experimental and requires PySide6.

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

### Mobile access

CoBot offers three ways to connect. Use **LAN over HTTPS** on the same trusted network. To connect across networks, choose a [**self-hosted relay**](./relay/README.md) or **temporary public access (macOS only)**. With a self-hosted relay, messages between your phone and computer are **end-to-end encrypted**. The relay server can’t read their contents.

<p align="center">
  <a href="./docs/media/readme/en/mobile-access.svg">
    <img src="./docs/media/readme/en/mobile-access.svg" width="680" alt="Connect directly over HTTPS on a trusted local network, use a self-hosted relay with end-to-end encryption across networks, or try a temporary Cloudflare tunnel. Scan the QR code on your phone, then verify the six-digit code and permissions on your computer.">
  </a>
</p>

**Deploy your own relay in one step.** In a local DSH workspace chat, enter [`/cobot-relay-deploy`](./skills/cobot-relay-deploy/SKILL.md). Provide your server’s SSH alias and public address when prompted. The bundled skill checks the environment, deploys the relay and verifies the connection. The native app needs only a relay server. The web client also requires a separate, trusted web server.

Keep your computer and DSH Desktop running. Open **Connections and access → Mobile access → Connections**. If you’ve configured a relay, the desktop selects it first and shows its saved address. Verify the address before clicking **Connect and pair**. This sends the deployment token to that address and displays a QR code once connected. Manual entry requires separate confirmation before sending the token. Temporary public access requires your consent each time.

Scan the QR code with your phone. On your computer, enter the six-digit code shown on your phone. **Access starts only after you approve.** The desktop preselects all standard permissions available for this connection, which may include sending messages and managing tasks. Choose **Switch to view only** to disable writes while keeping the selected data visible. Use **Edit permissions** to share less or limit access to specific workspaces and sessions. Sending to sessions in full-access mode and remembering a device each require a separate opt-in. Close the endpoint on your computer when you’re done.

**View CoBot assignments on your phone.** During pairing, select **Share CoBot-assigned sessions (read-only)** on the computer. Existing DSH session grants still cover ordinary sessions only. Pair again to expand access. On your phone, expand a project under **Workspaces** to see shared assignments, including sessions in the project’s Git worktrees. Select **Show archived** to include archived assignments.

**Optional 30-day access for the relay web app.** With a saved relay configuration on macOS or Linux, the phone can request automatic access. If you explicitly approve it on the desktop, the same permissions can carry over when you reopen the page or restart DSH, provided the configuration and access policy still match. Remembering only a phone’s identity skips the QR scan and still requires approval for each new session. Closing the endpoint, signing out while connected or revoking access cancels automatic access. See [requirements and risks](./SECURITY.md#mobile-access).

**While reconnecting**, your phone can show a read-only copy of the last chat list. The desktop refreshes it after reconnecting. Only the relay web app with automatic access saves an encrypted copy across visits. It excludes message text and expires after 24 hours or when access expires, whichever comes first. [See what the phone saves and how to clear it.](./SECURITY.md#mobile-access)

**While away**, you can adjust sleep settings under **Connections and access → Mobile access → Power and sleep**. Once an endpoint is open, you can also click the power status on the **Connections** tab to open these settings. By default, CoBot requests that a plugged-in computer stay awake while any mobile endpoint is open. The screen can still lock and turn off. Keep the laptop lid open. After an unexpected interruption to an approved relay connection, the desktop retries for up to 10 minutes.

Verify the certificate fingerprint the first time you connect over the LAN. For the self-hosted relay’s web client, use a site you trust. With temporary public access, Cloudflare processes the web page, session credentials and chat content.

[Mobile guide (Chinese)](./mobile/README.md) · [Connection methods and permissions (Chinese)](./docs/mobile-architecture.zh-CN.md) · [Security notes](./SECURITY.md#mobile-access)

### Logs and usage

Under **Activity and usage**, review model usage by assistant, task or session. Jump from a trend chart to the underlying activity to check timings and investigate failures in task delegation, app queries and memory consolidation. [See a usage example](./docs/media/readme/en/token-usage.png)

### Data and privacy

DSH Desktop stores CoBot data in `~/.dsh/profiles/desktop/cobot/` by default. Memory files and backups are unencrypted. Conversations, relevant memories and results from connected apps may be sent to the selected model. Forgetting removes only the content CoBot manages. Manage original DSH logs and external copies separately. [Security and privacy](./SECURITY.md)

## Contributing

We welcome bug reports, improvements to memory and task scheduling, and new app connectors. With Node.js 22.18 or later, run the following commands from the repository root.

```sh
npm ci
npm test
```

[Development guide](./docs/development/README.md) · [Evaluation methods (Chinese)](./docs/benchmark.zh-CN.md) · [Open an issue](https://github.com/PersistentJZH/dsh-cobot/issues)

The project code is available under the [MIT license](./LICENSE). To contribute original avatars and desktop pets or artwork you have permission to distribute, follow the [character pack guide](./skills/cobot-avatar-creator/SKILL.md) and see the [Ink Dot example](./avatars/inkdot/). The default character, [Whale Girl](./NOTICE.md), is licensed under CC BY-NC-SA 4.0 for noncommercial use only.
