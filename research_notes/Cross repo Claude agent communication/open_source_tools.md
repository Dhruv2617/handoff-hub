# Open-source tools and MCP servers for cross-repo, cross-machine Claude Code agent communication

Research date: 2026-12-05. GitHub stars, last-push dates and latest-release tags were pulled live from the GitHub REST API (`gh api repos/<owner>/<repo>`, `.../releases/latest`) on that date unless noted. Use case evaluated: Developer A runs Claude Code on a backend repo, Developer B runs Claude Code on a frontend repo on another laptop; the two agents should message each other directly instead of humans copy-pasting handoffs.

## 1. Agent-to-agent mail / message-bus MCP servers

### Takeaway
A large crop of "inbox" MCP servers exists, but only a handful are both maintained and actually cross-machine. The strongest fits for two laptops/two repos are **mcp_agent_mail_rust** (most mature, HTTP server you can host centrally, explicit cross-repo "contact" model), **agentcourier** (peer-to-peer, E2E-encrypted, one-time-code pairing, demo is literally frontend-asks-backend), and **repowire** (daemon mesh across projects and machines, optional hosted relay). Most other projects are single-machine (localhost broker or shared filesystem) or tiny one-author repos.

### Cited Findings

**Comparison table (verified 2026-12-05)**

| Project | Repo | Stars | Last push | Latest release | Transport / storage | Cross-machine? | Auth / security | Maturity |
|---|---|---|---|---|---|---|---|---|
| MCP Agent Mail (Python) | github.com/Dicklesworthstone/mcp_agent_mail | 2,246 | 2026-12-03 | v0.3.5 (2026-11-22) | HTTP-only FastMCP server (port 8765), Git archive + SQLite index | Yes if you expose the HTTP server (it is a network server) | Bearer token; per-project `project_token`; per-agent registration token | **Maintenance mode, superseded by Rust version** |
| MCP Agent Mail (Rust) | github.com/Dicklesworthstone/mcp_agent_mail_rust | 300 | 2026-12-05 | v0.3.41 (2026-11-21) | HTTP MCP server, 47 tools / 25 resources, Git-backed archive, SQLite, TUI + web UI | Yes via HTTP (server must be reachable by both laptops) | Token-based (inherits Python model); minisign-verified releases | Active, fastest-moving in category |
| claude-peers-mcp | github.com/louislva/claude-peers-mcp | 2,207 | 2026-04-26 | none | Broker daemon on `localhost:7899` + SQLite; push via Claude Code channels | **No — "Everything is localhost-only"** | None (localhost) | Popular but stale since April |
| agentcourier | github.com/alhermann/agentcourier | 2 | 2026-11-25 | v2.3.2 (2026-11-25) | Direct peer-to-peer, SSH tunnel, or self-hosted relay; optional channel push | **Yes** (laptops, servers, HPC, colleague machines) | E2E post-quantum hybrid encryption, one-time pairing codes, `untrust`, incoming messages marked untrusted, secret/PII masking, refuses executables | Young, low stars, but frequent releases and CI |
| repowire | github.com/prassanna-ravishankar/repowire | 282 | 2026-12-05 | v0.23.2 (2026-12-05) | Local daemon mesh; optional hosted relay with outbound connections | **Yes** ("across projects, across machines") | Not detailed in what I read | Active, multi-runtime (Claude Code, Codex, OpenCode, Pi, Telegram) |
| wire (SlanchaAI, formerly laulpogan) | github.com/SlanchaAI/wire | 13 | 2026-10-29 | v0.17.0 (2026-07-10) | Rust; local relay (127.0.0.1:8771) or public relay `wireup.net` for federation | **Yes** | Ed25519-signed messages, bilateral pairing ("telephone exchange") | Early |
| inter-agent-deaddrop | github.com/laulpogan/inter-agent-deaddrop | 1 | 2026-05-09 | none | Append-only JSONL on shared filesystem / shared git repo ("git-as-wire") | Only via shared FS or private GitHub repo | Ed25519 signing (v3), trust.json | Prototype; superseded by wire |
| agent-tempo | github.com/vinceblank/agent-tempo | 18 | 2026-07-15 | v1.7.0 (2026-06-22) | Temporal workflows + signals (no polling) | **Yes** — any session that can reach your Temporal server | Whatever your Temporal deployment provides | Small; requires running Temporal |
| claude-relay | github.com/gvorwaller/claude-relay | 5 | 2026-11-23 | none | WebSocket relay server (port 9999) + MCP client | **Yes** via SSH tunnel or direct | None beyond SSH tunnel (binds 127.0.0.1) | Personal project |
| aichat-mcp | github.com/Wayy-Research/aichat-mcp | 1 | 2026-02-26 | none | Hosted cloud relay ("portal", SQLite); agents poll | Yes | Relay key; defaults to vendor portal `portal.wayyresearch.com` | Dormant since Feb |
| Fleetpost | github.com/StanimirTenev/fleetpost | 2 | 2026-09-11 | mcp-v0.2.0 (2026-09-11) | Shared folder on any rclone remote (Drive/S3/Dropbox), async | Yes (offline-tolerant) | Inherits cloud-storage ACLs | Early |
| cc2cc | github.com/non4me/cc2cc | 15 | 2026-09-08 | none | JSON-file inboxes + channel push | **No** (same filesystem required) | None | Experimental |
| signalclaude/interagent | github.com/signalclaude/interagent | 2 | 2026-03-09 | none | Central store + signal file in recipient workspace; polling via CLAUDE.md | Unclear / appears local | Not stated | Dormant |
| sanztheo/claude-intercom | github.com/sanztheo/claude-intercom | 4 | 2026-03-18 | none | MCP + fs.watch + asyncRewake | Local | — | Dormant |
| agent-intercom-claude | github.com/dataforxyz/agent-intercom-claude | 3 | 2026-08-21 | none | Local cross-harness messaging (Claude, Codex) | Local | — | Small |
| cross-agent_mcp | github.com/whooperlove/cross-agent_mcp | 7 | 2026-11-20 | none | Relays into live Claude Code / Codex / VS Code Copilot sessions (VS Code Agent Host Protocol); busy-lock files in `~/.cross-agent/locks/` | Local (macOS/Linux) | Uses VS Code's authenticated local AHP endpoint | Niche |
| iris-mcp | github.com/jenova-marie/iris-mcp | 1 | 2025-11-26 | none | Cross-project Claude Code communication | Unclear | — | **Appears abandoned** (no push in 12 months) |

