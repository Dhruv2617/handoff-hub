# Agent-Interoperability Protocols and Contract-First Approaches for Cross-Repo Claude Code Communication (state as of Dec 2026)

Use case under study: a backend dev's Claude Code and a frontend dev's Claude Code run on different machines and repos. Today they talk only through humans copy-pasting handoff docs and clarification questions. Goal: let them talk directly and finish features end to end.

## Google's Agent2Agent (A2A) protocol: status, mechanics, and Claude Code adapters

### Takeaway
A2A is the most mature peer-to-peer agent protocol. It reached v1.0 in March 2026, is governed under the Linux Foundation, and joined the Agentic AI Foundation (AAIF) on 2026-08-17. It covers this use case well: agent cards for discovery, tasks with an `input-required` state for clarification questions, streaming, and webhook push. Claude Code has no native A2A support. Several community adapters wrap Claude Code or the Claude Agent SDK as an A2A server.

### Cited Findings
**Governance and timeline**
- Google launched A2A in April 2025 and donated it to the Linux Foundation. Founding organizations included AWS, Cisco, Google, Microsoft, Salesforce, SAP and ServiceNow. IBM's ACP merged into A2A in August 2025. — [AAIF blog, "A2A joins AAIF's open agentic stack", 2026-08-17](https://aaif.io/blog/a2a-joins-aaif)
- A2A v1.0, the first stable spec, shipped in March 2026. It added multi-protocol bindings, version negotiation, multi-tenancy, and signed agent cards for cryptographic identity verification. — [AAIF blog](https://aaif.io/blog/a2a-joins-aaif); [Google Open Source Blog, April 2026](https://opensource.googleblog.com/2026/04/a-year-of-open-collaboration-celebrating-the-anniversary-of-a2a.html)
- On 2026-08-17, A2A joined AAIF as a hosted project. The announcement says it is backed by more than 150 organizations and runs in production. — [AAIF blog](https://aaif.io/blog/a2a-joins-aaif); [Linux Foundation press release](https://www.linuxfoundation.org/press/a2a-protocol-surpasses-150-organizations-lands-in-major-cloud-platforms-and-sees-enterprise-production-use-in-first-year)
- The project has a Technical Steering Committee drawn from AWS, Cisco, Google, IBM Research, Microsoft, Salesforce, SAP and ServiceNow. Some v1.0 changes break compatibility, but a v1.0 server can run with v0.3 compatibility enabled. — [Google Developer forum, "What's New in A2A: v1.0"](https://discuss.google.dev/t/what-s-new-in-a2a-v1-0-a-python-dx-glow-up-and-a-fresh-new-look/381896)
- Microsoft AI Foundry lets agents expose A2A endpoints. AWS Bedrock AgentCore can host A2A servers. — [AAIF blog](https://aaif.io/blog/a2a-joins-aaif)
- The spec site lists official SDKs for Python, Go, Java, JS, .NET and Rust. — [a2a-protocol.org spec](https://a2a-protocol.org/latest/specification/)

**Protocol mechanics** (all from the [A2A specification](https://a2a-protocol.org/latest/specification/))
- **Discovery.** An agent publishes an AgentCard at `https://{server_domain}/.well-known/agent-card.json`. Clients can also find cards through registries or direct configuration. The card lists capabilities, supported protocols, auth requirements and skills.
- **Card security.** Cards MAY be signed with JWS through an `AgentCardSignature`, and clients SHOULD verify signatures when present. An authenticated "extended agent card" can hold private details behind auth.
- **Core objects.** Task, Message, Part (text, file reference or structured data), Artifact (agent output), and Context (an optional ID that groups related tasks and messages).
- **Task lifecycle.** States include `TASK_STATE_SUBMITTED`, `TASK_STATE_COMPLETED` and `TASK_STATE_AUTH_REQUIRED`, plus an input-required state. For in-task authorization, the agent moves the task to `TASK_STATE_AUTH_REQUIRED` and gets credentials out of band.
- **Streaming.** Status changes and artifact chunks arrive incrementally over the binding's streaming mechanism.
- **Push notifications.** The client supplies a webhook in `taskPushNotificationConfig` (a URL plus Bearer, Basic or similar credentials). The agent POSTs `StreamResponse` payloads (`task`, `message`, `statusUpdate` or `artifactUpdate`) to that webhook. Delivery is at least once, so clients SHOULD process notifications idempotently and MUST validate the task ID.
- **Wire format.** Media type `application/a2a+json`, plus `A2A-Version` and `A2A-Extensions` HTTP headers. The REST example endpoint is `POST /message:send`. The spec also defines custom protocol bindings.
- **Auth.** An AgentCard `securitySchemes` entry holds exactly one of `apiKeySecurityScheme`, `httpAuthSecurityScheme`, `oauth2SecurityScheme`, `openIdConnectSecurityScheme` or `mtlsSecurityScheme`.
- **Relation to MCP.** The spec says A2A standardizes how "independent, often opaque, AI agents communicate and collaborate with each other as peers". MCP is positioned as the agent-to-tool layer.

**Claude Code / Claude Agent SDK adapters**
- None of the sources show an official Anthropic A2A adapter. All adapters found are community projects. — search survey, sources below
- `a2a-adapter` (PyPI) ships a `ClaudeCodeAdapter` and auto-generates the agent card. Run it with `a2a-adapter claude --port 9010`. It needs Python 3.11+ and a signed-in Claude Code install. — [pypi.org/project/a2a-adapter](https://pypi.org/project/a2a-adapter/)
- `kagent-claude` is a Claude Agent SDK integration with an A2A server. It maps A2A `contextId` to the Agent SDK `session_id`, so multi-turn context survives across requests. — [pypi.org/project/kagent-claude](https://pypi.org/project/kagent-claude/)
- `a2acode` uses the Claude Agent SDK and exposes skills such as generate, refactor, debug, review, test and explain. — [pypi.org/project/a2acode](https://pypi.org/project/a2acode/)
- `a2claude` turns Claude Code into an A2A server. — [pypi.org/project/a2claude](https://pypi.org/project/a2claude/); [dev.to write-up](https://dev.to/kanywst/a2claude-turn-claude-code-into-a-server-other-ai-agents-can-call-1mf6)
- `claude-a2a` is a basic wrapper. Its README lists authentication as a "potential enhancement", so it does not implement auth. — [github.com/ericabouaf/claude-a2a](https://github.com/ericabouaf/claude-a2a)
- `vibe-agi/a2a-adapter` (Go) targets A2A v1.0.1. It drives Claude Code through the stream-json control protocol and persists context for resume. — [pkg.go.dev](https://pkg.go.dev/github.com/vibe-agi/a2a-adapter)

### Inferences
- A2A's task model maps directly onto the clarification loop in this use case. The frontend agent sends a message, and the backend agent's task goes to input-required with a question. The frontend answers in the same `contextId`, and the task completes with an Artifact (for example an OpenAPI diff or a handoff doc). The `contextId` to `session_id` mapping in kagent-claude shows a way to keep each Claude's context across turns.
- Two developer laptops are usually behind NAT, so each side needs a reachable endpoint for webhooks or for being called. Options are a tunnel (ngrok, Tailscale), a small relay service, or polling only. A2A does not solve this connectivity problem.
- Security: an A2A server wrapping Claude Code exposes a remote prompt surface that can edit files and run commands. Treat it as remote code execution. Require auth (OAuth2, mTLS or at least a bearer token) and a restricted permission mode or tool allowlist. Several community adapters lack auth, so vet them before use.

### Gaps
- No primary source confirms whether Anthropic plans native A2A in Claude Code or the Agent SDK. None of the searched sources mention one.
- Maintenance status, licensing and security of the community adapters were not verified.
- The full list of v1.0 TaskState enum values (input-required, rejected, canceled and so on) was not quoted verbatim. Check spec section 4.1.3.

## Model Context Protocol (MCP): Claude Code as an MCP server, remote transport, sampling/elicitation, async tasks

### Takeaway
MCP is agent-to-tool by design, but it can be repurposed. Claude Code natively runs as an MCP server over stdio (`claude mcp serve`). It also natively consumes remote HTTP and WebSocket MCP servers with OAuth, MCP Tasks, and "channels" that push events into a running session. The 2026-07-28 spec made MCP stateless, replaced held-open sampling and elicitation with Multi Round-Trip Requests (MRTR), and moved async Tasks into an official extension. The most native path in Claude Code today is a small shared MCP server, such as a message board or relay, that both Claudes connect to. Neither instance needs to be a server for the other.

### Cited Findings
**Claude Code as a server or client**
- `claude mcp serve` starts Claude Code as a stdio MCP server. It "only exposes Claude Code's tools to your MCP client, so your own client is responsible for implementing user confirmation for individual tool calls." — [Claude Code docs: MCP](https://code.claude.com/docs/en/mcp)
- One Claude Code instance can register another as a server with `claude mcp add --transport stdio claude-agent -- claude mcp serve`. Tool calls run as the user who started the server. — [ksred.com guide (third party)](https://www.ksred.com/claude-code-as-an-mcp-server-an-interesting-capability-worth-understanding/)
- Claude Code adds remote servers with `--transport http` and supports OAuth, including dynamic client registration, `--callback-port`, `--client-id` and `--client-secret` (the secret is stored in the keychain). — [Claude Code docs: MCP](https://code.claude.com/docs/en/mcp)
- WebSocket servers (`"type":"ws"`) hold a persistent bidirectional connection, which "suits remote MCP servers that push events to Claude unprompted". Auth is header-only (static token or `headersHelper`), with no OAuth. — [Claude Code docs: MCP](https://code.claude.com/docs/en/mcp)
- **Channels.** An MCP server can push messages into a running session (CI results, alerts, chat messages) by declaring the `claude/channel` capability. The user opts it in with `--channels`. Caveat: on the v2 runtime, a channel server that negotiates MCP revision 2026-07-28 cannot deliver channel messages. Such servers must connect on the earlier handshake. — [Claude Code docs: MCP](https://code.claude.com/docs/en/mcp)
- **MCP Tasks.** Claude Code supports MCP Tasks on 2026-07-28 connections. A server can answer a long-running `tools/call` with a task. For status `input_required`, Claude Code answers `inputRequests` through `tasks/update`, with a limit of 16 keys per task. An `elicitation/create` inside a task reaches a person in interactive terminal sessions. In `claude -p` or Agent SDK sessions, Claude Code asks the server to cancel the task unless an Elicitation hook or `onElicitation` callback answers. — [Claude Code docs: MCP](https://code.claude.com/docs/en/mcp)

**Spec 2026-07-28**
- The release retired the `initialize`/`initialized` handshake and the `Mcp-Session-Id` header (SEP-2575, SEP-2567). Each request carries its protocol version and client capabilities in `_meta`, and an optional `server/discover` RPC exists. Requests can hit any instance behind a round-robin load balancer. For cross-call state, the recommendation is to "mint an explicit handle from a tool and have the model pass it back as an argument." — [MCP blog, 2026-07-28 release](https://blog.modelcontextprotocol.io/posts/2026-07-28/)
- MRTR (SEP-2322) replaces the server-initiated `elicitation/create`, `sampling/createMessage` and `roots/list` requests that used a held-open stream. The server returns `resultType: "input_required"`, and the client retries the call with `inputResponses`. — [MCP blog](https://blog.modelcontextprotocol.io/posts/2026-07-28/)
- Tasks moved to the `io.modelcontextprotocol/tasks` extension, with poll-based `tasks/get` and a new `tasks/update` (SEP-2663). Change notifications now flow over a single `subscriptions/listen` stream. — [MCP blog](https://blog.modelcontextprotocol.io/posts/2026-07-28/)
- Streamable HTTP requests must carry `Mcp-Method` and `Mcp-Name` headers (SEP-2243), so gateways can route and authorize on headers. — [MCP blog](https://blog.modelcontextprotocol.io/posts/2026-07-28/)
- There is a formal extensions framework: Tasks, MCP Apps, and Enterprise Managed Authorization (EMA). — [MCP blog](https://blog.modelcontextprotocol.io/posts/2026-07-28/)
- AWS contributed the Tasks extension, which graduated from experimental (first added in 2025-11-25) to an official extension. — [AAIF blog on MCP 2026-07-28](https://aaif.io/blog/mcp-2026-07-28-whats-changing-and-how-to-migrate); [AAIF blog on Tasks](https://aaif.io/blog/handle-long-running-mcp-tool-calls-with-the-mcp-tasks-extension)
- The post-release roadmap (reported 2026-08-25) prioritizes server-initiated events such as webhooks to remove client polling, plus task progress notifications and folding Tasks into the core spec. — [@IT (Japanese), 2026-08-25](https://atmarkit.itmedia.co.jp/ait/articles/2608/25/news095.html); [MCP roadmap](https://blog.modelcontextprotocol.io/posts/mcp-roadmap/)
- MCP governance: the site footer reads "Model Context Protocol a Series of LF Projects, LLC". AAIF hosts MCP alongside AGENTS.md and A2A. — [MCP blog](https://blog.modelcontextprotocol.io/posts/2026-07-28/); [AAIF blog](https://aaif.io/blog/a2a-joins-aaif)

### Inferences
- `claude mcp serve` works poorly for cross-machine use for three reasons. It is stdio-only, so it would need a remote stdio bridge or an HTTP proxy. It exposes raw tools (Read, Edit, Bash) rather than "ask the other agent a question". And it bypasses the remote user's confirmations. The result is a remote shell, not a peer.
- A more practical MCP pattern is a shared relay MCP server reachable by both developers over HTTP with OAuth or WebSocket. It would expose tools like `post_question`, `get_inbox`, `post_handoff` and `ack`, and the server stores threads. Claude Code supports this natively. Each Claude learns of new messages in one of two ways. It can poll, using `/loop` or hooks. Or the server can push via channels; per the docs, channels currently need the pre-2026-07-28 handshake on the v2 runtime.
- MCP Tasks with `input_required` give a structured "blocking question" primitive inside one tool call. Answers need a human in the terminal, or an Elicitation hook in headless or SDK mode.
- MCP still has no spec-level agent-to-agent primitive. A2A covers that layer, and the MCP roadmap focuses on async and events.

### Gaps
- No primary source confirms an MCP spec effort to make agents first-class peers. The roadmap items found concern async and events only.
- I could not confirm whether Claude Code added a remote (HTTP) mode for `claude mcp serve`. The docs found describe stdio only.
- How long the "channels + 2026-07-28" limitation will last is unclear.

## IBM/BeeAI Agent Communication Protocol vs Zed's Agent Client Protocol (both "ACP")

### Takeaway
They are two different protocols. IBM's **Agent Communication Protocol** was an agent-to-agent REST protocol. It merged into A2A in August 2025 and is winding down, so do not adopt it. Zed's **Agent Client Protocol** is an editor-to-agent protocol, the "LSP for coding agents", built on JSON-RPC. It is alive (v2 draft dated July 2026) and Claude Code supports it through an adapter. It is not designed for agent-to-agent communication.

### Cited Findings
- IBM Research launched the Agent Communication Protocol in March 2025 for its BeeAI Platform, and donated it to the Linux Foundation that month. — [LF AI & Data](https://lfaidata.foundation/?p=7689); [IBM Research](https://research.ibm.com/projects/agent-communication-protocol)
- The IBM ACP announced it is "officially merging with A2A under the Linux Foundation umbrella" and winding down active development. IBM's Kate Blair joins the A2A TSC, and BeeAI now runs on A2A through `A2AServer` and `A2AAgent` adapters. — [github.com/i-am-bee/acp](https://github.com/i-am-bee/acp); [IBM Research](https://research.ibm.com/projects/agent-communication-protocol)
- The merger date was August 2025. — [AAIF blog](https://aaif.io/blog/a2a-joins-aaif)
- Zed's Claude Code integration runs over the Agent Client Protocol. The adapter "wraps Claude Code's SDK and translates its interactions into ACP's JSON RPC format." — [zed.dev blog: Claude Code via ACP](https://zed.dev/blog/claude-code-via-acp)
- The adapter now lives at `github.com/agentclientprotocol/claude-agent-acp`, on npm as `@agentclientprotocol/claude-agent-acp`. It replaced the older `@zed-industries/claude-code-acp`. — [zed.dev ACP agent page](https://zed.dev/acp/agent/claude-agent); [socket.dev](https://socket.dev/npm/package/@zed-industries/claude-code-acp/overview/0.3.0)
- Agent Client Protocol governance is interim, and the project "is actively working to move ACP to a foundation." — [agentclientprotocol.com governance](https://agentclientprotocol.com/community/governance)
- A Transports Working Group, led by JetBrains and Block/Goose maintainers, is standardizing remote transports. A draft RFD proposes Streamable HTTP over HTTP/2 plus WebSocket. — [ACP Streamable HTTP/WebSocket RFD](https://agentclientprotocol.com/rfds/streamable-http-websocket-transport); [transports WG announcement](https://agentclientprotocol.com/announcements/transports-working-group.md)
- An ACP v2 draft was published on 2026-07-20 with a migration guide. — [agentclientprotocol.com updates](https://agentclientprotocol.com/updates) (date taken from search snippet, not verified on the page)
- Docker's agent tooling also implements ACP. — [Docker docs](https://docs.docker.com/ai/docker-agent/features/acp/)

### Inferences
- Agent Client Protocol could let a custom "client" program drive the other developer's Claude Code session programmatically. That program would be a bridge acting as the editor, forwarding prompts and receiving streamed updates and permission requests. Once remote transports land, this becomes a cross-machine remote-control channel. Its model is client to agent, not peer to peer, so a bridge must translate the other Claude's questions into prompts.

### Gaps
- No dated confirmation that ACP has moved to a foundation by Dec 2026.
- The remote transport RFD status (draft vs accepted) as of Dec 2026 was not verified.

## Agent Network Protocol (ANP), AGNTCY, and other emerging standards

### Takeaway
These standards target an "Internet of Agents": open discovery, decentralized identity (DIDs) and network transport. They are heavier than needed for two developers' agents and have no Claude Code integration. AGNTCY is relevant only as infrastructure (the SLIM transport, identity) under A2A or MCP. ANP is a community spec with a W3C Community Group, not a W3C standard.

### Cited Findings
- Cisco donated AGNTCY to the Linux Foundation in July 2025. It provides discovery, identity, messaging and observability across vendors. Dell, Google Cloud, Oracle and Red Hat were formative members. — [Linux Foundation press release](https://www.linuxfoundation.org/press/linux-foundation-welcomes-the-agntcy-project-to-standardize-open-multi-agent-system-infrastructure-and-break-down-ai-agent-silos)
- SLIM is AGNTCY's messaging substrate. Application protocols such as A2A and MCP can run over it. AGNTCY identity builds on W3C DIDs and Verifiable Credentials. — [Splunk blog](https://www.splunk.com/en_us/blog/artificial-intelligence/agntcy-structure-the-internet-of-agents.html); [Cisco Outshift](https://outshift.cisco.com/the-internet-of-agents/agntcy)
- AGNTCY is described as part of AAIF since December 2025, with "nearly 150 members". This is a vendor-reported figure. — [Cisco Outshift](https://outshift.cisco.com/the-internet-of-agents/agntcy) (via search snippet; treat as uncertain)
- ANP is an open-source spec, currently ANP 1.2, covering agent identity (DID-based), discovery and messaging. Its stated aim is to be "the HTTP of the Agentic Web era". — [ANP README](https://raw.githubusercontent.com/agent-network-protocol/AgentNetworkProtocol/main/README.md)
- The W3C AI Agent Protocol Community Group was proposed on 2025-05-08 and is chaired by ANP author Gaowei Chang and Song Xu. It published an ANP white paper draft on 2025-05-23. CG output is not W3C-endorsed. — [W3C CG page](https://www.w3.org/community/agentprotocol); [participants](https://www.w3.org/community/agentprotocol/participants)
- An IETF Internet-Draft, "Agent Networks Framework", also exists (October 2025). — [IETF datatracker](https://datatracker.ietf.org/doc/html/draft-zyyhl-agent-networks-framework-01)

### Inferences
- For two known, trusted developers, DID-based discovery and network-layer transports add complexity with no clear benefit. A2A with a pre-configured agent-card URL, or a shared MCP relay, is enough.

### Gaps
- No evidence of production use of ANP or AGNTCY with Claude Code.
- AGNTCY's exact AAIF relationship as of Dec 2026 was not confirmed from a primary AAIF page.

## Contract-first API approaches that reduce agent-to-agent chat

### Takeaway
Most frontend-to-backend clarification questions are about API shape: fields, types, nullability, errors, pagination and auth. A shared, versioned contract answers these by machine instead of chat. The tools are an OpenAPI or AsyncAPI spec, generated typed clients, and contract tests in CI. Whatever channel the two agents use should then exchange contract diffs and failing checks, not prose.

### Cited Findings
- **openapi-typescript** generates types only and pairs with `openapi-fetch` for a small runtime. Zod validation is manual. — [DEV comparison (nyaomaru)](https://dev.to/nyaomaru/which-openapi-codegen-should-you-choose-openapi-typescript-vs-hey-api-vs-orval-vs-kubb-100p)
- **Hey API (`@hey-api/openapi-ts`)** generates a full SDK, with plugins for TanStack Query, Zod, MSW and more. It is still 0.x, so minor versions may break. — [DEV comparison](https://dev.to/nyaomaru/which-openapi-codegen-should-you-choose-openapi-typescript-vs-hey-api-vs-orval-vs-kubb-100p); [jsDelivr package page](https://www.jsdelivr.com/package/npm/@hey-api/openapi-ts)
- **Orval** is strongest for TanStack Query hooks plus Zod plus MSW mocks. Set `override.query.version: 5` explicitly, or it may fall back to v4 hooks. **Kubb v5** has the broadest plugin set. — [DEV comparison](https://dev.to/nyaomaru/which-openapi-codegen-should-you-choose-openapi-typescript-vs-hey-api-vs-orval-vs-kubb-100p); [pkgpulse](https://www.pkgpulse.com/guides/orval-vs-openapi-typescript-vs-kubb-openapi-client-2026) (secondary sources; Apidog comparisons are vendor-authored)
- **Pact consumer-driven contracts.** The consumer's tests produce a pact file, and the provider verifies it, enabling independent deployment. — [Swagger Contract Testing](https://swagger.io/product/contract-testing/)
- **Bi-directional contract testing** (PactFlow, now SmartBear) statically compares the provider's OpenAPI with the consumer's mock-derived contract. The provider needs no Pact test code. It is a PactFlow-only feature. — [SmartBear BDCT docs](https://support.smartbear.com/pactflow-on-premises/docs/en/user-guide/contract-testing/bi-directional-contract-testing/overview.html); [PactFlow blog](https://pactflow.io/blog/bi-directional-contracts/)
- BDCT supports AsyncAPI definitions, which covers event-driven APIs. — [SmartBear contract-testing release notes](https://support.smartbear.com/api-hub/contract-testing/docs/en/release-notes.html)
- PactFlow AI generates Pact tests from OpenAPI, traffic or code (`pactflow-ai generate`, `pactflow-ai review`). SmartBear also ships an MCP server exposing contract-testing checks to agents. — [PactFlow AI](https://pactflow.io/ai/); [SmartBear blog: Pact in the SmartBear MCP](https://smartbear.com/blog/practice-what-you-pact-catch-breaking-api-changes-before-production-in-the-smartbear-mcp/)
- Pact open source is actively maintained, and the May 2026 update covers bi-directional workflow work. — [Pact OSS update, May 2026](https://docs.pact.io/blog/2026/05/22/pact-open-source-update-may-2026)

### Inferences
Each tool below turns a class of clarification question into a machine check.
- **Shape questions** ("what does `/orders` return?", "is `discount` nullable?"). The backend agent commits or publishes `openapi.yaml`, and the frontend agent regenerates its client (Hey API or Orval). Type errors in the frontend build then become the "question", answered by reading the spec, not by asking.
- **Expectation mismatches** ("frontend needs `status` enum value X"). The frontend agent writes a Pact consumer test or a BDCT consumer contract, publishes it to a broker, and backend CI verifies it. A failing verification is a precise, machine-readable request to the backend agent.
- **Breaking-change detection.** An OpenAPI diff in CI flags removed or renamed fields before merge. Tools like oasdiff do this; this is general knowledge, not verified in this research.
- **Fixtures for parallel work.** MSW mocks generated by Hey API, Orval or Kubb let the frontend agent build against the contract before the backend exists.
- tRPC and GraphQL give the same benefit with shared or introspected schemas and codegen. tRPC needs a shared TypeScript monorepo or package, which suits two separate repos less well. GraphQL Code Generator is schema-first and repo-agnostic. This is general knowledge, not sourced in this research.
- Suggested hybrid for this use case: the contract (OpenAPI plus Pact or BDCT) is the source of truth. A thin agent channel (A2A or a shared MCP relay) carries only (a) contract-change notifications with diffs, (b) failing contract checks, and (c) genuinely semantic questions such as business rules and UX intent.

### Gaps
- No primary sources were fetched for tRPC, GraphQL Codegen or oasdiff. Statements about them are general knowledge.
- No source shows a published, end-to-end pattern of two Claude Code agents coordinating through Pact or OpenAPI artifacts. This is a design proposal, not a documented practice.
- No data was found on how much contract-first tooling reduces clarification traffic in agent workflows.
