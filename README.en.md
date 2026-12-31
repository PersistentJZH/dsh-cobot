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
    <img src="./docs/media/readme/en/cobot-overview.png" width="960" alt="Developer works on CSV export across two workspaces, and the desktop pet signals completion. The phone shows the same four chats as the desktop sidebar, with updates on export rules, development, permission checks and documentation.">
  </a>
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

These DSH Web screenshots use sample order data. Click any screenshot to see it at full size.

### Cross-workspace scheduling

Ask CoBot to add CSV export to the orders page. It can build the API and tests in `shop-api` while adding the button in `shop-web`. Open the **Dispatch tree** to track each session.

<p align="center">
  <a href="./docs/media/readme/en/dispatch-tree.png">
    <img src="./docs/media/readme/en/dispatch-tree.png" width="960" alt="The dispatch tree shows the API and test sessions running in separate shop-api worktrees and the export button session running in the shop-web workspace root.">
  </a>
</p>

Use separate Git worktrees to isolate parallel changes. Pick which commits to test together, then review them before merging. [See a worktree example](./docs/media/readme/en/worktree-integration.drawio.svg)

### Dispatch preferences

By default, **Smart** picks a model for each new project session. Click the gear next to **Dispatch tree** to switch a bot to **Economy** or **Quality**, limit its model choices or select a fixed model.

<details>
<summary>View the dispatch model settings screenshot</summary>

<p align="center">
  <a href="./docs/media/readme/en/dispatch-preferences.png">
    <img src="./docs/media/readme/en/dispatch-preferences.png" width="960" alt="The Developer bot uses Auto-select with the Smart preference. Demo and Demo Pro are both selected under Available models.">
  </a>
</p>

</details>

### Bots and group chats

Click **＋** next to **CoBot assistant** to create a bot or group. Give each bot its own role, model, skills and permissions. To assign project work in a group, **mention just one bot**. It can ask other members for help and report back to the group.

<p align="center">
  <a href="./docs/media/readme/en/group-chat.png">
    <img src="./docs/media/readme/en/group-chat.png" width="960" alt="In the release review chat, Analyst confirms the order count and total match the page. QA reports that all 12 tests passed. The sidebar lists the bots and their roles.">
  </a>
</p>

Regular group messages use tokens even when members stay silent. Choose **Post only** to share an update without calling a model. [Group chats and bot management](./SECURITY.md#bot-conversations-and-groups)

### Task center

Open **Task center** in the main assistant’s chat to track tasks across all conversations. Select **View in chat** to return to the original request.

<p align="center">
  <a href="./docs/media/readme/en/task-center.png">
    <img src="./docs/media/readme/en/task-center.png" width="960" alt="In the center chat, CoBot asks whether to export refunded orders. The board on the right shows that pending decision, export progress (2/3 sessions complete) and the order filter review.">
  </a>
</p>

- Select **… → Hand off task** in a DSH session to save progress and next steps as a to-do. Work starts when you delegate it. You can switch assistants or workspaces. Uncommitted changes stay in the original workspace.
- Stopping a reply interrupts only that response. Choose **Cancel task** to stop the whole task and keep existing changes.

### External integrations

Enable Feishu and GitHub under **Bot → Connected apps**. CoBot checks messages that mention you against issues and pull requests to suggest next steps. **Background checks are read-only.** Writes require separate permission and confirmation for each action.

### Proactive follow-ups and scheduled reminders

- **Reminders** deliver your message without a model call. Try “Remind me on Friday at 4 p.m. to check the order export.”
- **Scheduled briefings** can use sources you’ve authorized. Try “Every day at 9 a.m., list the pull requests waiting for my review. Include links and test results.”

### Long-term memory and skills

When you say “Use last time’s format,” CoBot can look up the CSV column order and amount format in **project memory**. Open the **Memory library** to review the original chat, correct an entry or forget it.

<p align="center">
  <a href="./docs/media/readme/en/memory-library.png">
    <img src="./docs/media/readme/en/memory-library.png" width="960" alt="The shop-api summary records which orders to export, the CSV column order and the two-decimal amount format. It links to the chats about format and scope.">
  </a>
</p>

With memory enabled, the main assistant and bots can share **personal preferences** in private chats. Groups can’t access personal memory. Other local AI clients can query authorized summaries and notes via [read-only MCP](./docs/architecture.zh-CN.md#本机只读-mcp).

#### Skill library

Import or create skills under **Bot → Skill library**, then assign them to individual assistants. Turn on **skill learning** and try “Save this release checklist as a skill.” CoBot drafts the steps for your review. [See a draft](./docs/media/readme/en/skill-suggestion.png) · [Skill access and permissions](./SECURITY.md#skill-library)

### Chat avatars and desktop pet

Enter `/cobot-avatar-creator` in a local DSH workspace chat to create an avatar and desktop pet. Click the pet to open a mini chat. Click a task bubble to return to the original conversation. Windows and Linux support is experimental and requires PySide6.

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

Keep your computer and DSH Desktop running to check progress, assign tasks or resume chats from your phone. Open **Connections and access → Mobile access**. Scan the QR code with your phone, enter the six-digit code on your computer and **review permissions before approving**. Choose **Switch to view only** to disable writes.

<p align="center">
  <a href="./docs/media/readme/en/mobile-access.svg">
    <img src="./docs/media/readme/en/mobile-access.svg" width="680" alt="Connect directly over HTTPS on a trusted local network, use a self-hosted relay with end-to-end encryption across networks, or try a temporary Cloudflare tunnel. Scan the QR code on your phone, then verify the six-digit code and permissions on your computer.">
  </a>
</p>

Use HTTPS on a trusted LAN or a [self-hosted relay](./relay/README.md) for end-to-end encrypted messages across networks. On macOS, temporary public access is also available. Cloudflare processes session credentials and chat content in this mode.

[Mobile guide (Chinese)](./mobile/README.md) · [Deploy with `/cobot-relay-deploy`](./skills/cobot-relay-deploy/SKILL.md) · [Connection methods and permissions (Chinese)](./docs/mobile-architecture.zh-CN.md) · [Security notes](./SECURITY.md#mobile-access)

### Logs and usage

Under **Activity and usage**, check token usage by assistant, task or session. Click a trend chart to investigate slow or failed operations. [See a usage example](./docs/media/readme/en/token-usage.png)

### Data and privacy

DSH Desktop stores CoBot data in `~/.dsh/profiles/desktop/cobot/` by default. **Memory files and backups are unencrypted.** The selected model may receive conversations, relevant memories and results from connected apps. Forgetting applies only to CoBot data. Manage DSH logs and external copies separately. [Security and privacy](./SECURITY.md)

## Contributing

We welcome bug reports, improvements to memory and task scheduling, and new app connectors. With Node.js 22.18 or later, run the following commands from the repository root.

```sh
npm ci
npm test
```

[Development guide](./docs/development/README.md) · [Evaluation methods (Chinese)](./docs/benchmark.zh-CN.md) · [Open an issue](https://github.com/PersistentJZH/dsh-cobot/issues)

The project code is available under the [MIT license](./LICENSE). To contribute original avatars and desktop pets or artwork you have permission to distribute, follow the [character pack guide](./skills/cobot-avatar-creator/SKILL.md) and see the [Ink Dot example](./avatars/inkdot/). The default character, [Whale Girl](./NOTICE.md), is licensed under CC BY-NC-SA 4.0 for noncommercial use only.