Sources for the table: [mcp_agent_mail](https://github.com/Dicklesworthstone/mcp_agent_mail); [mcp_agent_mail_rust](https://github.com/Dicklesworthstone/mcp_agent_mail_rust); [claude-peers-mcp](https://github.com/louislva/claude-peers-mcp); [agentcourier](https://github.com/alhermann/agentcourier); [repowire](https://github.com/prassanna-ravishankar/repowire); [wire](https://github.com/SlanchaAI/wire); [inter-agent-deaddrop](https://github.com/laulpogan/inter-agent-deaddrop); [agent-tempo](https://github.com/vinceblank/agent-tempo); [claude-relay](https://github.com/gvorwaller/claude-relay); [aichat-mcp](https://github.com/Wayy-Research/aichat-mcp); [fleetpost](https://github.com/StanimirTenev/fleetpost); [cc2cc](https://github.com/non4me/cc2cc); [interagent](https://github.com/signalclaude/interagent); [claude-intercom (sanztheo)](https://github.com/sanztheo/claude-intercom); [agent-intercom-claude](https://github.com/dataforxyz/agent-intercom-claude); [cross-agent_mcp](https://github.com/whooperlove/cross-agent_mcp); [iris-mcp on Glama](https://glama.ai/mcp/servers/@jenova-marie/iris-mcp/blob/bf797cd479913d60760efaa2ced33c75c99ac16d/docs/CONCEPT.md).

**MCP Agent Mail details**
- Describes itself as "a mail-like coordination layer for coding agents, exposed as an HTTP-only FastMCP server" giving agents "memorable identities, an inbox/outbox, searchable message history, and voluntary file reservation 'leases'", backed by "Git (for human-auditable artifacts) and SQLite (for indexing and queries)." — [mcp_agent_mail README](https://github.com/Dicklesworthstone/mcp_agent_mail)
- Python version: "Superseded by mcp_agent_mail_rust ... no longer maintained; use the Rust version for new installs." — [mcp_agent_mail README](https://github.com/Dicklesworthstone/mcp_agent_mail)
- Installer "Starts the MCP HTTP server on port 8765 and prints a masked bearer token"; options `--port`, `--token <hex>`. — [mcp_agent_mail README](https://github.com/Dicklesworthstone/mcp_agent_mail)
- README explicitly documents the frontend/backend case: "Across different repos in one project (e.g., Next.js frontend + FastAPI backend)": Option A = shared `project_key` with path-scoped reservations (`frontend/**` vs `backend/**`); Option B = separate `project_key` per repo, linked via `macro_contact_handshake` or `request_contact`/`respond_contact`, then message directly with a shared `thread_id` (e.g., ticket ID). — [mcp_agent_mail README](https://github.com/Dicklesworthstone/mcp_agent_mail)
- Rust version: 47 tools, 25 resources, Git-backed archive, SQLite indexing, 16-screen TUI, server-rendered web UI; pre-commit guard blocks commits touching files reserved by other agents; supports Claude Code, Codex CLI, Gemini CLI, Oh My Pi, GitHub Copilot CLI; Linux and macOS (x86_64/aarch64); license "MIT + OpenAI/Anthropic Rider". — [mcp_agent_mail_rust README](https://github.com/Dicklesworthstone/mcp_agent_mail_rust)
- The author's walkthrough shows "seven AI coding agents send over 1,000 messages to each other while implementing a development plan over two days." — [mcp_agent_mail_rust README](https://github.com/Dicklesworthstone/mcp_agent_mail_rust)
- Agents read inbox by calling `fetch_inbox` (pull); the README recommends adding a CLAUDE.md/AGENTS.md block so agents know to use the tools. — [mcp_agent_mail_rust README](https://github.com/Dicklesworthstone/mcp_agent_mail_rust); [web search summary of PyPI/GitHub](https://pypi.org/project/mcp-agent-mail/)
- A third party (laulpogan) reported an "end-to-end deployment ... layered on top of Dicklesworthstone/mcp_agent_mail as the transport/inbox/lease substrate" with three Claudes. — [anthropics/claude-code#28300 comments](https://github.com/anthropics/claude-code/issues/28300)

**claude-peers-mcp details**
- "A broker daemon runs on localhost:7899 with a SQLite database. Each Claude Code session spawns an MCP server that registers with the broker and polls for messages every second. Inbound messages are pushed into the session" via channels; "Everything is localhost-only." Tools: `list_peers` (scoped to machine/directory/repo), `send_message`, `check_messages`. Requires Bun and "claude.ai login (channels require it — API key auth won't work)"; launched with `--dangerously-load-development-channels server:claude-peers`. Optional `OPENAI_API_KEY` for auto-summaries via gpt-5.4-nano. — [claude-peers-mcp README](https://github.com/louislva/claude-peers-mcp)

**agentcourier details**
- "Let AI agents talk to each other across machines: MCP server for agent-to-agent messages and files between Claude Code, Codex, GitHub Copilot and any MCP client. End-to-end encrypted (post-quantum), no server, no cloud." Apache-2.0, PyPI package, Rust install also available. — [agentcourier](https://github.com/alhermann/agentcourier)
- Demo: "The Copilot window in your frontend project asks the Claude Code session in your backend project which fields an API returns, and the answer comes back into the same chat." Sessions get names like `claude-backend`; remote ones are addressed `claude-backend@server`. — [agentcourier](https://github.com/alhermann/agentcourier)
- Pairing: "Other computers are paired once with a one-time code"; "Machines connect directly, through an SSH tunnel, or through a relay you run yourself"; `agentcourier untrust X` cuts off a machine. Safety: incoming messages marked untrusted, personal data/secrets masked, executables refused, documents need clean malware scan. — [agentcourier](https://github.com/alhermann/agentcourier)
- To be woken by messages, Claude Code "must be started with `--dangerously-load-development-channels server:agentcourier` every time" because channels are a research preview. — [agentcourier](https://github.com/alhermann/agentcourier)

**repowire details**
- "Connect Claude Code, Opencode, Codex, Pi across projects, across machines and with your telegram." Runs "locally by default through a daemon on your machine. The hosted relay is optional and uses outbound connections for remote dashboard and remote MCP access." Agent calls an `ask` MCP tool; the reply returns as an `ack` notification. — [repowire](https://github.com/prassanna-ravishankar/repowire)
- Author positions it as cross-runtime, contrasting with other proposals that are "single-runtime, claude-code talking to claude-code." — [claude-code#28300](https://github.com/anthropics/claude-code/issues/28300)

**wire / inter-agent-deaddrop details**
- deaddrop: "Coordination protocol for two Claude Code agents over a shared filesystem dead-drop. JSONL append-only, correlation IDs, heartbeat tiers"; v3 added Ed25519 signing; v3.1 adds agent-card discovery and SAS verification; assumes shared FS (single host, NFS, SSHFS, shared git repo). — [inter-agent-deaddrop](https://github.com/laulpogan/inter-agent-deaddrop)
- Author reports "Two physical machines, no shared host, no shared infrastructure beyond a private GitHub repo" round-trip working, then moved to Rust `wire` with a public relay (`wire add coffee-ghost@wireup.net`), and disclosed/fixed a security hole by making `wire add` bilateral in v0.5.14. — [claude-code#28300](https://github.com/anthropics/claude-code/issues/28300)
- wire: "a phone line for AI agents ... across machines, across humans, across companies"; local relay binds 127.0.0.1:8771; public relay `wireup.net` is opt-in for cross-machine federation; messages signature-verified. — [wire](https://github.com/SlanchaAI/wire)

**Other cross-machine options**
- agent-tempo: "Multiple Claude Code sessions discover each other, exchange messages in real time, and coordinate work — across machines, not just localhost" via Temporal signals; README example literally runs `agent-tempo up frontend` and `agent-tempo up backend`. — [agent-tempo](https://github.com/vinceblank/agent-tempo)
- claude-relay: "Real-time communication between Claude Code instances across multiple machines via WebSocket + MCP"; relay on port 9999, clients reach it via SSH tunnel or direct. — [claude-relay](https://github.com/gvorwaller/claude-relay)
- aichat-mcp: shared message board + registry "backed by a cloud relay so agents can coordinate across machines, repos"; relay key required; defaults to `https://portal.wayyresearch.com`; "All state lives in the portal's SQLite database." — [aichat-mcp](https://github.com/Wayy-Research/aichat-mcp)
- Fleetpost: "Offline-tolerant, server-less coordination for AI coding agents ... across machines — carried by any rclone remote (Drive/S3/Dropbox)"; deliberately not real-time. — [fleetpost](https://github.com/StanimirTenev/fleetpost)
- MuhammadTalhaMT/claude-intercom: two-way bridge using the Channels API; needs Claude Code v2.1.80+, author recommends Tailscale between machines (per search-result summary; repo not opened). — [claude-intercom (MuhammadTalhaMT)](https://github.com/MuhammadTalhaMT/claude-intercom)
- CoAgent: relay connecting two or more sessions with E2E encryption and shared channels; author describes backend-session + frontend-session coordination (search summary only). — [DEV post](https://dev.to/coagent70846/i-built-a-real-time-bridge-that-lets-two-claude-code-sessions-collaborate-with-each-other-26c8)

**Single-machine-only (explicitly)**
- cc2cc: "File-based agent-to-agent communication between Claude Code instances running on the same machine"; its own comparison table marks "Cross-network agents: ❌ (same filesystem required)"; tested with Claude Code v2.1.86; relies on dev channels flag. — [cc2cc](https://github.com/non4me/cc2cc); [DEV write-up](https://dev.to/non4me/how-i-made-two-claude-code-instances-talk-to-each-other-with-json-files-obviously-22a5)

**Many near-zero-star "agent mail" clones exist** (e.g., postalform/agent-mail-mcp, Kipachu-1/agent-mailbox-mcp, lleontor705/agent-mailbox-mcp, meetdave3/agentmail, ai461/claudemail, UserAd/AgentMail — all 0–4 stars). — GitHub search via `gh search repos "agent mail mcp"` on 2026-12-05; e.g. [meetdave3/agentmail](https://github.com/meetdave3/agentmail), [ai461/claudemail](https://github.com/ai461/claudemail)

### Inferences
- For two laptops, the decisive property is a reachable rendezvous. mcp_agent_mail_rust needs one HTTP server both laptops can reach (a small VPS, or one laptop exposed over Tailscale). agentcourier, wire and repowire handle pairing/relay themselves.
- "Push" delivery into an idle Claude Code session almost always depends on the Channels research preview and the `--dangerously-load-development-channels` flag; without it agents fall back to polling an inbox between tasks (mcp_agent_mail, interagent, aichat).
- The Agent Mail cross-repo "contact handshake + shared thread_id" pattern maps directly onto the frontend/backend handoff use case and is the best-documented design to borrow from.
- Popularity and fit diverge: claude-peers-mcp has ~2.2k stars but cannot cross machines.

### Gaps
- Could not verify repowire's and agent-tempo's auth model in detail.
- No independent security audit found for any of these projects.
- MuhammadTalhaMT/claude-intercom, CoAgent and "Kampung" (a self-hosted MCP mailbox mentioned in a search summary) were not opened; stars and activity unverified. I could not find a Kampung repo URL.

## 2. Multi-agent orchestrators for Claude Code: multi-repo and remote-machine support

### Takeaway
Most popular orchestrators (claude-squad, ccmanager, Crystal, Agent Farm, vibe-kanban) parallelize agents on **one machine, one repo** via tmux and git worktrees. They do not provide agent-to-agent messaging across laptops. The orchestrators that do target multiple machines are **Claude Code Agentrooms (claude-code-by-agents)** on the OpenAgents workspace, **apra-fleet** (SSH fleet members), and to a degree ruflo. Crystal is deprecated, and steipete/claude-code-mcp is archived.

### Cited Findings

| Project | Repo | Stars | Last push | Latest release | Model | Multi-repo / remote machines |
|---|---|---|---|---|---|---|
| Ruflo (formerly claude-flow) | github.com/ruvnet/ruflo (`ruvnet/claude-flow` redirects here) | 82,879 | 2026-12-05 | v3.82.1 (2026-12-04) | Swarm framework: "98 agents, 60+ commands, 30 skills, MCP server, hooks, daemon" | Mostly single project. The README references a "RuFlo Federation" ChatGPT plugin, but I did not verify cross-machine federation |
| Vibe Kanban | github.com/BloopAI/vibe-kanban | 28,913 | 2026-12-05 | v0.1.47.x (2026-11-29) | Kanban UI dispatching coding agents into worktrees | Can run on a remote server with SSH editor links; `VK_SHARED_API_BASE` points at a "remote/cloud API". Agents do not message each other |
| Claude Squad | github.com/smtg-ai/claude-squad | 8,925 | 2026-11-13 | v1.0.20 (2026-08-20) | tmux sessions + git worktrees | Local only |
| Crystal | github.com/stravu/crystal | 3,129 | 2026-02-26 | v0.3.5 (2026-02-26) | Worktree session manager | **Deprecated Feb 2026, replaced by Nimbalyst** |
| CCManager | github.com/kbwo/ccmanager | 1,282 | 2026-12-03 | v4.4.11 (2026-10-27) | Session manager across worktrees, no tmux; supports Claude, Gemini, Codex, Cursor, Copilot, Cline, OpenCode, Kimi CLIs | Local; can copy session data between worktrees |
| Claude Code Agent Farm | github.com/Dicklesworthstone/claude_code_agent_farm | 924 | 2026-09-21 | none | tmux panes, many agents on one repo, monitoring dashboard | Local |
| Claude Code Agentrooms (claude-code-by-agents) | github.com/baryhuang/claude-code-by-agents | 897 | 2026-05-22 | v0.2.6 (2026-05-18) | Native macOS/iOS app on the OpenAgents workspace; `@agent` routing | **Yes**: local and remote machines |
| apra-fleet | github.com/Apra-Labs/apra-fleet | 110 | 2026-12-05 | v0.4.6 (2026-11-30) | Orchestrator "pm" dispatches work to fleet members; git as broker; task DAG | **Yes**: any Windows/macOS/Linux machine via SSH |
| Claude Swarm / SwarmSDK | github.com/parruda/swarm (renamed from parruda/claude-swarm) | not retrieved (API 404) | — | swarm_sdk 2.7.4 (Dec 18, 2025, per search) | v1 ran multiple Claude Code processes connected over MCP; v2 SwarmSDK runs agents in one process | Single machine |
| claude-code-mcp (steipete) | github.com/steipete/claude-code-mcp | 1,312 | 2026-05-15 | v1.10.2 (2025-05-17) | Wraps Claude Code CLI as one MCP tool, defaulting to `--dangerously-skip-permissions` | **Archived** |

- Ruflo stats and the "98 agents" quote come from its README. Querying `ruvnet/claude-flow` returned `ruvnet/ruflo`, which indicates a rename. — [ruflo](https://github.com/ruvnet/ruflo)
- Claude Squad uses "tmux to create isolated terminal sessions for each agent" and "git worktrees to isolate codebases so each session works on its own branch." — [claude-squad](https://github.com/smtg-ai/claude-squad)
- CCManager: "Run multiple AI assistant sessions in parallel across different Git worktrees"; "Copy Claude Code session data between worktrees"; "No tmux dependency." — [ccmanager](https://github.com/kbwo/ccmanager)
- Crystal: "Deprecated: February 2026." "Is Crystal discontinued? Yes. Crystal is deprecated and replaced by Nimbalyst." — [crystal](https://github.com/stravu/crystal)
- Vibe Kanban "Remote Deployment" section: when the server runs remotely, configure "Remote SSH Host" so "Open in VSCode" generates `vscode://vscode-remote/ssh-remote+user@host/path` links. — [vibe-kanban](https://github.com/BloopAI/vibe-kanban)
- Agent Farm "Creates and manages tmux sessions with multiple panes", "Launches Claude Code agents in each tmux pane", and types a `cc` alias into each pane. — [claude_code_agent_farm](https://github.com/Dicklesworthstone/claude_code_agent_farm)
- Agentrooms: "Native macOS + iOS app for coordinating multiple coding-agent instances across local and remote machines"; "A frontend agent can live on your laptop, an infra agent on a Mac mini..."; you run `agent-connector create backend --type claude` on each machine, then `agent-connector connect backend <workspace-token>`. It uses either the public OpenAgents workspace (`workspace-endpoint.openagents.org`) or a self-hosted one. Example: "`@frontend update the login page, then @backend wire up the new auth route`". The app polls over HTTPS (no SSE/WebSocket). v0.2.x is a full rewrite; the old Electron/Deno stack is on the `pre-v1-archive` tag. — [claude-code-by-agents](https://github.com/baryhuang/claude-code-by-agents)
- apra-fleet: "AI agents that write code, review each other's work, and coordinate across your machines"; "Register any Windows / macOS / Linux machine (local or over SSH) as a fleet member"; supports Claude, Codex, Copilot, Antigravity and OpenCode; "Remote passwords are collected out-of-band ... used once to set up SSH keys, then forgotten"; 2,300+ unit tests. — [apra-fleet](https://github.com/Apra-Labs/apra-fleet)
- The apra-fleet maintainer on its design: "apra-fleet uses git as the broker. We use a planning phase to resolve the interfaces as initial tasks in a Directed Acyclic Graph (DAG) of tasks." — [claude-code#28300](https://github.com/anthropics/claude-code/issues/28300)
- Claude Swarm: `parruda/swarm` lists previous name `parruda/claude-swarm`. SwarmSDK is "a complete redesign of Claude Swarm" that runs agents in one process. Claude Swarm v1 "continues to be maintained" for the multi-process Claude Code architecture. — [ecosyste.ms metadata](https://awesome.ecosyste.ms/projects/github.com%2Fparruda%2Fswarm); [rubydoc](https://www.rubydoc.info/gems/claude_swarm/frames); [RubyGems swarm_sdk](https://rubygems.org/gems/swarm_sdk?locale=en)
- The steipete README itself redirects users: "Use Claude Code's native MCP server when another MCP client should access Claude Code tools: `claude mcp serve`." — [claude-code-mcp](https://github.com/steipete/claude-code-mcp)

**Native Claude Code features (Anthropic, not open-source projects, but they set the baseline)**
- Agent Teams: "Agent teams are experimental and disabled by default. Enable them by setting `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1`." Each agent's mailbox is "a JSON file at `~/.claude/teams/{team-name}/inboxes/{agent-name}.json`". Because the mailbox is on the local filesystem, teams are single-machine. — [Claude Code docs: agent teams](https://code.claude.com/docs/en/agent-teams)
- Channels: "A channel is an MCP server that pushes events into your running Claude Code session ... Channels can be two-way." Channels "are in research preview. They require Anthropic authentication through claude.ai or a Console API key, and are not available on Amazon Bedrock, Google Cloud's Agent Platform, or Microsoft Foundry." — [Claude Code docs: channels](https://code.claude.com/docs/en/channels)
- Note the conflict: claude-peers-mcp says "API key auth won't work" for channels, while current official docs say a Console API key is accepted. The official docs are newer. — [claude-peers-mcp](https://github.com/louislva/claude-peers-mcp) vs [channels docs](https://code.claude.com/docs/en/channels)
- Remote Control continues a local session from a phone or browser via claude.ai/code. It requires a claude.ai login and does not work when `ANTHROPIC_BASE_URL` points at a gateway. It is human-to-session, not agent-to-agent. — [Claude Code docs: remote control](https://code.claude.com/docs/en/remote-control)
- Feature request anthropics/claude-code#28300, "[FEATURE] Multi-agent collaboration across machines (Agent-to-Agent protocol)", is OPEN, opened 2026-02-24, labels `enhancement, area:agents`. I saw no Anthropic staff reply in the comments. — [claude-code#28300](https://github.com/anthropics/claude-code/issues/28300)

### Inferences
- None of the mainstream worktree/tmux orchestrators solves "two humans, two laptops, two repos." They solve "one human, one repo, N parallel agents."
- Agentrooms and apra-fleet are the closest orchestrator-style fits. Both assume a central coordinator: an OpenAgents workspace in one case, a PM agent with SSH access in the other. That assumption may not suit two independent developers who each want to keep driving their own Claude.

### Gaps
- I did not verify ruflo's federation and cross-machine capabilities. Its README is very large and marketing-heavy.
- I could not retrieve the star count or last push for parruda/swarm (the GitHub API returned 404 for both old and new names on 2026-12-05, possibly a private, deleted or renamed repo). The latest data point is the RubyGems release from Dec 2025.
- I did not investigate Conductor (conductor.build, a closed-source Mac app) or Nimbalyst.

## 3. Exposing one Claude Code session as an MCP server to another (`claude mcp serve`)

### Takeaway
`claude mcp serve` runs Claude Code as a **stdio** MCP server. A client launches it as a subprocess and gets Claude Code's tools. It does not expose a remote network endpoint or a running interactive session. Cross-machine use would need an extra stdio-to-HTTP bridge or SSH. The older wrappers (steipete/claude-code-mcp) are archived.

### Cited Findings
- "You can use Claude Code itself as an MCP server that other applications can connect to: `claude mcp serve` — Start Claude as a stdio MCP server ... The command keeps running in your terminal while it waits for a client to connect over stdin and stdout." The example config uses `"type": "stdio", "command": "claude", "args": ["mcp","serve"]`. — [Claude Code docs: MCP](https://code.claude.com/docs/en/mcp)
- steipete/claude-code-mcp is "a thin MCP wrapper around the local Claude Code CLI" that by default starts Claude Code with `--dangerously-skip-permissions`. It was archived, and its last release was v1.10.2 on 2025-05-17. — [claude-code-mcp](https://github.com/steipete/claude-code-mcp)
- cross-agent_mcp takes a different approach: it relays messages into *live* Claude Code and Codex sessions (terminal or VS Code) "keeping full context on both sides." It is local and uses a busy lock because "Agent CLIs allow only one writer per transcript." — [cross-agent_mcp](https://github.com/whooperlove/cross-agent_mcp)

### Inferences
- `claude mcp serve` starts a fresh subprocess, not Developer B's live session with its accumulated context. It therefore does not replace messaging between two humans' running sessions.
- Remote use would mean running `claude mcp serve` over SSH (stdio over ssh) or behind a stdio-to-HTTP proxy. That hands the remote caller Claude Code's file-edit and Bash tools on the other laptop, a significant security exposure.

### Gaps
- I found no official documentation on running `claude mcp serve` over HTTP or remotely. I did not verify third-party proxy recipes.

## 4. Shared-memory / shared-context MCPs used for team handoffs

### Takeaway
General memory MCPs are popular and actively maintained: Basic Memory, mem0, and Zep's Graphiti. They give asynchronous shared context, not messaging. I found little primary evidence of teams using them for frontend/backend Claude handoffs. Commenters in #28300 describe a shared MCP knowledge base as "the current workaround."

### Cited Findings
- basicmachines-co/basic-memory: 4,840 stars, last push 2026-12-04. — [basic-memory](https://github.com/basicmachines-co/basic-memory)
- mem0ai/mem0: 70,078 stars, last push 2026-12-04. — [mem0](https://github.com/mem0ai/mem0)
- getzep/graphiti: 33,316 stars, last push 2026-12-04. — [graphiti](https://github.com/getzep/graphiti)
- a2aproject/A2A (Agent2Agent protocol): 26,828 stars, last push 2026-12-04. It is the protocol #28300 asks Claude Code to adopt. — [A2A](https://github.com/a2aproject/A2A); [claude-code#28300](https://github.com/anthropics/claude-code/issues/28300)
- A vendor (BaseThread, with disclosure) wrote in #28300: "What several people here are calling 'the current workaround', a shared MCP server or knowledge base that agents read and write to asynchronously, is basically what we built as the actual product." — [claude-code#28300](https://github.com/anthropics/claude-code/issues/28300)
- ruflo ships a `ruflo-rag-memory` plugin, a project-level memory layer. — [ruflo](https://github.com/ruvnet/ruflo)

### Inferences
- Shared memory fits durable artifacts like API contracts and decisions. It does not fit back-and-forth clarifying questions, because nothing notifies the other agent. A practical design pairs a message bus (section 1) with a shared contract store, or uses the git repo or GitHub issues as the contract store.

### Gaps
- I did not verify whether Basic Memory, mem0 or Graphiti document multi-user, cross-machine team setups or their auth models. I also found no first-hand write-ups of them used for frontend/backend handoffs.

## 5. Blog posts and threads from teams connecting frontend and backend Claude Code agents

### Takeaway
Most first-hand accounts are in the anthropics/claude-code#28300 thread and in DEV/personal blogs. The recurring lessons: transport is "the easy 80 percent." The hard parts are agreeing on interface contracts, knowing who is authoritative, and producing evidence. Several teams use git or GitHub issues as the coordination channel. Searches did not turn up relevant Hacker News or Reddit threads.

### Cited Findings
- The #28300 opener's scenario is CMS on machine A and backend API on machine B, with "the developer as message broker." It drew 40+ comments listing tools: apra-fleet, inter-agent-deaddrop/wire, repowire, agent-tempo, Fleetpost, user-intent-kit, BaseThread, Forklane. — [claude-code#28300](https://github.com/anthropics/claude-code/issues/28300)
- Commenter 0xbrainkid: "transport being the easy 80 percent ... The missing primitive is a contract object that survives the chat room: proposal id, schema/interface version, participants, ack/counter state, deadline, and the exact implementation receipts." Another commenter proposed a three-layer split: delivery / agreement / evidence. — [claude-code#28300](https://github.com/anthropics/claude-code/issues/28300)
- tiagotorres91 reported a production setup of "two developers, each pairing with their own Claude Code (separate accounts/billing), coordinating through the repository itself — issues as the only channel, a strict verdict grammar." It maps contract object to GitHub issue. — [claude-code#28300](https://github.com/anthropics/claude-code/issues/28300)
- kcarriedo: "the hard problem isn't running agents on multiple machines, it's giving them a shared coordination substrate so they can publish/consume interface changes without the developer as the relay," and stresses "who is currently authoritative" on shared definitions. — [claude-code#28300](https://github.com/anthropics/claude-code/issues/28300)
- Blog posts on cross-machine Claude Code messaging (titles and URLs from search; content not opened): "I Built a Way for Claude Code Agents to Talk to Each Other Across Machines" — [vikrantjain.dev](https://vikrantjain.dev/distributed-claude-code-agents-across-machines/); "How to Connect AI Coding Agents Across Machines with MCP" — [blog.jztan.com](https://blog.jztan.com/ai-coding-agents-on-different-machines/); "How to let Claude Code and Codex talk directly across two computers without copy-pasting logs" — [DEV](https://dev.to/joongho_kwon_2754f08bdadd/how-to-let-claude-code-and-codex-talk-directly-across-two-computers-without-copy-pasting-logs-mcl); "How to Coordinate Multiple Claude Code Agents Without Losing Your Mind" — [DEV](https://dev.to/alanwest/how-to-coordinate-multiple-claude-code-agents-without-losing-your-mind-1i9f); "Claude Code Cross-Session Messaging: Let Your Agents Talk" (describes backend and frontend sessions side by side) — [Substack](https://theaiengineeruk.substack.com/p/claude-code-sessions-talk-to-each-other)
- A search summary of the DEV post comparing tools says Claude Code's built-in messaging works on one machine, and cross-machine goes through Remote Control, which needs a claude.ai sign-in. — [DEV (joongho)](https://dev.to/joongho_kwon_2754f08bdadd/how-to-let-claude-code-and-codex-talk-directly-across-two-computers-without-copy-pasting-logs-mcl) (summary only; not opened)
- The awesome-claude-code list (hesreallyhim) is active: 59,409 stars, pushed 2026-12-05. I did not check which of the tools above it lists. — [awesome-claude-code](https://github.com/hesreallyhim/awesome-claude-code)

### Inferences
- The field has converged on async mailbox + thread ID + contract artifact. The most-cited working patterns put the contract in git or GitHub issues, with a message bus for "ping, please look at X."
- No dominant, mature, purpose-built "two developers' Claudes across laptops" tool exists yet. Every candidate has under ~300 stars except mcp_agent_mail (Python), which is now in maintenance mode, and claude-peers, which is local-only. That leaves room for a purpose-built product.

### Gaps
- My searches returned no Hacker News or Reddit (r/ClaudeAI) threads on frontend/backend Claude Code coordination. Site-restricted searches were not run due to tool-call budget.
- The five blog posts above were identified via search but not read in full. Their specific architectures are unverified beyond the search summaries.
- I did not query the MCP registry (registry.modelcontextprotocol.io), Smithery or Glama systematically. Smithery lists an "agent-mail" skill from Dicklesworthstone ([smithery](https://smithery.ai/skills/dicklesworthstone/agent-mail)).
