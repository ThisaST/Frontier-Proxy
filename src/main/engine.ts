import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { classifyTask, estimateTokens } from '../shared/classify'
import { freshDefaults } from '../shared/defaults'
import { MAX_TEMPLATES, MAX_TEMPLATE_NAME, templateFromTask, templateProblem, templateToInput } from '../shared/templates'
import { activeSessions, sessionWindowExpired } from '../shared/sessions'
import { describeCandidate } from '../shared/model-profiles'
import type {
  ActivityEvent, AdvisorPreviewInput, AdvisorPreviewResult, AdvisorTestResult, AppSettings, AppSnapshot, BranchRepo, ChatContextItem, ContextSample, ControlPlaneProfile, ConversationTurn, CreateTaskInput, ForgeStatus, McpServerConfig, McpTestResult, OutcomeStats, ProviderConfig, ProviderPatch, ProviderRuntime, ProxyTask, TaskTemplate, PullRequestInput, ResolvedSkill, RoutingAdvice, RoutingAdvisorSettings, SessionInfo, SkillCatalog, StreamEvent, SubTask, TaskAttempt, TaskFileContent, TaskType, TaskWorkspaceSnapshot, UsageDay, UsageSample, VerificationReport, Workspace, WorkspaceEntry, WorkspaceStreamEvent, WorkspaceView
} from '../shared/types'

// Tool names that mutate files, mapped to the change action to record.
const FILE_TOOL_ACTIONS: Record<string, 'create' | 'edit' | 'delete'> = {
  Write: 'create', Edit: 'edit', Delete: 'delete', MultiEdit: 'edit', NotebookEdit: 'edit', 'str_replace_editor': 'edit'
}

function recordFileChange(task: ProxyTask, event: ActivityEvent): void {
  if (event.kind !== 'tool' || !event.detail) return
  const action = FILE_TOOL_ACTIONS[event.label]
  if (!action) return
  const path = event.detail
  const existing = (task.filesChanged ?? []).filter((change) => change.path !== path)
  task.filesChanged = [...existing, { path, action, at: event.at }].slice(-50)
}
import { buildProviderCommand, checkProvider, checkProviderAuth, discoverModels, resolveTaskModel, runProvider, type ModelOwner } from './providers'
import { hydrateExecutablePath } from './env'
import { discoverSkills, resolveSkills } from './skills'
import { pickModel, rankProviders, routeTask, type RoutingOptions } from './router'
import { buildPlannerPrompt, buildSynthesisPrompt, parsePlan } from './orchestrate'
import {
  advise, buildJevRequest, MAX_STATE_CHARS, buildSubtaskAdviceRequest, heuristicAdvice, adviceFromResponse, subtaskAdviceFromResponse,
  repoFacts, requestJev, JevClient, type AdvisorKeyManager, type AdviceCandidate
} from './advisor'
import { tierFor } from '../shared/model-profiles'
import { branchSlug, commitWorktree, createWorktree, isGitRepo, removeWorktree } from './worktree'
import { branchChangeStats, branchFileDiff, deleteTaskBranch, listBranchInbox, mergeTaskBranch } from './branches'
import { verifyWorktree } from './verify'
import { forgeStatus, openPullRequest, pullRequestPageUrl, pushTaskBranch } from './forge'
import { testMcpServer } from './mcp-test'
import { JsonStore } from './store'
import { contextPrompt, listWorkspaceEntries, loadTaskFile, loadTaskWorkspace, validateChatContext } from './taskfiles'
import type { McpAuthManager } from './mcp-auth'

function today(): string {
  return new Date().toLocaleDateString('en-CA')
}

// Finished days are kept so the Usage view can show a trend. A month is enough
// to see a pattern without turning the state file into a time-series database.
const USAGE_HISTORY_DAYS = 30

// Streaming emits a snapshot per token, and a snapshot is a structuredClone of
// every task and workspace. Coalescing them costs the UI nothing — streamed text
// arrives on its own `stream` channel — and keeps a long run from cloning the
// whole world thousands of times.
const SNAPSHOT_INTERVAL_MS = 60

function blankUsage(): UsageDay {
  return { date: today(), tasks: 0, estimatedInputTokens: 0, estimatedOutputTokens: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, elapsedMs: 0, models: {}, costReported: false }
}

// Branch names can never contain a space (`isTaskBranch` rejects them), so a
// space separates the two halves unambiguously.
function branchKey(cwd: string, branch: string): string {
  return `${cwd} ${branch}`
}

// "not run" is deliberately distinct from "passed": a repo with no detected
// checks has proved nothing about the branch.
export function benchChecks(lane: Pick<SubTask, 'verification'>): string {
  const verification = lane.verification
  if (!verification) return '—'
  if (!verification.ran) return 'none detected'
  const failed = verification.checks.filter((check) => !check.ok)
  return failed.length ? `✗ ${failed.map((check) => check.name).join(', ')}` : `✓ ${verification.checks.map((check) => check.name).join(', ')}`
}

function blankOutcome(): OutcomeStats {
  return { runs: 0, completed: 0, merged: 0, discarded: 0, verified: 0, verifyFailed: 0 }
}

function blankRuntime(): ProviderRuntime {
  return { available: false, running: 0, usage: blankUsage() }
}

// Windows that have already reset are dropped rather than kept at a stale
// percentage with a countdown that can only ever read "resetting…".
export function mergeSessionWindows(windows: SessionInfo[], session: SessionInfo, now = Date.now()): SessionInfo[] {
  const key = session.limitType ?? 'reported'
  return [...windows.filter((item) => (item.limitType ?? 'reported') !== key && !sessionWindowExpired(item, now)), session]
    .sort((left, right) => (left.limitType ?? '').localeCompare(right.limitType ?? ''))
}

export class OrchestrationEngine extends EventEmitter {
  private settings!: AppSettings
  private tasks: ProxyTask[] = []
  private readonly runtimes = new Map<string, ProviderRuntime>()
  private readonly controllers = new Map<string, AbortController>()
  private pumping = false
  private snapshotTimer: ReturnType<typeof setTimeout> | undefined
  private lastSnapshotAt = 0
  // Raw + renderer-facing workspace state, owned by WorkspaceRuntime (constructed in
  // index.ts, ADR D10) and mirrored here only so snapshot()/persistAndEmit() can expose
  // it through the same paths task state already uses.
  private workspaces: Workspace[] = []
  private workspacesView: WorkspaceView[] = []
  // Task ids currently awaiting a Jev answer. Transient only — never persisted,
  // so a task interrupted mid-advice by a restart simply routes on whatever
  // advice it already has (heuristic, set synchronously at creation).
  private readonly pendingAdvice = new Set<string>()
  private advisorStatus: { lastError?: string; lastCheckedAt?: string } = {}

  constructor(
    private readonly store: JsonStore,
    private readonly mcpAuth?: McpAuthManager,
    private readonly advisorKeys?: AdvisorKeyManager,
    private readonly jevClient: JevClient = new JevClient(),
    // Hard overall bound on how long a task can stay pending on Jev's
    // advice, independent of JevClient's own per-attempt timeout/retry
    // (which alone could add up to ~5s: 2s + a capped retry + 2s). Injectable
    // so tests don't have to wait out the real default.
    private readonly advisorDeadlineMs: number = 3_000,
    // Injectable so tests never spawn the developer's real login shell —
    // `initialize()`/`checkProviders()` call this on every provider check.
    private readonly hydratePath: () => Promise<void> = hydrateExecutablePath
  ) { super() }

  async initialize(): Promise<void> {
    const state = await this.store.load()
    this.settings = state.settings
    this.settings.skills ??= { disabledIds: [] }
    this.settings.verification ??= freshDefaults().verification
    this.settings.notifications ??= freshDefaults().notifications
    this.settings.learnFromOutcomes ??= true
    this.settings.advisor ??= freshDefaults().advisor
    this.settings.templates ??= []
    this.tasks = state.tasks
    this.workspaces = state.workspaces ?? []
    await this.mcpAuth?.initialize()
    await this.advisorKeys?.initialize()
    await this.mcpAuth?.reconcile(this.settings.controlPlane)
    for (const provider of this.settings.providers) {
      const runtime = blankRuntime()
      const persisted = state.providerRuntime?.[provider.id]
      if (persisted?.usage?.date === today()) runtime.usage = { ...blankUsage(), ...persisted.usage }
      // Yesterday's totals are history, not today's usage — keep them charted
      // rather than dropping them at the rollover.
      else if (persisted?.usage?.tasks) runtime.history = [...(persisted.history ?? []), persisted.usage].slice(-USAGE_HISTORY_DAYS)
      runtime.history ??= persisted?.history
      runtime.outcomes = persisted?.outcomes
      runtime.modelOutcomes = persisted?.modelOutcomes
      // A window persisted from an earlier run may have reset while the app was
      // closed; only windows still in force survive the reload.
      runtime.sessions = activeSessions({ ...blankRuntime(), sessions: persisted?.sessions, session: persisted?.session })
      this.runtimes.set(provider.id, runtime)
    }
    await this.checkProviders()
  }

  snapshot(): AppSnapshot {
    this.rollUsageDays()
    return structuredClone({
      tasks: this.tasks,
      providers: this.settings.providers.map((provider) => ({ ...provider, runtime: this.runtimes.get(provider.id) ?? blankRuntime() })),
      settings: this.settings,
      mcpAuth: this.mcpAuth?.statuses(this.settings.controlPlane) ?? [],
      workspaces: this.workspacesView,
      advisor: { hasKey: Boolean(this.advisorKeys?.hasKey()), lastError: this.advisorStatus.lastError, lastCheckedAt: this.advisorStatus.lastCheckedAt }
    })
  }

  async createTask(input: CreateTaskInput): Promise<ProxyTask> {
    if (!input.prompt.trim() && !input.attachments?.length) throw new Error('A task prompt or image is required.')
    if (!input.cwd.trim()) throw new Error('A working directory is required.')
    await this.assertDirectory(input.cwd)
    const attachments = await validateChatContext(input.cwd, input.attachments)
    const prompt = input.prompt.trim() || 'Please inspect the attached image.'
    const benchIds = [...new Set(input.benchProviderIds ?? [])].filter((id) => this.settings.providers.some((provider) => provider.id === id))
    if (input.benchProviderIds?.length && benchIds.length < 2) throw new Error('Choose at least two installed agents to compare.')
    const task: ProxyTask = {
      id: randomUUID(),
      prompt,
      cwd: input.cwd,
      mode: input.mode,
      type: classifyTask(prompt),
      preferredProviderId: input.preferredProviderId || undefined,
      modelOverride: input.model?.trim() || undefined,
      modelOverrideProviderId: input.model?.trim() ? input.modelProviderId || input.preferredProviderId || undefined : undefined,
      status: 'queued',
      createdAt: new Date().toISOString(),
      output: '',
      attempts: [],
      estimatedInputTokens: estimateTokens(prompt),
      estimatedOutputTokens: 0,
      activity: [],
      filesChanged: [],
      orchestrated: input.orchestrate && !benchIds.length ? true : undefined,
      bench: benchIds.length ? true : undefined,
      subtasks: benchIds.length
        ? benchIds.map((providerId) => ({
          id: randomUUID(),
          title: this.settings.providers.find((provider) => provider.id === providerId)?.name ?? providerId,
          prompt, type: classifyTask(prompt), status: 'queued' as const, output: '', providerId
        }))
        : input.orchestrate ? [] : undefined,
      turns: [{ id: randomUUID(), role: 'user', content: prompt, attachments: attachments.length ? attachments : undefined, at: new Date().toISOString() }],
      skillIds: input.skillIds?.length ? [...new Set(input.skillIds)] : undefined
    }
    // First turn only: bench lanes route nobody (each lane goes straight to its
    // chosen agent) and continuations/workspace turns are out of scope entirely.
    if (!task.bench) {
      task.advice = heuristicAdvice(prompt)
      this.requestAdvice(task)
    }
    this.tasks.unshift(task)
    await this.persistAndEmit()
    void this.pump()
    return structuredClone(task)
  }

