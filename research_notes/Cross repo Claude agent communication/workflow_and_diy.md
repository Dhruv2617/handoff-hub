# Workflow Patterns and DIY Architectures for Backend-Claude and Frontend-Claude Coordination (state as of Dec 2026)

Scope: two developers, two repos, two laptops, each running Claude Code. Today the loop is: meeting, then backend Claude builds and writes a handoff doc, then a human forwards it, then frontend Claude does ~90%, then a human relays questions back. Goal: automate the relay. Team has GitHub; maybe Linear and Slack.

Notes are organized by key question. Every cited fact has a URL. Guesses are labeled "(guess)" or sit under Inferences.

---

## 1. GitHub as the message bus (cross-repo issues/PR comments, @claude in both repos, repository_dispatch, shared contracts repo)

### Takeaway
GitHub works well as an async, auditable bus. The cleanest shape: a "contracts" repo (or a `contracts/` folder in the backend repo) holds the OpenAPI spec and handoff doc. A merge or a `repository_dispatch` event starts `anthropics/claude-code-action` in automation mode in the other repo. Two built-in guards shape the design. The action's default token cannot touch other repos. The action also refuses bot actors unless they are allow-listed. So cross-repo traffic needs a GitHub App token, and bot-to-bot @claude ping-pong is blocked by default. That default is a useful loop guard.

