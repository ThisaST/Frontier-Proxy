// @vitest-environment happy-dom
import { beforeAll, describe, expect, it } from 'vitest'
import page from '../src/renderer/index.html?raw'
import { freshDefaults } from '../src/shared/defaults'
import type { AppSnapshot, CreateTaskInput, SkillCatalog } from '../src/shared/types'
import type { TaskForm } from '../src/renderer/src/task-form'

const skill = (id: string): SkillCatalog['skills'][number] => ({ id, name: id, description: '', sources: [] })
let form: TaskForm
let sent: CreateTaskInput | undefined
const value = (id: string): string => (document.getElementById(id) as HTMLInputElement).value
const input = (extra: Partial<CreateTaskInput>): CreateTaskInput => ({ prompt: 'Saved prompt', cwd: '/repo', mode: 'balanced', ...extra })

beforeAll(async () => {
  // happy-dom leaves the `Option` constructor out of the globals.
  Object.assign(globalThis, { Option: function (label: string, value: string) { const option = document.createElement('option'); option.text = label; option.value = value; return option } })
  document.body.innerHTML = page.split(/<body[^>]*>/)[1].split('</body>')[0].replace(/<script[\s\S]*?<\/script>/g, '')
  const settings = freshDefaults()
  const providers = settings.providers.map((provider) => ({ ...provider, runtime: { available: true, running: 0, models: ['shared-model'] } }))
  ;(window as unknown as { frontier: unknown }).frontier = {
    listSkills: async () => ({ skills: [skill('a'), skill('b')], roots: [] }),
    createTask: async (next: CreateTaskInput) => { sent = next; return { id: 't' } }
  }
  const { setSnapshot } = await import('../src/renderer/src/state')
  setSnapshot({ settings, providers, tasks: [] } as unknown as AppSnapshot)
  const { createTaskForm } = await import('../src/renderer/src/task-form')
  form = createTaskForm({ root: '#compose-root', promptInput: 'compose-prompt', singleOptions: 'compose-single-options', benchOptions: 'compose-bench-options', benchProviders: 'compose-bench-providers', modelField: 'compose-model-field', modelSelect: 'compose-model-select', modelCustom: 'compose-model', routingModeSelect: 'compose-routing-mode', providerOverrideSelect: 'compose-provider-override', skillsSummary: 'compose-skills-summary', skillsList: 'compose-skills-list' })
  form.init()
})

describe('form.apply', () => {
  it('picks the model option owned by the saved agent', async () => {
    await form.apply(input({ mode: 'quality', model: 'shared-model', modelProviderId: 'claude' }))
    expect(value('compose-prompt')).toBe('Saved prompt')
    expect(value('compose-routing-mode')).toBe('quality')
    expect(form.selectedModel()).toBe('shared-model')
    expect(form.selectedModelProvider()).toBe('claude')
    // A rebuild of the options must not move the choice to another agent.
    form.renderProviderOptions()
    expect(form.selectedModelProvider()).toBe('claude')
  })

  it('falls back to the custom field for an id no longer listed, keeping its owner', async () => {
    await form.apply(input({ model: 'retired-model', modelProviderId: 'codex' }))
    expect(value('compose-model-select')).toBe('__custom__')
    expect(form.selectedModel()).toBe('retired-model')
    expect(form.selectedModelProvider()).toBe('codex')
  })

  it('ticks the compared agents', async () => {
    await form.apply(input({ benchProviderIds: ['codex', 'claude'] }))
    expect(form.runMode()).toBe('bench')
    expect(form.selectedBenchProviders().sort()).toEqual(['claude', 'codex'])
  })

  it('applies saved skills once the catalog arrives and submits them as chosen', async () => {
    await form.apply(input({ skillIds: ['b'] }))
    expect(document.getElementById('compose-skills-summary')!.textContent).toBe('1 of 2 enabled')
    await form.submit('/repo')
    expect(sent?.skillIds).toEqual(['b'])
  })

  it('leaves the default skills when the template saved none', async () => {
    await form.apply(input({}))
    await form.submit('/repo')
    expect(sent?.skillIds).toBeUndefined()
  })
})