  // Fires the Jev call in the background (never awaited by createTask, so the
  // caller never blocks on it) and marks the task pending until it settles —
  // bounded by JevClient's own timeout/retry, never indefinite. A missing key
  // or `off` mode leaves the heuristic advice already set untouched.
  private requestAdvice(task: ProxyTask): void {
    const settings = this.settings.advisor
    if (!settings || settings.mode === 'off' || !this.advisorKeys?.hasKey()) return
    const key = this.advisorKeys.getKey()
    if (!key) return
    this.pendingAdvice.add(task.id)

    // Bounds how long any one task can stay pending regardless of what
    // JevClient's own timeout/retry ends up doing (repoFacts included) — the
    // queue pump must never wait longer than this for one task's advice.
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<RoutingAdvice>((resolve) => {
      deadlineTimer = setTimeout(() => resolve({ ...heuristicAdvice(task.prompt), error: 'Jev did not answer in time' }), this.advisorDeadlineMs)
      deadlineTimer.unref?.()
    })

    // Whichever of the real call or the deadline settles first wins; the
    // other is left to resolve into the void. `settled` also protects against
    // a genuinely slow Jev answer landing after the deadline already applied
    // the heuristic and let the task move on (possibly already running, or
    // cancelled) — that late result must never overwrite it.
    let settled = false
    const finish = (advice: RoutingAdvice): void => {
      if (settled) return
      settled = true
      if (deadlineTimer) clearTimeout(deadlineTimer)
      this.pendingAdvice.delete(task.id)
      // A task that is no longer queued (cancelled while its advice was
      // pending, most likely) has nothing left to route — leave it exactly as
      // it finished rather than rewriting its type out from under it.
      if (task.status === 'queued') {
        task.advice = advice
        if (this.settings.advisor.mode === 'active' && advice.taskType !== advice.heuristicTaskType) task.type = advice.taskType
      }
      this.advisorStatus = { lastError: advice.error, lastCheckedAt: new Date().toISOString() }
      void this.persistAndEmit()
      void this.pump()
    }

    Promise.race([this.computeJevAdvice(task, settings, key), deadline])
      .then(finish)
      .catch((error) => finish({ ...heuristicAdvice(task.prompt), error: error instanceof Error ? error.message : String(error) }))
  }

  private async computeJevAdvice(task: ProxyTask, settings: RoutingAdvisorSettings, key: string): Promise<RoutingAdvice> {
    const facts = settings.shareRepoFacts ? await repoFacts(task.cwd).catch(() => undefined) : undefined
    // The task may have been cancelled while repo facts were being gathered.
    // Best-effort: skip the network call (and its token cost) for a task
    // nobody is waiting on any more, rather than sending it regardless.
    if (task.status !== 'queued') return heuristicAdvice(task.prompt)
    const attachments = (task.turns?.[0]?.attachments ?? []).map((item) => item.name)
    return await advise(this.jevClient, key, { prompt: task.prompt, attachments }, this.adviceCandidates(task), settings, facts)
  }

  // The (provider, model) options Jev is asked to pick from — every eligible
  // provider's discovered/known models, each described by model-profiles.ts so
  // this stays the one place that says what a model is good at.
  private adviceCandidates(task: ProxyTask): AdviceCandidate[] {
    const eligible = rankProviders({ ...task, orchestrated: false }, this.snapshot().providers, this.routingOptions())
    return eligible.flatMap((provider) => {
      const models = [...new Set([...(provider.runtime.models ?? []), provider.model].filter((value): value is string => Boolean(value)))]
      return models.map((model) => ({ providerId: provider.id, model, description: describeCandidate(provider, model) }))
    })
  }

  // One extra Jev call per orchestrated task, made once the planner's subtasks
  // are known: instead of the parent's single plan-level rating, each subtask
  // gets its own complexity/target answer so a small subtask and an
  // architectural one in the same plan can route — and pick a model — apart.
  // Off/no key/a single subtask: skipped outright, no call at all. Bounded by
  // the same overall deadline requestAdvice uses; a late answer is dropped by
  // simply never being awaited past the race below.
  private async requestSubtaskAdvice(task: ProxyTask, controller: AbortController): Promise<void> {
    const settings = this.settings.advisor
    const plan = task.subtasks ?? []
    if (!settings || settings.mode === 'off' || !this.advisorKeys?.hasKey() || plan.length < 2) return
    const key = this.advisorKeys.getKey()
    if (!key) return

    const deadline = new Promise<Map<number, RoutingAdvice> | undefined>((resolve) => {
      const timer = setTimeout(() => resolve(undefined), this.advisorDeadlineMs)
      timer.unref?.()
    })
    const compute = (async (): Promise<Map<number, RoutingAdvice> | undefined> => {
      try {
        const facts = settings.shareRepoFacts ? await repoFacts(task.cwd).catch(() => undefined) : undefined
        if (controller.signal.aborted) return undefined
        const candidates = this.adviceCandidates(task)
        const items = plan.map((subtask) => ({ title: subtask.title, type: subtask.type, prompt: subtask.prompt }))
        let advised: number[] = []
        const { json, latencyMs } = await requestJev(this.jevClient, key, (maxChars) => {
          const built = buildSubtaskAdviceRequest(task.prompt, items, candidates, settings, facts, maxChars)
          advised = built.advised
          return built.request
        })
        return subtaskAdviceFromResponse(json, advised.map((n) => ({ n, type: plan[n - 1].type })), { latencyMs })
      } catch {
        // Any failure (network, timeout, malformed response) leaves every
        // subtask with no advice — they run on provider defaults, same as a
        // failed parent-level advisor call.
        return undefined
      }
    })()

    const answers = await Promise.race([compute, deadline])
    if (!answers || controller.signal.aborted) return
    for (const [n, advice] of answers) {
      const subtask = plan[n - 1]
      if (!subtask) continue
      // Active mode routes and picks the model on this advice (see withModel/
      // awaitSubtaskProvider). Shadow mode never sets subtask.advice — it only
      // ever recorded below, on subtask.routing, so nothing about the real run
      // changes.
      if (settings.mode === 'active') subtask.advice = advice
      const routing = { ...task, type: subtask.type, preferredProviderId: undefined, orchestrated: false, advice }
      subtask.routing = routeTask(routing, this.snapshot().providers, this.routingOptions()).decision
    }
    this.emitSnapshot()
  }

  async cancelTask(taskId: string): Promise<void> {
    const task = this.findTask(taskId)
    if (task.status === 'queued') {
      task.status = 'cancelled'
      task.error = 'Task cancelled by user.'
      task.finishedAt = new Date().toISOString()
      await this.persistAndEmit()
      return
    }
    this.controllers.get(taskId)?.abort()
  }

  // --- Task templates. The only writers of settings.templates. ---

  async saveTemplate(taskId: string, name: string): Promise<AppSnapshot> {
    const task = this.findTask(taskId)
    const trimmed = this.templateName(name)
    if (this.settings.templates.length >= MAX_TEMPLATES) throw new Error(`You can keep up to ${MAX_TEMPLATES} templates. Delete one before saving another.`)
    this.settings.templates = [...this.settings.templates, templateFromTask(task, trimmed, randomUUID(), new Date().toISOString())]
    await this.persistAndEmit()
    return this.snapshot()
  }

  async renameTemplate(templateId: string, name: string): Promise<AppSnapshot> {
    const template = this.findTemplate(templateId)
    template.name = this.templateName(name, templateId)
    await this.persistAndEmit()
    return this.snapshot()
  }

  async deleteTemplate(templateId: string): Promise<AppSnapshot> {
    this.findTemplate(templateId)
    this.settings.templates = this.settings.templates.filter((item) => item.id !== templateId)
    await this.persistAndEmit()
    return this.snapshot()
  }

  // Goes through createTask, so validation, advice and queueing match a composer run.
  async runTemplate(templateId: string): Promise<ProxyTask> {
    const template = this.findTemplate(templateId)
    const problem = templateProblem(template, this.settings.providers)
    if (problem) throw new Error(problem)
    return await this.createTask(templateToInput(template))
  }

  private findTemplate(templateId: string): TaskTemplate {
    const template = this.settings.templates.find((item) => item.id === templateId)
    if (!template) throw new Error('That template no longer exists.')
    return template
  }

  private templateName(name: string, ownId?: string): string {
    const trimmed = name.trim()
    if (!trimmed) throw new Error('Give the template a name.')
    if (trimmed.length > MAX_TEMPLATE_NAME) throw new Error(`Template names can be at most ${MAX_TEMPLATE_NAME} characters.`)
    if (this.settings.templates.some((item) => item.id !== ownId && item.name.toLowerCase() === trimmed.toLowerCase())) throw new Error(`A template named “${trimmed}” already exists. Choose another name.`)
    return trimmed
  }

  async retryTask(taskId: string): Promise<ProxyTask> {
    const original = this.findTask(taskId)
    return await this.createTask({
      prompt: original.prompt,
      cwd: original.cwd,
      mode: original.mode,
      preferredProviderId: original.continuationProviderId ?? original.preferredProviderId,
      attachments: original.turns?.find((turn) => turn.role === 'user')?.attachments,
      skillIds: original.skillIds
    })
  }

  async changeTaskProvider(taskId: string, providerId: string): Promise<ProxyTask> {
    const task = this.findTask(taskId)
    if (task.status === 'running' || task.status === 'queued') throw new Error('Wait for the task to stop before changing its provider.')
    const provider = this.snapshot().providers.find((item) => item.id === providerId)
    if (!provider) throw new Error(`Unknown provider: ${providerId}`)
    // Ignore unrelated tasks currently occupying the provider: this selection
    // controls a future turn. Availability, capability, cooldown, and usage
    // limits still have to be valid at selection time.
    const selectable = rankProviders(
      { ...task, preferredProviderId: providerId, orchestrated: false },
      [{ ...provider, runtime: { ...provider.runtime, running: 0 } }],
      this.routingOptions()
    ).length > 0
    if (!selectable) throw new Error(`${provider.name} is not currently available for this task.`)

    task.continuationProviderId = providerId
    if (task.sessionProviderId !== providerId) {
      task.sessionId = undefined
      task.sessionProviderId = undefined
    }
    const event: ActivityEvent = {
      kind: 'notice',
      label: 'Provider selected',
      detail: `${provider.name} will receive the full conversation on the next turn.`,
      at: new Date().toISOString()
    }
    task.activity = [...(task.activity ?? []), event].slice(-100)
    await this.persistAndEmit()
    return structuredClone(task)
  }

  async readTaskFile(taskId: string, path: string): Promise<TaskFileContent> {
    const task = this.findTask(taskId)
    const workspace = await loadTaskWorkspace(task.cwd, task.filesChanged ?? [])
    return await loadTaskFile(task.cwd, workspace.changes, path)
  }