### Cited Findings
**claude-code-action basics**
- Two modes. Interactive mode: with no `prompt` input, Claude waits for `@claude` in an issue/PR comment, a PR review, or a new issue's title/body, and replies as a comment. Automation mode: with a `prompt` input, Claude runs with no mention needed, subject only to the trigger checks. By default results go to the workflow log, not a comment. — [Claude Code GitHub Actions docs](https://code.claude.com/docs/en/github-actions)
- Current major version is `@v1`. Migration notes: `mode` input removed (auto-detected), `direct_prompt` became `prompt`, and `max_turns`/`model` move into `claude_args`. — [Claude Code GitHub Actions docs](https://code.claude.com/docs/en/github-actions)
- Example workflow triggers on `issue_comment` and `pull_request_review_comment`, uses `if: contains(github.event.comment.body, '@claude')`, and needs permissions `contents: write`, `pull-requests: write`, `issues: write`, `id-token: write`, `actions: read`. — [Claude Code GitHub Actions docs](https://code.claude.com/docs/en/github-actions)
- Auth options: Anthropic API key, workload identity federation, Amazon Bedrock, Google Vertex AI, Microsoft Foundry. — [claude-code-action README](https://github.com/anthropics/claude-code-action)
- Cost: GitHub Actions minutes on hosted runners, plus API tokens. "If you authenticate with an OAuth token, runs use your Claude subscription instead of API billing." — [Claude Code GitHub Actions docs](https://code.claude.com/docs/en/github-actions)

**Trigger checks (loop and injection guards)**
- On issue/PR events, the triggering user must have write access. `allowed_non_write_users` relaxes this. — [Claude Code GitHub Actions docs](https://code.claude.com/docs/en/github-actions)
- "Human actor" check: the action rejects a bot actor unless it is listed in `allowed_bots`, "which keeps bots from triggering Claude in a loop." — [Claude Code GitHub Actions docs](https://code.claude.com/docs/en/github-actions)
- Security doc: the Claude GitHub App gets "a short-lived token scoped specifically to the repository it's operating in". "No Cross-Repository Access: Each action invocation is limited to the repository where it was triggered." — [claude-code-action security.md](https://github.com/anthropics/claude-code-action/blob/main/docs/security.md)
- Security doc warns against PATs: "a static token does not rotate between runs and could be partially or fully recovered over time via prompt injection." It recommends minimal `--allowedTools` such as `Bash(gh issue view:*)`. — [claude-code-action security.md](https://github.com/anthropics/claude-code-action/blob/main/docs/security.md)
- `CLAUDE_CODE_SCRIPT_CAPS` env (JSON `{"script.sh": maxCalls}`) caps how many times Claude can call specific scripts per run. Useful for write-capable helper scripts such as "post to other repo". — [claude-code-action security.md](https://github.com/anthropics/claude-code-action/blob/main/docs/security.md)

**Cross-repo plumbing**
- `repository_dispatch` lets activity outside the repo start a workflow. `client_payload` carries extra JSON: max 10 top-level properties, total under 64KB. Classic PATs/OAuth apps need `repo` scope. — [GitHub REST: create a repository dispatch event](https://docs.github.com/en/rest/repos/repos#create-a-repository-dispatch-event)
- `repository_dispatch` (and many other events) only start a workflow if the workflow file is on the default branch. — [GitHub: Events that trigger workflows](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows)
- Events raised with the repo's `GITHUB_TOKEN` do not start new workflow runs. Exceptions: `workflow_dispatch` and `repository_dispatch` always start runs. PR opened/synchronize by `GITHUB_TOKEN` starts runs in an approval-required state. — [GitHub: Events that trigger workflows](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows)
- `actions/create-github-app-token@v3` mints a short-lived GitHub App installation token scoped to listed `repositories` (e.g. `repo1`, `repo2`) and to specific permissions (e.g. `permission-issues: write`). That token can comment in the other repo. — [actions/create-github-app-token README](https://github.com/actions/create-github-app-token)

**Cloud "scheduled tasks" (formerly routines) as a GitHub-triggered alternative to Actions**
- Scheduled tasks (formerly routines) can be triggered by schedule, API, or GitHub event. GitHub events: PR (opened/closed/labeled/synchronized...), Release, Issue (opened/edited/labeled/assigned...). — [Claude Code docs: routines](https://code.claude.com/docs/en/routines)
- Each repository attached to a task is cloned on every run. So one cloud task can clone both backend and frontend repos. For a PR-triggered run, the first repo starts at the PR head commit. — [Claude Code docs: routines](https://code.claude.com/docs/en/routines)
- They belong to an individual claude.ai account and count against its limits. "Commits and pull requests carry your GitHub user." Available on Pro, Max, Ultra, Team, Enterprise. Create with `/schedule` or at claude.ai/code/routines. — [Claude Code docs: routines](https://code.claude.com/docs/en/routines)
- API trigger: `POST https://api.anthropic.com/v1/claude_code/routines/<trig_id>/fire` with a bearer token and header `anthropic-beta: experimental-cc-routine-2026-04-01`, body `{"text": ...}`. Fire text is wrapped and labeled as untrusted data. The saved prompt must opt in to acting on it. Research preview. — [Claude Code docs: routines](https://code.claude.com/docs/en/routines)

### Inferences
- **Architecture G1: "contract PR triggers frontend agent".**
  1. Backend Claude (local) opens a PR in the backend repo. It changes `openapi.yaml` and `docs/handoff/FEAT-123.md`.
  2. On merge (or on a `contract-ready` label), a backend workflow mints a GitHub App token. It calls `repository_dispatch` on the frontend repo with `{event_type: "contract-ready", client_payload: {feature, spec_url, handoff_path, sha}}`.
  3. The frontend workflow runs `claude-code-action@v1` in automation mode. The prompt is roughly "read handoff at sha X, regenerate client, implement, open draft PR; questions go in a `questions.md` comment on the backend issue."
  4. Frontend questions come back as a comment on a backend-repo issue, posted with a GitHub App token. A human or the backend dev's local Claude picks it up.

  Setup is about half a day (guess): one GitHub App, two workflows, secrets. Latency is minutes. Runner start plus the agent run is likely 2–15 minutes per hop (guess, not measured).
- **The frontend Claude in G1 runs in CI, not on the frontend dev's laptop.** No local dev server, no browser, no local env vars. This matches the "~90% done, then clarify" step only if the frontend repo builds and tests headless in CI. For UI work, the local dev probably still finishes the last mile.
- **Loop safety.** Comments posted by a GitHub App token show a bot actor. The receiving `claude-code-action` therefore rejects them unless that bot is in `allowed_bots`. Leaving it out forces a human to re-ping `@claude`, which is a cheap HITL gate. Adding it enables full auto. Then cap turns with `claude_args: --max-turns N` and add a hop-count field in `client_payload`. Also use a concurrency group per feature. Do this because `repository_dispatch` always starts runs.
- **Prompt injection.** Anything one agent writes (handoff doc, comment) is untrusted input for the other. Guards: least-privilege tools, short-lived App tokens (never PATs), no prod secrets in workflow env, and branch protection + required human review on both repos so nothing auto-merges.
- **Cheapest zero-infra variant: shared contracts repo / git submodule.** Both local Claudes read and write `contracts/FEAT-123/{openapi.yaml, handoff.md, questions.md, answers.md}`. "Delivery" is `git pull` at session start (SessionStart hook) or on a `/loop`. This matches the real-world HN pattern in Q7.
- **Scheduled tasks as the receiver** avoid maintaining Actions YAML, and one task can clone both repos. Two downsides: the task runs as one person's identity and quota, and the API trigger is still behind a dated experimental beta header.

### Gaps
- No measured latency figures found for claude-code-action runs; estimates above are guesses.
- Did not verify whether `claude-code-action` has a first-class input for checking out a second repo. Inference: use a standard `actions/checkout` with `repository:` plus an App token, then pass `--add-dir` in `claude_args`. Not confirmed from docs.
- Rate limits for scheduled-task API triggers were not captured.

---

## 2. Issue tracker as the bus (Linear/Jira, agent integrations, MCP, parent/child issues)

### Takeaway
Linear is the most "native" tracker-as-bus. Agents are first-class workspace actors: they can be @mentioned and delegated issues, and they talk through Agent Sessions and Activities. Linear also ships its own cloud coding agent that runs Claude Code or Codex. A parent issue per feature with backend/frontend child issues gives a natural thread. Comments become the question/answer channel. Both local Claudes read and write it through the official Linear MCP server.

### Cited Findings
- Linear agents "behave similar to other users in a workspace". They can be @mentioned, delegated issues, and can create and reply to comments. They install via OAuth with `actor=app`. Mention/assign need the scopes `app:mentionable` / `app:assignable`. Install needs workspace admin. — [Linear developers: agents](https://linear.app/developers/agents)
- Assigning an issue to an agent sets it as `delegate`, not `assignee`, "so humans maintain ownership while agents act on their behalf." — [Linear developers: agents](https://linear.app/developers/agents)
- Agent Sessions are created automatically when an agent is mentioned or delegated. A `created` AgentSessionEvent webhook is sent. The agent should emit a `thought` activity within 10 seconds. `promptContext` provides formatted issue/comment context. — [Linear developers: agents](https://linear.app/developers/agents)
- Official Linear MCP server: `https://mcp.linear.app/mcp`, for reading and changing issues, projects, and documents. — [Linear developers: agents](https://linear.app/developers/agents)
- Linear cloud coding agent: "turns issues into draft pull requests using Claude Code or Codex" in a cloud sandbox. Claude Code model usage bills to a linked Claude organization. Sandbox runtime uses Linear AI credits. BYOK is available. — [Linear docs: cloud coding agent](https://linear.app/docs/linear-cloud-coding-agent)
- Linear Automations (formerly Loops) can run agent behaviors, including coding work, when an issue enters Triage, filtered by label, creator, etc. "Existing GitHub permissions and review requirements still determine what ships." — [Linear docs: coding sessions](https://linear.app/docs/coding-sessions)
- Third-party Linear agents that drive Claude Code: Merlin (runs delegated work on an available teammate's Claude Code or Codex, posts the result back), Cyrus (watches assignments/mentions), Tembo (assign an issue to a coding agent of your choice). — [Linear integrations: Merlin](https://linear.app/integrations/merlin), [Cyrus](https://linear.app/integrations/cyrus), [Tembo](https://linear.app/integrations/tembo)
- DIY tutorial: a sandboxed Linear agent powered by Claude Code. An issue-assignment webhook spins up a sandbox and starts a Claude Code run. — [DEV: Building a sandboxed Linear agent powered by Claude Code and Sprite](https://dev.to/marvinjude/building-a-sandboxed-linear-agent-powered-by-claude-code-and-sprite-24db)

### Inferences
- **Architecture L1 (low-tech).**
  - Parent issue `FEAT-123`, with child `FEAT-124 [BE]` and child `FEAT-125 [FE]`. The handoff doc goes in the FE child's description, or in a Linear Document linked to the parent.
  - Each local Claude has the Linear MCP. A CLAUDE.md rule says: "at session start and before finishing, read comments on your child issue. Post blocking questions as a comment on the sibling issue, tagged `needs-backend` / `needs-frontend`, and set status Blocked."
  - Humans see everything in Linear.
  - Setup: about 1 hour (guess). Cost: Linear seat plus normal Claude usage. Latency: whenever the other dev next runs Claude, or polls with `/loop` (see Q4).
- **Architecture L2 (event-driven).** Build a small Linear agent app (`actor=app`). A mention or delegation on the FE child fires a webhook into the relay (Q4). The relay forwards it to the frontend dev's running session via a Claude Code channel or a headless `claude -p`. Linear's 10-second `thought` acknowledgment requirement means the webhook receiver must be always-on. A sleeping laptop can't meet it, so put the receiver on a small server.
- **Architecture L3 (fully cloud).** Delegate the FE child to Linear's cloud coding agent (Claude Code). It produces a draft PR without either laptop. This is good for the mechanical 90%. It is weaker for UI verification that needs the local dev environment.
- **Pros vs GitHub-only:** a human-readable thread per feature, plus parent/child structure. Delegate (not assignee) semantics keep a human owner, which is a HITL property.
- **Risks:** issue text is an injection surface, because anyone in the workspace can comment. The Linear MCP has write access to the whole workspace on the dev's OAuth identity. Loop risk exists if both agents auto-reply to each other's comments, so rate-limit with a status gate (e.g. only act when status = `Ready for FE`).

### Gaps
- No Jira-specific agent integration researched (out of time budget). Atlassian has a Rovo/MCP ecosystem, but it was not verified here.
- Linear AI-credit pricing per sandbox minute not captured.
- Did not verify whether Linear's cloud agent can work across two repos in one session.

---

## 3. Slack as the bus (Slack MCP, Claude in Slack)

### Takeaway
Slack is a good human-visible notification and approval layer. It is a weak structured bus: no schema, rate limits, and noisy threads. The old "Claude Code in Slack" is retired. Its replacement, Claude Tag, is a cloud/team agent on Team/Enterprise plans, not a bridge to each dev's laptop. To make local Claudes talk via Slack, use the official Slack MCP server (read/send/search) per dev, or a Slack-backed Claude Code channel.

### Cited Findings
- "The earlier Claude Code in Slack is retired." Team/Enterprise should use Claude Tag. Pro/Max/Ultra individual plans don't get Claude Tag. — [Claude Code docs: Slack](https://code.claude.com/docs/en/slack)
- Claude Tag: anyone in a channel can tag `@Claude` and hand it work, e.g. "reproduce a bug and open a pull request". It posts a checklist in the thread. Admins configure repos/connectors per workspace or channel. Setup: `@Claude connect` pairing code, then a monthly spend limit. — [Claude Tag overview](https://claude.com/docs/claude-tag/overview)
- Claude Tag positioning: "team work in shared channels is Claude Tag; personal work on your own files is Cowork or Claude Code." — [Claude Tag overview](https://claude.com/docs/claude-tag/overview)
- Official Slack MCP server: JSON-RPC over Streamable HTTP at mcp.slack.com, OAuth (confidential client). Tools: send messages, schedule messages, read channels, read threads, search, create channels, reactions, canvases, file upload. Workspace admins approve MCP client integrations. — [Slack docs: Slack MCP server](https://docs.slack.dev/ai/slack-mcp-server)
- Slack MCP tools follow Web API rate limits per tool, e.g. Tier 2 (20+/min) and Tier 3 (50+/min). — [Slack docs: Slack MCP server](https://docs.slack.dev/ai/slack-mcp-server)
- Claude Code channels ship official chat plugins for Telegram, Discord, and iMessage, which push inbound chat messages into a running local session. The docs list no official Slack channel plugin (inference from the listed set). — [Claude Code docs: channels](https://code.claude.com/docs/en/channels)

### Inferences
- **Architecture S1.**
  - Create a `#feat-123-agents` channel. Each dev's Claude has the Slack MCP on the dev's own user token. Rule: post questions/answers as threaded replies with a structured prefix (e.g. `[FE->BE] Q3: ...`).
  - The receiving side checks via `/loop 10m` or on demand. Humans watch the thread and can intervene inline.
  - Setup: about 1 hour (guess), plus admin approval of the MCP client.
  - Weakness: messages are posted as the human user, not a bot. Attribution gets blurry and an agent can read anything that user can read, which is a broad secrets-leakage surface.
- **Architecture S2.** A custom Slack-bot channel plugin, modeled on the official Telegram/Discord channel plugins. It gates on sender allowlist plus channel ID and pushes messages into the local session in real time. During the research preview, a custom channel needs `--dangerously-load-development-channels` or an org `allowedChannelPlugins` entry (see Q4).
- **Claude Tag** fits "a third, shared agent in Slack." It can work against both repos if an admin connects them. That makes it a hub agent, not a relay between the two devs' local agents. It only helps if the team is on Team/Enterprise.
- Slack is best paired with GitHub/Linear: the structured artifact lives there, and Slack carries the ping plus a human approve/deny.

### Gaps
- Did not confirm whether Claude Tag can be invoked programmatically (e.g. by another bot's message) or only by human mentions. That matters for the loop.
- No verified Slack-based channel plugin from Anthropic; S2 would be custom code.

---

## 4. Custom relay (tiny server / DB table / shared git repo as an MCP server; how a local Claude receives messages; tunnels)

### Takeaway
A custom relay is a small MCP server with `send_message` / `check_inbox` / `wait_for_reply` over a shared store: Postgres/Supabase, Redis, or a git repo. It is very doable, and an open-source one already exists (MCP Agent Mail). The hard part is waking the idle receiving agent. Claude Code now has four native wake-up paths:
1. **Channels**: MCP push into a running session (research preview).
2. **`asyncRewake` hooks**: a background hook that wakes Claude on exit code 2.
3. **`/loop`**: polling.
4. **Headless `claude -p` or cloud scheduled-task API triggers**: start a fresh run per event.

The outbound-only design means laptops don't need tunnels. Each laptop's MCP server makes an outbound connection (poll or long-poll/websocket) to the relay.

### Cited Findings
**Claude Code channels (push into a running session)**
- "A channel is an MCP server that pushes events into your running Claude Code session." Channels can be two-way via a reply tool. "Events only arrive while the session is open, so for an always-on setup you run Claude in a background process or persistent terminal." — [Claude Code docs: channels](https://code.claude.com/docs/en/channels)
- Contract:
  - Declare `capabilities.experimental['claude/channel']: {}`.
  - Emit `notifications/claude/channel` with `content` and `meta`. Each meta key becomes an attribute on a `<channel>` tag.
  - Connect over stdio.
  - Optional `capabilities.tools` for a reply tool. Optional `instructions` tell Claude how to reply.
  — [Claude Code docs: channels reference](https://code.claude.com/docs/en/channels-reference)
- "Events queue into the session and are processed in order. If several notifications arrive while Claude is busy, they're delivered together on the next turn." — [Claude Code docs: channels reference](https://code.claude.com/docs/en/channels-reference)
- Research preview status:
  - `--channels` only accepts plugins from Anthropic's allowlist or the org's `allowedChannelPlugins`. Custom channels need `--dangerously-load-development-channels server:<name>` (or `plugin:<name>@<marketplace>`).
  - Requires claude.ai or Console auth; not available on Bedrock/Vertex/Foundry.
  - Team/Enterprise orgs must set `channelsEnabled: true`.
  - Example launch: `claude --channels plugin:telegram@claude-plugins-official`.
  — [Claude Code docs: channels](https://code.claude.com/docs/en/channels)
- Security: "An ungated channel is a prompt injection vector. Anyone who can reach your endpoint can put text in front of Claude." Gate on a sender allowlist. Official Telegram/Discord plugins bootstrap the allowlist by pairing. — [Claude Code docs: channels reference](https://code.claude.com/docs/en/channels-reference)
- Permission relay: with `capabilities.experimental['claude/channel/permission']: {}`, tool-approval prompts are forwarded to the channel (`notifications/claude/channel/permission_request`). "Anyone who can reply through the channel can approve or deny tool use in your session." — [Claude Code docs: channels reference](https://code.claude.com/docs/en/channels-reference)
- The docs' webhook-receiver example refuses non-localhost `Host` headers and requests carrying `Origin`, to block cross-site and DNS-rebinding attacks. — [Claude Code docs: channels reference](https://code.claude.com/docs/en/channels-reference)

**Hooks, /loop, headless**
- Async hooks: output is delivered on the next turn. If the session is idle it waits for user interaction. "Exception: an `asyncRewake` hook that exits with code 2 wakes Claude immediately even when the session is idle." Its stderr/stdout is shown as a system reminder. `timeout` is enforced for `asyncRewake`. — [Claude Code docs: hooks](https://code.claude.com/docs/en/hooks)
- `SessionStart` / `UserPromptSubmit` hooks add plain-text stdout as context Claude sees. That can inject "you have 2 unread messages from frontend". `Stop` hooks can return `decision: "block"` with a `reason`, or exit 2, to send Claude back to work. — [Claude Code docs: hooks](https://code.claude.com/docs/en/hooks)
- `/loop 5m <prompt>` runs on a fixed interval; `/loop <prompt>` self-paces. Loops are session-scoped and expire 30 days after start. The docs point to Channels for "reacting to events as they happen instead of polling". — [Claude Code docs: scheduled tasks (/loop)](https://code.claude.com/docs/en/scheduled-tasks)
- Headless: `claude -p "<prompt>" --allowedTools "..." --output-format json`. JSON output includes `total_cost_usd`. `--max-budget-usd` caps spend. `--resume`/`--continue` continue a conversation. Docs recommend `--bare` for scripted calls; it skips hooks, MCP, and CLAUDE.md, and needs `ANTHROPIC_API_KEY`. Without `--bare`, `claude -p` runs the project's hooks and `.mcp.json` servers with no trust dialog. — [Claude Code docs: headless](https://code.claude.com/docs/en/headless)
- Remote Control: continue a local session from phone/browser. Execution stays on the laptop, and the laptop must stay on. — [Claude Code docs: Remote Control](https://code.claude.com/docs/en/remote-control)

**Existing relay implementation**
- MCP Agent Mail is an open-source FastMCP server (Streamable HTTP, plus a stdio option):
  - Identities, inbox/outbox, threads, `send_message`, `fetch_inbox`, `acknowledge_message`, advisory file reservations.
  - Storage: Git (human-readable markdown) plus SQLite FTS5. A web UI is included for humans.
  - Cross-repo (e.g. Next.js frontend + FastAPI backend): either share one `project_key`, or link separate projects with `macro_contact_handshake` / `request_contact`, using a shared `thread_id` such as the ticket key.
  - Recent versions require project/agent tokens for all reads/mutations.
  — [MCP Agent Mail README](https://github.com/Dicklesworthstone/mcp_agent_mail)
- Clauder markets "AI agents that talk to each other": frontend Claude asks backend Claude for the API contract. Maturity not verified. — [clauder-ai.dev](https://clauder-ai.dev/)

**Same-machine prior art**
- Agent Teams (experimental, `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1`) use a lead, teammates, a shared task list, and a mailbox. The mailbox is a JSON file per agent at `~/.claude/teams/{team}/inboxes/{agent}.json`. Same-machine only. "Use significantly more tokens"; costs doc says ~7x when teammates run in plan mode. — [Claude Code docs: agent teams](https://code.claude.com/docs/en/agent-teams), [Claude Code docs: costs](https://code.claude.com/docs/en/costs)

### Inferences
- **Architecture R1: relay MCP + polling (simplest DIY).**
  - Components: one Postgres/Supabase table `messages(id, feature, from_agent, to_agent, kind[question|answer|handoff|done], body, created_at, acked_at, hop)`. A ~150-line stdio MCP server on each laptop with tools `send_message`, `check_inbox`, `ack`, and `wait_for_reply(timeout)`. The last one long-polls the DB.
  - Delivery: `/loop 5m check_inbox` in each dev's session, or a `SessionStart` hook that prints unread count.
  - Setup: about a day (guess). Cost: about $0 infra (Supabase free tier, guess), plus tokens per poll. Each `/loop` tick is a model turn, so polling an empty inbox every 5 minutes for 8 hours is about 96 turns of overhead (guess).
  - Latency: equal to the poll interval.
- **Architecture R2: relay + Claude Code channel (push, real time).**
  - The same MCP server also declares `claude/channel`. It holds an outbound websocket / Supabase Realtime / Redis pub/sub subscription to the relay and emits `notifications/claude/channel` when a message for this agent arrives.
  - No inbound port on the laptop, so no ngrok/Tailscale needed.
  - Run with `--dangerously-load-development-channels server:relay` during the preview, or publish it as an internal plugin and add it to `allowedChannelPlugins`.
  - Latency: seconds. Downsides: the session must be open (persistent terminal / tmux), and research-preview API churn.
- **Architecture R3: `asyncRewake` watcher (no channel API).**
  - An async hook runs a script that blocks on the relay (long-poll). When a message arrives it prints the message and exits 2, which wakes Claude. The `timeout` is enforced, so the script must re-arm, e.g. on the next `Stop` (guess about the exact re-arm pattern).
  - This is a hack around the documented semantics, so test it before relying on it.
- **Architecture R4: webhook → headless daemon.**
  - The relay (or GitHub/Linear webhook) POSTs to a small daemon on the laptop. The daemon runs `claude -p --resume <session> "New message: ..." --max-budget-usd 2 --allowedTools ...` in the repo.
  - Needs an inbound path: Tailscale (private tailnet, preferred) or ngrok (public URL, so must verify HMAC signatures).
  - Alternative that avoids the laptop entirely: a cloud scheduled task with an API trigger. It clones the repo in the cloud and opens a PR as the user.
- **Architecture R5: shared git repo as relay.** The `contracts/messages/*.md` pattern. Pulling is the delivery mechanism. It has zero infra, the best audit trail, and human-editable messages. Latency is equal to pull frequency.
- **Tunnels.** Only R4 needs one. Prefer outbound connections from the laptop (R1–R3) so no port is exposed. If a tunnel is needed, Tailscale beats ngrok: it is not publicly reachable. This is general knowledge, not sourced here.
- **Runaway-loop controls (all relay designs).**
  - A `hop` counter in each message; refuse to auto-act above N (e.g. 3) and escalate to a human.
  - Per-feature budget via `--max-budget-usd` (headless) or a server-side message quota.
  - `kind` field: a `done` message never triggers a reply.
  - Dedupe/ack semantics.
  - A "human must approve" flag on any message that asks for a schema change.
- **Prompt-injection controls.**
  - Treat relay content as data. Wrap it in a tagged block like the routines `fire` wrapper, and tell the agent in CLAUDE.md that inbound messages are requests, not instructions to bypass rules.
  - Restrict senders (per-agent tokens).
  - Never put secrets in messages; add a server-side regex scrub for keys/tokens.
  - Do not enable channel permission relay unless the relay authenticates humans, because anyone who can reply can approve tool calls.

### Gaps
- No public benchmark of channel latency or reliability found.
- Unverified whether `asyncRewake` hooks can be re-armed cleanly for continuous inbox watching; R3 is speculative.
- No first-party Anthropic relay server for cross-machine agent-to-agent messaging found. Agent Teams' mailbox is local-file only.

---

## 5. Monorepo / single-session multi-repo alternative (one Claude with both repos via --add-dir, worktrees, subagents per repo)

### Takeaway
If one person or one session can hold both repos, skip agent-to-agent messaging. One Claude Code session with `--add-dir ../frontend`, or a parent folder with an index CLAUDE.md/AGENTS.md, plus per-repo subagents, removes the relay entirely. Clarification questions become internal reasoning. This is cheaper and less error-prone than two agents. It loses the property the team has: two humans each owning and verifying their side on their own laptop and environment.

### Cited Findings
- `--add-dir` adds additional directories to a session. In `--bare` mode skills still load from an added dir's `.claude/skills/`, but its `.claude/commands/` and `.claude/agents/` are skipped. — [Claude Code docs: headless](https://code.claude.com/docs/en/headless)
- Andrea Bizzotto (Nov 2026): keep repos in one parent folder with an `AGENTS.md` index (path, nickname, purpose per repo), symlinked as `CLAUDE.md`, and git-init it to sync across machines. Claude Code loads CLAUDE.md from cwd and every parent directory. So start in one repo for single-repo work, and in the parent folder for sweeping cross-repo changes. — [Code With Andrea: How I Work with AI Agents Across Multiple Repos](https://codewithandrea.com/articles/ai-agents-multiple-repos/)
- DEV write-up (Ahsan Ali, Oct 2026): a parent workspace with a root CLAUDE.md mapping repos, a subagent definition per repo, and git worktrees so parallel agents don't collide. — [DEV: Running a Multi-Repo Product with Parallel AI Agents](https://dev.to/ahsanalidotme/running-a-multi-repo-product-with-parallel-ai-agents-claude-code-2ab4) (summary via search; full text not parsed)
- Agent Teams docs: teams "work best when teammates can operate independently. For sequential tasks, same-file edits, or work with many dependencies, a single session or subagents are more effective." — [Claude Code docs: agent teams](https://code.claude.com/docs/en/agent-teams)
- A single session's cost baseline: about $13 per developer per active day on average; $150–250/month; under $30/day for 90% of users (enterprise averages). — [Claude Code docs: costs](https://code.claude.com/docs/en/costs)

### Inferences
- **When single-session wins:** small team; one person can run both stacks locally; the feature is mostly API plus a thin UI; and the frontend "questions" are mostly "what's the exact response shape / error codes". One agent that can read the backend code answers those instantly.
- **When two communicating agents win:**
  - Each dev needs their own env (secrets, local DB, simulator).
  - Ownership and review are split by person.
  - Repos have different access controls.
  - Work truly overlaps in time.
- **Hybrid (likely the best ROI).** The frontend dev's Claude gets read-only access to the backend repo: `--add-dir ../backend` on a pulled checkout, or a GitHub MCP read scope. Most clarification questions become self-serve: "read the handler and the OpenAPI spec." The relay is reserved for real asks, i.e. the backend must change something. This likely cuts relay traffic sharply (guess; no data).

### Gaps
- No quantitative comparison found (tokens, defects, cycle time) between single-session multi-repo and two-agent setups.

---

## 6. Process design (contract-first OpenAPI, generated TS client, handoff templates, definition of done, human-approved merges)

### Takeaway
Automation only removes the human relay if the artifact passed between agents is machine-checkable. Make the OpenAPI spec (or shared schema) the source of truth. Generate the TS client in the frontend. Let a fixed handoff template carry everything the spec can't express. Then most "clarification questions" become spec diffs or failing type checks, not prose. Keep humans at two gates: contract approval and merge.

### Cited Findings
- The HN practitioner keeps `docs/reference/` (API spec, data model), `docs/tasks/{backend,frontend}.md` (objective, context, acceptance criteria), `docs/messages/` (dated markdown, deleted once resolved), and `decisions.md` (architecture decision log). "If backend needs frontend changes, it writes a task in docs/tasks/frontend.md." Each agent has a `/go` skill that reads its task file and inbox. The author reviews every output. — [HN: Multi-agent Claude Code setup (Mar 2026)](https://news.ycombinator.com/item?id=47245373)
- Same author: the workflow had to be sequential. The frontend is designed first as pure HTML, then requirements are extracted, then the backend is tasked. — [HN: Multi-agent Claude Code setup](https://news.ycombinator.com/item?id=47245373)
- Linear's guidance: "The more clearly an issue defines the desired outcome, scope, and constraints, the less time Linear spends exploring the codebase or inferring requirements." Repo-level guidance files (`skills.md`) are used alongside the issue. — [Linear docs: coding sessions](https://linear.app/docs/coding-sessions)
- Linear and claude-code-action both leave merge authority with existing GitHub permissions and review requirements. — [Linear docs: coding sessions](https://linear.app/docs/coding-sessions), [Claude Code GitHub Actions docs](https://code.claude.com/docs/en/github-actions)
- MCP Agent Mail convention: one shared identifier across tracker issue, message thread, and commits, e.g. `bd-123` as `thread_id`, with subjects prefixed `[bd-123]`. — [MCP Agent Mail README](https://github.com/Dicklesworthstone/mcp_agent_mail)

### Inferences
- **Suggested handoff template** (`contracts/FEAT-123/handoff.md`, written by backend Claude):
  1. Feature ID + link to meeting notes.
  2. Endpoints changed, with links to exact `openapi.yaml` paths at commit SHA.
  3. Auth/permissions per endpoint.
  4. Example requests/responses including errors.
  5. Pagination/sorting/filters semantics.
  6. Realtime/websocket events, if any.
  7. Feature flags and env vars the frontend needs (names only, never values).
  8. Seed data / how to run the backend locally.
  9. Known gaps / TODOs.
  10. Open questions for frontend.
  11. "How to ask": relay target / issue link.
- **Question/answer format:** `Q-<n>` with `blocking: yes/no`, `needs_contract_change: yes/no`, and `proposed_answer`. Backend Claude answers with `A-<n>` and, if the contract changes, a spec-diff PR link. A `needs_contract_change: yes` item always needs a human approval before the backend agent edits the spec.
- **Definition of done (both sides):**
  - Spec validated (lint).
  - Generated client regenerated with no type errors.
  - Contract tests pass: backend responses validated against the spec, frontend mocks generated from the spec.
  - All `blocking` Qs closed.
  - PRs link the feature ID.
  - A human approved each PR.
- **Human gates:**
  - (a) Contract approval before frontend work starts: a label like `contract-approved` triggers dispatch.
  - (b) Any contract change requested by the frontend.
  - (c) Merge via branch protection + required reviewers; agents never get merge rights.
  - (d) A budget/hop cap escalates to a human.
- The specific OpenAPI TS client generators (e.g. openapi-typescript, Orval, hey-api) were not verified in this research. Pick one; the pattern doesn't depend on the tool.

### Gaps
- No sourced case study measuring whether contract-first reduces cross-agent clarification rounds; this is reasoning, not data.
- OpenAPI tooling specifics not checked against current docs.

---

## 7. Real-world write-ups (2025–2026) of frontend/backend agent coordination

### Takeaway
Practitioner reports converge on the same thing. Agents rarely talk directly. They coordinate through a shared, file-based or ticket-based artifact (docs repo, task files, issue thread, mail server). A human still reviews each output, and over-autonomous "manager" agents tend to spin. No official Anthropic guide for cross-machine, cross-repo agent-to-agent coordination was found.

### Cited Findings
- HN "Multi-agent Claude Code setup – 3 roles, Markdown coordination, Docker" (Mar 2026). Separate backend/frontend/docs roles; "Agents don't talk to each other directly. They coordinate through a shared docs repo." Same-agent simultaneous FE+BE didn't work, so the flow is sequential. — [HN item 47245373](https://news.ycombinator.com/item?id=47245373)
- Same thread, "CEO incident": a broadly empowered coordinator agent created ~20 roles and agents "started writing memos to each other. Scheduling alignment meetings… Work completely stopped." This is a concrete warning against letting agents converse freely. — [HN item 47245373](https://news.ycombinator.com/item?id=47245373)
- Andrea Bizzotto (Nov 2026): a parent-folder index of repos so a single agent knows where everything is; the main pattern is a single agent across repos, not agent-to-agent. — [Code With Andrea](https://codewithandrea.com/articles/ai-agents-multiple-repos/)
- Ahsan Ali (Oct 2026): root CLAUDE.md, per-repo subagents, worktrees. — [DEV Community](https://dev.to/ahsanalidotme/running-a-multi-repo-product-with-parallel-ai-agents-claude-code-2ab4)
- MCP Agent Mail: lists "Frontend and backend teams of agents coordinating thread-by-thread". The problem it targets is agents that "require humans to 'liaison' messages across tools and teams", which is exactly this team's pain. — [MCP Agent Mail README](https://github.com/Dicklesworthstone/mcp_agent_mail)
- Linear ecosystem products (Merlin, Cyrus, Tembo) route issues to Claude Code running on a teammate's machine or a sandbox, and post results back to the issue. — [Merlin](https://linear.app/integrations/merlin), [Cyrus](https://linear.app/integrations/cyrus), [Tembo](https://linear.app/integrations/tembo)
- Third-party summaries (MindStudio on Agent Teams; jsmanifest on monorepo subagent ordering) recommend explicit dependency ordering: API change first, then consumers. These are secondary/marketing sources. — [MindStudio](https://www.mindstudio.ai/blog/claude-code-agent-teams-parallel-workflows), [jsmanifest](https://jsmanifest.com/claude-code-monorepo-multi-agent-coordination)

### Inferences
- The evidence base is thin and anecdotal: single-author posts and vendor READMEs. Nobody published metrics on rounds saved or token cost for two-laptop FE/BE agent loops.
- The common winning design: a structured shared artifact, pull-based delivery, and human review at each hop. Fully autonomous ping-pong is rare in write-ups.

### Gaps
- Did not find talks or engineering-blog case studies from established companies on two-developer FE/BE agent relays specifically.
- Reddit was not searched within the tool budget.
- The DEV (Ahsan Ali) full text was not parsed; only the search summary was used.

---

## 8. Comparison: which architecture for this team (cost, latency, failure modes, security, HITL)

### Takeaway
Start with a contracts folder or repo, plus a GitHub issue or Linear parent/child thread as the visible bus. Give the frontend Claude read access to the backend repo, so most questions never need a relay. Add push (a Claude Code channel backed by a tiny Supabase/Postgres relay) only if latency matters. Keep humans at contract approval and merge.

### Cited Findings
- Channels: real-time, but research preview; the session must be open; org must enable on Team/Enterprise; injection risk if ungated. — [Claude Code docs: channels](https://code.claude.com/docs/en/channels), [channels reference](https://code.claude.com/docs/en/channels-reference)
- claude-code-action: per-repo scoped tokens, bot-actor rejection unless `allowed_bots`, write-access check, Actions minutes plus tokens. — [Claude Code GitHub Actions docs](https://code.claude.com/docs/en/github-actions), [security.md](https://github.com/anthropics/claude-code-action/blob/main/docs/security.md)
- Scheduled tasks/routines: cloud, can clone multiple repos, GitHub/API triggers, runs as an individual's identity and quota. — [Claude Code docs: routines](https://code.claude.com/docs/en/routines)
- Linear cloud agent: Claude Code usage billed to the linked Claude org plus Linear AI credits for the sandbox. — [Linear docs: cloud coding agent](https://linear.app/docs/linear-cloud-coding-agent)
- Agent Teams: ~7x tokens (plan mode), same machine only. — [Claude Code docs: costs](https://code.claude.com/docs/en/costs)

### Inferences
Comparison table. Setup and latency numbers are guesses unless sourced.

| Architecture | Setup | Infra cost | Latency per hop | Main failure modes | Key security risk | HITL hook |
|---|---|---|---|---|---|---|
| Shared contracts repo/folder + pull (R5) | ~1h | $0 | until next pull / `/loop` tick | stale reads, merge conflicts on messages | low (git-reviewed) | PR review on contract |
| GitHub issue/PR comments + local Claudes via `gh`/GitHub MCP | ~1–2h | $0 | poll interval | missed comments, noisy threads | comment injection | humans read thread |
| claude-code-action + `repository_dispatch` (G1) | ~0.5–1 day | Actions minutes + API | ~2–15 min (guess) | CI lacks local env; workflow must be on default branch | token scope; avoid PATs | `allowed_bots` omitted forces human re-ping; branch protection |
| Cloud scheduled task (routine) w/ GitHub or API trigger | ~1h | plan quota | minutes (guess) | preview API churn; runs as one person | leaked fire token (text wrapped as untrusted) | PR review |
| Linear parent/child + Linear MCP (L1) | ~1h | Linear seat | poll interval | agents ignoring comments | workspace-wide write via OAuth | delegate ≠ assignee; status gates |
| Linear cloud coding agent (L3) | ~1h admin | Claude org + Linear AI credits | minutes | no local env | issue-text injection | draft PRs only |
| Slack MCP thread (S1) | ~1h + admin approval | $0 | poll interval | rate limits, unstructured | agent reads all user-visible Slack | humans in channel |
| Relay MCP + Supabase + `/loop` (R1) | ~1 day | ~$0 (guess) | poll interval | empty-poll token burn | relay auth, secret scrub | hop cap, approval flag |
| Relay MCP + Claude Code channel push (R2) | ~1–2 days | ~$0 (guess) | seconds | session must be open; preview churn | ungated channel = injection; permission relay = remote approval | sender allowlist; no permission relay |
| Webhook → laptop daemon `claude -p` (R4) | ~1–2 days | tunnel | seconds–minutes | laptop asleep; tunnel down | exposed endpoint; `-p` without `--bare` runs repo hooks/MCP untrusted | `--max-budget-usd`, allowedTools |
| Single session, both repos (`--add-dir`) | minutes | none | none | context bloat; one person bottleneck | broad access | normal |

- Cross-cutting guardrails for any automated loop:
  - Hop counter and `done` message kind.
  - Per-feature budget (`--max-budget-usd`, `--max-turns` via `claude_args`).
  - Concurrency group per feature in Actions.
  - Inbound content treated as untrusted data.
  - Short-lived scoped tokens.
  - No secrets in handoff docs or messages.
  - Agents never merge.
  - Contract changes need human approval.

### Gaps
- All setup-time and latency figures in the table are estimates; no benchmarks found.
- Exact Actions minute consumption per claude-code-action run not sourced.
