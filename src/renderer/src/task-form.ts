// The task-creation form logic — run mode, bench picker, per-task skills
// selector, model picker, and the create-task submit flow. Since P4 there is one
// composer (Tasks' compose state, views/compose.ts) and so one instance; the ids
// stay injectable so the form carries no knowledge of the page around it.
import type { CreateTaskInput, ProxyTask, SkillCatalog } from '../../shared/types'
import { byId, element, emptyState } from './ui/dom'
import { initRadioGroup, syncRadioGroupTabIndex } from './ui/segmented'
import { messageContext, composerDraft, clearComposerDraft, attachmentPreviewCache } from './composer'
import { persistControlPlaneDraft } from './views/control'
import { snapshot } from './state'

export type RunMode = 'single' | 'orchestrate' | 'bench'

export interface TaskFormIds {
  // Scopes the `.run-mode` buttons this instance owns, so no other run-mode
  // control on the page (the participant editor's) is picked up by accident.
  root: string
  promptInput: string
  singleOptions?: string
  benchOptions?: string
  benchProviders?: string
  modelField?: string
  modelSelect: string
  modelCustom: string
  routingModeSelect: string
  providerOverrideSelect: string
  skillsSummary?: string
  skillsList?: string
  // Told after every run-mode change (click, arrow key, or setRunMode).
  onRunModeChange?(mode: RunMode): void
}

export interface TaskForm {
  init(): void
  runMode(): RunMode
  setRunMode(mode: RunMode): void
  renderProviderOptions(): void
  renderModelOptions(): void
  renderBenchProviders(): void
  selectedBenchProviders(): string[]
  selectedModel(): string | undefined
  selectedModelProvider(): string | undefined
  loadSkills(cwd: string): Promise<void>
  scheduleSkillsLoad(cwd: string): void
  resetSkills(): void
  reset(): void
  // Fills the form from a saved run without starting it. Resolves once the skills catalog of
  // input.cwd has been read and the saved selection applied.
  apply(input: CreateTaskInput): Promise<void>
  submit(cwd: string): Promise<ProxyTask>
}

