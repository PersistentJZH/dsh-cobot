Open **CoBot** in the sidebar. If you unpin the panel, find it under **More**. Press `⌘K` or `Ctrl+K` to search memory files, settings and the last 30 days of activity.

**Bot**

- **Overview** shows memory and assistant status, recent activity and token usage for the last 7 days. The **CoBot assistant** card opens the main assistant’s permissions.
- In **Skill library**, search built-in, personal and project skills and filter by source or workspace. Review drafts, change how skills run, restore a version or export `SKILL.md`.
- Click **＋ Add skill**. Skills default to your personal library. On DSH desktop, select several folders under **Local skills** or use **From file → Link folder**. Supporting files load on demand. Edits take effect on next use. Unlinking keeps the original files.
- Import a text copy from a single `SKILL.md`, a public **GitHub** file or a folder in the browser. You can also **Create manually**. Assign each new skill to assistants separately.
- **Enable skill learning** is off by default. Turn it on to ask “Learn this workflow as a skill” after a task and receive suggestions in chat and **Task center**. Turning it off pauses drafting and reminders only. You can manage and use personal and project skills while the relevant memory is enabled and sources are accessible. Built-in skills work independently of both settings.
- Turn CoBot on or off in **Assistant settings → Assistants and access**. When it is on, select an assistant and open **Permissions & capabilities → Workspaces** to grant it workspace access or **Connectors** to manage app permissions.
- In the main assistant’s or a bot’s **Conversation overview → Permissions & capabilities → Skills**, check your choices and save. You can select built-ins and skills set to **Automatic** from your personal library or authorized workspaces. Use manual skills by typing `/` followed by the full name on the first line of a DSH project chat.
- Use **Assistant settings → Task limits** to adjust limits for the main assistant, bots and groups.
- The chat portrait and desktop pet default to Whale Girl. The desktop app starts the pet automatically. Switch characters or turn the pet off in **Assistant settings → Appearance**.
- External app access is off by default. Enable Feishu or GitHub individually under **Connected apps**. Optional write access requires approval in chat for each reply, issue closure, release or workflow dispatch.

**Memory**

- In the **Memory library**, read Markdown files and edit summaries or regular notes in place. Use **···** above a file to preview chat memory, view summary history or trace a source.
- In **Memory settings → Memory service**, turn memory on or off, manage automatic organization and choose the memory model. **Memory settings → Workspace memory** controls which projects use memory, independently of each assistant’s workspace permissions.

**Connections and access**

- In **Read-only MCP**, enable local MCP and authorize each project or personal memory separately. The configuration contains a local read-only credential. Do not share it or commit it to a repository.
- Use **Mobile access → Connections** on desktop to pair a phone, review access events or revoke a grant. In **Mobile access → Power and sleep**, choose when the computer should stay awake for all connection methods.

**Activity and usage**

- Filter the **Activity log** by source, outcome, period and keyword. Use **Log settings** to turn **Log activity** on or off. When recording is off, background tasks continue and existing entries expire after 30 days.
- Review **Token usage** by purpose or date. Token tracking continues when activity logging is off.

Open **CoBot assistant** in the sidebar to chat. Choose **＋ → Reference a file** or type `@` to find a file. Click the current model next to **＋** to switch models or select **Use the DSH default**. CoBot saves your choice automatically and applies it on the next turn.

Manage work entirely in chat. Assign tasks, check progress, test selected changes together, stop an assignment or continue work. Open a diff directly from chat and confirm a merge or discard changes. Manual cleanup also requires your confirmation. **Task center** gives you an overview of sources, progress and results.

With access to Feishu or GitHub, CoBot can identify items for confirmation or follow-up. Ordinary notifications stay in chat. CoBot deduplicates updates from the same source and can group related items. Ask for a reminder, ignore an item or mark it as resolved. Recording an item never delegates work or writes to an external app.

CoBot archives items without assignments seven days after you ignore or resolve them. Seven days after delivering delegated work, CoBot hides eligible sessions that nobody has taken over. It removes unchanged or merged worktrees it manages and temporary branches it can safely delete. Task and chat history stay available. The native DSH archive stays unchanged. Find and restore tasks in chat or under **Archived**.

In a new profile, CoBot is on by default. The main assistant can read files, review related chats and automatically delegate tasks in all workspaces registered with DSH, including those you add later. Choose workspaces for each new bot separately. None are selected by default. Upgrades preserve each assistant’s existing access. Subsequent changes to the main assistant’s access leave other bots’ permissions intact. DSH sandbox and approval rules still apply. Scheduled reminders require DSH to be running.

Memory files in the DSH profile’s `cobot/` folder are unencrypted. Model calls may incur charges. Selected providers may receive conversation excerpts, tool results and memory. Sending a conversation to a different memory provider requires explicit permission.
