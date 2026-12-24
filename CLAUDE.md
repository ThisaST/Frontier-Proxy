# CLAUDE.md — Frontier Proxy

Guidance for working in this repository.

## What this app is (read this first)

Frontier Proxy is a **local-first desktop orchestrator** (Electron) that routes coding
tasks to **CLI agents already installed and authenticated on the user's machine** —
Codex CLI, Claude Code, GitHub Copilot CLI, OpenCode, and Ollama-backed models.

**Core principle — no API keys, ever.** The app does **not** call model APIs and does
**not** hold API keys of its own. Authentication is entirely delegated to each CLI's own
login/subscription session (`codex` login, `claude` login, `copilot login`,
`opencode auth login`, local `ollama`). When Frontier runs a provider it spawns that CLI in non-interactive mode and
the CLI reuses its existing on-disk session.

Do **not** add `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` / token entry fields to providers.
That contradicts the whole design. If a provider can't authenticate, the fix is to log in
with that provider's own CLI (e.g. `copilot login`), not to inject a key from the app.

**Narrow exception — auxiliary services** ([ADR 0002](docs/adr/0002-auxiliary-service-credentials.md)).
A service that never runs a coding agent may hold an opt-in credential. Today that means the
Jev routing advisor. Pull requests are not one: they go through the user's own `gh`/`glab`
login and need no credential here (see *Branch review inbox*). Such a credential is:
- encrypted with `safeStorage` and kept in the main process only;
- exposed to the renderer only as `hasKey`, and never logged or persisted in state;
- redacted from errors.

The service is off by default, and losing it must leave routing exactly as it was without it.
The header privacy chip must never say "local" while an advisor is active.

## How a task flows

1. Renderer (`src/renderer`) collects prompt + working dir + routing mode → IPC.
2. `OrchestrationEngine` (`src/main/engine.ts`) queues it, classifies the task type
   (`src/shared/classify.ts`), and pumps the queue respecting global/per-provider
   concurrency.
3. `rankProviders` (`src/main/router.ts`) scores eligible providers (override → policy →
   task affinity → user priority → estimated usage/load).
4. `runProvider` (`src/main/providers.ts`) spawns the CLI with `cross-spawn`,
   `shell: false`, prompt over **stdin**, and streams stdout back. It never interpolates
   the prompt into a shell command.
5. On quota/rate-limit/unavailable failures it cools that provider down and fails over to
   the next. A normal agent failure stops the task (rerunning partial edits is unsafe).

That is the **task** shape. There is a second one — a **workspace**, where you `@mention`
named participants in a long-lived per-repo thread and nothing is routed or failed over.
It is a separate domain model on purpose; see *Collaborative workspaces* below.

## Control plane — Context & Tools (central config)

Frontier owns one CLI-agnostic profile (`AppSettings.controlPlane`, type
`ControlPlaneProfile`) covering MCP servers, tool allow/deny lists, a shared
system prompt, extra context dirs, and a strict-MCP flag. You configure it once
in Settings → **Context & Tools**; Frontier translates it into each CLI's native
flags at spawn time — so you never edit `claude`/`copilot`/`codex` configs by hand.

Translation lives in `src/main/controlplane.ts` (`controlPlaneInjection`) — a pure,
unit-tested function (`tests/controlplane.test.ts`). Per CLI:

- **Claude Code**: `--mcp-config <inline-json>` (+ `--strict-mcp-config`),
  `--allowedTools` / `--disallowedTools`, `--add-dir`, `--append-system-prompt`. Each
  enabled MCP server also adds `mcp__<server>__*` to `--allowedTools`, because
  `acceptEdits` does not approve MCP calls in non-interactive mode.
- **Copilot**: `--additional-mcp-config <json>`, `--allow-tool=` / `--deny-tool=`,
  `--add-dir`; it has no system-prompt flag, so the shared prompt is folded into the
  stdin prompt via `promptPrefix`. Copilot receives its required `tools: ["*"]` field
  and each enabled server name is added to `--allow-tool` for headless execution.
- **Codex / Codex + Ollama**: stdio and Streamable HTTP MCP servers are supplied as
  per-invocation `-c 'mcp_servers.<name>={...}'` overrides; the shared system prompt
  and MCP session notice are supplied through Codex's native per-invocation
  `developer_instructions` config, preserving their developer role instead of folding
  them into the user prompt. Legacy SSE servers are not injected because Codex does not
  support that transport. Names containing characters outside letters,
  digits, `_`, and `-` receive a stable Codex-only alias because the CLI's dotted
  override parser cannot address quoted TOML key segments. Enabled servers use Codex's
  per-server `default_tools_approval_mode = "approve"` so MCP calls work headlessly.

- **OpenCode**: no per-run flags, so the profile is an inline config document in the
  `OPENCODE_CONFIG_CONTENT` env var (merged over the user's `opencode.json` for that process
  only): `mcp` entries (`local`/`remote`, header secrets via OpenCode's `{env:VAR}`),
  allowed/disallowed tools → `permission` allow/deny on OpenCode's lowercase tool keys, with
  Claude-style `Tool(pattern)` turned into that tool's pattern map (`Bash(git:*)` →
  `bash: { "git *": … }`; a literal `Bash(rm *)` key is accepted but matches nothing) and
  patterns on flat-only keys (`webfetch`, `websearch`, …) dropped, because a pattern map there
  makes OpenCode refuse to start. OpenCode names MCP tools `<server>_<tool>` (verified), so
  `mcp__<server>__<tool>` → `<server>_<tool>` and `mcp__<server>__*` → `<server>_*`. Global
  skills follow `$XDG_CONFIG_HOME`. Extra dirs **and** ambient skill roots →
  `permission.external_directory` allows — headless, OpenCode auto-rejects its default
  external-directory prompt. The shared prompt goes through
  `promptPrefix`, like Copilot. The Context & Tools preview shows this document after the args.

`buildProviderCommand(provider, cwd, prompt, profile?)` splices the injected args in
before the provider's own `extra` args. A provider can opt out with
`useControlPlane: false`. The UI previews the exact flags live (unsaved draft included)
via `engine.previewControlPlane(providerId, profile?)`. Before creating, retrying, or
continuing a task, the renderer persists its current control-plane draft so the main
process always launches the provider with the configuration visible in the UI.