  async getTaskWorkspace(taskId: string): Promise<TaskWorkspaceSnapshot> {
    const task = this.findTask(taskId)
    return await loadTaskWorkspace(task.cwd, task.filesChanged ?? [])
  }

  // Read-only skill discovery for the Skills view and the New Task dialog's
  // per-conversation picker. Same directory guard as createTask.
  async listSkills(cwd: string, refresh = false): Promise<SkillCatalog> {
    await this.assertDirectory(cwd)
    return await discoverSkills(cwd, { refresh })
  }

  async listWorkspaceEntries(cwd: string, query: string): Promise<WorkspaceEntry[]> {
    return await listWorkspaceEntries(cwd, query)
  }

  attachmentPath(taskId: string, attachmentId: string): string {
    const task = this.findTask(taskId)
    const attachment = (task.turns ?? []).flatMap((turn) => turn.attachments ?? [])
      .find((item) => item.id === attachmentId && item.kind === 'image')
    if (!attachment) throw new Error('Unknown image attachment.')
    return attachment.path
  }

  // Branches left behind by orchestrated tasks and workspace writing-turns, grouped
  // by the repo they belong to, so all subtask/turn work can be reviewed and merged
  // without leaving the app. Union of task and workspace cwds, de-duplicated (ADR D6).
  async listBranchInbox(): Promise<BranchRepo[]> {
    const records = this.branchRecords()
    return await listBranchInbox(
      this.reviewCwds(),
      (cwd, branch) => records.get(branchKey(cwd, branch))?.verification
    )
  }

  private reviewCwds(): string[] {
    return [...this.tasks.map((task) => task.cwd), ...this.workspaces.map((workspace) => workspace.cwd)]
  }

  // Anything that reaches a remote is limited to the repositories the inbox itself lists.
  private assertReviewRepo(cwd: string): void {
    if (!this.reviewCwds().includes(cwd)) throw new Error('This folder is not one of the repositories under review.')
  }

  async forgeStatus(cwd: string): Promise<ForgeStatus> {
    this.assertReviewRepo(cwd)
    return await forgeStatus(cwd)
  }

  // Pushing and opening a pull request are not verdicts on the agent: no outcome is recorded.
  async pushBranch(cwd: string, branch: string): Promise<BranchRepo[]> {
    this.assertReviewRepo(cwd)
    const status = await forgeStatus(cwd)
    if (!status.canPush || !status.remote) throw new Error(status.reason ?? 'This repository has no remote to push to.')
    await pushTaskBranch(cwd, branch, status.remote)
    return await this.listBranchInbox()
  }

  async openPullRequest(cwd: string, branch: string, input: PullRequestInput): Promise<BranchRepo[]> {
    this.assertReviewRepo(cwd)
    await openPullRequest(cwd, branch, input)
    return await this.listBranchInbox()
  }

  async pullRequestPage(cwd: string, branch: string): Promise<string> {
    this.assertReviewRepo(cwd)
    return await pullRequestPageUrl(cwd, branch)
  }

  async readBranchFile(cwd: string, branch: string, path: string): Promise<string> {
    return await branchFileDiff(cwd, branch, path)
  }

  // Merging or discarding a branch is the strongest quality signal Frontier
  // ever sees: a human looked at this agent's work and decided. Both verdicts
  // are recorded against the agent that produced it and fed back into routing.
  async mergeBranch(cwd: string, branch: string): Promise<BranchRepo[]> {
    await mergeTaskBranch(cwd, branch)
    await this.recordBranchVerdict(cwd, branch, 'merged')
    return await this.listBranchInbox()
  }

  async deleteBranch(cwd: string, branch: string): Promise<BranchRepo[]> {
    // A branch already merged is being tidied up, not rejected; one with a pull request has its
    // fate decided on the forge, so deleting the local copy says nothing about it either.
    const found = (await this.listBranchInbox()).find((repo) => repo.cwd === cwd)?.branches.find((item) => item.branch === branch)
    await deleteTaskBranch(cwd, branch)
    if (!found?.merged && !found?.pullRequestUrl) await this.recordBranchVerdict(cwd, branch, 'discarded')
    return await this.listBranchInbox()
  }

  private async recordBranchVerdict(cwd: string, branch: string, verdict: 'merged' | 'discarded'): Promise<void> {
    const record = this.branchRecords().get(branchKey(cwd, branch))
    if (!record?.providerId || !record.type) return
    this.recordOutcome(record.providerId, record.type, { [verdict]: 1 }, record.model)
    await this.persistAndEmit()
  }

  async clearFinishedTasks(): Promise<void> {
    this.tasks = this.tasks.filter((task) => task.status === 'queued' || task.status === 'running')
    await this.persistAndEmit()
  }

  async checkProviders(): Promise<AppSnapshot> {
    // Re-derive PATH first: a CLI may have been installed or a version manager
    // initialized since launch, and health checks resolve executables against
    // this process's PATH. Without this, a provider missing at startup would
    // stay "Not detected" for the whole session even after the user fixes it.
    await this.hydratePath()
    await Promise.all(this.settings.providers.map(async (provider) => {
      const runtime = this.runtimes.get(provider.id) ?? blankRuntime()
      this.runtimes.set(provider.id, runtime)
      if (!provider.enabled) {
        runtime.available = false
        runtime.lastCheckedAt = new Date().toISOString()
        return
      }
      const health = await checkProvider(provider)
      runtime.available = health.available
      runtime.version = health.version
      runtime.models = await discoverModels(provider)
      // "Ready" only ever meant "the binary exists". Probe the CLI's own session
      // state too, so a logged-out Copilot is visible before a task fails on it.
      runtime.auth = health.available ? await checkProviderAuth(provider).catch(() => undefined) : undefined
      runtime.lastCheckedAt = new Date().toISOString()
    }))
    this.emitSnapshot()
    void this.pump()
    return this.snapshot()
  }

  async updateProvider(patch: ProviderPatch): Promise<AppSnapshot> {
    const provider = this.settings.providers.find((item) => item.id === patch.id)
    if (!provider) throw new Error(`Unknown provider: ${patch.id}`)
    if (patch.changes.enabled && !(patch.changes.executable ?? provider.executable).trim()) throw new Error('An executable is required before enabling this provider.')
    Object.assign(provider, patch.changes)
    await this.persistAndEmit()
    await this.checkProviders()
    return this.snapshot()
  }

  async addCustomProvider(): Promise<AppSnapshot> {
    const provider: ProviderConfig = {
      id: `custom-${randomUUID()}`,
      name: 'Custom CLI',
      kind: 'custom',
      enabled: false,
      executable: '',
      priority: 50,
      maxConcurrent: 1,
      capabilities: ['coding', 'debugging', 'review', 'planning', 'documentation', 'general']
    }
    this.settings.providers.push(provider)
    this.runtimes.set(provider.id, blankRuntime())
    await this.persistAndEmit()
    return this.snapshot()
  }

  async removeProvider(providerId: string): Promise<AppSnapshot> {
    const provider = this.settings.providers.find((item) => item.id === providerId)
    if (!provider || provider.kind !== 'custom') throw new Error('Only custom providers can be removed.')
    if ((this.runtimes.get(providerId)?.running ?? 0) > 0) throw new Error('Wait for the provider task to finish before removing it.')
    this.settings.providers = this.settings.providers.filter((item) => item.id !== providerId)
    this.runtimes.delete(providerId)
    await this.persistAndEmit()
    return this.snapshot()
  }

  async updateSettings(changes: Partial<Pick<AppSettings, 'maxParallelTasks' | 'quotaCooldownMinutes' | 'memory' | 'skills' | 'verification' | 'notifications' | 'learnFromOutcomes' | 'advisor'>>): Promise<AppSnapshot> {
    if (changes.maxParallelTasks !== undefined) this.settings.maxParallelTasks = Math.max(1, Math.min(8, changes.maxParallelTasks))
    if (changes.quotaCooldownMinutes !== undefined) this.settings.quotaCooldownMinutes = Math.max(1, Math.min(1_440, changes.quotaCooldownMinutes))
    if (changes.memory !== undefined) this.settings.memory = changes.memory
    if (changes.skills !== undefined) this.settings.skills = { disabledIds: [...new Set(changes.skills.disabledIds ?? [])] }
    if (changes.verification !== undefined) this.settings.verification = {
      enabled: Boolean(changes.verification.enabled),
      commands: (changes.verification.commands ?? []).map((line) => line.trim()).filter(Boolean),
      timeoutSeconds: Math.max(10, Math.min(3_600, changes.verification.timeoutSeconds || 300))
    }
    if (changes.notifications !== undefined) this.settings.notifications = {
      enabled: Boolean(changes.notifications.enabled),
      onlyWhenUnfocused: Boolean(changes.notifications.onlyWhenUnfocused)
    }
    if (changes.learnFromOutcomes !== undefined) this.settings.learnFromOutcomes = Boolean(changes.learnFromOutcomes)
    if (changes.advisor !== undefined) {
      const modes: RoutingAdvisorSettings['mode'][] = ['off', 'shadow', 'active']
      this.settings.advisor = {
        mode: modes.includes(changes.advisor.mode) ? changes.advisor.mode : 'off',
        model: changes.advisor.model?.trim() || 'jev-latest',
        minConfidence: Math.max(0, Math.min(1, changes.advisor.minConfidence ?? 0.5)),
        shareRepoFacts: changes.advisor.shareRepoFacts !== false,
        previewWhileTyping: Boolean(changes.advisor.previewWhileTyping)
      }
    }
    await this.persistAndEmit()
    void this.pump()
    return this.snapshot()
  }

  // ---- Jev routing advisor (ADR 0002) ----
  // The API key never leaves the main process: it is written encrypted to its
  // own file (AdvisorKeyManager), and the renderer only ever learns `hasKey`.

  async setAdvisorKey(key: string): Promise<AppSnapshot> {
    if (!this.advisorKeys) throw new Error('Secure credential storage is not available in this build.')
    await this.advisorKeys.setKey(key)
    this.advisorStatus = {}
    await this.persistAndEmit()
    return this.snapshot()
  }

  async clearAdvisorKey(): Promise<AppSnapshot> {
    if (!this.advisorKeys) throw new Error('Secure credential storage is not available in this build.')
    await this.advisorKeys.clearKey()
    this.advisorStatus = {}
    await this.persistAndEmit()
    return this.snapshot()
  }

  async testAdvisor(): Promise<AdvisorTestResult> {
    if (!this.advisorKeys?.hasKey()) return { ok: false, error: 'No API key is stored yet.' }
    const key = this.advisorKeys.getKey()
    if (!key) return { ok: false, error: 'The stored API key could not be read.' }
    const result = await this.jevClient.test(key, this.settings.advisor.model)
    this.advisorStatus = { lastError: result.ok ? undefined : result.error, lastCheckedAt: new Date().toISOString() }
    this.emitSnapshot({ immediate: true })
    return result
  }

