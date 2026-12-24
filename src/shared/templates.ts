// Task templates ("recipes"): the shape of a run, saved so it can be started again. Pure, shared by
// the engine and the renderer. A template records what the user chose, never what routing decided,
// so an Automatic run stays Automatic.
import type { CreateTaskInput, ProviderConfig, ProxyTask, TaskTemplate, TemplateRunMode } from './types'

export const MAX_TEMPLATES = 100
export const MAX_TEMPLATE_NAME = 80
const DEFAULT_NAME_LENGTH = 60

export function templateFromTask(task: ProxyTask, name: string, id: string, now: string): TaskTemplate {
  // A follow-up clears `orchestrated`, so the stage is what remembers how the first turn ran.
  const runMode: TemplateRunMode = task.bench ? 'bench' : task.orchestrated || task.orchestrationStage ? 'orchestrate' : 'single'
  const benchIds = task.bench ? [...new Set((task.subtasks ?? []).flatMap((lane) => lane.providerId ? [lane.providerId] : []))] : undefined
  return {
    id, name, createdAt: now,
    prompt: task.prompt,
    cwd: task.cwd,
    runMode,
    mode: task.mode,
    preferredProviderId: task.preferredProviderId,
    model: task.modelOverride,
    modelProviderId: task.modelOverride ? task.modelOverrideProviderId : undefined,
    benchProviderIds: benchIds,
    skillIds: task.skillIds ? [...task.skillIds] : undefined
  }
}

export function templateToInput(template: TaskTemplate): CreateTaskInput {
  return {
    prompt: template.prompt,
    cwd: template.cwd,
    mode: template.mode,
    preferredProviderId: template.preferredProviderId,
    model: template.model,
    modelProviderId: template.modelProviderId,
    orchestrate: template.runMode === 'orchestrate',
    benchProviderIds: template.runMode === 'bench' ? [...(template.benchProviderIds ?? [])] : undefined,
    skillIds: template.skillIds ? [...template.skillIds] : undefined
  }
}

// Why the template can no longer run as saved. Nothing is ever substituted for a missing agent.
export function templateProblem(template: TaskTemplate, providers: readonly ProviderConfig[]): string | undefined {
  const used: Array<[string | undefined, string]> = [
    [template.preferredProviderId, 'The agent this template uses'],
    ...(template.benchProviderIds ?? []).map((id): [string, string] => [id, 'An agent this template compares']),
    [template.modelProviderId, "The agent this template's model belongs to"]
  ]
  for (const [id, subject] of used) {
    if (!id) continue
    const provider = providers.find((item) => item.id === id)
    if (!provider) return `${subject} has been removed.`
    if (!provider.enabled) return `${provider.name} is turned off, so this template cannot run as saved.`
  }
  return undefined
}

export function defaultTemplateName(prompt: string): string {
  const line = (prompt.trim().split('\n')[0] ?? '').replace(/\s+/g, ' ').trim()
  if (line.length <= DEFAULT_NAME_LENGTH) return line || 'Untitled template'
  const head = line.slice(0, DEFAULT_NAME_LENGTH + 1)
  const space = head.lastIndexOf(' ')
  return head.slice(0, space > 0 ? space : DEFAULT_NAME_LENGTH).trimEnd()
}

const RUN_MODE_NAMES: Record<TemplateRunMode, string> = { single: 'One agent', orchestrate: 'Split & delegate', bench: 'Compare' }
const POLICY_NAMES: Record<string, string> = { quality: 'Quality first', saver: 'Token saver' }

export function describeTemplate(template: TaskTemplate, providers: readonly ProviderConfig[]): string {
  const name = (id: string): string => providers.find((item) => item.id === id)?.name ?? 'a removed agent'
  const bench = template.runMode === 'bench'
  const agents = bench ? (template.benchProviderIds ?? []).map(name).join(', ') : template.preferredProviderId ? name(template.preferredProviderId) : 'Automatic'
  const folder = template.cwd.split(/[\\/]/).filter(Boolean).pop() ?? template.cwd
  return [RUN_MODE_NAMES[template.runMode], agents, bench ? undefined : template.model, bench ? undefined : POLICY_NAMES[template.mode], folder].filter(Boolean).join(' · ')
}
