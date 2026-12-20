Open **Memory Bond** in the sidebar. **Overview** shows memory and assistant status, recent activity and token usage for the last 7 days. If you unpin the panel, find it under **More**. Press `⌘K` or `Ctrl+K` to search memory files, settings and the last 30 days of activity.

- In the **Memory library**, read Markdown files and edit summaries or regular notes in place. Use **···** above a file to preview chat memory, view summary history or trace a source.
- Turn on skill learning in **Settings → General** (off by default). After a task, ask your assistant to “learn this workflow as a skill”. Bond also suggests recurring workflows in chat and **Tasks and activity**. Review sources and steps in **Skills**. Choose automatic or manual use, disable a skill, restore a version or export `SKILL.md`.
- Filter the **Activity log** by source, outcome, period and keyword. Review **Token usage** by purpose or date.
- Open **Settings → General** to manage memory, Bond, activity logging and quiet hours. Under **Workspace permissions**, manage project memory or turn off **Bond access** for individual workspaces.
- The chat portrait and desktop pet default to Whale Girl. The desktop app starts the pet automatically. Switch characters or turn the pet off in **Settings → Appearance**.
- In **Settings → Read-only MCP**, enable local MCP and authorize each project or personal memory separately. The configuration contains a local read-only credential. Do not share it or commit it to a repository.
- External app access is off by default. Enable Feishu or GitHub individually under **Connected apps**. Optional write access requires approval in chat for each reply, issue closure, release or workflow dispatch. Choose the memory model and set Bond’s run limits in **Models & limits**.

Open **Bond assistant** in the sidebar to chat. Choose **＋ → Reference a file** or type `@` to find a file. Click the current model next to **＋** to switch models or select **Use the DSH default**. Bond saves your choice automatically and applies it on the next turn.

In a new profile, Bond is on by default and can read files, review related chats and automatically delegate tasks in all workspaces registered with DSH, including those you add later. Upgrades preserve your existing workspace access list. DSH sandbox and approval rules still apply. Scheduled reminders require DSH to be running.

Memory files in the DSH profile’s `memory-bond/` folder are unencrypted. Model calls may incur charges. Selected providers may receive conversation excerpts, tool results and memory. Sending a conversation to a different memory provider requires explicit permission.