  // Powers the Routing screen's "what is sent" disclosure and the Home
  // composer's route-preview line. Uses heuristic advice only unless
  // `previewWhileTyping` is on and a key exists — otherwise every keystroke
  // would send a draft prompt to TypeSafe.
  async previewAdvisor(input: AdvisorPreviewInput): Promise<AdvisorPreviewResult> {
    await this.assertDirectory(input.cwd)
    const settings = this.settings.advisor
    const mode = input.mode ?? settings.mode
    const pseudoTask: ProxyTask = {
      id: 'preview', prompt: input.prompt, cwd: input.cwd, mode: input.policy ?? 'balanced', type: classifyTask(input.prompt),
      preferredProviderId: input.preferredProviderId, modelOverride: input.model, modelOverrideProviderId: input.modelProviderId,
      status: 'queued', createdAt: new Date().toISOString(), output: '', attempts: [],
      estimatedInputTokens: estimateTokens(input.prompt), estimatedOutputTokens: 0
    }
    const heuristic = heuristicAdvice(input.prompt)
    const facts = settings.shareRepoFacts ? await repoFacts(input.cwd).catch(() => undefined) : undefined
    const candidates = this.adviceCandidates(pseudoTask)
    const build = (maxChars: number) => buildJevRequest({ prompt: input.prompt, attachments: input.attachments }, candidates, settings, facts, maxChars)
    let request = build(MAX_STATE_CHARS)

    let advice: RoutingAdvice = heuristic
    if (settings.previewWhileTyping && mode !== 'off' && this.advisorKeys?.hasKey()) {
      const key = this.advisorKeys.getKey()
      if (key) {
        try {
          const answered = await requestJev(this.jevClient, key, build)
          request = answered.request
          advice = adviceFromResponse(answered.json, heuristic.taskType, settings.minConfidence, { latencyMs: answered.latencyMs })
        } catch (error) {
          advice = { ...heuristic, error: error instanceof Error ? error.message : String(error) }
        }
      }
    }
    pseudoTask.advice = advice
    const { ranked, decision } = routeTask(pseudoTask, this.snapshot().providers, { ...this.routingOptions(), advisorMode: mode })
    const chosen = ranked[0] ? this.settings.providers.find((provider) => provider.id === ranked[0].id) : undefined
    return { request, heuristic, decision, model: chosen ? this.withModel(chosen, pseudoTask).model : undefined }
  }

  async updateControlPlane(profile: ControlPlaneProfile): Promise<AppSnapshot> {
    this.settings.controlPlane = {
      systemPrompt: profile.systemPrompt ?? '',
      addDirs: (profile.addDirs ?? []).map((dir) => dir.trim()).filter(Boolean),
      allowedTools: (profile.allowedTools ?? []).map((tool) => tool.trim()).filter(Boolean),
      disallowedTools: (profile.disallowedTools ?? []).map((tool) => tool.trim()).filter(Boolean),
      mcpServers: profile.mcpServers ?? [],
      strictMcp: Boolean(profile.strictMcp)
    }
    await this.mcpAuth?.reconcile(this.settings.controlPlane)
    await this.persistAndEmit()
    return this.snapshot()
  }

  async authenticateMcpServer(serverId: string): Promise<AppSnapshot> {
    if (!this.mcpAuth) throw new Error('Secure MCP authentication is not available in this build.')
    const server = this.settings.controlPlane.mcpServers.find((item) => item.id === serverId)
    if (!server) throw new Error(`Unknown MCP server: ${serverId}`)
    const authentication = this.mcpAuth.authenticate(server)
    this.emitSnapshot()
    try { await authentication } finally { this.emitSnapshot() }
    return this.snapshot()
  }

  async disconnectMcpServer(serverId: string): Promise<AppSnapshot> {
    if (!this.mcpAuth) throw new Error('Secure MCP authentication is not available in this build.')
    await this.mcpAuth.disconnect(serverId)
    this.emitSnapshot()
    return this.snapshot()
  }

  // Takes the server as the UI has it, so an unsaved row can be tested; nothing is saved. The stored
  // OAuth token is added exactly as for a real run (only for the URL it was issued to), and the
  // module redacts it from whatever the server says back.
  async testMcpServer(server: McpServerConfig, cwd?: string, version?: string): Promise<McpTestResult> {
    const profile = { ...this.settings.controlPlane, mcpServers: [server] }
    const [authed] = (this.mcpAuth ? await this.mcpAuth.profileWithAuth(profile) : profile).mcpServers
    const directory = cwd && await stat(cwd).then((info) => info.isDirectory(), () => false) ? cwd : homedir()
    const result = await testMcpServer(authed, { cwd: directory, version })
    // A token refresh on the way may have changed the server's auth status.
    this.emitSnapshot()
    return result
  }

  // The exact flags this provider would be launched with, for the UI preview.
  // Accepts an unsaved draft profile so the UI can preview edits live. Without
  // a cwd this behaves exactly as before (the Context & Tools preview never
  // passes one); with one it resolves that cwd's skill catalog so the Skills
  // view can preview the same flags a real run would get.
  async previewControlPlane(providerId: string, profile?: ControlPlaneProfile, options?: { cwd?: string; skillIds?: string[] }): Promise<string[]> {
    const provider = this.settings.providers.find((item) => item.id === providerId)
    if (!provider) throw new Error(`Unknown provider: ${providerId}`)
    const skills = options?.cwd ? resolveSkills(await discoverSkills(options.cwd), this.settings.skills, options.skillIds) : []
    const command = buildProviderCommand(provider, '<working directory>', '<task prompt>', profile ?? this.settings.controlPlane, undefined, [], skills)
    // OpenCode takes the profile as an inline config document, not flags. Show
    // it; the header-secret variables beside it stay out of the preview.
    const config = command.env?.OPENCODE_CONFIG_CONTENT
    return config ? [...command.args, `\nOPENCODE_CONFIG_CONTENT=${config}`] : command.args
  }

  // ---- Workspace wiring (Phase 4) ----
  // The minimum surface WorkspaceRuntime and CliParticipantRunner need, injected as
  // plain accessors from index.ts rather than importing either class here — the
  // dependency arrow stays out of engine.ts (ADR D10). No workspace business logic lives
  // in these; each just exposes state/helpers this class already has for tasks.

  loadedWorkspaces(): Workspace[] { return this.workspaces }

  listProviders(): ProviderConfig[] { return this.settings.providers }

  providerRuntime(providerId: string): ProviderRuntime | undefined { return this.runtimes.get(providerId) }

  // Shares the exact same running/maxConcurrent pool tasks use (ADR D5): a workspace
  // turn and a task compete for the same provider slot.
  claimProviderSlot(providerId: string): boolean {
    const provider = this.settings.providers.find((item) => item.id === providerId)
    const runtime = this.runtimes.get(providerId)
    if (!provider || !runtime || runtime.running >= provider.maxConcurrent) return false
    runtime.running += 1
    return true
  }

  releaseProviderSlot(providerId: string): void {
    const runtime = this.runtimes.get(providerId)
    if (runtime) runtime.running = Math.max(0, runtime.running - 1)
  }

  // Persists workspace state through the same JsonStore/persistAndEmit path task
  // mutations use, so both get identical durability and the same snapshot broadcast.
  persistWorkspaces(workspaces: Workspace[], view: WorkspaceView[]): void {
    this.workspaces = workspaces
    this.workspacesView = view
    void this.persistAndEmit()
  }

  emitWorkspaceStream(event: WorkspaceStreamEvent): void {
    this.emit('workspace-stream', event)
  }

  modelOwners(): ModelOwner[] { return this.settings.providers.map((provider) => this.modelOwner(provider)) }

  async controlPlaneProfile(): Promise<ControlPlaneProfile> {
    return this.mcpAuth ? await this.mcpAuth.profileWithAuth(this.settings.controlPlane) : this.settings.controlPlane
  }

  async resolveSkillsForCwd(cwd: string, skillIds?: string[]): Promise<ResolvedSkill[]> {
    const catalog = await discoverSkills(cwd)
    return resolveSkills(catalog, this.settings.skills, skillIds)
  }

  frontierMemory(): string { return this.settings.memory ?? '' }

  // WorkspaceRuntime runs the same checks against an edit-files turn's worktree.
  // Exposed as an accessor rather than imported there (ADR D10).
  async verifyRunWorktree(workdir: string, signal: AbortSignal): Promise<VerificationReport | undefined> {
    return await verifyWorktree(workdir, { ...this.settings.verification, signal }).catch(() => undefined)
  }

  private async pump(): Promise<void> {
    if (this.pumping) return
    this.pumping = true
    try {
      while (this.tasks.filter((task) => task.status === 'running').length < this.settings.maxParallelTasks) {
        // A task awaiting a Jev answer is skipped, not blocked on: an older
        // queued task behind it can still start. JevClient's own timeout/retry
        // bounds how long any one task can stay pending here.
        const task = [...this.tasks].reverse().find((item) => item.status === 'queued' && !this.pendingAdvice.has(item.id))
        if (!task) break
        // A bench run targets its chosen agents directly, so it does not compete
        // for the router's ranking — only for the lanes each provider allows.
        if (task.bench) { void this.runBench(task); await new Promise((resolve) => setTimeout(resolve, 0)); continue }
        const ranked = this.route(task)
        if (!ranked.length) break
        if (task.orchestrated) void this.orchestrate(task)
        else void this.execute(task, ranked.map((provider) => provider.id))
        await new Promise((resolve) => setTimeout(resolve, 0))
      }
    } finally {
      this.pumping = false
    }
  }