export function createTaskForm(ids: TaskFormIds): TaskForm {
  let runMode: RunMode = 'single'
  let taskSkillsCatalog: SkillCatalog | undefined
  let taskSkillsSelection = new Set<string>()
  let taskSkillsTouched = false
  let taskSkillsDebounce: number | undefined
  let taskSkillsRequest = 0
  // A saved selection waiting for its project's catalog; `ids` undefined means the default.
  let pendingSkills: { cwd: string; ids?: string[] } | undefined

  function defaultTaskSkillsSelection(catalog: SkillCatalog): Set<string> {
    const disabled = new Set(snapshot.settings.skills.disabledIds)
    return new Set(catalog.skills.filter((skill) => !disabled.has(skill.id)).map((skill) => skill.id))
  }

  function updateTaskSkillsSummary(): void {
    if (!ids.skillsSummary) return
    const enabled = taskSkillsCatalog?.skills.filter((skill) => taskSkillsSelection.has(skill.id)).length ?? 0
    const count = !taskSkillsCatalog ? 'Not scanned yet' : taskSkillsCatalog.skills.length ? `${enabled} of ${taskSkillsCatalog.skills.length} enabled` : 'None found'
    byId(ids.skillsSummary).textContent = `${count}${runMode === 'bench' && taskSkillsCatalog?.skills.length ? ' · every lane' : ''}`
  }

  function renderTaskSkillsField(): void {
    if (!ids.skillsList) return
    const list = byId(ids.skillsList)
    updateTaskSkillsSummary()
    if (!taskSkillsCatalog) { list.replaceChildren(emptyState('No skills scanned yet', 'Choose a project to see the skills Frontier found.')); return }
    if (!taskSkillsCatalog.skills.length) { list.replaceChildren(emptyState('No skills found', 'No SKILL.md folders were found for this project.')); return }
    list.replaceChildren(...taskSkillsCatalog.skills.map((skill) => {
      const label = document.createElement('label'); label.className = 'task-skill-item'
      const input = document.createElement('input'); input.type = 'checkbox'; input.checked = taskSkillsSelection.has(skill.id)
      input.addEventListener('change', () => {
        taskSkillsTouched = true
        if (input.checked) taskSkillsSelection.add(skill.id); else taskSkillsSelection.delete(skill.id)
        // Only the count changed — repainting the list would drop focus mid-toggle.
        updateTaskSkillsSummary()
      })
      const body = element('span', 'task-skill-body')
      body.append(element('strong', undefined, skill.name), element('small', undefined, skill.description || 'No description provided.'))
      label.append(input, body)
      return label
    }))
  }

  function resetTaskSkillsState(): void {
    window.clearTimeout(taskSkillsDebounce)
    taskSkillsRequest += 1
    pendingSkills = undefined
    taskSkillsCatalog = undefined
    taskSkillsSelection = new Set()
    taskSkillsTouched = false
    renderTaskSkillsField()
  }

  // A new cwd means a different catalog, so the pre-check set is recomputed and
  // any prior touch no longer applies to skills that may not even exist here.
  async function loadTaskSkills(cwd: string): Promise<void> {
    const trimmed = cwd.trim()
    if (!trimmed) { resetTaskSkillsState(); return }
    const request = ++taskSkillsRequest
    if (pendingSkills && pendingSkills.cwd !== cwd) pendingSkills = undefined
    try {
      const catalog = await window.frontier.listSkills(trimmed)
      if (request !== taskSkillsRequest) return // a later load owns the field
      const saved = pendingSkills?.ids
      pendingSkills = undefined
      taskSkillsCatalog = catalog
      taskSkillsSelection = saved ? new Set(saved) : defaultTaskSkillsSelection(catalog)
      taskSkillsTouched = Boolean(saved)
    } catch {
      // A path that doesn't resolve yet is normal mid-typing; leave the field as-is.
      return
    }
    renderTaskSkillsField()
  }

  function scheduleTaskSkillsLoad(cwd: string): void {
    window.clearTimeout(taskSkillsDebounce)
    taskSkillsDebounce = window.setTimeout(() => void loadTaskSkills(cwd), 300)
  }

  function renderBenchProviders(ticked?: string[]): void {
    if (!ids.benchProviders) return
    const container = byId(ids.benchProviders)
    const eligible = snapshot.providers.filter((provider) => provider.enabled && provider.runtime.available)
    // A live snapshot re-renders this list; the ticks the user already made survive it.
    const checked = new Set(ticked ?? selectedBenchProviders())
    if (eligible.length < 2) {
      container.replaceChildren(element('p', 'field-help', 'At least two installed, signed-in agents are needed for a comparison.'))
      return
    }
    container.replaceChildren(...eligible.map((provider) => {
      const label = document.createElement('label'); label.className = 'bench-provider'
      const input = document.createElement('input'); input.type = 'checkbox'; input.value = provider.id; input.checked = checked.has(provider.id)
      const body = element('span', 'bench-provider-body')
      body.append(element('strong', undefined, provider.name), element('small', undefined, provider.model ?? provider.kind))
      label.append(input, body)
      return label
    }))
  }

  function selectedBenchProviders(): string[] {
    if (!ids.benchProviders) return []
    return [...byId(ids.benchProviders).querySelectorAll<HTMLInputElement>('input:checked')].map((input) => input.value)
  }

  function setRunMode(mode: RunMode): void {
    runMode = mode
    document.querySelectorAll<HTMLElement>(`${ids.root} .run-mode`).forEach((button) => {
      const active = button.dataset.runMode === mode
      button.classList.toggle('active', active)
      button.setAttribute('aria-checked', String(active))
    })
    document.querySelectorAll<HTMLElement>(`${ids.root} .run-modes`).forEach(syncRadioGroupTabIndex)
    if (ids.singleOptions) byId(ids.singleOptions).hidden = mode === 'bench'
    if (ids.benchOptions) byId(ids.benchOptions).hidden = mode !== 'bench'
    if (ids.modelField) byId(ids.modelField).hidden = mode === 'bench'
    if (mode === 'bench') renderBenchProviders()
    // The skills catalog belongs to the project, not the run mode, so a mode change keeps it
    // (and any ticks already made); only the summary's "every lane" note changes.
    updateTaskSkillsSummary()
    ids.onRunModeChange?.(mode)
  }

  function renderProviderOptions(): void {
    const select = byId<HTMLSelectElement>(ids.providerOverrideSelect)
    const current = select.value
    select.replaceChildren(new Option('Automatic', ''), ...snapshot.providers.filter((provider) => provider.enabled).map((provider) => new Option(provider.name, provider.id)))
    select.value = current
    renderModelOptions()
  }

  // Populate the model dropdown from discovered/known models, scoped to the chosen
  // agent (or grouped by agent under Automatic).
  function renderModelOptions(): void {
    const select = byId<HTMLSelectElement>(ids.modelSelect)
    const custom = byId<HTMLInputElement>(ids.modelCustom)
    const current = select.value
    const currentOwner = select.selectedOptions[0]?.dataset.providerId
    const overrideId = byId<HTMLSelectElement>(ids.providerOverrideSelect).value
    const providers = snapshot.providers.filter((provider) => provider.enabled && (!overrideId || provider.id === overrideId))
    const groups = providers
      .map((provider) => ({ id: provider.id, name: provider.name, models: provider.runtime.models ?? [] }))
      .filter((group) => group.models.length)
      .map((group) => {
        const node = document.createElement('optgroup'); node.label = group.name
        // The owning agent travels with the id: model ids are CLI-specific, so the
        // main process must not hand this one to a different agent on failover.
        for (const model of group.models) {
          const option = new Option(model, model)
          option.dataset.providerId = group.id
          node.append(option)
        }
        return node
      })
    select.replaceChildren(new Option('Provider default', ''), ...groups, new Option('Custom model…', '__custom__'))
    const values = new Set(['', '__custom__', ...groups.flatMap((group) => [...group.children].map((option) => (option as HTMLOptionElement).value))])
    select.value = values.has(current) ? current : ''
    // The same id can be listed under two agents; keep the one it was picked from.
    if (select.value) selectListedModel(current, currentOwner)
    custom.hidden = select.value !== '__custom__'
  }

  function selectListedModel(model: string, owner: string | undefined): boolean {
    const option = [...byId<HTMLSelectElement>(ids.modelSelect).querySelectorAll<HTMLOptionElement>('optgroup option')]
      .find((item) => item.value === model && item.dataset.providerId === owner)
    if (option) option.selected = true
    return Boolean(option)
  }

  function selectedModel(): string | undefined {
    const choice = byId<HTMLSelectElement>(ids.modelSelect).value
    if (choice === '__custom__') return byId<HTMLInputElement>(ids.modelCustom).value.trim() || undefined
    return choice || undefined
  }

  // The agent a listed model was picked from; a typed custom id belongs to the
  // chosen agent, or to nobody in particular under Automatic.
  function selectedModelProvider(): string | undefined {
    const select = byId<HTMLSelectElement>(ids.modelSelect)
    // A custom id filled by apply() keeps its owner until it is retyped.
    if (select.value === '__custom__') return byId<HTMLSelectElement>(ids.providerOverrideSelect).value || byId(ids.modelCustom).dataset.providerId || undefined
    return select.selectedOptions[0]?.dataset.providerId || undefined
  }

  function reset(): void {
    byId<HTMLTextAreaElement>(ids.promptInput).value = ''
    byId<HTMLSelectElement>(ids.modelSelect).value = ''
    byId<HTMLInputElement>(ids.modelCustom).value = ''
    byId<HTMLInputElement>(ids.modelCustom).hidden = true
    delete byId(ids.modelCustom).dataset.providerId
    pendingSkills = undefined
    clearComposerDraft(ids.promptInput)
    setRunMode('single')
  }

  async function apply(input: CreateTaskInput): Promise<void> {
    const mode: RunMode = input.benchProviderIds?.length ? 'bench' : input.orchestrate ? 'orchestrate' : 'single'
    byId<HTMLTextAreaElement>(ids.promptInput).value = input.prompt
    clearComposerDraft(ids.promptInput)
    byId<HTMLSelectElement>(ids.routingModeSelect).value = input.mode
    renderProviderOptions()
    const provider = byId<HTMLSelectElement>(ids.providerOverrideSelect)
    provider.value = input.preferredProviderId ?? ''
    if (provider.selectedIndex < 0) provider.value = '' // the saved agent is gone or turned off
    renderModelOptions()
    const select = byId<HTMLSelectElement>(ids.modelSelect)
    const custom = byId<HTMLInputElement>(ids.modelCustom)
    custom.value = ''
    delete custom.dataset.providerId
    select.value = ''
    if (input.model && !selectListedModel(input.model, input.modelProviderId)) {
      select.value = '__custom__'
      custom.value = input.model
      if (input.modelProviderId) custom.dataset.providerId = input.modelProviderId
    }
    custom.hidden = select.value !== '__custom__'
    setRunMode(mode)
    renderBenchProviders(input.benchProviderIds ?? [])
    pendingSkills = { cwd: input.cwd, ids: input.skillIds }
    await loadTaskSkills(input.cwd)
  }

  async function submit(cwd: string): Promise<ProxyTask> {
    const benchIds = runMode === 'bench' ? selectedBenchProviders() : undefined
    if (runMode === 'bench' && (benchIds?.length ?? 0) < 2) throw new Error('Choose at least two agents to compare.')
    await persistControlPlaneDraft()
    const prompt = byId<HTMLTextAreaElement>(ids.promptInput).value
    const task = await window.frontier.createTask({
      prompt,
      cwd,
      mode: byId<HTMLSelectElement>(ids.routingModeSelect).value as CreateTaskInput['mode'],
      preferredProviderId: runMode === 'single' ? byId<HTMLSelectElement>(ids.providerOverrideSelect).value || undefined : undefined,
      model: runMode === 'bench' ? undefined : selectedModel(),
      modelProviderId: runMode === 'bench' ? undefined : selectedModelProvider(),
      orchestrate: runMode === 'orchestrate',
      benchProviderIds: benchIds,
      attachments: messageContext(ids.promptInput, prompt),
      // Started before the catalog arrived: the saved selection still counts.
      skillIds: pendingSkills?.cwd === cwd ? pendingSkills.ids : taskSkillsTouched ? [...taskSkillsSelection] : undefined
    })
    for (const item of composerDraft(ids.promptInput).items) {
      const preview = composerDraft(ids.promptInput).previews.get(item.id)
      if (preview) attachmentPreviewCache.set(`${task.id}:${item.id}`, preview)
    }
    reset()
    return task
  }

  function init(): void {
    document.querySelectorAll<HTMLElement>(`${ids.root} .run-mode`).forEach((button) => button.addEventListener('click', () => setRunMode((button.dataset.runMode as RunMode) ?? 'single')))
    document.querySelectorAll<HTMLElement>(`${ids.root} .run-modes`).forEach((group) =>
      initRadioGroup(group, (option) => setRunMode((option.dataset.runMode as RunMode) ?? 'single')))
    byId<HTMLSelectElement>(ids.providerOverrideSelect).addEventListener('change', renderModelOptions)
    byId<HTMLSelectElement>(ids.modelSelect).addEventListener('change', () => {
      const custom = byId<HTMLInputElement>(ids.modelCustom)
      custom.hidden = byId<HTMLSelectElement>(ids.modelSelect).value !== '__custom__'
      if (!custom.hidden) custom.focus()
    })
    byId(ids.modelCustom).addEventListener('input', () => { delete byId(ids.modelCustom).dataset.providerId })
  }

  return {
    init,
    runMode: () => runMode,
    setRunMode,
    renderProviderOptions,
    renderModelOptions,
    renderBenchProviders,
    selectedBenchProviders,
    selectedModel,
    selectedModelProvider,
    loadSkills: loadTaskSkills,
    scheduleSkillsLoad: scheduleTaskSkillsLoad,
    resetSkills: resetTaskSkillsState,
    reset,
    apply,
    submit
  }
}
