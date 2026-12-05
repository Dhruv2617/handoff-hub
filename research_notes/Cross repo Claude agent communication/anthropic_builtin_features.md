# Anthropic built-in features for Claude-to-Claude communication across two developers (as of Dec 2026)

Scenario: Dev A runs Claude Code on a backend repo (laptop A). Dev B runs Claude Code on a frontend repo (laptop B), probably on a different claude.ai account, maybe in the same Team org. Goal: the two Claudes talk directly instead of humans copy-pasting a handoff doc and clarifying questions.

Method note: All Claude Code facts below come from the live docs at code.claude.com (fetched as `.md` on 2026-12-05), claude.com/docs/claude-tag, and platform.claude.com. Version numbers (v2.1.2xx/3xx) are quoted exactly as written in the docs.

---

## 1. Claude Code cross-session messaging (SendMessage / ListAgents / `/list-agents`)

### Takeaway
This is the closest built-in feature to the goal, and it works across machines. It is scoped to **"your" sessions**: the same claude.ai account. Other-machine and cloud delivery runs through Remote Control and needs a claude.ai subscription login. Nothing in the docs supports messaging a session owned by a **different user or account**, including a teammate in the same Team org. It solves the problem only if both laptops run Claude Code signed in to the **same** claude.ai account.

### Cited Findings
- Purpose: "Let Claude list and message your other Claude Code sessions on this machine, and reach your sessions on other machines or in the cloud." It needs Claude Code v2.1.224+ on macOS, Linux and WSL 2, and v2.1.234+ on native Windows. It is "on with nothing to enable." — [Cross-session messaging](https://code.claude.com/docs/en/cross-session-messaging)
- Mechanism: Claude finds targets with the `ListAgents` tool and sends with `SendMessage`. Claude can send on its own initiative, or you can prompt it, e.g. "Let @api-worker know the schema migration finished". The `@`-mention typeahead needs v2.1.232+. — [Cross-session messaging](https://code.claude.com/docs/en/cross-session-messaging)
- A message is "a piece of text one Claude writes to another, never the sender's conversation history or files." The limits section says "Plain text only". — [Cross-session messaging](https://code.claude.com/docs/en/cross-session-messaging)
- Delivery: the receiver reads the message between tool calls during an active turn. "When the receiving session is idle, Claude Code starts a new turn with the message." The receiver can reply with `SendMessage`. — [Cross-session messaging](https://code.claude.com/docs/en/cross-session-messaging)
- Transport, by where the target runs:
  - Same machine: a per-session Unix socket or Windows named pipe, "never through Anthropic servers".
  - Another of your machines: "Through Anthropic servers, arriving over that machine's Remote Control connection".
  - Cloud: "Through Anthropic servers, straight to the cloud session".
  - Starting a conversation with a session on another machine needs v2.1.225+.
  — [Cross-session messaging](https://code.claude.com/docs/en/cross-session-messaging)
- Reachable targets, from `/list-agents` (alias `/peers`): subagents; this session's agent-team teammates; "Your other local sessions"; "Your cloud sessions" (only while connected to Remote Control); "Your Remote Control sessions on other machines". — [Cross-session messaging](https://code.claude.com/docs/en/cross-session-messaging)
- Cross-machine requirements: "Claude finds your cloud sessions and your sessions on other machines from a session that is connected to Remote Control, which needs a claude.ai sign-in as this session's active authentication… Claude can't find those sessions with an API key or on Amazon Bedrock… Google Cloud… Microsoft Foundry." — [Cross-session messaging](https://code.claude.com/docs/en/cross-session-messaging)
- Replies: "To receive a reply from a session on another of your machines, connect your session to Remote Control before Claude sends. Otherwise the message carries no reply address." A cloud session "can't use `SendMessage` to answer a message from another machine". You read its response in its transcript at claude.ai/code. — [Cross-session messaging](https://code.claude.com/docs/en/cross-session-messaging)
- Offline targets: a message to an `offline` session "goes through, but arrives only after that session's machine reconnects." — [Cross-session messaging](https://code.claude.com/docs/en/cross-session-messaging)
- Same-machine OS isolation: "on a shared machine another user's sessions can't deliver to it". The socket is restricted to your OS user. Container and host sessions can't reach each other. — [Cross-session messaging](https://code.claude.com/docs/en/cross-session-messaging)
- Safety model:
  - An incoming message "can't approve anything", and slash commands in it don't run.
  - The receiver's permission prompts still fire.
  - Claude is told never to ask another session to do an action that was denied in its own session.
  — [Cross-session messaging](https://code.claude.com/docs/en/cross-session-messaging)
- Inbound control: the `crossSessionInbound` setting takes `accept`, `hold` or `refuse`. With no value set, the default depends on permission-mode class. A session that bypasses prompts *holds* messages from prompting sessions for approval. The approval dialog expires after `dialogExpiry`, 5 minutes by default. The inbox holds at most 100 messages. — [Cross-session messaging](https://code.claude.com/docs/en/cross-session-messaging)
- Headless receivers: `claude -p` sessions bind an inbox socket and can receive messages. `--bare` sessions don't. "To let a `-p` worker take messages unattended, start it with `crossSessionInbound` set to `accept` in its `--settings` value." — [Cross-session messaging](https://code.claude.com/docs/en/cross-session-messaging)
- Scripts and hooks can post into a session: the socket path is exported as `CLAUDE_CODE_MESSAGING_SOCKET`, with a per-session token `CLAUDE_CODE_MESSAGING_TOKEN`. The first line is `{"type":"auth","token":"<token>"}`, optional on macOS and Linux. A connection must send a complete line within 30 s. — [Cross-session messaging](https://code.claude.com/docs/en/cross-session-messaging)
- Cross-machine approval gate: setting `isolatePeerMachines: true` requires your approval before any `SendMessage` leaves the machine, "even in `bypassPermissions` mode". — [Cross-session messaging](https://code.claude.com/docs/en/cross-session-messaging)
- Org kill switch, in managed settings: `permissions.deny: ["SendMessage","ListAgents"]` plus `crossSessionInbound: "refuse"`. — [Cross-session messaging](https://code.claude.com/docs/en/cross-session-messaging)
- Limits and loops:
  - Same-machine size cap is about 1M characters.
  - Bursts are refused at the sender.
  - The receiver rate-limits repeated messages per sender and queues at most 50 accepted messages.
  - "Slower loops on this machine can continue… can exchange thousands of messages without a prompt from you". Each delivered message counts toward usage.
  - Long reply chains can be cut off, "for example in a chain that includes a session beyond this machine". Typing a prompt resumes the chain.
  - A paused sender shows `Not delivered: this session keeps answering other sessions`.
  — [Cross-session messaging](https://code.claude.com/docs/en/cross-session-messaging)
- Idle notices: `notify_when_idle` subscriptions work "only to your sessions on this machine". They need v2.1.236+ and expire after 12 h. — [Cross-session messaging](https://code.claude.com/docs/en/cross-session-messaging)
- The overview page describes cross-session messaging as passing findings "between sessions you run yourself". — [Run agents in parallel](https://code.claude.com/docs/en/agents)

### Inferences
- With one shared claude.ai account (A and B both log in to it, both sessions run `/remote-control`), A's backend session could `SendMessage` B's frontend session on another laptop and get replies. That is a working "two Claudes talk" setup with no custom code. Sharing a login across two people likely breaches seat or ToS terms on Team plans. Flag this for the report.
- With separate accounts, even in the same Team org, the feature does not apply. Every target the docs list is "your" session.
- Expect replies to stall in long autonomous cross-machine chains. The docs say such chains "can be cut off" and need a human prompt to resume. This is a built-in brake against runaway loops.

### Gaps
- The docs never say "different accounts are not supported" in so many words. The conclusion rests on consistent "your sessions" wording and the Remote Control account binding. No doc describes cross-user or org-wide peer discovery.

---

## 2. Agent teams (experimental)

### Takeaway
Agent teams coordinate several Claude Code instances, but all of them are spawned by one lead session on **one machine under one user**. Mailboxes and task lists are local JSON files under `~/.claude`. Teammates cannot span laptops or accounts, and a team can't be shared across sessions. The feature is experimental and off by default. It is useful only in the "one developer drives both repos" pattern.

### Cited Findings
- Status: "Agent teams are experimental and disabled by default. Enable them by setting `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1` in your settings.json or environment." — [Agent teams](https://code.claude.com/docs/en/agent-teams)
- Architecture: a team lead (the main session), teammates ("Separate Claude Code instances"), a shared task list, and a mailbox. "Teammates work independently, each in its own context window, and communicate directly with each other." — [Agent teams](https://code.claude.com/docs/en/agent-teams)
- Storage:
  - Mailbox: `~/.claude/teams/{team-name}/inboxes/{agent-name}.json`.
  - Team config: `~/.claude/teams/{team-name}/config.json`, removed when the lead exits.
  - Tasks: `~/.claude/tasks/{team-name}/`.
  — [Agent teams](https://code.claude.com/docs/en/agent-teams)
- Limitations, quoted:
  - "One team per session… You can't create additional named teams or share a team across sessions."
  - "No nested teams."
  - "Lead is fixed."
  - "No session resumption with in-process teammates."
  - "Split panes require tmux or iTerm2."
  — [Agent teams](https://code.claude.com/docs/en/agent-teams)
- Teammates are spawned only in interactive sessions. In `-p` mode or the Agent SDK, "Claude doesn't spawn teammates". — [Agent teams](https://code.claude.com/docs/en/agent-teams)
- Teammates load the same project context as the lead (CLAUDE.md, MCP, skills). Teams are not isolated in worktrees, so the work must be partitioned by file. — [Agent teams](https://code.claude.com/docs/en/agent-teams); [Run agents in parallel](https://code.claude.com/docs/en/agents)
- The docs list "Cross-layer coordination: changes that span frontend, backend, and tests, each owned by a different teammate" as a good use case. — [Agent teams](https://code.claude.com/docs/en/agent-teams)
- Structured team protocol messages "stay within a team". Only plain text crosses sessions. — [Cross-session messaging](https://code.claude.com/docs/en/cross-session-messaging)

### Inferences
- If one machine has both repos checked out, a lead can spawn a "backend" teammate and a "frontend" teammate (with `--add-dir` access to both) that talk directly. This collapses the two-developer problem into one developer's session.

### Gaps
- No doc mentions remote, multi-user or networked teammates. None appear to exist.

---

## 3. Channels (research preview): MCP servers that push events into a running session

### Takeaway
A channel is an MCP server that pushes inbound events into a live Claude Code session, and Claude can reply through a reply tool. Anthropic ships Telegram, Discord, iMessage and a fakechat demo, plus a documented contract for custom webhook channels. This is the most practical **cross-account** building block. Each developer runs a channel. A's reply tool posts to B's channel endpoint (directly, or via a shared Discord or Telegram chat), and the reverse. Limits: research preview, Team/Enterprise admins must enable it, and custom channels need `--dangerously-load-development-channels`.

### Cited Findings
- Definition: "A channel is an MCP server that pushes events into your running Claude Code session… Channels can be two-way: Claude reads the event and replies back through the same channel, like a chat bridge. Events only arrive while the session is open." — [Channels](https://code.claude.com/docs/en/channels)
- Status and auth: "Channels are in research preview. They require Anthropic authentication through claude.ai or a Console API key, and are not available on Amazon Bedrock, Google Cloud's Agent Platform, or Microsoft Foundry. Team and Enterprise organizations must explicitly enable them." — [Channels](https://code.claude.com/docs/en/channels)
- Org enablement: an Owner turns it on in **Organization settings > Claude Code > Channels**, or managed settings set `channelsEnabled: true`. Unset means blocked on claude.ai Team/Enterprise and allowed on Console API-key orgs without managed settings. `allowedChannelPlugins` overrides the Anthropic allowlist. — [Channels](https://code.claude.com/docs/en/channels)
- Built-ins: "Telegram, Discord, and iMessage are included in the research preview." Plugins are Bun scripts. They live in [anthropics/claude-plugins-official external_plugins](https://github.com/anthropics/claude-plugins-official/tree/main/external_plugins/telegram). — [Channels](https://code.claude.com/docs/en/channels)
- Flags: `--channels` opts servers into a session. `--dangerously-load-development-channels plugin:<name>@<marketplace>` or `server:<name>` loads custom or unapproved channels. Neither flag shows in `claude --help` during the preview. "During the research preview, custom channels aren't on the approved allowlist." — [Channels](https://code.claude.com/docs/en/channels); [Channels reference](https://code.claude.com/docs/en/channels-reference)
- Contract: declare `capabilities.experimental['claude/channel']`, emit `notifications/claude/channel` with `content` and `meta`, and connect over stdio. Claude sees `<channel source="..." chat_id="...">`. Expose a `reply` tool for two-way chat. — [Channels reference](https://code.claude.com/docs/en/channels-reference)
- The docs give a webhook-receiver example: a local HTTP listener (e.g. `localhost:8788`) that turns POSTs into channel events. — [Channels reference](https://code.claude.com/docs/en/channels-reference)
- Security: "An ungated channel is a prompt injection vector." Gate on sender identity, not room identity. Permission relay (`claude/channel/permission`) lets whoever can reply "approve or deny tool use in your session". — [Channels reference](https://code.claude.com/docs/en/channels-reference); [Channels](https://code.claude.com/docs/en/channels)
- Built-in chat channels check DMs against a sender allowlist: "Other people's direct messages reach your session only after you add those people to the list." — [Channels](https://code.claude.com/docs/en/channels)
- Unattended use: `--dangerously-skip-permissions` is suggested only for trusted environments. In `-p` mode with channels, interactive tools are disabled so the session never stalls. — [Channels](https://code.claude.com/docs/en/channels)

### Inferences
- A cross-account "walkie-talkie" can be built from Anthropic primitives. Each dev runs Claude Code with a custom channel whose inbound side is an HTTP endpoint or a shared relay, and whose `reply` tool POSTs to the other dev's endpoint. Alternatively, both add the other person to a Discord or Telegram channel allowlist. Bot-to-bot behaviour on those platforms is unverified (see gaps).
- Team org Owner approval is mandatory (`channelsEnabled`). Custom channels also need the dev flag until the preview ends.

### Gaps
- No doc says whether the Telegram or Discord plugin accepts messages posted by *another bot*, which is what Claude B's reply would be. Bot-authored messages are often filtered on those platforms. Not verified.
- No GA date for channels was found.

---

## 4. Remote Control, cloud sessions, session sharing, Projects

### Takeaway
Remote Control lets *you* (same account) steer a local session from claude.ai or mobile. It is also the transport for cross-machine `SendMessage`. Cloud sessions can be driven by CLI one-liners (`claude -p --cloud <session-id> "msg"`). Session **sharing** to org members is view-only, not a messaging channel. None of these give a second account write access to someone else's session.

### Cited Findings
- Remote Control needs claude.ai subscription auth. An API key gives "Remote Control requires claude.ai subscription auth." It "is off by default on Team and Enterprise plans". An Owner enables it at claude.ai/admin-settings/claude-code. HIPAA or ZDR orgs can't use it. Enterprise custom roles need both the cloud-sessions permission and the "Claude Code remote control" permission. — [Remote Control](https://code.claude.com/docs/en/remote-control)
- Troubleshooting says "Confirm you are signed in to the same account that owns the session". — [Claude Code on the web](https://code.claude.com/docs/en/claude-code-on-the-web)
- Queueing into a cloud session: "`--cloud` with a session ID and `-p` … queue[s] a message into that cloud session and exits". Example: `echo "your message" | claude -p --cloud <session-id>`. `--output-format json` returns `{ok, session_id, url}`. — [Claude Code on the web](https://code.claude.com/docs/en/claude-code-on-the-web); [CLI reference](https://code.claude.com/docs/en/cli-reference)
- `--teleport` pulls a cloud session into the terminal. Handoff from CLI to cloud is one-way. — [Claude Code on the web](https://code.claude.com/docs/en/claude-code-on-the-web)
- Sharing: on Team and Enterprise, "other members of your claude.ai organization may be able to open a session you share". Visibility is Private or Team. Recipients need GitHub access to the repos. "A recipient's view doesn't update in real time." Recipients *see* the conversation and tool calls; the docs describe no send capability. — [Share sessions](https://code.claude.com/docs/en/share-sessions)
- Projects (public beta, Pro/Max/Ultra/Team/Enterprise):
  - One coordinator conversation at claude.ai/code that spawns "threads", which are cloud sessions or Remote Control local sessions.
  - It handles multi-repo features: "For a project that spans many repositories, such as one feature with server, web, mobile, and desktop code, add the one or two repositories nearly every task touches… Cloud threads then start small and pull in the other repositories".
  - "A cloud thread can add [a repository] to itself when its task needs it."
  — [Projects](https://code.claude.com/docs/en/claude-projects); [Run agents in parallel](https://code.claude.com/docs/en/agents)

### Inferences
- Projects is Anthropic's built-in answer to "one feature across backend and frontend repos". One owner's project coordinates backend and frontend threads in the cloud, so no Claude-to-Claude cross-account link is needed. It is single-owner. I found no doc on multi-user collaboration inside one project.
- Cross-account automation is possible only if the other dev holds a credential. The `claude -p --cloud <id>` command is tied to the session owner's login.

### Gaps
- I found no explicit statement on whether `claude -p --cloud <session-id>` works against a session owned by another org member. It is presumed owner-only.
- No doc on multi-user Projects.

---

## 5. Scheduled tasks (formerly "routines"), `/loop`

### Takeaway
Cloud scheduled tasks (research preview) can have an **API trigger**: a per-task HTTP endpoint plus a bearer token that starts a new cloud session with your text. They can also have **GitHub triggers** on repo events. Either can serve as a cross-account inbox. Dev B creates a "frontend worker" task and gives Dev A's Claude the endpoint and token. A's Claude POSTs the handoff, and B's cloud Claude starts a session on the frontend repo. Each call starts a new session, not a chat with B's live laptop session. `/loop` is session-local polling.

### Cited Findings
- Triggers:
  - "**Schedule**", recurring or one-off.
  - "**API**: trigger on demand by sending an HTTP POST to the task's own endpoint with a bearer token". "POSTing to the endpoint with the task's bearer token starts a new session and returns a session URL."
  - "**GitHub**: run automatically in response to repository events such as pull requests or releases."
  — [Scheduled tasks / routines](https://code.claude.com/docs/en/routines)
- A cross-repo example from the docs ("Library port"): a GitHub trigger on merged PRs in one repo "ports the change to a parallel SDK in another language and opens a matching PR". — [Scheduled tasks / routines](https://code.claude.com/docs/en/routines)
- Status: "Cloud scheduled tasks in Claude Code… are in research preview, including on Enterprise plans." The `/fire` endpoint "ships under the `experimental-cc-routine-2026-04-01` beta header". Available on Pro, Max, Ultra, Team and Enterprise. On Team/Enterprise, the toggle at Organization settings > Capabilities > Remote sessions must be on. Create tasks with `/schedule` (alias `/routines`) or at claude.ai/code/routines. — [Scheduled tasks / routines](https://code.claude.com/docs/en/routines)
- The alert-triage example passes the request body as `text`, and the task prompt tells Claude to act on "the fire payload". — [Scheduled tasks / routines](https://code.claude.com/docs/en/routines)
- `/loop` and session-scoped scheduled tasks re-run a prompt on an interval inside one session, e.g. `/loop 5m check the deploy`. Recurring tasks expire after 30 days (7 days before v2.1.330). Disable with `CLAUDE_CODE_DISABLE_CRON=1`. — [Run prompts on a schedule](https://code.claude.com/docs/en/scheduled-tasks)

### Inferences
- `/loop` plus a shared medium is a crude built-in polling relay that works across accounts. Each Claude polls a shared GitHub issue, file or PR thread every N minutes and answers new questions.
- The API trigger is the cleanest Anthropic-native cross-account "send" primitive, but it is fire-and-start-new-session, not a conversation with a running local session.

### Gaps
- Rate limits and token scoping for `/fire` weren't extracted. The docs say they "may change".

---

## 6. Claude Code GitHub Actions (anthropics/claude-code-action) and GitHub as the bus

### Takeaway
`@claude` mentions on issues or PRs trigger Claude in CI. By default the action **rejects bot actors** (`allowed_bots` opt-in) to prevent loops. So Claude-in-repo-A commenting `@claude` on repo B does not trigger B's Claude unless B allowlists that bot and the comment comes from a token that triggers workflows. It is workable as an async, PR-based protocol between the backend and frontend repos.

### Cited Findings
- Interactive mode: with no `prompt` input, Claude "waits for the trigger phrase, `@claude` by default, in an issue or pull request comment, in a pull request review, or in the body or title of a newly opened issue". Automation mode: with a `prompt`, it runs without a mention. — [GitHub Actions](https://code.claude.com/docs/en/github-actions)
- "On every event, the Claude Code GitHub Action rejects a bot actor unless you list it in `allowed_bots`, which keeps bots from triggering Claude in a loop." Triggering users need write access unless `allowed_non_write_users` is set together with your own `github_token`. — [GitHub Actions](https://code.claude.com/docs/en/github-actions)
- Mentions must be `@claude` as a whole word. The current version is v1; `@beta` references should be updated. — [GitHub Actions](https://code.claude.com/docs/en/github-actions)
- Scheduled tasks can also use GitHub triggers (see section 5). — [Scheduled tasks / routines](https://code.claude.com/docs/en/routines)

### Inferences
- A cross-repo protocol could work like this:
  1. A's local Claude opens an issue in the frontend repo with the handoff spec, mentioning `@claude`.
  2. The frontend repo's action (or B's local Claude polling via `gh`) builds the feature.
  3. Clarifying questions go back as an issue in the backend repo, with that repo's bot allowlisted.
- Not verified here: GitHub's own rule that events created with the default `GITHUB_TOKEN` do not trigger new workflow runs (GitHub Actions docs, "Triggering a workflow from a workflow"). A PAT or GitHub App token is likely needed for the reverse hop. Verify before relying on it.

### Gaps
- I did not fetch the claude-code-action README directly. The findings above come from the Claude Code GitHub Actions doc page.

---

## 7. Claude in Slack: Claude Tag

### Takeaway
The old "Claude Code in Slack" is retired. **Claude Tag** (launched Jun 23 2026, Team and Enterprise only) puts **one shared Claude per channel** that clones GitHub repos into a sandbox and opens PRs. Two *separate* developer Claudes can't converse through it: bot replies are filtered from its context. Instead, both devs can share one Claude Tag agent in a channel that has both repos connected, which removes the need for two Claudes to talk.

### Cited Findings
- "The earlier Claude Code in Slack is retired." Team/Enterprise plans use Claude Tag. "Pro, Max, and Ultra plans: Claude Tag isn't available on individual plans." — [Claude Code in Slack](https://code.claude.com/docs/en/slack)
- Claude Tag is available on Team and Enterprise plans on Anthropic's first-party service. It is not on individual plans or third-party deployments. It needs the Slack workspace paired with the Claude org. — [Claude Tag overview](https://claude.com/docs/claude-tag/overview)
- Anyone in a channel can tag `@Claude`. Channel work bills to the org usage balance under an Owner-set spend limit. One-to-one DMs run on the user's own claude.ai account. — [Claude Tag overview](https://claude.com/docs/claude-tag/overview)
- "Every session runs in an ephemeral sandbox… Claude clones your GitHub repositories into the sandbox, edits them there, and pushes changes back to GitHub as a branch or pull request. The sandbox runs the same engine that powers Claude Code on the web." It watches PRs with auto-fix. — [How Claude Tag works](https://claude.com/docs/claude-tag/concepts/how-it-works)
- "Mentioning `@Claude` partway into an existing thread gives it a window of the thread's messages… with other bots' replies filtered out." — [How Claude Tag works](https://claude.com/docs/claude-tag/concepts/how-it-works)
- Under "Respond automatically", Claude stops reading top-level channel messages after about 100 messages since it last posted. An `@Claude` mention restarts reading. — [How Claude Tag works](https://claude.com/docs/claude-tag/concepts/how-it-works)
- Press coverage dates the launch to Jun 23 2026 and calls it beta or research preview; outlets disagree on the label. — [Anthropic announcement](https://www.anthropic.com/news/introducing-claude-tag); [The Register](https://theregister.com/ai-and-ml/2026/06/23/anthropic-reimagines-claude-in-slack-as-nosy-always-on-agentic-ai-coworker/5260422); [Engadget](https://www.engadget.com/2199619/anthropic-announces-claude-tag-for-slack/)

### Inferences
- A Slack channel can serve as a human-visible bus where A's local Claude posts via a Slack MCP or channel and B's does too. But Claude Tag itself ignores other bots' replies, so it is not a relay between two local Claude Code instances.

### Gaps
- Whether Claude Tag can be told to treat a specific bot's messages as input was not found.

---

## 8. Building a relay yourself: headless `claude -p`, Agent SDK, hooks

### Takeaway
All primitives for a DIY cross-account relay exist. `claude -p --resume <id>` continues a conversation from a script. Long-running `-p` sessions bind an inbox socket. Hooks (`Stop`, `UserPromptSubmit`, `asyncRewake`) can inject context or wake Claude. Channels give push delivery. The Agent SDK supports sending messages to a running agent. The relay transport between laptops (HTTP, GitHub, Slack) is yours to supply.

### Cited Findings
- Headless continuation: `session_id=$(claude -p "Start a review" --output-format json | jq -r '.session_id'); claude -p "Continue that review" --resume "$session_id"`. `--output-format stream-json` is available. — [Headless](https://code.claude.com/docs/en/headless)
- `--bare` skips hooks and MCP from settings files, and also skips the messaging socket. — [Headless](https://code.claude.com/docs/en/headless); [Cross-session messaging](https://code.claude.com/docs/en/cross-session-messaging)
- Stop hooks: exit code 2 or `decision: "block"` with a `reason` "sends Claude back to keep working". This allows a "don't stop until the peer has answered" loop. — [Hooks](https://code.claude.com/docs/en/hooks)
- The `asyncRewake: true` hook field "runs in the background and wakes Claude on exit code 2. The hook's stderr… is shown to Claude as a system reminder". This fits a background poller that wakes Claude when the peer replies. — [Hooks](https://code.claude.com/docs/en/hooks)
- `UserPromptSubmit` "can't replace the prompt; it only injects `additionalContext`". Hook output is capped at 10,000 characters. — [Hooks](https://code.claude.com/docs/en/hooks)
- A local script or hook can post into its own session over `CLAUDE_CODE_MESSAGING_SOCKET`. Own-child messages are delivered even when the session's inbound default would hold them. — [Cross-session messaging](https://code.claude.com/docs/en/cross-session-messaging)
- The Agent SDK docs include pages "Send messages to a running agent" (streaming input) and "Work with sessions" / "Persist sessions to external storage". — [Docs index llms.txt](https://code.claude.com/docs/llms.txt); [Agent SDK overview](https://code.claude.com/docs/en/agent-sdk/overview)

### Inferences
- The lowest-effort cross-account bridge looks like this:
  1. A local daemon on each laptop receives HTTP or polls a shared store.
  2. It writes each inbound message to `CLAUDE_CODE_MESSAGING_SOCKET`, or emits it as a channel event.
  3. Claude's reply goes out through a reply tool or a Stop hook that POSTs to the peer.
- The channel route is the documented, first-class version of this.

### Gaps
- I did not read the Agent SDK streaming-input page in detail.

---

## 9. Avoid the need to communicate: one Claude, both repos

### Takeaway
Anthropic's docs steer multi-repo features toward **one session or one coordinator spanning repos**. Options: `--add-dir` or `permissions.additionalDirectories` locally, agent teams with frontend and backend teammates, or Projects with multiple repos in the cloud. These remove the cross-developer channel. The trade-off is that one developer, or one account, owns the session.

### Cited Findings
- `--add-dir`: "Add additional working directories for Claude to read and edit files. Grants file access; Claude Code doesn't discover most `.claude/` configuration from these directories." Persist it with `permissions.additionalDirectories`. Example: `claude --add-dir ../apps ../lib`. — [CLI reference](https://code.claude.com/docs/en/cli-reference)
- Skills in an added directory's `.claude/skills/` do load, even in bare mode. Its commands and agents do not. — [Headless](https://code.claude.com/docs/en/headless)
- Worktrees give parallel sessions separate checkouts. Sessions dispatched from agent view (`claude agents`, research preview) each move into their own worktree. — [Run agents in parallel](https://code.claude.com/docs/en/agents)
- Projects: cloud threads clone the project's repos and can add more repos on demand. They use each repo's CLAUDE.md but not its `.mcp.json` or hooks. — [Projects](https://code.claude.com/docs/en/claude-projects)
- Agent teams: "Cross-layer coordination: changes that span frontend, backend, and tests, each owned by a different teammate." — [Agent teams](https://code.claude.com/docs/en/agent-teams)

### Inferences
- The pragmatic answer for "finish the feature end-to-end" is this: Dev A, or a shared Team-org Project, runs one session with both repos. Dev B reviews the frontend PR instead of driving a second Claude.

### Gaps
- None material.

---

## 10. Claude Managed Agents (API)

### Takeaway
Managed Agents (beta, `managed-agents-2026-04-01`) supports **multiagent sessions**. A coordinator delegates to up to 20 predefined agents, one level deep, sharing a sandbox, filesystem and vault. It runs on the API under one org's credentials. It is a way to build a custom backend+frontend agent pair server-side, not a bridge between two people's Claude Code CLIs.

### Cited Findings
- Multiagent orchestration is "Coordinate multiple agents within a single session". Status is beta, header `managed-agents-2026-04-01`. It is not ZDR-eligible. It is available on the Claude API, Bedrock (coordinator type only), Claude Platform on AWS and Google Cloud (Anthropic managed). — [Multiagent orchestration](https://platform.claude.com/docs/en/managed-agents/multiagent-orchestration)
- Config: `multiagent: {type: "multiagent_20261001", subagents: {type:"enabled", predefined_agents:[...]}}`. A `coordinator` type also exists. — [Multiagent orchestration](https://platform.claude.com/docs/en/managed-agents/multiagent-orchestration)
- Agents in a multiagent session have isolated event streams but share sandbox, filesystem and vault credentials. Delegation is one level deep, with up to 20 unique agents. Threads are listed via `GET /v1/sessions/{session_id}/threads`. These details come from search-result summaries of the docs, not verified line by line. — [Multiagent sessions](https://platform.claude.com/docs/en/managed-agents/multi-agent); [Session threads](https://platform.claude.com/docs/en/managed-agents/session-threads)

### Inferences
- Relevant only if the team wants to build its own "feature bot" service. Not relevant to two developers' existing Claude Code CLI sessions.

### Gaps
- The 20-agent and one-level limits come from search summaries. I did not confirm them line by line.

---

## Summary matrix (for report writer)

| Mechanism | Cross-machine | Cross-account | Status | Key requirement |
|---|---|---|---|---|
| Cross-session messaging (SendMessage) | Yes, via Remote Control or cloud | **No**, "your sessions" only | GA in CLI v2.1.224+ | claude.ai login; Remote Control on both; Team orgs need Owner to enable Remote Control |
| Agent teams | No, one machine | No | Experimental, off by default | `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1`, interactive only |
| Channels (custom webhook, Telegram, Discord, iMessage) | Yes | **Yes**, sender allowlist | Research preview | Owner sets `channelsEnabled`; custom ones need `--dangerously-load-development-channels`; Bun |
| Scheduled-task API trigger (`/fire`) | Yes (cloud) | Yes, anyone holding the bearer token | Research preview, beta header | Org "Remote sessions" toggle; starts a new cloud session per call |
| `claude -p --cloud <id>` follow-up | Yes | Presumed owner-only | GA | Session owner's login |
| Session sharing (Team link) | n/a | View-only | GA | Org sharing on; GitHub repo access |
| GitHub Action `@claude` | Yes (CI) | Yes, via repo permissions | v1 GA | `allowed_bots` for bot-to-bot; token that triggers workflows |
| Claude Tag (Slack) | Yes | One shared Claude per channel; ignores other bots | Beta (Team/Enterprise) | Slack paired to org; usage balance |
| Projects (multi-repo coordinator) | Cloud | Single owner | Public beta | GitHub repos connected |
| `--add-dir` / one session both repos | n/a | n/a | GA | Both repos on one machine |
| Managed Agents multiagent | Server-side | One API org | Beta | API key; `managed-agents-2026-04-01` |