  private async execute(task: ProxyTask, providerIds: string[]): Promise<void> {
    task.status = 'running'
    task.startedAt = new Date().toISOString()
    const controller = new AbortController()
    this.controllers.set(task.id, controller)
    this.startAssistantTurn(task)
    await this.persistAndEmit()

    // The model this attempt actually ran on, for outcome recording — tracked
    // separately from task.model (which only ever fills in once) so a
    // failover to a second provider records against that provider's own
    // model, not the first provider's leftover value.
    let ranModel: string | undefined
    for (const providerId of providerIds) {
      const provider = this.settings.providers.find((item) => item.id === providerId)
      const runtime = this.runtimes.get(providerId)
      if (!provider || !runtime || controller.signal.aborted) break
      this.selectTaskProvider(task, providerId)
      runtime.running += 1
      const attempt: TaskAttempt = { providerId, startedAt: new Date().toISOString(), status: 'running' }
      task.attempts.push(attempt)
      const started = Date.now()
      this.emitSnapshot()

      const attachments = task.turns?.find((turn) => turn.role === 'user')?.attachments ?? []
      const runPrompt = this.promptWithMemory(this.messageWithContext(task.prompt, task.cwd, attachments))
      let contextReported = false
      const runConfig = this.withModel(provider, task)
      this.noteModelFallback(task, provider, runConfig)
      const result = await runProvider(runConfig, {
        prompt: runPrompt,
        cwd: task.cwd,
        signal: controller.signal,
        ...(await this.activeRunProfile(task)),
        imagePaths: this.imagePaths(attachments),
        onOutput: (text) => {
          task.output += text
          task.estimatedOutputTokens = estimateTokens(task.output)
          this.emit('stream', { taskId: task.id, kind: 'output', data: text } satisfies StreamEvent)
          this.emitSnapshot()
        },
        onModel: (model) => { task.model = model; this.emitSnapshot() },
        onActivity: (event) => {
          task.activity = [...(task.activity ?? []), event].slice(-100)
          recordFileChange(task, event)
          this.emitSnapshot()
        },
        onUsage: (usage) => { this.applyUsage(runtime, usage, task, task.model ?? runConfig.model) },
        onContext: (context) => { contextReported = true; this.applyContext(task, provider, context) },
        onSession: (session) => { this.applySession(runtime, session) },
        onSessionId: (sessionId) => { task.sessionId = sessionId; task.sessionProviderId = provider.id }
      })
      // A CLI that never reports its model ran whatever withModel handed it —
      // a user override or the advisor's pick — not necessarily its default.
      if (!task.model) task.model = result.model ?? runConfig.model
      ranModel = result.model ?? runConfig.model

      runtime.running = Math.max(0, runtime.running - 1)
      runtime.usage.tasks += 1
      runtime.usage.elapsedMs += Date.now() - started
      runtime.usage.estimatedInputTokens += task.estimatedInputTokens
      runtime.usage.estimatedOutputTokens += estimateTokens(result.output)
      this.applyConfiguredContext(provider, estimateTokens(runPrompt), task, contextReported)
      attempt.finishedAt = new Date().toISOString()

      if (result.ok) {
        attempt.status = 'completed'
        task.status = 'completed'
        task.finishedAt = new Date().toISOString()
        task.error = undefined
        break
      }

      attempt.status = result.failureKind === 'cancelled' ? 'cancelled' : 'failed'
      attempt.error = result.error
      if (controller.signal.aborted || result.failureKind === 'cancelled') {
        task.status = 'cancelled'
        task.error = 'Task cancelled by user.'
        task.finishedAt = new Date().toISOString()
        break
      }
      if (result.failureKind === 'quota') {
        runtime.cooldownUntil = new Date(Date.now() + this.settings.quotaCooldownMinutes * 60_000).toISOString()
        runtime.cooldownReason = result.error
        task.output += `\n\n[${provider.name} reached a usage limit; routing to the next provider.]\n\n`
        continue
      }
      if (result.failureKind === 'unavailable') {
        runtime.available = false
        task.output += `\n\n[${provider.name} is unavailable; routing to the next provider.]\n\n`
        continue
      }
      task.status = 'failed'
      task.error = result.error
      task.finishedAt = new Date().toISOString()
      break
    }

    if (task.status === 'running') {
      task.status = controller.signal.aborted ? 'cancelled' : 'failed'
      task.error = controller.signal.aborted ? 'Task cancelled.' : 'No eligible provider could complete this task.'
      task.finishedAt = new Date().toISOString()
    }
    this.recordRunOutcome(task.selectedProviderId, task.type, task.status, undefined, ranModel)
    this.finalizeAssistantTurn(task)
    this.controllers.delete(task.id)
    await this.persistAndEmit()
    this.notifyFinished(task)
    void this.pump()
  }

  private startAssistantTurn(task: ProxyTask): ConversationTurn {
    const turn: ConversationTurn = { id: randomUUID(), role: 'assistant', content: '', status: 'running', at: new Date().toISOString() }
    task.turns = [...(task.turns ?? []), turn]
    return turn
  }

  private finalizeAssistantTurn(task: ProxyTask): void {
    const turn = [...(task.turns ?? [])].reverse().find((item) => item.role === 'assistant' && item.status === 'running')
    if (!turn) return
    turn.content = task.output
    turn.status = task.status === 'running' ? 'completed' : task.status
    turn.model = task.model
    turn.providerId = task.selectedProviderId
  }

  // Continue a finished task with a follow-up message — a real multi-turn
  // conversation. Resumes the CLI session in-context (Claude --resume) when the
  // owning provider is available; otherwise replays the transcript as context.
  async continueTask(taskId: string, message: string, contextItems: ChatContextItem[] = []): Promise<ProxyTask> {
    const text = message.trim()
    const task = this.findTask(taskId)
    const attachments = await validateChatContext(task.cwd, contextItems)
    if (!text && !attachments.length) throw new Error('A follow-up message or image is required.')
    const userMessage = text || 'Please inspect the attached image.'
    if (task.status === 'running' || task.status === 'queued') throw new Error('Wait for the current turn to finish before continuing.')

    // Keep a stopped conversation on the provider the user last selected. This
    // is especially important after an intentional cancellation: a subsequent
    // message must not silently move to another platform. Users can explicitly
    // choose a replacement with changeTaskProvider.
    const requestedProviderId = task.continuationProviderId ?? task.selectedProviderId
    const routed = routeTask(
      { ...task, preferredProviderId: requestedProviderId, orchestrated: false },
      this.snapshot().providers,
      this.routingOptions()
    )
    const ranked = routed.ranked
    task.routing = routed.decision
    if (requestedProviderId && !ranked.some((item) => item.id === requestedProviderId)) {
      const requested = this.settings.providers.find((item) => item.id === requestedProviderId)
      throw new Error(`${requested?.name ?? 'The selected provider'} is not currently available. Choose another provider before continuing.`)
    }
    const primaryProviderId = requestedProviderId ?? ranked[0]?.id
    if (!primaryProviderId) throw new Error('No eligible provider is available to continue.')

    task.turns = [...(task.turns ?? []), { id: randomUUID(), role: 'user', content: userMessage, attachments: attachments.length ? attachments : undefined, at: new Date().toISOString() }]
    task.status = 'running'
    task.error = undefined
    task.finishedAt = undefined
    task.output = ''
    task.orchestrated = false
    const controller = new AbortController()
    this.controllers.set(task.id, controller)
    this.startAssistantTurn(task)
    await this.persistAndEmit()

    // Prefer the provider that owns the resumable session, but only while it is
    // still routable. Quota/unavailable failures continue on the next platform
    // with a transcript replay so follow-up turns get the same failover safety
    // as first-turn tasks.
    const sessionProviderId = task.sessionId && task.sessionProviderId === primaryProviderId ? task.sessionProviderId : undefined
    const candidateIds = [...new Set([
      primaryProviderId,
      ...ranked.map((item) => item.id)
    ])]

    let completed = false
    let finalError: string | undefined
    let ranModel: string | undefined
    for (const providerId of candidateIds) {
      const provider = this.settings.providers.find((item) => item.id === providerId)
      const runtime = this.runtimes.get(providerId)
      if (!provider || !runtime || controller.signal.aborted) break
      const resumable = providerId === sessionProviderId && Boolean(task.sessionId)
      const prompt = resumable ? this.messageWithContext(userMessage, task.cwd, attachments) : `[Full conversation history transferred by Frontier]\n${this.transcript(task)}\n\n[Instruction]\nContinue the conversation from the latest user message. Use the complete history above, including work and partial results from previous providers.`
      if (!resumable) { task.sessionId = undefined; task.sessionProviderId = undefined }
      this.selectTaskProvider(task, provider.id)
      runtime.running += 1
      const attempt: TaskAttempt = { providerId, startedAt: new Date().toISOString(), status: 'running' }
      task.attempts.push(attempt)
      const started = Date.now()
      this.emitSnapshot()

      let contextReported = false
      const runConfig = this.withModel(provider, task)
      this.noteModelFallback(task, provider, runConfig)
      const result = await runProvider(runConfig, {
        prompt, cwd: task.cwd, signal: controller.signal, ...(await this.activeRunProfile(task)),
        resumeSessionId: resumable ? task.sessionId : undefined,
        imagePaths: this.imagePaths(attachments),
        onOutput: (chunk) => { task.output += chunk; task.estimatedOutputTokens = estimateTokens(task.output); this.emit('stream', { taskId: task.id, kind: 'output', data: chunk } satisfies StreamEvent); this.emitSnapshot() },
        onModel: (model) => { task.model = model; this.emitSnapshot() },
        onActivity: (event) => { task.activity = [...(task.activity ?? []), event].slice(-100); recordFileChange(task, event); this.emitSnapshot() },
        onUsage: (usage) => { this.applyUsage(runtime, usage, task, task.model ?? runConfig.model) },
        onContext: (context) => { contextReported = true; this.applyContext(task, provider, context) },
        onSession: (session) => { this.applySession(runtime, session) },
        onSessionId: (sessionId) => { task.sessionId = sessionId; task.sessionProviderId = provider.id }
      })
      ranModel = result.model ?? runConfig.model
      runtime.running = Math.max(0, runtime.running - 1)
      runtime.usage.tasks += 1
      runtime.usage.elapsedMs += Date.now() - started
      runtime.usage.estimatedInputTokens += estimateTokens(prompt)
      runtime.usage.estimatedOutputTokens += estimateTokens(result.output)
      this.applyConfiguredContext(provider, estimateTokens(prompt), task, contextReported)
      attempt.finishedAt = new Date().toISOString()
      attempt.status = result.ok ? 'completed' : result.failureKind === 'cancelled' ? 'cancelled' : 'failed'
      attempt.error = result.error

      if (controller.signal.aborted || result.failureKind === 'cancelled') { finalError = 'Task cancelled by user.'; break }
      if (result.ok) { task.continuationProviderId = provider.id; completed = true; finalError = undefined; break }
      finalError = result.error
      if (result.failureKind === 'quota') {
        runtime.cooldownUntil = new Date(Date.now() + this.settings.quotaCooldownMinutes * 60_000).toISOString()
        runtime.cooldownReason = result.error
        task.output += `\n\n[${provider.name} reached a usage limit; continuing with another platform.]\n\n`
        continue
      }
      if (result.failureKind === 'unavailable') {
        runtime.available = false
        task.output += `\n\n[${provider.name} became unavailable; continuing with another platform.]\n\n`
        continue
      }
      break
    }
    this.finishTask(task, controller.signal.aborted ? 'cancelled' : completed ? 'completed' : 'failed', completed ? undefined : controller.signal.aborted ? 'Task cancelled.' : finalError ?? 'No eligible provider could complete this turn.')
    this.recordRunOutcome(task.selectedProviderId, task.type, task.status, undefined, ranModel)
    this.finalizeAssistantTurn(task)
    this.controllers.delete(task.id)
    await this.persistAndEmit()
    this.notifyFinished(task)
    void this.pump()
    return structuredClone(task)
  }

  private transcript(task: ProxyTask): string {
    return (task.turns ?? []).filter((turn) => turn.content.trim())
      .map((turn) => {
        if (turn.role === 'user') return `User: ${this.messageWithContext(turn.content, task.cwd, turn.attachments ?? [])}`
        const provider = this.settings.providers.find((item) => item.id === turn.providerId)?.name ?? 'Assistant'
        const details = [turn.model, turn.status && turn.status !== 'completed' ? turn.status : undefined].filter(Boolean).join(', ')
        return `${provider}${details ? ` (${details})` : ''}: ${turn.content}`
      }).join('\n\n')
  }

