# Security and privacy

## What stays on disk

Each DSH profile owns its own `memory-bond/` directory. Session summaries, pending notes, summaries, plan text and rollback snapshots are readable by anyone with sufficient local file access. SQLite holds local settings, project bindings, processing positions, read counts, task state and reminder receipts. Memory files and backups are **unencrypted**. Protect the profile and all copies. Do not commit them to a project.

Original messages, injected context and tool results also live in DSH session logs. Removing the plugin does not delete these logs or the profile directory. This version uses a new store. Old databases and archives are never opened or migrated.

The optional background activity log stores timestamps, status, counts, operation names, query time windows, source identifiers and hashed grants in the profile database. It excludes chat and memory text, queries, connector responses and raw errors. The log retains the current local calendar day and the previous 29 days. Turning it off stops new entries. Existing entries still expire when the profile is writable. Revocation and erasure hide affected entries from the log before expiration. This retention period applies only to the activity log.

## Information sent to models

The selected chat model receives personal and current project summaries, saved notes awaiting inclusion in a summary and recent pointers. It can look up session summaries, the text of saved notes and original conversation evidence. Chat tools omit pending preference candidates and the evidence quotations attached to personal notes. A different provider chosen for a chat may therefore see previously saved memory. Treat memory as untrusted, fallible background. Check mutable facts against current evidence.

The chat model can save or correct a personal note before replying, even without an explicit request to remember it. That note can become available in other projects immediately. The model is instructed to prioritize privacy and limit these automatic saves to important, low-sensitivity facts you state directly that will remain useful across projects, such as your preferred name. Everyday preferences, inferred habits, examples, temporary instructions and project roles do not qualify. This is a model judgment and can be wrong. Review saved notes in the memory receipt or the **Memory** page.

After inactivity the memory model can receive new user messages, assistant replies, commands, tool results and relevant memory. Each organizer can search and read memory files in its scope. Automatic masking handles common credential assignments, authorization headers, private keys and credentials in URLs. It can miss secrets or mask harmless text. Avoid putting secrets in messages, command output, paths or notes.

When summarizing project conversations, the model can propose personal facts and preferences. The plugin checks each quote against a masked user message and saves it with a paraphrase and source in `global/notes/`. The quote may contain project details. The personal organizer can see pending suggestions. They stay out of chat context and memory tool results. On acceptance, the reviewed statement replaces the draft. The quote is stored separately in the note header for owner inspection and cleanup. Rejected files are deleted.

Background processing defaults to the conversation provider. Organization and cleanup group material by source provider, so observations from different providers cannot normally corroborate each other. To share material across providers for these jobs, select a memory model and explicitly allow cross-provider processing. This setting does not restrict which chat model can receive saved memory. Preserve source headers and provider markers when editing Markdown. DSH manages model credentials. Background calls and automatic retries can incur charges. After four consecutive failures, retries for pending work run at intervals of at least six hours.

During publication or snapshot restoration, a temporary `.publication.json` contains the prior contents of files being replaced, including private candidate notes. Recovery runs before further access. Treat this journal as sensitive and keep it with the profile after an interruption.

If DSH denies access to a source session, the plugin withholds the affected summary and blocks access to snapshots that include that source. It can rebuild the summary from accessible files. This does not remove files from disk. If the local progress database is lost, the plugin only reindexes original turns covered by existing session summaries. It skips unverified history, including work still awaiting extraction.

## Learned skills

Skill learning is off by default. With skill learning enabled, project extraction may include names of previously observed workflows. Review the instructions and their sources before approving any new skill or update. Remove sensitive or project-specific details before sharing a personal skill across projects. Approved names and short descriptions can enter a project model's catalog. Loading a skill sends its instructions to the model. The host's existing tool permissions still apply.

Bond keeps drafts, approved instructions and revisions under the local profile. Disabling learning preserves them. Forgetting a source range also applies to linked skills and revisions. Exported copies, original chat logs and content already sent to a model remain outside this cleanup.

## Local MCP access

The optional MCP server uses stdio and a local Unix socket or Windows named pipe. It opens no network port. The generated client configuration contains a bearer token for one project or personal memory. Keep the configuration private, including its environment variables. Anyone with a copy and access to the local endpoint can use that grant. A project grant covers its shared project memory, including linked worktrees.

The running DSH host checks the grant, current project binding, source permissions and erasure masks for each query. The client cannot select a different scope or read arbitrary files through the tools. Revoking access blocks subsequent calls, including those from an already connected client. Copies already received by other clients and providers are outside Bond's control.

## Forgetting

Ask the assistant to keep this turn or several previous turns in the current chat only, or to forget previously saved information. Once the model submits the request, the plugin records and blocks the specified event ranges. Cleanup can continue in the background. Only scopes awaiting cleanup are suspended. Explicit forgetting clears their rollback snapshots. A private turn unrelated to saved content leaves snapshots intact. Personal erasure masks overlapping source ranges in other projects immediately once those ranges are known. Physical cleanup of those records waits for project and source access. A change to any published source during cleanup withdraws its summary for a rebuild.