Claude and Copilot receive MCP JSON shaped as `{ "mcpServers": { "<name>": { command,
args, env } | { type, url, headers } } }`. Codex receives equivalent TOML tables through
CLI config overrides (`headers` maps to Codex's `http_headers`).

## Streaming, model detection & activity feed

`consumeJsonLines` (in `src/main/providers.ts`) parses each CLI's stream and drives
three handlers: `onText` (assistant text), `onModel` (the underlying model id), and
`onActivity` (tool calls / thinking). The engine writes these onto the task
(`task.model`, `task.activity`) and re-emits the snapshot, so the UI shows the model
badge and a live "how it's working" feed like Claude Code.

- **Claude** (`parseClaudeLine`, exported + unit-tested in `tests/stream.test.ts`):
  model from the `system/init` event (`claude-opus-4-8[1m]` → canonicalized to
  `claude-opus-4-8`); text streamed from `stream_event → content_block_delta →
  text_delta`; tool calls from `assistant` events (`content[].tool_use`); thinking from
  `thinking_delta`, flushed on `content_block_stop`. The final `result` text is used
  only as a fallback when nothing streamed (avoids duplication).
- **Codex** (`parseCodexLine`): best-effort — `command_execution` / `file_change` /
  `mcp_tool_call` / `reasoning` become activity; `agent_message` is text. Untested
  live (Codex not installed here).
- **OpenCode** (`parseOpenCodeLine`, unit-tested): `opencode run --format json` events. `text`
  parts are whole (not deltas) and joined as paragraphs; `tool_use` parts become activity with
  the tool id capitalised (`write`→Write, `edit`→Edit, so `FILE_TOOL_ACTIONS` works);
  `step_finish` carries per-step tokens (+cache) and `cost` → `onUsage`, and its input is the
  context occupancy, paired with the provider's `contextWindow` (default 200k) and labelled
  estimated; `sessionID` → `onSessionId`, resumed with
  `--session`. The stream never names the model, so `task.model` is the configured one.
- **Copilot / Ollama / custom**: raw text passthrough; `task.model` falls back to the
  model the engine actually launched (`withModel`'s result — a user override or the
  advisor's pick), never blindly to the provider's configured default.

`summarizeToolInput` picks the most meaningful field (file_path, command, pattern, …)
for a one-line activity detail. Activity is capped at the last 100 events per task.

**File changes**: `recordFileChange` (engine) derives `task.filesChanged` from activity
events whose tool label is in `FILE_TOOL_ACTIONS` (Write→create, Edit/MultiEdit/
NotebookEdit→edit), de-duplicated by path. The UI shows a distinct "Files changed" panel.

## MCP manager (Settings → Context & Tools)

Each MCP server row edits `McpServerConfig` in the draft: name, transport (stdio/http/sse),
command+args+**env** (stdio) or url+**headers** (http/sse). "Import .mcp.json" merges a
standard `{ "mcpServers": {…} }` document via a file input. Each agent's sheet (Agents screen) has an
**Apply shared Context & Tools profile** toggle bound to `useControlPlane` (shown only for
claude/copilot/codex kinds). Remote servers can authenticate through browser OAuth; tokens
are encrypted with Electron `safeStorage`, remain in the main process, refresh automatically,
and reach provider processes through environment-backed header placeholders. Copilot's
sheet also maps GitHub MCP tool/toolset selections to the CLI's per-session flags.

Each row has a **Test** button (`src/main/mcp-test.ts`, no Electron, never throws): it runs the MCP
handshake (`initialize`, then `tools/list` for a count) over stdio, Streamable HTTP or legacy SSE
and reports reachable, or the server's own stderr / exit code / HTTP status. It launches the real
command **only on click**, in the current project, and kills the whole process group afterwards. It
tests what the row holds, so an unsaved draft or a disabled server works and nothing is saved.
`${VAR}` / `${VAR:-default}` are expanded from Frontier's environment, a stored OAuth token is
added as for a real run, and env, header, token and secret-looking URL values are redacted from
everything returned.
See `PLAN.md` for the full roadmap.

## Skills manager (Settings → Skills)

Agent skills are `SKILL.md` folders the installed CLIs already discover on their own.
Frontier surfaces them in one catalog, lets you enable/disable them globally and
per conversation, and translates that choice into each CLI's own mechanism at spawn
time — the same role the control plane plays for MCP servers.

**Discovery is strictly read-only** (`src/main/skills.ts`, unit-tested). Frontier never
writes to a skill folder and never runs `copilot skill add|remove` or `claude plugin`;
those mutate persistent CLI state. The module imports only `readdir`/`stat`/`readFile` —
keep it that way. It only *chooses which* of the user's existing skills to activate.

Roots scanned, and which CLIs find each one unaided (`nativeFor`):

| root | scope | nativeFor |
|---|---|---|
| `~/.claude/skills` | personal | claude, opencode |
| `~/.copilot/skills` | personal | copilot |
| `~/.agents/skills` | personal | copilot, codex, codex-oss, opencode |
| `~/.codex/skills` | personal | codex, codex-oss |
| `~/.config/opencode/skills` | personal | opencode |
| `<cwd>/.claude/skills` | project | claude, copilot, opencode |
| `<cwd>/.github/skills` | project | copilot |
| `<dir>/.agents/skills`, cwd → repo root | project | copilot, codex, codex-oss, opencode |
| `<cwd>/.opencode/skills` | project | opencode |

`.agents/skills` walks upward from cwd, stopping at the first `.git`. Roots are de-duped
by path (a non-git cwd under `$HOME` otherwise re-adds `~/.agents/skills` as project scope).
Frontmatter is read by a hand-rolled parser — only unindented top-level keys count, so a
nested `metadata:` map is skipped rather than misparsed. **Identity is the normalized skill
name**, not the path: every CLI addresses a skill by name, so copies in several roots collapse
into one entry carrying every `source`, and its `nativeFor` is the union.

**Translation is tiered** (`controlPlaneInjection(provider, profile, skills)`), because only
Claude and OpenCode have a verified per-run lever:

- **Claude** — native, and the only CLI where disabling is actually enforced. Both directions
  are emitted, and each does a different job (verified against the real CLI):
  - `--allowedTools Skill(<name>)` **pre-approves** invocation headlessly — exactly like
    `mcp__<name>__*`. It does **not** scope the skill list: `claude -p` with
    `--allowedTools "Skill(docker-deployment)"` still reports every installed skill.
  - `--disallowedTools Skill(<name>)` **blocks invocation**. Forcing the call under this flag
    fails with a permission error; the identical prompt without it succeeds. This is what
    makes a disabled skill actually disabled, so never drop the deny side as redundant.
- **OpenCode** — enforced too (verified against the real CLI): enabled skills get
  `permission.skill.<name> = "allow"`, disabled ones `"deny"` — the skill tool then reports a
  denied skill as *not found*. Roots OpenCode doesn't scan join through `skills.paths`, so an
  ambient skill is still native to it; nothing is listed in the prompt. The catalog map is
  merged with the user's own `Skill`/`Skill(name)` tool rules, which are applied last: an
  explicit deny is never re-allowed by the catalog, and a blanket `Skill` deny drops its allows.
- **Copilot / Codex** — no per-run skill flag exists, so `Skill(...)` is **never** emitted into
  their args. They get the enabled skills' name, description, and absolute `SKILL.md` path
  through the existing prompt seams (`promptPrefix` / `developer_instructions`), plus a
  "do not use" clause for disabled ones. **That exclusion is advisory and unenforceable** —
  the UI must label it best-effort, never imply a guarantee.
- A skill is *ambient* for a CLI when none of its sources is native to it; those get the root
  `--add-dir`'d (Copilot and Claude; Codex has no such flag) so the agent can read the file.
  The cited path always prefers a source that CLI can actually reach.

`AppSettings.skills` persists a **disabled**-set, not an enabled-set: a new skill is on by
default, and an empty `disabledIds` reproduces the CLIs' own behaviour exactly. Per-task,
`ProxyTask.skillIds` stores the absolute resolved set (`undefined` = inherit the global
default), so a retry or continuation keeps what it originally ran with. `activeRunProfile(task)`
resolves the catalog from **`task.cwd`**, never a worktree path, and returns `{ controlPlane,
skills }` for every run path. Stale ids are never pruned — the catalog is cwd-scoped, so an
absent skill is not a deleted one.

## Orchestration (planner delegates subtasks)

When a task is created with `orchestrate: true`, the engine runs `orchestrate(task)`
instead of `execute(task)`:
1. **Plan** — the top-ranked provider is asked (via `buildPlannerPrompt`) to emit a JSON
   subtask array; `parsePlan` (in `orchestrate.ts`, unit-tested) extracts it even from
   fenced/prose-wrapped output. Empty plan → falls back to running the whole task as one subtask.
2. **Delegate** — `runSubtasks` ranks providers per subtask type and runs them with bounded
   concurrency (`maxParallelTasks` lanes), streaming each subtask's output live. A lane whose
   providers are all *busy* waits for a slot (`awaitSubtaskProvider`) instead of failing —
   with one installed CLI at `maxConcurrent: 1` (the shipped default) the second lane would
   otherwise find everything busy the instant the first started and abandon its subtask.
   Only a subtask no idle provider could take is a real failure.
3. **Synthesize** — `buildSynthesisPrompt` feeds all subtask outputs to a provider; its
   streamed result becomes `task.output`. The synthesis prompt states explicitly that this
   is a **read-only reporting step**: the synthesizer is a full agent with file tools running
   in the task cwd, and without that instruction it sees the subtasks' files "missing" (they
   are committed on their worktree branches) and redoes all the work in the main tree.
`task.orchestrationStage` (planning→delegating→synthesizing→done) and `task.subtasks[]`
drive the UI stage bar + subtask cards. `task.modelOverride` (from the composer's Options)
is applied to every run via `withModel`, but only on the agent that owns it.

**Worktree isolation** (`src/main/worktree.ts`, integration-tested against real git): when
the task cwd is a git repo, `runSubtasks` gives each subtask its own `git worktree` off HEAD
on a `frontier/<taskId>/<n>-<slug>` branch, runs it there (isolated file edits), commits its
changes to that branch (`subtask.committed`), then tears the worktree down — leaving the
branch for the user to review/merge. Non-git cwd falls back to the shared directory.

## Head-to-head comparison (bench)

`createTask({ benchProviderIds: [...] })` (≥2 agents) sets `task.bench` and seeds one
`subtasks[]` lane per chosen agent. `runBench` sends the **identical** prompt to every lane
at once, each in its own worktree branch (`frontier/<taskId>/bench-<agent-slug>`), and
deliberately performs **no failover** — a lane that fails is a result about that agent, not
something to reroute. Activity events are prefixed with the agent name because lanes stream
concurrently. `task.output` is a factual scoreboard built from what happened (`benchSummary`),
not another model call. The UI renders lanes as side-by-side columns instead of a transcript,
and hides the follow-up composer (a comparison has no single conversation to continue).

## Collaborative workspaces (`src/main/workspace.ts`, ADR 0001)

A **workspace** is the second conversation shape alongside `ProxyTask`: one repo, one
long-lived thread, and several named agent participants sitting in it next to you —
Slack for engineering. You address a participant by `@handle`; **only addressed
participants run**. There is no routing and no failover here, because a message is
addressed to a *named identity*, not to "whichever agent is free".

Design and rationale live in [`docs/adr/0001-collaborative-workspaces.md`](docs/adr/0001-collaborative-workspaces.md);
the decision ids (D1–D10) referenced in the source comments are that document's.

- **Domain model** (`src/shared/types.ts`, additive) — `Workspace { participants, messages,
  turns, cwd, nextSeq }`. Messages are one flat log with a monotonic `seq`; a
  `WorkspaceTurn` (one participant's run for one trigger message) is stored **beside** the
  log, not inside a message, so a retry appends a turn without mutating history.
  `PersistedState.workspaces` defaults to `[]`, so pre-workspace `frontier-state.json`
  files load unchanged; `running` turns are reconciled on load like tasks.
- **Participants, not provider kinds** (D2) — the snapshot exposes `ParticipantView =
  WorkspaceParticipant & { available, unavailableReason }`, computed in the main process
  from `ProviderRuntime` (disabled / not configured / CLI not detected / cooling down /
  plan limit reached). **`workspace.ts` never reads a provider kind**
  (no `provider.kind`, `ProviderKind` or kind literal) and only the files that configure or
  describe a provider may anywhere else in `src/renderer/` — `tests/renderer-scan.test.ts`
  holds the allowlist and fails on a new reader — so adding a sixth provider kind never touches
  the workspace UI. A participant's `model` is only ever handed to its own `providerId`,
  enforced by `resolveParticipantModel` (pure, unit-tested) reusing `resolveTaskModel`.
- **Mentions are the only dispatch mechanism** (D3) — `parseMentions` in
  `src/shared/mentions.ts` is pure and shared by the renderer's autocomplete and the
  main-process dispatcher so the two cannot drift. Mentions inside fenced/inline code are
  examples, not addresses. No mention → the message is logged and nobody runs. An
  unknown or unreachable handle produces a **system message in the thread naming the
  reason**, never a silent drop. `@here`/`@all` are deliberately not implemented — fan-out
  to every agent is a quota event.
- **Agent replies never re-dispatch** (D4) — `postMessage` is the only entry point that can
  spawn turns, and `appendAgentMessage` never calls `dispatch`. An `@mention` inside an
  agent's reply renders as a chip and starts nothing; without this, two participants that
  mention each other burn the subscription.
- **Parallel, independent fan-out** (D5) — every addressed participant starts at once and
  sees the identical thread prefix (`seq <= trigger.seq`); none see each other's replies.
  `dispatch` takes a `DispatchStrategy` so a future `sequential` mode drops in without
  touching the message model. Turns claim slots from the **same** per-provider
  `running`/`maxConcurrent` pool tasks use, and a busy provider makes the turn *wait*
  (`awaitSlot`) rather than fail — the `awaitSubtaskProvider` lesson again.
- **Per-turn worktree isolation** (D6) — a participant with the `edit-files` capability
  runs in its own worktree off HEAD on `frontier/ws-<workspaceSlug>/<seq>-<handle>`
  (retries get `-<attempt>` appended, or they would collide with the original), commits to
  that branch (`turn.branch`/`turn.committed`), and the worktree is torn down. Unlike
  orchestrate/bench, a worktree that cannot be created **fails the turn** instead of
  silently falling back to the working tree — the UI promises branch isolation, so a
  silent fallback is a broken promise. Don't "fix" this back to a fallback.
  **Accepted risk, state it plainly in UI copy**: `capabilities` governs *isolation*, not
  *enforcement* — `acceptEdits`/`workspace-write` still let a non-`edit-files` participant
  write, it just writes in the shared cwd. Label `edit-files` as "works on an isolated
  branch", never as a permission. (`run-commands` is modelled and editable but no code path
  differentiates it from `read-repo` yet.)
- **Transcript context, no session resume** (D7) — `buildParticipantPrompt`
  (`src/main/participants.ts`, pure and unit-tested) builds a fresh prompt per turn:
  workspace preamble (name, repo, roster with roles), the attributed thread
  (`[@handle · role]`) trimmed from the head against a token budget but **always** keeping
  the trigger, then "you are @handle, reply as yourself, answer only what you were asked".
  Frontier memory is prepended. `--resume` is deliberately unused: a private CLI session
  diverges from the shared log the moment another participant speaks.
- **Control plane and skills are inherited** (D8) — resolved exactly as `activeRunProfile`
  resolves them for a task, through `McpAuthManager.profileWithAuth` (a raw
  `settings.controlPlane` read would skip OAuth header injection), and keyed on the
  **workspace cwd, never the per-turn worktree path**. Per-participant MCP/skill sets are
  out of scope.
- **Separate stream channel** (D9) — `WorkspaceStreamEvent` on `frontier:workspace-stream`;
  `StreamEvent`/`frontier:stream` are untouched so nothing in the task view can regress.
- **Wiring, not edits to hot files** (D10) — `WorkspaceRuntime` gets provider access
  through injected accessors (`WorkspaceRuntimeDeps`) instead of importing `engine.ts`, so
  the dependency arrow never points inward and it is unit-testable with a fake runner.
  `engine.ts` only holds the state (`persistWorkspaces`, `loadedWorkspaces`, slot
  claim/release) and `src/main/index.ts` constructs the runtime and registers IPC. The
  renderer view is its own file, `src/renderer/src/workspace.ts`.

Tests: `tests/mentions.test.ts`, `tests/workspace.test.ts`, `tests/participants.test.ts`,
`tests/workspace-e2e.test.ts` (lifecycle, persistence, concurrency).

## Branch review inbox (`src/main/branches.ts`)

Split & delegate, bench runs, and workspace writing-turns leave `frontier/*` branches
behind. The **Review** screen lists them per repo (`listBranchInbox` over the distinct
task **and workspace** cwds, de-duplicated) with each branch's
commit subject, distance from HEAD, and per-file `+/-` counts measured from the merge base
(`HEAD...branch`), then offers a diff view, **Merge**, and **Delete**.

Safety rules, all unit-tested: only branch names starting with `frontier/` can ever be
diffed, merged, or deleted (`assertTaskBranch`); merging is refused while the checkout is
dirty; a conflicting merge is aborted and reported rather than left half-applied. Merge and
delete are both behind an explicit confirmation dialog in the UI.

Each branch also carries the **verification report** for the run that produced it. That
report does not live in git, so `listBranchInbox(cwds, verificationFor?)` takes a lookup
and the engine supplies it from `branchRecords()` (task subtasks + workspace turns, keyed
by cwd+branch). `branches.ts` stays a pure git module that knows nothing about tasks.

**Push and pull request** (`src/main/forge.ts`, no Electron import, `tests/forge.test.ts`) —
a branch can also be pushed and opened as a pull (GitLab: merge) request, delegated to the
`gh`/`glab` login the user already has. Frontier stores, reads and asks for **no forge token**,
never runs a login command (it shows the command), never force-pushes, and strips userinfo
from anything taken from a remote URL. `forgeStatus(cwd)` says where a branch would go (the
current branch's upstream remote, else `origin`, else the only one) and, in words, why a pull
request is unavailable. The engine refuses a cwd the inbox does not list. The request's address
lives in the branch's own git config (`branch.<b>.frontier-pull-request`, removed with the
branch), not in app state; the renderer never passes a URL — main looks it up and re-checks
the host before opening it. Neither pushing nor opening records an outcome, and deleting a
branch that **has a pull request is not a `discarded`**: its fate is decided on the forge.
`pullRequestDraft` (`src/shared/pull-request.ts`) pre-fills the description with files and
check results only — never the prompt or a local path.

## Verification lane (`src/main/verify.ts`)

Every isolated run — an orchestrated subtask, a bench lane, a workspace `edit-files` turn —
already produced a branch nobody has read. Verification runs **the project's own** checks
against that worktree before it is torn down, so the Review inbox can say whether a branch
is safe to merge instead of only what it changed.

- **Frontier never invents a command.** Checks come from the repo's manifests
  (`package.json` scripts limited to `typecheck`/`lint`/`test`, then a `Makefile` target,
  then `Cargo.toml` → `cargo test`, `go.mod` → `go test ./...`) or from
  `AppSettings.verification.commands`, which replaces detection entirely. `build`, `start`,
  `dev` and friends are deliberately excluded — a check must not serve traffic or publish.
- Commands are spawned with `shell: false`, in the worktree, with a per-check timeout. The
  detection helpers and the argv splitter are pure and unit-tested (`tests/verify.test.ts`).
- **Only a run that committed is verified.** A read-only answer changed nothing, so running
  the repo's suite for it would say nothing about the agent and cost minutes.
- `VerificationReport.ran === false` means *no checks were detected*, which is **not**
  passing. Keep that distinction in every surface: `ok` is false in that case, and the UI
  says "no checks detected", never a green tick.
- A failing check never fails the agent's run: "the agent finished" and "the repo's tests
  pass" are separate verdicts, and the UI shows them separately. Merging is never blocked
  on a check — the report is information for the person deciding.
- Bench lanes additionally record `startedAt`/`finishedAt`, per-lane tokens, and the
  branch's `filesTouched`/`additions`/`deletions` (`branchChangeStats`), which is what
  turns `benchSummary` from a list into a measured scoreboard. Still no judge model.

## Outcome-aware routing

`ProviderRuntime.outcomes[taskType]` counts how a provider's runs of that kind of work
actually turned out: `runs`/`completed`, `verified`/`verifyFailed` from the checks above,
and `merged`/`discarded` from the Review inbox — the last being the only signal a human
produced, so it is weighted highest. `outcomeFactor` (pure, unit-tested in
`tests/router.test.ts`) folds them into **one labelled `RoutingFactor`**, bounded to
±14 points and silent below 3 runs, so a learned preference nudges the ranking and can
never overrule configured priority, mode policy, or an explicit pick. It stays visible on
the inspector's Route section like every other factor. `AppSettings.learnFromOutcomes` turns it off,
and with it off the router scores exactly as it did before. Cancelling a task records
nothing — that is the user's decision, not a verdict on the agent. Deleting a branch that
was already merged is housekeeping, not a rejection.

**Per-model outcomes** — `ProviderRuntime.modelOutcomes[modelId][taskType]` is the same
`OutcomeStats` shape, keyed one level deeper by the model that actually ran (`task.model`/a
subtask's own model as the CLI reported it, else the model handed to the CLI, else the
provider's configured default — never left unattributed unless no model was known at all).
Recorded at every point the provider-level figure is: `execute`/`continueTask` completion,
bench/subtask verification, and a Review-inbox merge/discard (`engine.ts`'s `recordOutcome`
updates both in one call). Persisted the same way `outcomes` is (`store.ts`); an older state
file with no `modelOutcomes` loads unchanged. Two places read it, both gated behind
`learnFromOutcomes`:
- `pickModel` — when two or more of a provider's models land on the identical tier distance
  from the desired tier, the tie is broken toward whichever tied model has the better
  recorded score, gated at ≥3 runs like every other outcome signal; below that, or with
  outcome learning off, it keeps today's tie-break (the first tied model).
- `scoreFactors` — once a provider's picked model (via that same `pickModel` call) has its
  own recorded outcomes, a labelled `Recent <type> outcomes on <model> (<n> runs)` factor
  **replaces** the provider-wide one for that provider rather than stacking with it; bounded
  to the same ±14. Both only ever apply in active mode with jev-sourced advice — with no
  advice, `pickModel` (and the tie-break) returns `undefined`/the provider default as before.

## Routing advisor (Jev)

Jev (TypeSafe's System One model, ADR 0002) is an **auxiliary service**, not a coding
agent: it never generates text and never runs on the user's behalf, so it falls under
ADR 0002's narrowed "no API keys" rule rather than breaking it. **Jev advises, the router
decides** — its answers only ever become bounded, labelled `RoutingFactor`s next to every
other factor; they never override eligibility (`skipReason`), an explicit pick (+1000), or
a user-picked model.

- **What's sent** — `buildJevRequest` (`src/main/advisor.ts`, pure) sends the prompt
  (trimmed to fit Jev's budget, keeping head and tail), attachment *names* only, and —
  when `AppSettings.advisor.shareRepoFacts` is on (default) — lightweight `repoFacts(cwd)`:
  top languages, file count, manifests, and top-level folder names from `git ls-files`.
  Frontier never reads a file in order to send it. The subtask-advice call is the exception
  to "prompt only": it sends the planner's subtask titles and prompts, and those can quote code
  the planner read. Every disclosure surface must say so: the site, the README, Settings → Routing
  and the header chip's tooltip.
- **Token budget** — Jev caps the *whole request* (state + questions) at ~32k tokens
  (measured live). The first attempt trims state to `MAX_STATE_CHARS` (96k chars — fine for
  prose/code at ~3.6 chars/token); dense text overflows at that length (logs ~1.9, CJK ~0.9
  chars/token), so every call goes through `requestJev`, which on a `max_tokens_exceeded`
  `JevError` rebuilds the request once at `FALLBACK_STATE_CHARS` (20k — fits even one token
  per char) and resends. The subtask request splits one budget between parent (⅓) and plan
  (⅔); trimming them separately let the pair overflow. Error bodies (`detail` as string,
  `{ error_type, message }`, or a `[{ msg }]` list) are reduced to one sentence — never raw
  JSON in a transcript. One request asks five questions at once:
  `task_type` (choice over the six `TaskType`s), `complexity` (score, 4 levels: trivial →
  single-file → multi-file → architectural), `edits_files`/`long_context`/`split_worthy`
  (nouls), and `target` — a choice over every eligible `(provider, model)` pair, each
  described by `src/shared/model-profiles.ts`'s `describeCandidate` (the one place that
  says what a model is good at: tier + strengths, honest about what it *can't* do — an
  Ollama provider has no file tools). `target` is omitted below two candidates.
- **OpenCode's `provider/model` ids** — `profileFor`/`tierFor` (`model-profiles.ts`) also
  try the segment after OpenCode's `provider/` prefix against the curated catalog (and a
  `.`/`-` version swap either way), so `anthropic/claude-sonnet-4-5` still gets a real
  profile instead of a generic tier sentence. A prefix naming a **local runtime**
  (`LOCAL_RUNTIME_PREFIXES`: `ollama`, `lmstudio`, `llama.cpp`/`llamacpp`) makes `isLocalModel`
  — and so `tierFor` — call it `local` regardless of the model name, same as an
  Ollama-backed provider kind; `src/main/router.ts`'s mode policy and read-only bonus both
  route through that one helper so OpenCode-with-a-local-model gets the same local treatment
  an Ollama or Codex+Ollama provider does, without OpenCode itself being a local *kind*.
- **Modes** — `AdvisorMode`: `off` (default; routing scores exactly as without this
  feature), `shadow` (records what Jev *would* have chosen in `decision.advisor`, next to
  the real route, without changing it), `active` (its answers become real factors and can
  become the routed model). `AppSettings.advisor` holds the mode, Jev model id,
  `minConfidence` (default 0.5 — a `task_type`/`complexity` answer below it is ignored),
  `shareRepoFacts`, and `previewWhileTyping`.
- **Never blocks the queue** — `JevClient` (injected `fetch`) hard-times-out each attempt
  (~2s default), retries once on 429/529 honouring `Retry-After` (capped, so a slow retry
  can't itself stall things) — and `requestJev` once more on an over-limit request — then the caller (`advise`) falls back to `heuristicAdvice`
  (today's `classifyTask`) with the error attached. The engine computes heuristic advice
  *synchronously* at task creation and only *fires* the Jev call — the queue pump skips a
  task while its `OrchestrationEngine.pendingAdvice` flag is set and picks an older queued
  task instead, never blocking on it, and the flag is bounded by the client's own
  timeout/retry so it can never hang indefinitely.
- **Router factors** (`src/main/router.ts`, gated on `mode === 'active' && task.advice
  ?.source === 'jev'`): **tier fit** (±20) scores how close a provider's best
  discovered/known model gets to the tier `complexity` calls for (`<0.75` fast, `<1.75`
  standard, `<2.5` standard-or-frontier, `≥2.5` frontier), shifted one tier by
  saver/quality mode, gated on `complexityConfidence ≥ minConfidence`; **Jev best fit**
  (0…+15 × confidence) sums `target`'s probability mass over a provider's own
  `(providerId)::(model)` options; **read-only bonus** (+8) favours local providers only
  when `editsFiles < 0.2`. `pickModel(provider, models, advice, mode)` is pure and
  provider-scoped — it can never hand a model id to a different agent — and returns
  `undefined` (keep the provider default) when there's no usable signal.
- **Model precedence** (`OrchestrationEngine.withModel`): user override (owner only, via
  `resolveTaskModel`) → the advisor's pick *for this specific provider* (active mode only;
  recorded as `task.routedModel` with a plain-language reason) → the provider's own
  default. Continuations, bench lanes, and workspace turns never get advice — bench and
  workspaces aren't routed at all, and a continuation stays pinned to the transcript.
- **Per-subtask advice** — once the planner returns ≥2 subtasks, and only when the advisor
  mode is not `off` and a key is stored, `OrchestrationEngine.requestSubtaskAdvice` makes
  **one extra Jev call** covering every subtask at once: `state = { task: <parent prompt>,
  plan: [{ n, title, type, prompt }] }` (only the first 8 subtasks — `MAX_ADVISED_SUBTASKS`
  — the rest run on defaults, noted in `state.note`), asking `complexity_<n>`/`target_<n>`
  per subtask with `{ question, subtask: '<n>' }` instructions referencing the subtask by
  its plan number. `buildSubtaskAdviceRequest`/`subtaskAdviceFromResponse`
  (`src/main/advisor.ts`, pure, unit-tested) build and parse it; `task_type` is never
  re-asked per subtask, since the planner already typed it. Same overall deadline pattern as
  the parent's own advice (`advisorDeadlineMs`, hard 3s cap, a late answer ignored) —
  delegation starts once the race settles, never later. On any failure every subtask simply
  keeps no advice and runs on provider defaults, same as today. In **active** mode, a
  subtask that got advice stores it on `SubTask.advice` and routes on it — through the same
  `advisorFactors`/`pickModel` the parent uses, via `runOne`'s `subtask` parameter — lifting
  the earlier restriction that every subtask inherited only the provider default regardless
  of the plan's own per-subtask complexity. A subtask with no advice keeps that original
  behaviour unchanged. In **shadow** mode `SubTask.advice` is never set (nothing about the
  real run changes) but `SubTask.routing` still records what `routeTask` would have chosen
  (`routing.advisor.wouldChooseProviderId`/`wouldChooseModel`), the same shadow mechanism
  the parent task uses. Synthesis stays advice-free either way.
- **Credentials** — the API key is encrypted with the same Electron `safeStorage`
  codec/pattern as MCP OAuth tokens (`AdvisorKeyManager`, its own small file under
  userData), lives only in the main process, and is redacted from every `JevClient` error
  message. `AppSnapshot.advisor` exposes only `{ hasKey, lastError, lastCheckedAt }` — the
  key itself never reaches the renderer, `frontier-state.json`, or a log. IPC:
  `advisor:set-key` / `advisor:clear-key` / `advisor:test` / `advisor:preview` (the preview
  returns the exact request body that would be sent, heuristic advice, and the resulting
  `RoutingDecision` — it calls Jev for real only when `previewWhileTyping` is on and a key
  exists, otherwise it stays on the heuristic so typing never leaks a draft prompt).
- **Calibration** — `src/shared/calibration.ts`'s `advisorCalibration(tasks)` (pure,
  unit-tested in `tests/calibration.test.ts`) buckets every terminal, jev-sourced task by the
  confidence of its `target` answer (falling back to `taskTypeConfidence` when no target was
  asked) into `< 0.5` / `0.5 – 0.8` / `≥ 0.8`, and reports each bucket's `tasks`,
  `completed`/`failed`, `verified`/`verifyFailed` (rolled up from a task's own subtasks —
  a plain task carries no verification of its own), and `agreedWithRoute` (the `target`
  choice's provider matched whoever actually ran it). It also returns the overall
  `shadowAgreement`, reusing `routing.advisor.wouldChooseProviderId` the same way Settings → Routing's
  agreement summary already did. Its "Would Jev have agreed?" card
  (`src/renderer/src/views/routing.ts`) renders it as a small `.table`, honest about an
  empty state, next to the existing agreement/disagreement list.
- Tests: `tests/advisor.test.ts` (request shape/trimming, response parsing incl.
  malformed shapes, confidence gating, 401/422/429-then-success/timeout via a fake `fetch`,
  key redaction, `repoFacts` against a temp git repo, subtask-advice request/response
  building and the 8-subtask cap), `tests/model-profiles.test.ts`, `tests/calibration.test.ts`,
  and additions to `tests/router.test.ts`/`tests/engine.test.ts` (off/shadow score
  identically to no-advice, factor bounds, explicit picks and ineligibility still win,
  `pickModel` never crosses providers, saver/quality tier shifts, a task still completes on
  the heuristic fallback when the advisor call hangs, subtasks of different complexity
  routed to different-tier models of the same fake provider, a subtask-advice timeout
  leaving every subtask on defaults within the deadline, and off/shadow changing nothing).

## Provider login state

`checkProvider` only runs `<exe> --version`, which is why a provider can show **Ready** and
still fail every task. `checkProviderAuth` additionally reads each CLI's own session state
from disk, **read-only** — never a login command: OpenCode's
`$XDG_DATA_HOME/opencode/auth.json` (default `~/.local/share`; it serves free models without
credentials, so an empty store is `unknown`, never logged-out), Copilot's `~/.copilot/config.json`
(`loggedInUsers` empty with a `lastLoggedInUser` is the documented expired session), Claude's
`~/.claude/.credentials.json` or the `oauthAccount` record in `~/.claude.json` (macOS keeps
the secret in the keychain), Codex's `~/.codex/auth.json`. It reports `logged-out` **only on
positive evidence**; anything unreadable stays `unknown` rather than accusing a working CLI.
Ollama-backed and custom providers have no account and return nothing.

`hydrateExecutablePath` (`src/main/env.ts`) rebuilds `process.env.PATH` from the user's login
shell before every provider check. That probe is **hard-bounded**, not just given a timeout:
an interactive shell (`-i`, e.g. zsh with oh-my-zsh) ignores `SIGTERM`, so on the deadline it
`SIGKILL`s the whole process group instead and resolves from the common-locations fallback
without waiting for the output pipe to close. `OrchestrationEngine` takes the hydrator as an
injectable constructor dependency (defaulting to the real one) so tests pass a no-op and never
spawn the developer's real shell — see `tests/test-helpers.ts`.

## Conversations (multi-turn continuation)

Every task is a conversation (`task.turns: ConversationTurn[]`), not a one-shot. The
initial prompt seeds a `user` turn; each run appends an `assistant` turn
(`startAssistantTurn`/`finalizeAssistantTurn`). `engine.continueTask(taskId, message)`
appends a follow-up `user` turn and runs again **in-context**:
- **OpenCode** — resumes via `--session <sessionId>` (from its events' `sessionID`), verified.
- **Claude** — resumes the CLI session via `--resume <sessionId>` (session id captured
  from the `system/init` event's `session_id` → `task.sessionId`/`sessionProviderId`,
  verified working). Only the new message is sent; the CLI keeps the history.
- **Other CLIs / no session** — falls back to replaying the transcript (`transcript()`)
  as context before the new message.
The UI renders the thread as user/assistant turns with a composer at the bottom of the
conversation (Enter to send). When stopped, the conversation header also shows a **Change agent**
selector backed by `engine.changeTaskProvider`; switching clears any provider-private resume session and the
next turn receives the full attributed transcript, including cancelled/partial turns.
Intentional cancellation is terminal for the current run and never enters automatic failover.
Without an explicit change, subsequent turns stay pinned to the most recently selected provider
even when that CLI has no resumable session id.

## Task templates (`src/shared/templates.ts`)

`AppSettings.templates` holds saved run shapes: name, first prompt, run mode (single /
orchestrate / bench), policy, chosen agent, model + owning agent, compared agents, skills and cwd.
`templateFromTask` records what the **user** chose, never what routing decided (an Automatic run
stays Automatic), and never attachments. Only the engine's `saveTemplate` / `renameTemplate` /
`deleteTemplate` write them — they are deliberately not in `updateSettings`' Pick list — with
unique names (case-insensitive, ≤80) and a cap of 100. `runTemplate` goes through `createTask`,
and refuses with `templateProblem`'s sentence when a saved agent is removed or disabled: **never
substitute another agent**. In the renderer, `templates.ts` holds the save dialog and run helpers,
`views/templates.ts` the Settings → General list (re-rendered only when templates or the provider
facts change), the palette lists `Run template: <name>`, and `TaskForm.apply()` fills the composer
for "Open in composer" without starting.

## Renderer architecture & design system

The renderer is split by responsibility, not by screen alone — `src/renderer/src/`:

- **`main.ts`** — bootstrap and the shell: wires the IPC snapshot listener to `render()`,
  initializes every view module (`init*View`), the theme, the command palette (which also runs task templates) and the project
  switcher, and owns `switchView()` plus the `HEADER` table (each screen's title, which of the
  header's action buttons it shows, whether the project switcher applies). Each snapshot runs the
  cross-cutting renders (`renderTasks`, `renderSettings`, `renderAdvisorStatus`,
  `renderReviewBadge`) and then repaints the current view.
- **`nav.ts`** — pure, unit-tested: the six `VIEWS` (tasks, workspace, review, agents, office, settings),
  the `SETTINGS_TABS`, `resolveView()` — the old ids still resolve (`home` → Tasks in compose
  state, `routing`/`control`/`skills` → Settings plus that tab), so no `switchView` caller had to
  change — and `nextTaskSurface()`, the rule for Tasks' centre pane (the composer or one task,
  never neither; nothing selects a task on the user's behalf).
- **`advisor-disclosure.ts`** — pure `advisorDisclosure(settings, hasKey)`: the label, tone and
  sentence of the header's privacy chip (see "The privacy chip must stay truthful").
- **`state.ts`** — the shared mutable slice every view reads: the latest `AppSnapshot`,
  `currentView`, and the Tasks surface (`composing`, `selectedTaskId`, changed only through
  `applyTaskSurface`). State only one view touches stays local to that view's module.
- **`ui/`** — presentation primitives with no domain knowledge: `dom.ts` (element/byId helpers),
  `format.ts` (number/cost/duration/time formatting), `feedback.ts` (toasts, error reporting),
  `icons.ts` (Lucide, tree-shaken, `currentColor`), `segmented.ts` (the radiogroup behind
  `.segmented`), `tooltip.ts`, `dirty.ts` (the unsaved-edit guard, below), and `components.ts` —
  the Calm kit factories `status`, `tag`, `meter`, `meterRow`, `avatar`, `sectionTitle`,
  `fieldLabel`, plus `inspectorSection` and `dialogHandle`, per
  `docs/design-calm.md` §4.
- **`views/*.ts`** — one file per screen or Settings tab: `tasks`, `compose` (Tasks' compose
  state), `agents`, `review`, `settings` (the tab list, General, Appearance, Verification), `templates` (General's Task templates list),
  and `routing`, `control` (Context & Tools) and `skills`, which are Settings tabs that render
  into their own panels. Each owns its render function and DOM wiring. `views/settings-parts.ts`
  holds the builders the TS-made tabs share (`settingsSection`, `settingsRow`, `settingsTable`,
  `saveBar`) so they match the static markup of General. Workspaces is `workspace.ts`, at the top
  level. `views/office.ts` is the Office screen's glue (below); its canvas, sprites and overlay
  live in `office/`, and its pure model, grid and simulation in `src/shared/office-*.ts`.
- **`task-form.ts`** — the task-creation form (prompt, run mode, agent override, model, skills) is
  a factory, `createTaskForm`, with injected element ids; `views/compose.ts` is its only caller.
- **`project.ts`** — the project switcher: which cwd Tasks, Workspaces, Review and Office are scoped to
  (`currentProject`, `onProjectChange`, `projectMatches`), persisted to `localStorage` and
  defaulting to "All projects" so it changes nothing for code that predates it.
- **`theme-model.ts` / `theme.ts`** — appearance. `theme-model.ts` is pure (`resolveAppearance`,
  the `fp-*` storage keys, `DEFAULT_FAMILY`); `theme.ts` applies it live from Settings →
  Appearance and the palette. `public/theme-init.js` is a plain script, not a module, so it can
  run before anything else parses: it sets the same attributes on `<html>` before first paint, and
  `tests/appearance.test.ts` runs it against the same inputs as `resolveAppearance`. Renderer-only
  preference — never sent to the main process.

**Layout.** The chrome is a floating **dock** (`nav.dock` in `index.html`:
six `.nav-item[data-view]` buttons, then New task and Search) at the bottom, left or right, where
`main` pads by `--dock-pad` on that side so nothing sits under it, and one 44px **header row**
above every screen, which holds the project switcher (Tasks, Workspaces, Review and Office only), the title, the
screen's actions and the privacy chip. `styles/shell.css` owns both; `styles/kit.css` is the
component kit (`.btn`, `.status`, `.tag`, `.meter`, `.row`, `.table`, `.vtabs`, `.sheet`,
`.dialog`, …) that every screen's own CSS builds on.

**Design system rules**, enforced by convention and by tests (see `docs/design-calm.md` for the
full spec):
- Components use only the semantic tokens in `styles/tokens.css` (`--bg`, `--surface`, `--fg`,
  `--accent`, `--ok`, `--warn`, `--danger`, …) — no raw hex or `rgb()` literal outside that file,
  and no `var(--x)` without a definition (`tests/tokens.test.ts`). Text, icons and links use
  `--accent`; anything behind `--accent-fg` text uses `--accent-fill`.
- Three families (`neutral`, `mono`, `phosphor`) × two schemes are attributes on `<html>`
  (`data-family`, `data-scheme`) next to `data-dock`, `data-dock-labels`, `data-density`,
  `data-font-size` and `data-effects`, all chosen in Settings → Appearance and applied live.
  Neutral is the default family. The old UI's `fp-theme` is read once into a scheme and never
  deleted. Every glow/pulse/animation reads `data-effects` (off under `prefers-reduced-motion`
  too) rather than reimplementing the check.
- Status is a dot and a word (`status()`), never a coloured pill; numbers, ids and paths are mono
  and tabular; labels are sentence case (only Phosphor uppercases them, through
  `--label-transform`).
- Fonts (Inter and JetBrains Mono; Chakra Petch and IBM Plex Sans for Phosphor) are bundled via
  `@fontsource` and imported from `styles/fonts.css` — the CSP is `default-src 'self'`, so no CDN.
- `scripts/check-contrast.mjs` (`pnpm check:contrast`; `tests/contrast.test.ts` runs the same
  check) computes WCAG ratios for every text token pair straight from `tokens.css`, in all six
  variants, and fails below 4.5:1 — `--fg-faint` included.
- `scripts/check-a11y.mjs` (`pnpm check:a11y`) opens the built renderer in headless Chrome with the
  canned bridge in `site/scripts/screenshots/demo.js` (`scripts/renderer-harness.mjs`) and fails on
  any axe violation, on every screen, light and dark, at 1440 and 720 px. A new screen, tab or
  dialog gets a line in its `SCREENS` table. CI runs both checks on every pull request.

**Live snapshots must not clobber an unsaved form edit.** A streamed task run touches
snapshot state continuously (see "Snapshot coalescing" below), and every view re-renders
from that snapshot on each one. Every Settings form seeded from settings therefore goes through the
shared guard in `ui/dirty.ts`: `createDirtyGuard(ids)` marks a field dirty on its first
`input`/`change` and keeps it dirty until the edit is explicitly saved or discarded, and
`reflect(id, value)` writes a snapshot value only into a field that is neither dirty nor focused.
`bindSaveBar` gives the tab its "Unsaved changes · Discard · Save" bar. General and Verification
(`views/settings.ts`), the Routing advisor form (`advisorForm` in `views/routing.ts`) and the
Context & Tools draft (`controlForm` in `views/control.ts`) each hold a guard for their text
fields and a second one for their switches, which apply the moment they change and stay guarded
only until their own save resolves. The agent sheet keeps its own `drawerDirty` flag for the same
reason. Without this, a value the user just typed snaps back to the last-saved one the instant an
unrelated task streams a token, and Save silently persists the stale value. Any new
settings-editing view needs the same guard.

**The privacy chip must stay truthful.** The chip at the right of the header row
(`#advisor-status`; on every screen because the header is one element) is filled by
`renderAdvisorStatus()` (`main.ts`) from `advisorDisclosure(settings, snapshot.advisor.hasKey)`
(`advisor-disclosure.ts`, pure, `tests/disclosure.test.ts`) on every render. It reads "Local" —
"Local process mode. Prompts stay between this app and your CLIs." — only when no advisor is
active; the moment Shadow or Active mode has a stored key it reads "Jev · Shadow" / "Jev · Active"
and names exactly what leaves the machine ("Prompt text, repo facts and split-run subtask prompts
are sent to TypeSafe" vs. "Prompt text and split-run subtask prompts are sent to TypeSafe"), per
ADR 0002. The sentence is the chip's accessible name and its tooltip (hover and keyboard focus),
and a click opens Settings → Routing. It is computed from live settings, never hardcoded, so it
cannot silently go stale as advisor state changes.

## Office (the 2D map of where every agent is)

The **Office** dock section is a Gather-style top-down pixel office. One avatar per configured
agent; where it stands *is* its state, derived purely from the snapshot by
`buildOfficeScene` (`src/shared/office-model.ts`, unit-tested, DOM-free — `now` is always passed
in). Precedence, first match wins: disabled → CLI not detected (`!runtime.available`) → logged out
(`auth.state === 'logged-out'` only; `unknown` is *not* away) → cooling down → usage limit
(`provider-capacity.ts`, the same helpers the Agents table uses) → **meeting** (an in-scope
running workspace turn) → **working** (a running task, orchestrated subtask, bench lane,
planner/synthesis stage, or a running turn in another project) →
**waiting** (a queued turn or subtask) → working when `runtime.running > 0` with nothing found (a
claimed slot is never shown idle) → **idle**. Who is doing what is reconstructed, not read: the
last `running` entry of `task.attempts`, `task.subtasks[].providerId`, `task.selectedProviderId`
during `planning`/`synthesizing` (those stages push no attempt), and `workspaces[].turns[]`. An
agent with `maxConcurrent > 1` is still one avatar — the most social state wins and the popover
lists all of `work[]`. Out-of-project work keeps the agent *working* at its desk ("Busy in
<repo>"); meeting rooms exist only for in-project workspaces. While in a meeting the avatar wears
the participant's `@handle · role` name tag — that is the second identity layer.

Zones come from `office-grid.ts` (procedural layout: three meeting rooms, a desk row that grows
with the agent count, a lounge for idle agents, an away area, a review desk stacked with the Review
inbox's branch count, and the entrance where "You" spawns) with BFS `findPath` and `assignStable`
seating. `office-sim.ts` owns the actors: `reconcile(sim, scene, { snap, now })` re-paths an agent
only when its value key (`state|zone|slot`) changes — snapshots are fresh clones every ~60 ms, so
there is nothing to memoize by reference — and `advance(sim, dt, { motion, now })` walks them at
`TILE_MS` per tile, wanders idle agents with a seeded RNG, and emits
`arrived`/`entered-room`/`left-room`. `motion: false` (effects off, which already covers reduced
motion) snaps instead. There are three rooms; a meeting agent whose workspace gets no room works
from its desk rather than wandering the lounge. The view also rebuilds the scene once a second,
because the engine sends no snapshot when a cooldown or plan window merely expires.

Renderer rules: the canvas gets every colour from the `--office-*` tokens at the end of
`tokens.css` through `getComputedStyle` (`office/palette.ts`) — `tests/tokens.test.ts` bans colour
literals in `.ts` too — and sprites are procedural `fillRect` pixel art cached per palette
(`office/sprites.ts`), so a theme change only invalidates the cache. Avatar looks are a hash of
provider id + name (`agentAppearance`), never the CLI kind (`tests/renderer-scan.test.ts` scans the
shared office modules too). Text
(name tags, badges, speech bubbles, room labels, the popover) is a DOM overlay positioned with
CSSOM, never drawn on the canvas, so it stays crisp, tokenised and accessible; the roster list
under the stage is the map's accessible twin and opens the same popover. The rAF loop runs only
while the view is active and the document visible. Clicking an avatar opens a popover (state,
every current work item with "Open task"/"Open workspace", and "Open agent" for the Agents
sheet); clicking a room opens its workspace and the review desk opens Review. Arrow keys walk
"You" when the canvas has focus, Enter talks to the adjacent agent, and walking into a room opens
its workspace. Project scope is the switcher's exact-match rule; "Open" on out-of-project work
switches the project first, or Tasks would drop the selection and fall back to compose.

## Layout, context window & memory

- **Snapshot coalescing** — a streamed run touches task state per token, and `snapshot()`
  `structuredClone`s every task and workspace. `emitSnapshot()` therefore coalesces on a
  ~60 ms trailing timer; state-changing paths (`persistAndEmit`, task completion) pass
  `{ immediate: true }`. Live text is unaffected: it arrives on the separate `stream`
  channel, which is never throttled.
- **Fixed app shell** — `body`/`.shell`/`main` are `height:100vh; overflow:hidden`. `main` is a
  column: the 44px header row, then the active view, padded by `--dock-pad` on the dock's side so
  the dock never covers content (overlay panels position from `--header-h` and the
  `--shell-pad-*` tokens). The Tasks view fills the remaining height and its panes scroll
  independently (no full-page scroll); other views scroll internally. See "Tasks is three panes"
  below for the queue/inspector resize gutters.
- **Context window** — usage and context are separate streams. `parseClaudeLine` reads the
  latest `message_start` input/cache usage plus `message_delta` output usage for current
  conversation occupancy, then pairs it with the active model's `modelUsage[*].contextWindow`.
  Cumulative `result.usage` is never used as context. Codex exposes no dedicated context field,
  so its per-turn `turn.completed.usage` input+output tokens are used as the current context
  occupancy (cumulative usage is accumulated separately via `onUsage`). Because Codex does not
  report its window, the engine pairs the occupancy with the provider's configured/known
  `contextWindow` (default 400k for the GPT-5 family) and stores `task.contextSource = "estimated"`.
  The UI labels estimates accordingly.
- **Tasks is three panes, not a detail view** (`views/tasks.ts`) — the work queue (grouped
  into Running / Needs review / Done / Failed-cancelled, filterable, project-scoped), the
  centre pane, and a collapsible **inspector**. The centre is either the **composer** (compose
  state, `views/compose.ts`: the one place to start work — prompt, run mode, an Options row for
  routing policy, agent, model and skills, a one-line route preview, Start task, and the last five
  tasks as "Recent"; the inspector is not shown) or one task's conversation (the primary surface,
  reply composer at the bottom). `nav.ts`'s `nextTaskSurface` decides which: nothing selects a
  task automatically, and a selection that disappears falls back to compose. The dock's New
  button, ⌘N, the queue's + button and the palette's New task / Compare agents all go through
  `enterCompose()`. Selecting a task swaps the centre and right panes in place; there is no
  modal and no double-click-to-open. The inspector's sections — Route, Files changed, Activity,
  Context, Attempts (`inspectorSection` in `ui/components.ts`) — replace the old tabs.
  Two independent draggable gutters (`#grid-gutter`, `#inspector-gutter`) resize the queue
  and inspector columns (`applyQueueWidth` / `applyInspectorWidth`), each persisted to
  `localStorage` (`fp-wq-width` / `fp-inspector-width`) and re-clamped on resize so a width
  that stops fitting falls back to the stylesheet's proportional columns instead of
  collapsing a pane to zero.
- **The file viewer is an overlay**, opened from the inspector's "Files changed" section,
  not a tab. `engine.readTaskFile` only reads paths present in that task's `filesChanged`;
  it enforces workspace containment, caps text at 1 MB, identifies binary files, and returns
  a Git working-tree diff. The renderer uses `highlight.js` for language-aware source/diff
  highlighting. The file tree comes from `git ls-files --cached --others --exclude-standard`
  when the cwd is a repo, so it respects the project's own `.gitignore` (non-Git folders
  fall back to a directory walk filtered by `IGNORED_TASK_TREE_NAMES`); `entriesFromPaths`
  rebuilds the folder hierarchy from those paths. Folders in the tree are collapsible and
  start collapsed except the branches holding this task's changed files.
- **Frontier memory** — `AppSettings.memory` (edited in Settings) is prepended by
  `promptWithMemory` as shared context to every new task's first turn and the planner
  prompt, so knowledge carries across tasks. Continuations inherit it via the resumed session.

## Usage & sessions

`parseClaudeLine` also emits `onUsage` (from the `result` event: real input/output tokens +
`total_cost_usd`) and `onSession` (from `rate_limit_event`: reset, status, and any reported
utilization). Codex `turn.completed` events contribute real token counts as well. The engine
accumulates these into `runtime.usage` and stores every distinct plan window in
`runtime.sessions` instead of overwriting one window with another. `JsonStore` persists
the current day's usage, up to 30 completed days of `history`, the reported windows, and
`outcomes` in `providerRuntime`. At the local-date rollover a finished day **moves into
`history`** instead of being discarded (empty days are dropped), so an agent's sheet on the Agents
screen charts a trend rather than only today. Reported tokens are also attributed per model
(`UsageDay.models`), because a CLI can switch models mid-plan.

**Cost comes only from Claude and OpenCode** (per `step_finish`; free models report 0, which
leaves it "not reported"). Nothing else reports a figure, so `UsageDay.costReported` records
whether any cost was ever reported and the UI shows "not reported" instead of `$0.00` — a
Codex-heavy day must not read as free.
Context occupancy is deliberately task-scoped (`task.contextTokens/contextWindow`), shown on
the task row and dedicated task workspace—not on the Agents screen's usage figures. A provider-level
context-window value can still be configured as a fallback when its CLI does not report one.
The Agents table and sheet show session/plan usage, reset countdown, tracked tokens, and automatic-
fallback state for every provider.

**What each CLI actually reports** (`src/shared/sessions.ts`, pure and unit-tested, shared by
the engine, the router and the renderer so the three cannot drift apart):

- **Claude** names the window (`five_hour` → `5-hour`, with `windowMinutes` derived from that
  name), gives its `status` and reset time — and **no utilization percentage at all**. The UI
  therefore shows the window and its countdown, with a muted bar tracking *elapsed time* in the
  window, explicitly labelled as such. It never invents a usage percentage. `status` (the plan's
  verdict) and `overageStatus` are kept apart: an overage of `rejected` alongside `allowed` is
  not the plan saying no, and must not remove the provider from routing.
- **Codex** carries real percentages on its `token_count` events (`rate_limits.{primary,
  secondary}` → `used_percent`, `window_minutes`, `resets_in_seconds`); windows are named from
  their length. Best-effort, like the rest of the Codex parse.
- **Copilot / Ollama** stream no JSON, so they legitimately report nothing.

A window whose reset time has passed is **dropped**, not held at a stale percentage — on load,
on merge, and on read. Keeping it produced the old "No plan limit reported · resets in
resetting…" contradiction. A provider is removed from routing when a live window is ≥100% used
or its own status rejects (`sessionBlocked`), never on an expired window.

Quota/unavailable failures fail over during first turns, follow-up conversations, and every
orchestration stage. A logged-out/unauthenticated CLI (matched by `AUTH_PATTERN` in
`providers.ts` on a non-zero exit) is classified as `unavailable`, so it cools down and fails
over rather than failing the whole task — the fix is still to log that CLI in. A follow-up that leaves its owning CLI replays the conversation transcript
to the replacement provider. Reported 100% plan utilization and configured tracked-usage
limits also remove a provider from routing before launch.

## Model discovery & per-task model picker

`discoverModels(provider)` (in `src/main/providers.ts`) enumerates the models a
provider can run and `checkProviders` stores the result on `runtime.models`:

- **Ollama / Codex-OSS**: real discovery — parses `ollama list` (first column of the
  table, header dropped) for locally-pulled models.
- **Codex**: real discovery — `codex debug models` renders the CLI's own model catalog as
  JSON; `parseCodexModels` (pure, unit-tested) keeps the `visibility: "list"` slugs, ordered
  by the catalog's `priority`. Hidden/internal entries are dropped. This must stay real: the
  curated ids drifted out from under the ChatGPT-account backend, so the picker offered
  `gpt-5-codex`/`o4-mini` and every task using them died on a 400 ("not supported when using
  Codex with a ChatGPT account"). `KNOWN_MODELS.codex` survives only as the last-resort set
  for a CLI too old to have `debug models`.
- **OpenCode**: real discovery — `opencode models` prints one `provider/model` id per line
  (`parseOpenCodeModels`, unit-tested), the only form its `--model` accepts.
- **Claude / Copilot**: a **curated** `KNOWN_MODELS` set — these CLIs have no headless
  "list models" command, so we ship sensible defaults.
- The provider's own configured `model` is always folded in and the set de-duplicated.

A model the CLI or backend refuses is a *configuration* failure, not a capacity one:
`modelRejectionError` rewrites it into a sentence naming the model and the fix, and the run
stays a plain failure (failing over would silently run the task on an agent the user did not
pick). `codexErrorMessage` unwraps Codex's verbatim `{"type":"error",…}` envelopes so the
transcript shows the sentence instead of raw JSON.

The composer's Model option (Tasks' compose state) is a dropdown (`#compose-model-select`)
populated by `renderModelOptions` in `task-form.ts` from `runtime.models`, scoped to the chosen
agent (or grouped by agent under Automatic via `<optgroup>`). "Provider default" (blank) and
"Custom model…" (reveals the `#compose-model` free-text input for any id) bracket the list.
The selection flows through `CreateTaskInput.model` → `task.modelOverride` → `withModel`.

**Model ids are CLI-specific and never travel between agents.** Codex fails the whole
run on `claude-opus-5` ("not supported when using Codex with a ChatGPT account"), so the
picked model is tagged with the agent it came from (`CreateTaskInput.modelProviderId` →
`task.modelOverrideProviderId`) and `resolveTaskModel` (pure, unit-tested in
`tests/providers.test.ts`) hands it only to that agent — every other provider reached by
routing, failover, a bench lane, a subtask, or a provider switch runs its own model, with
a note in the transcript. An id no configured agent claims is treated as a custom id and
still passes through. The router also gives the owning agent +60 so Automatic tries it
first without making it the only option.

## Provider invocation (in `buildProviderCommand`)

- **codex**: `codex exec --json --sandbox workspace-write --skip-git-repo-check -C <cwd> -`
- **codex-oss**: adds `--oss --local-provider ollama`
- **claude**: `claude -p --output-format stream-json --permission-mode acceptEdits …`
- **copilot**: `copilot -s --no-ask-user --allow-tool=<safe set> …` (non-interactive silent mode)
- **opencode**: `opencode run --format json --dir <cwd> [--session <id>] [--model <provider/model>]`
  — `--dir` is required: without it OpenCode takes the project from the inherited `$PWD`
  instead of the spawn cwd and misses the project's skills/config. No `--auto`: headless
  permissions follow the user's own OpenCode config.
- **ollama**: `ollama run <model>` (no agent tools; review/planning/docs/general only)
- **custom**: user-defined argv; supports `{prompt}` `{cwd}` `{model}` placeholders

## Known gotcha: GitHub Copilot headless auth

Copilot's non-interactive mode (`copilot -s`) only works if the Copilot CLI is currently
logged in. Login state lives in `~/.copilot/config.json` → `loggedInUsers`. If that array
is **empty** (only `lastLoggedInUser` present), the CLI is logged out and headless runs
fail with *"No authentication information found."* Fix: run `copilot login`. This is a
Copilot session-expiry issue, **not** something to solve with an API key field.

The **"CLI found"** status on the Agents screen only runs `<exe> --version` — it confirms the
binary is found, **not** that the CLI is authenticated. A provider can show "CLI found" and still
fail a task because its CLI is logged out; the table's separate **Login** column reads the CLI's
own session state (see "Provider login state").

## Project layout

```
src/main/       queue/engine, router, process adapters (providers), persistence, Electron main
                workspace.ts + participants.ts hold the collaborative-workspace runtime
src/preload/    narrow typed IPC bridge (contextIsolation, no Node in renderer)
src/renderer/   desktop UI (vanilla TS + CSS); src/workspace.ts is the workspace view
src/shared/     shared types, defaults, task classification, mention parsing
tests/          routing, classification, persistence, process-safety, workspaces
docs/adr/       architecture decision records (0001 — collaborative workspaces)
site/           Astro marketing + docs site, deployed to GitHub Pages
```

State persists to `frontier-state.json` in Electron's per-user `userData` dir.

`src/main/verify.ts` holds the verification lane; `src/main/index.ts` owns the only
Electron-specific piece of it — the completion `Notification`, driven by the engine's
`task-finished` event so `engine.ts` still imports nothing from Electron and stays testable.
`AppSettings.notifications` gates it (`onlyWhenUnfocused` by default: a task that finishes
while you are watching does not need one).

## The website (`site/`)

An Astro static site — landing page, docs, changelog — published to
`https://frontier.thisara.me` by `.github/workflows/site.yml`. The domain is a constant in
`site/astro.config.mjs`; it must match Settings → Pages → Custom domain, and it drives the
origin, the base path (`/`, not the project-site path), and the emitted `CNAME`.

`site/` is deliberately **outside** the pnpm workspace (`pnpm-workspace.yaml` lists only
`.`) and keeps its own lockfile, so the desktop app's `pnpm install --frozen-lockfile`
never sees Astro. Always install it with `pnpm --dir site install --ignore-workspace`.

It restates the product, so it must not drift. Anything derivable is read at build time,
not copied: the download table and version come from the GitHub releases API (falling
back to the root `package.json` version when offline), the changelog is generated from
those same releases, and `docs/architecture.svg` is inlined from the repo.
`src/lib/repo.ts` resolves repository files via `__REPO_ROOT__`, injected by
`astro.config.mjs` — inside the SSR bundle `import.meta.url` points at the bundle, not a
source file. `SITE_OFFLINE=1` exercises the fallback path.

`site/src/styles/theme.css` duplicates the Neutral family's light and dark tokens from
`src/renderer/src/styles/tokens.css` (by design: the site cannot import the app's CSS), in
Inter and JetBrains Mono. Changing the app's Neutral palette means changing both. The
screenshots in `site/src/assets/screens/` show the app's default UI, in light and dark; re-shoot
them with `site/scripts/screenshots/capture.js` when a screen changes (`docs/design-calm.md` is
the spec they show).

## Commands

```bash
pnpm install
pnpm dev                       # run in dev
pnpm typecheck                 # tsc for node + web projects
pnpm test                      # vitest
pnpm check:contrast            # WCAG ratios for every text token pair, all six themes
pnpm build && pnpm check:a11y  # axe-core over every screen of the built renderer, in local Chrome
pnpm package                   # electron-builder --dir (unpacked)
pnpm dist                      # full installers for the current OS
pnpm changeset                 # add a release note + bump type for this PR
```

On Windows, `pnpm dist` can fail via the `pnpm build && …` prefix when pnpm re-runs
`install`; building directly works:

```bash
npm run build
./node_modules/.bin/electron-builder     # NSIS installer + portable exe → release/
```

If packaging hits `EPERM: … rename 'release\win-unpacked'`, close any running Frontier
Proxy instance and delete `release/win-unpacked*`, then re-run.

## Releasing (Changesets)

The version lives in `package.json` only. `%APP_VERSION%` in `src/renderer/index.html` is
filled from it at build time by `electron.vite.config.ts` (`tests/release.test.ts` fails if a
literal version creeps back in), and the site reads it from the releases API.

- A PR with a user-facing change adds a changeset: `pnpm changeset` → `.changeset/*.md`.
  Internal-only changes (CI, tests, refactors) need none. Do not bump the version by hand.
- `.github/workflows/release.yml` runs on every push to `main`:
  1. `changesets/action/select-mode` + `changesets/action/version` (v2, for Changesets 3)
     roll pending changesets into a `chore: release` PR (`pnpm version-packages` →
     `changeset version` edits only the version line and `CHANGELOG.md`, via
     `@changesets/changelog-github`).
  2. `detect` checks whether `v<package.json version>` is already tagged; if not (the
     release PR was just merged), it hands that tag to the build.
  3. It calls `build.yml` via `workflow_call` with `release-tag`. Its `release` job runs
     `gh release create --target $GITHUB_SHA`, which creates the tag, attaches the
     installers, and uses that version's `CHANGELOG.md` section as the notes (awk
     extract; falls back to `--generate-notes`).
- The build is **called**, not triggered by the tag, on purpose: a tag or PR created with
  the workflow's `GITHUB_TOKEN` never starts another workflow. For the same reason CI does
  not run on the release PR itself, which only touches the version and changelog.
- `privatePackages: { version: true, tag: false }` — the app is private (never published to
  npm); `changeset tag` is unused because the release job creates the tag.
- Requires the repo setting **Actions → General → Allow GitHub Actions to create and approve
  pull requests**, or the release PR cannot be opened.
- `build.yml` still publishes a hand-pushed `v*` tag, and a release build is never
  cancelled by a newer push (`cancel-in-progress` is off whenever `release-tag` is set).

## Conventions

- Keep the renderer free of Node APIs; go through the preload bridge.
- Never launch a provider through a shell; keep `shell: false` and pass the prompt on stdin.
- Match the existing terse, single-line-where-practical TS style in this repo.