  // Planner-delegates orchestration: one provider decomposes the task, Frontier
  // dispatches the subtasks to best-fit providers in parallel, then a provider
  // synthesizes the results into the final answer.
  private async orchestrate(task: ProxyTask): Promise<void> {
    task.status = 'running'
    task.startedAt = new Date().toISOString()
    task.orchestrationStage = 'planning'
    const controller = new AbortController()
    this.controllers.set(task.id, controller)
    this.startAssistantTurn(task)
    await this.persistAndEmit()

    try {
      const planner = this.pickProvider(task)
      if (!planner) { this.finishTask(task, 'failed', 'No eligible provider is available to plan this task.'); return }
      this.selectTaskProvider(task, planner.id)
      const attachments = task.turns?.find((turn) => turn.role === 'user')?.attachments ?? []
      const imagePaths = this.imagePaths(attachments)
      const planResult = await this.runOne(planner, buildPlannerPrompt(this.promptWithMemory(this.messageWithContext(task.prompt, task.cwd, attachments))), task, controller, undefined, undefined, undefined, imagePaths)
      if (controller.signal.aborted) { this.finishTask(task, 'cancelled', 'Task cancelled.'); return }
      if (!planResult.ok) throw new Error(planResult.error ?? 'No provider could plan this task.')

      let plan = parsePlan(planResult.output)
      if (!plan.length) plan = [{ title: task.prompt.slice(0, 48), prompt: task.prompt, type: task.type }]
      task.subtasks = plan.map((item) => ({ id: randomUUID(), title: item.title, prompt: item.prompt, type: item.type, status: 'queued', output: '' }))
      task.orchestrationStage = 'delegating'
      await this.persistAndEmit()

      // Bounded exactly like the parent task's own advice (advisorDeadlineMs):
      // delegation never waits longer than this for the extra per-subtask
      // Jev call, win or lose.
      await this.requestSubtaskAdvice(task, controller)
      await this.runSubtasks(task, controller)
      if (controller.signal.aborted) { this.finishTask(task, 'cancelled', 'Task cancelled.'); return }

      task.orchestrationStage = 'synthesizing'
      task.output = ''
      await this.persistAndEmit()
      const synthesizer = this.pickProvider(task, false)
      if (!synthesizer) throw new Error('No eligible provider is available to synthesize the task results.')
      this.selectTaskProvider(task, synthesizer.id)
      const synthesisResult = await this.runOne(synthesizer, buildSynthesisPrompt(task.prompt, task.subtasks), task, controller, (text) => {
        task.output += text
        task.estimatedOutputTokens = estimateTokens(task.output)
        this.emitSnapshot()
      }, undefined, undefined, imagePaths, false)
      if (!synthesisResult.ok) throw new Error(synthesisResult.error ?? 'No provider could synthesize the task results.')

      task.orchestrationStage = 'done'
      const allDone = task.subtasks.every((subtask) => subtask.status === 'completed')
      this.finishTask(task, controller.signal.aborted ? 'cancelled' : allDone ? 'completed' : 'failed', allDone ? undefined : 'One or more subtasks did not complete.')
    } catch (error) {
      this.finishTask(task, 'failed', error instanceof Error ? error.message : String(error))
    } finally {
      this.finalizeAssistantTurn(task)
      this.controllers.delete(task.id)
      await this.persistAndEmit()
      this.notifyFinished(task)
      void this.pump()
    }
  }

  // Head-to-head: the identical prompt goes to every chosen agent at once, each
  // in its own worktree so their edits cannot collide. Deliberately no failover
  // — a lane that fails is a result about that agent, not something to reroute.
  private async runBench(task: ProxyTask): Promise<void> {
    task.status = 'running'
    task.startedAt = new Date().toISOString()
    const controller = new AbortController()
    this.controllers.set(task.id, controller)
    this.startAssistantTurn(task)
    await this.persistAndEmit()

    const attachments = task.turns?.find((turn) => turn.role === 'user')?.attachments ?? []
    const prompt = this.promptWithMemory(this.messageWithContext(task.prompt, task.cwd, attachments))
    const imagePaths = this.imagePaths(attachments)
    const git = await isGitRepo(task.cwd)

    await Promise.all((task.subtasks ?? []).map(async (lane) => {
      const provider = this.settings.providers.find((item) => item.id === lane.providerId)
      const runtime = provider ? this.runtimes.get(provider.id) : undefined
      if (!provider || !runtime) { lane.status = 'failed'; lane.error = 'This agent is no longer configured.'; this.emitSnapshot(); return }

      let workdir = task.cwd
      if (git) {
        const branch = `frontier/${task.id.slice(0, 8)}/bench-${branchSlug(provider.name)}`
        try { workdir = await createWorktree(task.cwd, branch); lane.branch = branch } catch { /* share the cwd */ }
      }
      lane.status = 'running'
      lane.startedAt = new Date().toISOString()
      runtime.running += 1
      // Checks are local commands, not agent work — they must not keep occupying
      // a subscription slot while the repo's test suite runs. Released as soon as
      // the CLI itself is done, and idempotently again on the way out.
      let releasedSlot = false
      const releaseSlot = (): void => { if (!releasedSlot) { releasedSlot = true; runtime.running = Math.max(0, runtime.running - 1) } }
      const started = Date.now()
      this.emitSnapshot()
      try {
        const runConfig = this.withModel(provider, task)
        if (task.modelOverride && runConfig.model !== task.modelOverride) lane.output += `[${provider.name} cannot run ${task.modelOverride}; using ${runConfig.model ?? 'its default model'}.]\n\n`
        const result = await runProvider(runConfig, {
          prompt, cwd: workdir, signal: controller.signal, ...(await this.activeRunProfile(task)), imagePaths,
          onOutput: (text) => { lane.output += text; this.emitSnapshot() },
          onModel: (model) => { lane.model = model; this.emitSnapshot() },
          // Lanes run concurrently, so every event is attributed to its agent.
          onActivity: (event) => {
            task.activity = [...(task.activity ?? []), { ...event, label: `${provider.name}: ${event.label}` }].slice(-100)
            this.emitSnapshot()
          },
          onUsage: (usage) => {
            lane.usageInputTokens = (lane.usageInputTokens ?? 0) + usage.inputTokens
            lane.usageOutputTokens = (lane.usageOutputTokens ?? 0) + usage.outputTokens
            this.applyUsage(runtime, usage, task, lane.model ?? runConfig.model)
          },
          onSession: (session) => { this.applySession(runtime, session) }
        })
        if (!lane.output.trim()) lane.output = result.output
        if (!lane.model) lane.model = result.model ?? runConfig.model
        lane.status = controller.signal.aborted || result.failureKind === 'cancelled' ? 'cancelled' : result.ok ? 'completed' : 'failed'
        if (!result.ok && lane.status !== 'cancelled') lane.error = result.error
        releaseSlot()
        if (lane.branch && result.ok) lane.committed = await commitWorktree(workdir, `Frontier bench (${provider.name}): ${task.prompt.slice(0, 60)}`)
        // What makes a comparison decidable: run the repo's own checks against
        // each lane's branch and measure the size of what it produced.
        if (lane.branch && lane.committed) {
          const verified = await this.verifyCommitted(task.cwd, workdir, lane.branch, controller.signal)
          lane.verification = verified.verification
          lane.filesTouched = verified.files
          lane.additions = verified.additions
          lane.deletions = verified.deletions
        }
      } catch (error) {
        lane.status = 'failed'
        lane.error = error instanceof Error ? error.message : String(error)
      } finally {
        lane.finishedAt = new Date().toISOString()
        releaseSlot()
        runtime.usage.tasks += 1
        runtime.usage.elapsedMs += Date.now() - started
        runtime.usage.estimatedInputTokens += estimateTokens(prompt)
        runtime.usage.estimatedOutputTokens += estimateTokens(lane.output)
        this.recordRunOutcome(provider.id, lane.type, lane.status, lane.verification, lane.model)
        if (workdir !== task.cwd) await removeWorktree(task.cwd, workdir)
        this.emitSnapshot()
      }
    }))

    const lanes = task.subtasks ?? []
    task.output = this.benchSummary(lanes)
    task.estimatedOutputTokens = estimateTokens(task.output)
    const finished = lanes.filter((lane) => lane.status === 'completed')
    this.finishTask(
      task,
      controller.signal.aborted ? 'cancelled' : finished.length ? 'completed' : 'failed',
      controller.signal.aborted ? 'Task cancelled.' : finished.length ? undefined : 'No agent completed this comparison.'
    )
    this.finalizeAssistantTurn(task)
    this.controllers.delete(task.id)
    await this.persistAndEmit()
    this.notifyFinished(task)
    void this.pump()
  }

