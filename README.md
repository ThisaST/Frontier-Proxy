# Frontier Proxy

[![Latest release](https://img.shields.io/github/v/release/ThisaST/Frontier-Proxy?label=download&sort=semver)](https://github.com/ThisaST/Frontier-Proxy/releases/latest)

Frontier Proxy is a local-first desktop orchestrator for **Codex CLI**, **Claude Code**, **GitHub Copilot CLI**, and **Ollama-backed coding models**. It sends work to executables already installed and authenticated on your computer; it never calls a model API or holds a key on a coding agent's behalf. The one narrow, opt-in exception is the **Jev routing advisor** — see [Routing advisor (Jev)](#routing-advisor-jev) below.

The desktop UI is calm and flat: a floating dock, one accent colour, and three theme families — **Neutral** (the default), **Mono** and **Phosphor** — each in light or dark, following your OS by default. Family, dock position, density and text size are in Settings → Appearance.

Website and documentation: **https://frontier.thisara.me**

## Download

Grab the installer for your platform from the **[latest release](https://github.com/ThisaST/Frontier-Proxy/releases/latest)** — no build step required, just download and run. Every release carries a macOS DMG and ZIP, a Windows installer and portable EXE, and a Linux AppImage and DEB. The [download table on the website](https://frontier.thisara.me) links each file directly.

Builds are x64 and unsigned. On macOS, open the app the first time with **Control-click → Open**; on Windows, choose **More info → Run anyway** in SmartScreen. Every version is kept on the [releases page](https://github.com/ThisaST/Frontier-Proxy/releases).

You still need at least one supported CLI installed and signed in — see [Provider setup](#provider-setup).

![Frontier Proxy architecture](docs/architecture.svg)

## What works

- Detects enabled local providers and their CLI versions, and reads each CLI's own on-disk session to tell "installed" apart from "signed in."
- Classifies tasks as coding, debugging, review, planning, documentation, or general work.
- Routes to an agent **and a model**, on `Balanced`, `Quality first`, or `Token saver` policies, with an optional outcome-learning factor once a provider (or model) has a track record.
- Optionally consults **Jev**, an auxiliary routing advisor — off by default; see [Routing advisor (Jev)](#routing-advisor-jev).
- Balances recent task/token estimates across subscriptions and respects optional per-provider daily budgets.
- Runs multiple independent tasks in parallel while respecting global and per-provider concurrency.
- Streams provider output, keeps a local task history, supports cancellation, retries, and explicit provider switching between turns.
- Six sections in a floating dock: three-pane **Tasks** (queue, conversation, route/files/activity inspector) that opens on a composer with a live route preview, **Workspaces**, **Review**, an **Agents** table with a per-agent detail sheet, an **Office** — a Gather-style pixel map where each agent sits at a desk while it works, joins a meeting room with the other participants of a workspace thread, lounges when idle or waits at the edge when it is cooling down or logged out, and where you can walk up to one and talk to it — and **Settings** (General, Appearance, Routing, Context & Tools, Skills, Verification). A **project switcher** in the header scopes the app to one repo.
- Reviews the branches those runs leave behind: diff, check results, merge or delete, and push and open a pull request (GitHub) or merge request (GitLab) through your own signed-in `gh` / `glab` — Frontier holds no forge token and never force-pushes.
- Hosts collaborative workspaces: one long-lived conversation per repository with named agent participants you address by `@handle`, answering in parallel, each writing participant on its own review branch.
- Accepts image attachments by picker, paste, or drag-and-drop, and resolves `@` file/folder references from the task's selected working directory.
- Provides a keyboard-first command palette for navigation, common actions, and task lookup (`⌘K` on macOS or `Ctrl+K` elsewhere).
- Saves a run as a **task template** (prompt, run mode, agent, model, skills, project) and starts it again from the palette.
- Shows per-provider session usage, reset information, and the latest context-window occupancy.
- Detects quota/rate-limit/overload errors, cools that provider down, and fails over to the next eligible provider across first turns, follow-ups, and orchestrated runs.
- Runs Codex in `workspace-write`, Claude Code in `acceptEdits`, and every process with `shell: false`.
- Packages for macOS, Windows, and Linux with Electron Builder.

## Build from source

Prerequisites: Node.js 22+, pnpm, and at least one supported CLI.

```bash
pnpm install
pnpm dev
```

Production build and unpacked desktop package:

```bash
pnpm typecheck
pnpm test
pnpm package
```

Create distributable installers on each target operating system with `pnpm dist`. Electron Builder produces DMG/ZIP on macOS, NSIS/portable on Windows, and AppImage/DEB on Linux. Native installers should normally be built on their target OS or in a CI matrix.

### Development builds

GitHub Actions builds Windows, macOS, and Linux installers after every push to `main` (through the **Release** workflow) or when **Build desktop apps** is started manually. Open the repository's **Actions** tab, select a successful run, and download the artifact for your platform. Build artifacts are retained for 30 days.

### Releasing

Releases are driven by [Changesets](https://changesets.dev); nobody edits the version by hand.

1. In a pull request with a user-facing change, run `pnpm changeset`, pick `patch`, `minor` or `major`, and write one changelog line. Commit the generated `.changeset/*.md` file with the change.
2. After it merges, the **Release** workflow opens (or updates) a `chore: release` pull request that bumps `package.json` and writes `CHANGELOG.md` from every pending changeset.
3. Merge that pull request when you want to ship. The workflow then tags `v<version>`, builds the installers, and publishes a GitHub release with them attached and that version's changelog as the notes.

The version shown in the app is read from `package.json` at build time, so it updates with the release. Pushing a `v*` tag by hand still builds and publishes that tag.

## Provider setup

In the app, open **Agents** in the dock:

1. Codex, Claude Code, and GitHub Copilot are already registered; do not add them again. Leave the executable fields as `codex`, `claude`, and `copilot`, turn on the agents you use, and select **Check agents**.
2. A **CLI found** status confirms that the packaged app can locate the CLI. If it says **CLI not detected**, run `command -v codex`, `command -v claude`, or `command -v copilot` in Terminal, click the agent's row, and paste that absolute path into the Executable field of its sheet. The **Login** column separately shows whether the CLI's own session looks signed in.
3. In the sheet, configure an optional model, tracked usage limit, and context-window size, then select **Save agent**. A CLI-reported context limit takes precedence over the configured fallback.
4. Use **Add CLI** only for another locally installed agent executable.

The app version is shown under the tab list in Settings. GitHub Copilot support requires v0.2.0 or newer.

### Codex

Install and sign in to Codex CLI, then leave the executable as `codex`. Frontier runs:

```text
codex exec --json --sandbox workspace-write --skip-git-repo-check -C <workspace> -
```

The task prompt is written to stdin. Image turns add Codex's native `--image <path>` arguments, while `@` references are resolved to validated paths inside the selected workspace. Existing Codex login and local configuration are reused.

### Claude Code

Install and sign in to Claude Code, then leave the executable as `claude`. Frontier uses print/streaming mode with `acceptEdits`. Existing Claude Code login and settings are reused. Extra CLI flags, such as allowed tools, can be configured in the agent's sheet on the Agents screen.

### GitHub Copilot

Install the current standalone GitHub Copilot CLI—this integration does not use the retired `gh copilot` extension:

```bash
# macOS or Linux
brew install --cask copilot-cli

# Or on any platform with Node.js 22+
npm install -g @github/copilot

copilot login
```

Leave the provider executable as `copilot`, then turn it on and select **Check agents**. Frontier sends prompts through stdin in Copilot's non-interactive silent mode. By default it grants file writes and common Git/package/build commands, but it does not grant `--allow-all`. Add or replace `--allow-tool` rules in Extra arguments if a project needs different tools. An optional model can be entered using a model name supported by your Copilot plan.

The agent's sheet also lets you extend Copilot's built-in GitHub MCP server with selected toolsets or individual tools. Enabling every GitHub MCP tool is available as an explicit override; otherwise Copilot keeps its default CLI subset plus your selections.

### OpenCode

Install [OpenCode](https://opencode.ai) and sign it in to whichever model providers you use — Frontier reuses OpenCode's own credential store and never asks for a key:

```bash
curl -fsSL https://opencode.ai/install | bash
opencode auth login
```

Frontier runs `opencode run --format json --dir <cwd>` with the prompt on stdin, streams its tool calls, per-step token usage, and cost, and resumes follow-ups in the same OpenCode session (`--session`). Models are OpenCode's `provider/model` ids, discovered from `opencode models`. The shared Context & Tools profile is delivered as an inline config document (`OPENCODE_CONFIG_CONTENT`), and skill enable/disable is enforced through OpenCode's own `permission.skill` rules.

Official references: [installing Copilot CLI](https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli) and [programmatic CLI options](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-programmatic-reference).

### Open-source models

Start Ollama and pull a coding model, for example:

```bash
ollama pull qwen3-coder
ollama serve
```

Then enable one of these providers:

- **Codex + Ollama** uses Codex's agent harness with `--oss --local-provider ollama`. It can perform coding tasks with local inference.
- **Ollama** invokes `ollama run` directly. It is intentionally limited to planning, review, documentation, and general tasks because the raw model runner has no file-editing agent tools.

Change the configured model to one installed on your Ollama instance.

### Other local agent CLIs

Choose **Add CLI** on the Agents screen. Configure the executable and its argument list; quoted arguments are supported. The prompt is sent over stdin by default. Use `{prompt}` in one argument only when a tool requires the prompt as an argv value, plus `{cwd}` and `{model}` for the selected working directory and configured model. Custom processes are still launched directly with no intermediary shell.

## Routing

Eligible providers must be enabled, detected, below their concurrency and optional token limits, outside a cooldown, and below any plan-window percentage reported by the CLI. Frontier then scores:

1. User provider override.
2. Routing policy (quality vs. local usage saving).
3. Task/provider affinity.
4. User-set priority.
5. Today's locally estimated usage and current load.

Only quota/unavailable failures automatically fail over. Intentional cancellation never triggers provider switching, and later messages remain pinned to the last provider unless the user changes the **Next provider** selector. A normal agent failure stops the task, because rerunning a partially completed coding task through another agent could duplicate or conflict with edits. When a follow-up moves to another provider, Frontier replays the complete attributed conversation transcript—including partial or cancelled responses—to the replacement provider.

## Routing advisor (Jev)

**Jev** (TypeSafe's System One model) is an auxiliary service, not a coding agent — it never generates text and never runs on your behalf, which is why it is the one narrow, opt-in exception to "no API keys" (see [ADR 0002](docs/adr/0002-auxiliary-service-credentials.md)). Jev advises; the router still decides — its answers only ever become bounded, labelled routing factors and can never override eligibility, an explicit pick, or a user-picked model.

- **Off by default.** Turning it on is explicit, in Settings → **Routing**.
- **Modes:** `Off` (routing scores exactly as it would with no advisor), `Shadow` (Jev's pick is recorded next to the real route, changing nothing), `Active` (its answers become real, bounded factors that can influence the route).
- **What's sent, when it's on:** the prompt text (trimmed to fit) and attachment *names* only, plus — when "share repo facts" is enabled (the default) — lightweight repository metadata (top languages, file count, manifest names, top-level folder names). Frontier never reads a file to send it. A split & delegate run also sends the planner's subtask titles and prompts, which can quote code the planner read.
- **Credentials:** the API key is encrypted with Electron `safeStorage` (Keychain / DPAPI / OS keyring) and kept in the main process only; the renderer learns just `hasKey`, and the key is never written to logs, task output, or `frontier-state.json`.
- **Never blocks the queue:** a confidence threshold ignores low-confidence answers, and every request is bounded by a hard ~3-second deadline; a slow, failed, or low-confidence response simply falls back to Frontier's own heuristic classifier.
- **Per-subtask advice:** once an orchestrated plan has two or more subtasks, one extra Jev call can route each subtask independently by its own complexity, instead of every subtask inheriting one provider default.
- **Calibration view:** Settings → Routing buckets finished, Jev-advised tasks by answer confidence and reports completion/verification/agreement per bucket, so you can judge the advisor before switching it to active.

## Workspaces

A workspace is a second conversation shape next to tasks: one repository, one long-lived thread, and the agents you invite into it. Open **Workspaces** in the dock, create one against a repository folder, then add participants — each has a display name, a unique `@handle`, a free-text role such as "Backend reviewer", the agent (provider) it runs on, an optional model for that agent, and its capabilities.

Addressing is explicit. Only participants you `@mention` run; a message with no mention is simply logged. Every mentioned participant starts at once and sees the same thread up to your message, not each other's replies. There is no routing and no failover: a participant that hits a quota wall, is turned off, or whose CLI is not detected produces a system message in the thread naming the reason, because rerouting the reply would put words in a named identity's mouth. Mentions inside code fences are treated as examples, and an `@mention` written by an agent renders as a chip without starting another run.

Participants with the **edit-files** capability run in their own Git worktree on a `frontier/ws-…` branch off `HEAD`, commit there, and link that branch straight into the **Review** screen for diffing, merging, deleting, or pushing and opening a pull request. Everyone else runs in the workspace folder itself. Note that this capability controls *isolation*, not permission: the underlying CLIs still run in their normal edit-capable modes, so a participant without it is asked, not prevented, to leave files alone.

Each turn is built a fresh prompt containing the workspace roster, the attributed transcript, and Frontier memory, so no CLI session is resumed and the shared thread stays the single source of truth. Workspace turns share the same per-provider concurrency limits as tasks; a turn whose agent is busy waits for a slot. Individual replies can be cancelled or retried, and a retry appends a new turn rather than overwriting the original.

Multiple humans, `@here` fan-out, agent-to-agent conversation, and auto-routing an unaddressed message are deliberately not implemented — see [ADR 0001](docs/adr/0001-collaborative-workspaces.md).

## Important boundaries

- Frontier proxies **CLI processes**, not the private internals or UI automation of the Codex/Claude desktop apps. This is the stable local integration surface and still reuses the account sessions available to those CLIs.
- Subscription tools do not expose a reliable, universal local “tokens remaining” interface. Frontier therefore tracks conservative local estimates and learns temporary unavailability from CLI errors. Optional daily budgets give you deterministic control.
- Context occupancy is not inferred from cumulative billing usage. Claude reports enough per-request data for a live task context gauge; providers that do not expose current conversation occupancy show either a clearly labeled estimate (when a context-window fallback is configured) or “Not reported.”
- Direct Ollama output is not an agent. Use Codex + Ollama when a local model needs filesystem and shell tools.
- Every task agent can modify its selected working directory. Review the provider permission mode and use version control.

## macOS permissions and folder selection

The normal folder chooser and projects under your home directory do not require Full Disk Access. Choose **Add project…** in the header's project switcher (or **Choose project** in the composer), then pick the folder in the system dialog. Full Disk Access is only relevant for protected locations such as Mail, Messages, some system folders, or another user's data.

If an agent shows CLI found but later receives an operating-system permission error, grant access to **Frontier Proxy** and the relevant CLI host in **System Settings → Privacy & Security**, then restart the app. An agent that says CLI not detected is normally a PATH/executable configuration issue, not a filesystem permission issue.

## Data and security

State is stored in Electron's per-user application-data directory as `frontier-state.json`. Prompts are passed through stdin by default and never interpolated into a shell command. Executables are launched with a cross-platform argument-safe process wrapper (including Windows `.cmd` shims). Renderer code has no Node.js access; a small context-isolated preload API exposes only task and settings operations. No telemetry is included.

Auxiliary-service credentials (today, only the Jev advisor's key) follow the same `safeStorage` encryption pattern as MCP OAuth tokens: main-process only, never logged, never persisted in plain text, and redacted from every error message — see [ADR 0002](docs/adr/0002-auxiliary-service-credentials.md).

## Project layout

```text
src/main/       queue, router, process adapters, persistence, Electron main
src/preload/    narrow typed IPC bridge
src/renderer/   desktop user interface
src/shared/     shared types, defaults, task classification, mention parsing
tests/          routing, classification, persistence, process-safety, workspace tests
docs/adr/       architecture decision records
site/           Astro marketing and documentation site (GitHub Pages)
```

The site is a separate package outside the pnpm workspace, so it never affects the
desktop app's install or CI. See [`site/README.md`](site/README.md).