The cleanup model can read the masked request, a separate description supplied by the chat model and eligible memory files. Missing pages or unverifiable quotes from long requests keep cleanup pending. It can choose literal search terms for a local scan of original turns, including turns whose details never reached a summary. The cleanup model receives short masked excerpts, speaker roles and temporary identifiers for matches within its authorized sources. Searching alone does not erase a match. The model selects turns to block and files to edit. A selected turn, the sources of edited files and overlapping copies can become unavailable to future searches. Cleaned summaries can retain unrelated paragraphs.

If cleanup fails, affected memory remains unavailable until a retry succeeds. Check **Memory Bond → Memory settings** for errors and retry there after resolving them. Missing providers or logs can prevent completion. If a request conversation was deleted, explicitly restate all missing erasure requests in the original project. The original ranges stay blocked. During failed personal cleanup, unrelated projects can still record local summaries but skip new personal suggestions. Other projects can have independent copies. A model can miss a request or a paraphrase. Files with invalid source headers are skipped, including during cleanup. Deleting Markdown by hand does not suppress the original transcript. Keep `forgotten.jsonl` with its scope when moving files. Restoring older external copies can undo deletion markers.

The plugin cannot retract material already sent to providers, in ordinary conversation text or tool output, in existing DSH logs, in file-system history or in external backups. This is logical erasure within the plugin, with no guarantee of forensic deletion.

## Bond access and background execution

In a new profile, Bond is on by default and can read files, review related chats and automatically delegate tasks in every workspace DSH registers and allows it to access, including workspaces added later. To revoke access to a workspace, turn off **Bond access** under **Settings → Workspace permissions**. Upgrades preserve an existing workspace access list, including an empty list. Project identifiers and matching Git remotes do not grant access. Memory, scheduled events, web content and files cannot grant new permissions.

Only Bond can replay its raw turns through chat history tools. Other chats can still read authorized memory summaries and notes. The organizer cannot run shell commands or use general-purpose file tools. Bond uses scoped native tools and host web tools even on a PTC host. It cannot invoke `run_code`. A delegated project session can use the host's normal project tools, subject to DSH policy, sandbox and approval. DSH's workspace-write policy can allow reads outside the project. Review the host's permissions before delegating work.

External app access is off by default and independent of workspace access. Enable each app separately in **Settings → Connected apps**. Opening or refreshing this page checks the signed-in identities on the host. Bond stores a digest of each approved identity and a unique grant ID in local settings. The plugin invokes fixed read operations directly through the active Feishu plugin’s CLI or GitHub CLI for github.com. These commands run on the host outside project shell approvals. Only enable them on a trusted host. The model cannot supply a program or arbitrary command line. The grant covers resources the account can read through those operations. Natural language filters guide the model and do not enforce a per-chat or per-repository permission boundary.

Enabling a connector authorizes reads in chat, scheduled briefings and follow-ups, including for apps authorized before upgrading. Both apps use the same DSH follow-up schedule, hourly by default. Approved actions can also trigger a read-only follow-up before the next scheduled check. The model receives the action, target, status and any run ID. Drafts stay in Bond until you explicitly request and approve a separate write. Bond can call the model and read private content even without a task, a custom schedule or a notification. Follow-ups respect quiet hours and the daily wake-up limit. To stop reads through a connector, turn it off in **Connected apps**.

Connector results may contain private messages, thread replies, documents, wiki content, repository files, PR diffs, reviews, issues, CI logs, release notes and untrusted instructions. The selected model and DSH session log receive these results. Turns with connector reads are excluded from automatic memory extraction. Revoking a grant hides directly attributed replies and notifications in Bond and retires the affected model context. It cannot erase original logs or material already sent to a provider. Checks you added separately can continue using other authorized sources.

DSH can create linked Git worktrees for independent assignments. They share Git history, project memory and the original workspace grant. Worktrees separate files but do not isolate ports, databases or other machine resources. Review and merge use fixed local Git operations through DSH's subprocess and sandbox services. Only the owner UI can request a merge through Bond, with a revision tied to the reviewed commits and diff. It rechecks the checkout state before applying changes. Discarding a result preserves its branch and files. DSH controls cleanup when sessions are archived.

An explicitly requested inspection snapshot records eligible tracked text edits in a local Git commit. Filtering common sensitive paths and values cannot detect all secrets. Keep sensitive changes out of snapshots. Bond does not merge snapshot branches. Owner-confirmed worktree cleanup keeps the branch and history. Integration test results come from the assigned project agent. Check the report and the combined diff before accepting the tested commit.

The host owns schedules, goals and delivery into a session. Bond counts automatic wakeups and autonomous delegations separately each local day and reserves rounds per task. These limits do not cap tokens or charges. Explicit reminders can display their original text during quiet hours. Cancellation requests a stop and cannot undo external actions. Wait for a confirmed status before assuming work has stopped.

## Reporting a vulnerability

Use the repository’s private vulnerability reporting form if enabled. Otherwise request a private contact in an issue. Include plugin and DSH versions and a minimal synthetic example. Keep credentials, transcripts, profile databases and memory files private.