  // A factual scoreboard built from what actually happened — no extra model call
  // and no judge. Every column is something Frontier measured itself: whether the
  // lane finished, whether the repo's own checks passed on its branch, how big
  // the change was, how long it took, and what it spent.
  private benchSummary(lanes: SubTask[]): string {
    const header = ['| Agent | Result | Checks | Diff | Time | Tokens | Branch |', '| --- | --- | --- | --- | --- | --- | --- |']
    const rows = lanes.map((lane) => {
      const elapsed = lane.startedAt && lane.finishedAt ? `${Math.round((Date.parse(lane.finishedAt) - Date.parse(lane.startedAt)) / 1000)}s` : '—'
      const tokens = lane.usageInputTokens || lane.usageOutputTokens
        ? `${(lane.usageInputTokens ?? 0).toLocaleString()} in / ${(lane.usageOutputTokens ?? 0).toLocaleString()} out`
        : 'not reported'
      const diff = lane.filesTouched ? `${lane.filesTouched} file${lane.filesTouched === 1 ? '' : 's'} +${lane.additions ?? 0}/−${lane.deletions ?? 0}` : 'no file changes'
      return `| **${lane.title}**${lane.model ? `<br>${lane.model}` : ''} | ${lane.status} | ${benchChecks(lane)} | ${diff} | ${elapsed} | ${tokens} | ${lane.branch && lane.committed ? `\`${lane.branch}\`` : '—'} |`
    })
    const errors = lanes.filter((lane) => lane.error).map((lane) => `- **${lane.title}** — ${lane.error}`)
    return [
      '### Head-to-head results',
      '',
      ...header,
      ...rows,
      ...(errors.length ? ['', '**Failures**', '', ...errors] : []),
      '',
      '_Checks are the repository\'s own test/lint/typecheck commands, run against each agent\'s branch. Frontier is not judging the answers._'
    ].join('\n')
  }

  private async runSubtasks(task: ProxyTask, controller: AbortController): Promise<void> {
    const subtasks = task.subtasks ?? []
    const imagePaths = this.imagePaths(task.turns?.find((turn) => turn.role === 'user')?.attachments ?? [])
    // Isolate each subtask in its own git worktree so parallel agents editing
    // files can't collide. Falls back to the shared cwd when not a git repo.
    const worktrees = new Map<string, string>()
    const git = await isGitRepo(task.cwd)
    if (git) {
      for (let index = 0; index < subtasks.length; index += 1) {
        const subtask = subtasks[index]
        const branch = `frontier/${task.id.slice(0, 8)}/${index + 1}-${branchSlug(subtask.title)}`
        try { worktrees.set(subtask.id, await createWorktree(task.cwd, branch)); subtask.branch = branch }
        catch { /* keep shared cwd for this subtask */ }
      }
      this.emitSnapshot()
    }

    const queue = [...subtasks]
    const runNext = async (): Promise<void> => {
      const subtask = queue.shift()
      if (!subtask || controller.signal.aborted) return
      const provider = await this.awaitSubtaskProvider(task, subtask, controller)
      if (!provider) {
        if (controller.signal.aborted) return
        subtask.status = 'failed'; subtask.error = 'No eligible provider.'; this.emitSnapshot(); return runNext()
      }
      subtask.status = 'running'; subtask.providerId = provider.id; subtask.startedAt = new Date().toISOString(); this.emitSnapshot()
      const workdir = worktrees.get(subtask.id) ?? task.cwd
      try {
        const result = await this.runOne(provider, subtask.prompt, task, controller, (text) => { subtask.output += text; this.emitSnapshot() }, workdir, subtask.type, imagePaths, false, subtask)
        if (!subtask.output.trim()) subtask.output = result.output
        subtask.providerId = result.providerId
        subtask.model = result.model
        subtask.status = controller.signal.aborted ? 'cancelled' : result.ok ? 'completed' : 'failed'
        if (!result.ok) subtask.error = result.error
        // Commit the subtask's changes onto its branch before the worktree is torn down.
        if (worktrees.has(subtask.id) && result.ok) subtask.committed = await commitWorktree(workdir, `Frontier subtask: ${subtask.title}`)
        // Then check the branch, so the Review inbox can say whether it is safe
        // to merge rather than only what it changed.
        if (subtask.branch && subtask.committed) {
          const verified = await this.verifyCommitted(task.cwd, workdir, subtask.branch, controller.signal)
          subtask.verification = verified.verification
          subtask.filesTouched = verified.files
          subtask.additions = verified.additions
          subtask.deletions = verified.deletions
        }
      } catch (error) {
        subtask.status = 'failed'; subtask.error = error instanceof Error ? error.message : String(error)
      }
      subtask.finishedAt = new Date().toISOString()
      this.recordRunOutcome(subtask.providerId, subtask.type, subtask.status, subtask.verification, subtask.model)
      this.emitSnapshot()
      return runNext()
    }
    const lanes = Math.min(Math.max(1, this.settings.maxParallelTasks), queue.length)
    try {
      await Promise.all(Array.from({ length: lanes }, () => runNext()))
    } finally {
      for (const dir of worktrees.values()) await removeWorktree(task.cwd, dir)
    }
  }

  // A subtask lane must wait for a provider slot rather than give up. With a
  // single installed CLI at maxConcurrent 1 — the shipped default — the second
  // lane would otherwise find every provider busy the instant the first lane
  // started, and abandon its subtask before it ever ran. Only a subtask that no
  // provider could take even when idle (no capability, cooldown, usage limit,
  // offline) is a genuine failure.
  private async awaitSubtaskProvider(task: ProxyTask, subtask: SubTask, controller: AbortController): Promise<ProviderConfig | undefined> {
    // Never the parent's advice (see runOne's useAdvice=false) — only this
    // subtask's own advice, when requestSubtaskAdvice set one (active mode).
    // Without it, a subtask routes on the same factors as no-advisor routing.
    const routing = { ...task, type: subtask.type, preferredProviderId: undefined, orchestrated: false, advice: subtask.advice }
    for (;;) {
      if (controller.signal.aborted) return undefined
      const providers = this.snapshot().providers
      const ranked = rankProviders(routing, providers, this.routingOptions())
      if (ranked.length) return this.settings.providers.find((item) => item.id === ranked[0].id)
      const idle = providers.map((provider) => ({ ...provider, runtime: { ...provider.runtime, running: 0 } }))
      if (!rankProviders(routing, idle, this.routingOptions()).length) return undefined
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
  }

  private async runOne(
    initialProvider: ProviderConfig,
    prompt: string,
    task: ProxyTask,
    controller: AbortController,
    onText?: (text: string) => void,
    cwd?: string,
    routingType?: TaskType,
    imagePaths: string[] = [],
    // False for orchestration subtask lanes and the synthesis step: a
    // plan-level complexity rating (e.g. "architectural") must not push every
    // small subtask, or the read-only synthesis pass, onto a frontier model.
    // Only the planner stage (the parent route) and a single task's own
    // failover keep the advice — both call this with the default.
    useAdvice: boolean = true,
    // Set for a subtask lane only. When it carries its own Jev advice (active
    // mode's per-subtask advisor call — see requestSubtaskAdvice) that advice
    // is used for THIS run's routing and model choice instead of useAdvice's
    // task-level default, which stays undefined either way (see useAdvice's
    // own comment above) — a subtask never inherits the parent's rating.
    subtask?: SubTask
  ): Promise<{ output: string; model?: string; ok: boolean; error?: string; providerId: string }> {
    const advice = subtask?.advice ?? (useAdvice ? task.advice : undefined)
    const routingTask = { ...task, type: routingType ?? task.type, preferredProviderId: undefined, orchestrated: false, advice }
    const ranked = rankProviders(routingTask, this.snapshot().providers, this.routingOptions())
    const candidateIds = [...new Set([initialProvider.id, ...ranked.map((item) => item.id)])]
    let final: { output: string; model?: string; ok: boolean; error?: string; providerId: string } = {
      output: '', ok: false, error: 'No eligible provider could complete this run.', providerId: initialProvider.id
    }

    for (const providerId of candidateIds) {
      const provider = this.settings.providers.find((item) => item.id === providerId)
      const runtime = this.runtimes.get(providerId)
      if (!provider || !runtime || controller.signal.aborted) break
      if (providerId !== initialProvider.id && !rankProviders(routingTask, [{ ...provider, runtime }], this.routingOptions()).length) continue
      runtime.running += 1
      this.selectTaskProvider(task, provider.id)
      const started = Date.now()
      let output = ''
      let contextReported = false
      const runConfig = this.withModel(provider, task, useAdvice, subtask)
      const result = await runProvider(runConfig, {
        prompt, cwd: cwd ?? task.cwd, signal: controller.signal, ...(await this.activeRunProfile(task)), imagePaths,
        onOutput: (text) => { output += text; onText?.(text) },
        onModel: (model) => { task.model = model; this.emitSnapshot() },
        onActivity: (event) => { task.activity = [...(task.activity ?? []), event].slice(-100); recordFileChange(task, event); this.emitSnapshot() },
        onUsage: (usage) => { this.applyUsage(runtime, usage, task, task.model ?? runConfig.model) },
        onContext: (context) => { contextReported = true; this.applyContext(task, provider, context) },
        onSession: (session) => { this.applySession(runtime, session) },
        onSessionId: (sessionId) => { task.sessionId = sessionId; task.sessionProviderId = provider.id }
      })
      runtime.running = Math.max(0, runtime.running - 1)
      runtime.usage.tasks += 1
      runtime.usage.elapsedMs += Date.now() - started
      runtime.usage.estimatedInputTokens += estimateTokens(prompt)
      runtime.usage.estimatedOutputTokens += estimateTokens(result.output)
      this.applyConfiguredContext(provider, estimateTokens(prompt), task, contextReported)
      // Falls back to the model actually handed to the CLI (which itself
      // already resolved down to the provider's configured default) when the
      // CLI never reports its own model — the caller uses this to attribute
      // per-model outcomes correctly even for a silent CLI.
      final = { output: result.output || output, model: result.model ?? runConfig.model, ok: result.ok, error: result.error, providerId: provider.id }
      if (result.ok || controller.signal.aborted || result.failureKind === 'cancelled') return final

      const notice: ActivityEvent = { kind: 'notice', label: 'Automatic fallback', at: new Date().toISOString() }
      if (result.failureKind === 'quota') {
        runtime.cooldownUntil = new Date(Date.now() + this.settings.quotaCooldownMinutes * 60_000).toISOString()
        runtime.cooldownReason = result.error
        notice.detail = `${provider.name} reached its usage limit; trying another platform.`
      } else if (result.failureKind === 'unavailable') {
        runtime.available = false
        notice.detail = `${provider.name} became unavailable; trying another platform.`
      } else return final
      task.activity = [...(task.activity ?? []), notice].slice(-100)
      this.emitSnapshot()
    }
    return final
  }

  // Rank providers for a task and keep the explanation on the task, so the UI
  // can show why this agent won and what disqualified the others.
  private route(task: ProxyTask): ReturnType<typeof routeTask>['ranked'] {
    const { ranked, decision } = routeTask(task, this.snapshot().providers, this.routingOptions())
    task.routing = decision
    return ranked
  }

  private routingOptions(): RoutingOptions {
    return {
      learnFromOutcomes: this.settings.learnFromOutcomes !== false,
      advisorMode: this.settings.advisor?.mode ?? 'off',
      advisorMinConfidence: this.settings.advisor?.minConfidence ?? 0.5
    }
  }

  // `useAdvice: false` picks a provider on the same factors as no-advisor
  // routing — used for the orchestration synthesizer, which must not inherit
  // the parent task's complexity rating (see runOne).
  private pickProvider(task: ProxyTask, useAdvice: boolean = true): ProviderConfig | undefined {
    const routing = { ...task, orchestrated: false, advice: useAdvice ? task.advice : undefined }
    const ranked = rankProviders(routing, this.snapshot().providers, this.routingOptions())
    return this.settings.providers.find((item) => item.id === ranked[0]?.id)
  }

  private modelOwner(provider: ProviderConfig): ModelOwner {
    return { id: provider.id, kind: provider.kind, model: provider.model, models: this.runtimes.get(provider.id)?.models }
  }

  // Never hand a provider a model id belonging to another CLI: Codex fails the
  // whole run on `claude-opus-5` rather than ignoring it.
  //
  // `useAdvice: false` (subtask lanes and orchestration synthesis, via runOne)
  // skips the parent's advisor branch entirely — no read of task.advice, no
  // write of task.routedModel — so a plan-level "architectural" complexity
  // rating can never push every small subtask onto a frontier model. A
  // subtask with its OWN advice (see requestSubtaskAdvice) is the one
  // exception: `subtask` here routes model choice through that instead,
  // regardless of useAdvice, and never touches task.routedModel.
  private withModel(provider: ProviderConfig, task: ProxyTask, useAdvice: boolean = true, subtask?: SubTask): ProviderConfig {
    const model = resolveTaskModel(this.modelOwner(provider), task.modelOverride, task.modelOverrideProviderId, this.modelOwners())
    if (model !== provider.model) return { ...provider, model }
    if (subtask?.advice) {
      const routed = this.routedModelForSubtask(provider, subtask, task)
      return routed ? { ...provider, model: routed } : provider
    }
    if (!useAdvice) return provider
    const routed = this.routedModelFor(provider, task)
    return routed ? { ...provider, model: routed } : provider
  }

  // Model precedence per provider: user override (owner only, handled above) →
  // the advisor's pick for THIS provider, active mode only → provider default.
  // Never crosses providers: pickModel only ever chooses among this provider's
  // own discovered/known models. `task` here is always the real task the
  // caller is running (never a pseudo/routing-only copy), so this write is
  // always attributed to the provider that is actually about to run.
  private routedModelFor(provider: ProviderConfig, task: ProxyTask): string | undefined {
    if (this.settings.advisor?.mode !== 'active' || task.advice?.source !== 'jev') return undefined
    const runtime = this.runtimes.get(provider.id)
    const candidate = pickModel(provider, runtime?.models ?? [], task.advice, task.mode, this.modelOutcomeOptions(provider, task.type))
    if (!candidate || candidate === provider.model) return undefined
    task.routedModel = { providerId: provider.id, model: candidate, reason: `Jev: complexity ${task.advice.complexity?.toFixed(1) ?? '—'} suggests the ${tierFor(candidate, provider.kind)} tier` }
    return candidate
  }

  // Same precedence as routedModelFor, but sourced from the subtask's own
  // advice (active mode's per-subtask Jev call) rather than the parent
  // task's — the "later phase" routedModelFor's own comment used to point to.
  private routedModelForSubtask(provider: ProviderConfig, subtask: SubTask, task: ProxyTask): string | undefined {
    if (this.settings.advisor?.mode !== 'active' || subtask.advice?.source !== 'jev') return undefined
    const runtime = this.runtimes.get(provider.id)
    const candidate = pickModel(provider, runtime?.models ?? [], subtask.advice, task.mode, this.modelOutcomeOptions(provider, subtask.type))
    return candidate && candidate !== provider.model ? candidate : undefined
  }

  private modelOutcomeOptions(provider: ProviderConfig, taskType: TaskType): { taskType: TaskType; modelOutcomes?: Record<string, Partial<Record<TaskType, OutcomeStats>>>; learnFromOutcomes: boolean } {
    return { taskType, modelOutcomes: this.runtimes.get(provider.id)?.modelOutcomes, learnFromOutcomes: this.settings.learnFromOutcomes !== false }
  }

  // Say so in the transcript when the picked model could not travel with the task.
  private noteModelFallback(task: ProxyTask, provider: ProviderConfig, effective: ProviderConfig): void {
    if (!task.modelOverride || effective.model === task.modelOverride) return
    task.output += `\n\n[${provider.name} cannot run ${task.modelOverride}; using ${effective.model ?? 'its default model'}.]\n\n`
  }

  // Resolves both halves of a launch's control plane in one place: the
  // MCP-authenticated profile and this task's enabled skills. Always resolved
  // from task.cwd, never a per-lane worktree path — the worktree is a checkout
  // of the same tree so native discovery still finds it by name, while the
  // absolute paths this injects should point at the stable main checkout.
  private async activeRunProfile(task: ProxyTask): Promise<{ controlPlane: ControlPlaneProfile; skills: ResolvedSkill[] }> {
    const [controlPlane, skills] = await Promise.all([this.controlPlaneProfile(), this.resolveSkillsForCwd(task.cwd, task.skillIds)])
    return { controlPlane, skills }
  }

  private applyUsage(runtime: ProviderRuntime, usage: UsageSample, task?: ProxyTask, model?: string): void {
    runtime.usage.inputTokens += usage.inputTokens
    runtime.usage.outputTokens += usage.outputTokens
    runtime.usage.costUsd += usage.costUsd
    // Only Claude and OpenCode report cost. Without this flag a Codex-heavy day reads as
    // "$0.00 spent" rather than "this CLI does not report cost".
    if (usage.costUsd > 0) runtime.usage.costReported = true
    // Attribute the reported tokens to the model that produced them, so a day
    // can be broken down per model rather than only per CLI.
    const models = runtime.usage.models ?? (runtime.usage.models = {})
    const bucket = models[model?.trim() || 'unreported'] ??= { samples: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 }
    bucket.samples += 1
    bucket.inputTokens += usage.inputTokens
    bucket.outputTokens += usage.outputTokens
    bucket.costUsd += usage.costUsd
    // Record the CLI's real reported tokens on the task too, so per-task views
    // show actual usage instead of the crude character-count estimate.
    if (task) {
      task.usageInputTokens = (task.usageInputTokens ?? 0) + usage.inputTokens
      task.usageOutputTokens = (task.usageOutputTokens ?? 0) + usage.outputTokens
      task.usageCostUsd = (task.usageCostUsd ?? 0) + usage.costUsd
    }
    this.emitSnapshot()
  }

  private applyContext(task: ProxyTask, provider: ProviderConfig, context: ContextSample): void {
    task.contextTokens = Math.max(0, context.tokens)
    const window = context.window ?? provider.contextWindow
    if (window) task.contextWindow = window
    // The occupancy is real, but when the CLI does not report its own window we
    // fall back to the configured/known one — mark that pairing as an estimate.
    task.contextSource = context.window ? 'reported' : 'estimated'
    this.emitSnapshot()
  }

  private applySession(runtime: ProviderRuntime, session: SessionInfo): void {
    const windows = runtime.sessions ?? (runtime.session ? [runtime.session] : [])
    runtime.sessions = mergeSessionWindows(windows, session)
    runtime.session = undefined
    this.emitSnapshot()
  }

  private selectTaskProvider(task: ProxyTask, providerId: string): void {
    // Failover can land on a provider other than the router's first choice.
    if (task.routing) task.routing.chosenProviderId = providerId
    if (task.selectedProviderId && task.selectedProviderId !== providerId) {
      task.contextTokens = undefined
      task.contextWindow = undefined
      task.contextSource = undefined
    }
    task.selectedProviderId = providerId
  }

  private applyConfiguredContext(provider: ProviderConfig, usedTokens: number, task: ProxyTask | undefined, contextReported: boolean): void {
    if (task && provider.contextWindow && !contextReported) {
      task.contextTokens = usedTokens
      task.contextWindow = provider.contextWindow
      task.contextSource = 'estimated'
    }
  }

  // Prepend Frontier's persistent memory as context for a fresh task.
  private promptWithMemory(prompt: string): string {
    const memory = this.settings.memory?.trim()
    return memory ? `[Frontier memory — persistent context you should use]\n${memory}\n\n[Task]\n${prompt}` : prompt
  }

  private messageWithContext(message: string, cwd: string, items: ChatContextItem[]): string {
    const context = contextPrompt(cwd, items)
    return context ? `${message}\n\n${context}` : message
  }

  private imagePaths(items: ChatContextItem[]): string[] {
    return items.filter((item) => item.kind === 'image').map((item) => item.path)
  }

  private finishTask(task: ProxyTask, status: ProxyTask['status'], error?: string): void {
    task.status = status
    task.error = error
    task.finishedAt = new Date().toISOString()
  }

  private findTask(taskId: string): ProxyTask {
    const task = this.tasks.find((item) => item.id === taskId)
    if (!task) throw new Error(`Unknown task: ${taskId}`)
    return task
  }

  private async assertDirectory(cwd: string): Promise<void> {
    try {
      const directory = await stat(cwd)
      if (!directory.isDirectory()) throw new Error('not a directory')
    } catch {
      throw new Error(`The working directory does not exist or cannot be accessed: ${cwd}`)
    }
  }

  // A finished day moves into history instead of being dropped, so the Usage
  // view can chart a trend. Empty days are not kept: they say nothing and would
  // pad the chart with zeroes for every provider the user never enabled.
  private rollUsageDays(): void {
    const current = today()
    for (const runtime of this.runtimes.values()) {
      if (runtime.usage.date === current) continue
      if (runtime.usage.tasks) runtime.history = [...(runtime.history ?? []), runtime.usage].slice(-USAGE_HISTORY_DAYS)
      runtime.usage = blankUsage()
    }
  }

  // Which agent produced a branch, and how its checks went. Task subtasks and
  // bench lanes carry the routing type; workspace turns contribute verification
  // only, since a turn is addressed to a participant rather than routed.
  private branchRecords(): Map<string, { providerId?: string; type?: TaskType; model?: string; verification?: VerificationReport }> {
    const records = new Map<string, { providerId?: string; type?: TaskType; model?: string; verification?: VerificationReport }>()
    for (const task of this.tasks) {
      for (const subtask of task.subtasks ?? []) {
        if (subtask.branch) records.set(branchKey(task.cwd, subtask.branch), { providerId: subtask.providerId, type: subtask.type, model: subtask.model, verification: subtask.verification })
      }
    }
    for (const workspace of this.workspaces) {
      for (const turn of workspace.turns) {
        if (turn.branch) records.set(branchKey(workspace.cwd, turn.branch), { providerId: turn.providerId, verification: turn.verification, model: turn.model })
      }
    }
    return records
  }

  // Keyed by the model that actually ran (task.model / the subtask's own
  // model, as reported by the CLI, already resolved by the caller down to the
  // model handed to it and then the provider's configured default) when
  // known, in addition to the provider-wide figure every outcome always
  // updates. `model` undefined records the provider level only.
  private recordOutcome(providerId: string | undefined, type: TaskType, patch: Partial<OutcomeStats>, model?: string): void {
    const runtime = providerId ? this.runtimes.get(providerId) : undefined
    if (!runtime) return
    const outcomes = runtime.outcomes ?? (runtime.outcomes = {})
    const stats = outcomes[type] ?? (outcomes[type] = blankOutcome())
    for (const [key, value] of Object.entries(patch)) stats[key as keyof OutcomeStats] += value ?? 0
    if (!model) return
    const modelOutcomes = runtime.modelOutcomes ?? (runtime.modelOutcomes = {})
    const byType = modelOutcomes[model] ?? (modelOutcomes[model] = {})
    const modelStats = byType[type] ?? (byType[type] = blankOutcome())
    for (const [key, value] of Object.entries(patch)) modelStats[key as keyof OutcomeStats] += value ?? 0
  }

  // A run that finished on its own is a data point; one the user cancelled is not
  // a verdict on the agent, so it is never counted.
  private recordRunOutcome(providerId: string | undefined, type: TaskType, status: ProxyTask['status'], verification?: VerificationReport, model?: string): void {
    if (status === 'cancelled') return
    this.recordOutcome(providerId, type, {
      runs: 1,
      completed: status === 'completed' ? 1 : 0,
      verified: verification?.ran && verification.ok ? 1 : 0,
      verifyFailed: verification?.ran && !verification.ok ? 1 : 0
    }, model)
  }

  // Run the repo's own checks against a finished lane's worktree and measure what
  // its branch actually contains. Only called once a lane has committed: verifying
  // a run that changed nothing says nothing about the agent, and the repo's test
  // suite is far too slow to run for a read-only answer.
  private async verifyCommitted(cwd: string, workdir: string, branch: string, signal: AbortSignal): Promise<{ verification?: VerificationReport; files: number; additions: number; deletions: number }> {
    const verification = await verifyWorktree(workdir, { ...this.settings.verification, signal }).catch(() => undefined)
    const stats = await branchChangeStats(cwd, branch).catch(() => ({ files: 0, additions: 0, deletions: 0 }))
    return { verification, ...stats }
  }

  private notifyFinished(task: ProxyTask): void {
    if (task.status === 'completed' || task.status === 'failed') this.emit('task-finished', structuredClone(task))
  }

  private async persistAndEmit(): Promise<void> {
    const providerRuntime = Object.fromEntries([...this.runtimes].map(([providerId, runtime]) => [providerId, {
      usage: runtime.usage,
      history: runtime.history,
      outcomes: runtime.outcomes,
      modelOutcomes: runtime.modelOutcomes,
      sessions: runtime.sessions ?? (runtime.session ? [runtime.session] : undefined)
    }]))
    await this.store.save({ settings: this.settings, tasks: this.tasks.slice(0, 200), providerRuntime, workspaces: this.workspaces })
    this.emitSnapshot({ immediate: true })
  }

  // Coalesced by default: a streamed run calls this per token, and each call
  // clones every task and workspace. State-changing paths pass `immediate` so a
  // finished task, a settings edit, or a persist is never left waiting behind
  // the timer.
  private emitSnapshot(options: { immediate?: boolean } = {}): void {
    const elapsed = Date.now() - this.lastSnapshotAt
    if (options.immediate || elapsed >= SNAPSHOT_INTERVAL_MS) {
      if (this.snapshotTimer) { clearTimeout(this.snapshotTimer); this.snapshotTimer = undefined }
      this.lastSnapshotAt = Date.now()
      this.emit('snapshot', this.snapshot())
      return
    }
    if (this.snapshotTimer) return
    this.snapshotTimer = setTimeout(() => {
      this.snapshotTimer = undefined
      this.lastSnapshotAt = Date.now()
      this.emit('snapshot', this.snapshot())
    }, SNAPSHOT_INTERVAL_MS - elapsed)
    // Never hold the process open for a snapshot.
    this.snapshotTimer.unref?.()
  }
}
