import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { OrchestrationEngine } from '../src/main/engine'
import { JsonStore } from '../src/main/store'
import { freshDefaults } from '../src/shared/defaults'
import { defaultTemplateName, describeTemplate, templateFromTask, templateProblem, templateToInput } from '../src/shared/templates'
import type { ProviderConfig, ProxyTask, TaskTemplate } from '../src/shared/types'
import { noopHydrate } from './test-helpers'

function provider(id: string, name = id): ProviderConfig {
  return { id, name, kind: 'custom', enabled: true, executable: process.execPath, args: ['-e', 'process.stdin.pipe(process.stdout)'], priority: 50, maxConcurrent: 1, capabilities: ['coding', 'debugging', 'review', 'planning', 'documentation', 'general'] }
}

function task(extra: Partial<ProxyTask> = {}): ProxyTask {
  return { id: 't', prompt: 'Fix the import', cwd: '/repos/todo-api', mode: 'balanced', type: 'coding', status: 'completed', createdAt: '2026-01-01T00:00:00.000Z', output: '', attempts: [], estimatedInputTokens: 0, estimatedOutputTokens: 0, ...extra }
}
const from = (extra: Partial<ProxyTask> = {}): TaskTemplate => templateFromTask(task(extra), 'Name', 'id', 'now')

describe('templateFromTask and templateToInput', () => {
  it('keeps an automatic run automatic, whatever routing picked', () => {
    const template = from({ selectedProviderId: 'claude', continuationProviderId: 'codex', model: 'claude-sonnet-5', routedModel: { providerId: 'claude', model: 'claude-sonnet-5', reason: 'x' } })
    expect(template.preferredProviderId).toBeUndefined()
    expect(template.model).toBeUndefined()
    expect(templateToInput(template)).toEqual({ prompt: 'Fix the import', cwd: '/repos/todo-api', mode: 'balanced', preferredProviderId: undefined, model: undefined, modelProviderId: undefined, orchestrate: false, benchProviderIds: undefined, skillIds: undefined })
  })

  it('round trips a comparison', () => {
    const lane = (providerId: string): NonNullable<ProxyTask['subtasks']>[number] => ({ id: providerId, title: providerId, prompt: 'p', type: 'coding', status: 'completed', output: '', providerId })
    const template = from({ bench: true, subtasks: [lane('a'), lane('b')] })
    expect(template.runMode).toBe('bench')
    expect(templateToInput(template)).toMatchObject({ benchProviderIds: ['a', 'b'], orchestrate: false })
  })

  it('remembers split & delegate, even after a follow-up cleared the flag', () => {
    expect(from({ orchestrated: true }).runMode).toBe('orchestrate')
    expect(from({ orchestrated: false, orchestrationStage: 'done' }).runMode).toBe('orchestrate')
    expect(templateToInput(from({ orchestrated: true })).orchestrate).toBe(true)
  })

  it('round trips the model with its owner, the agent, policy and skills', () => {
    const template = from({ preferredProviderId: 'codex', modelOverride: 'gpt-5', modelOverrideProviderId: 'codex', mode: 'saver', skillIds: ['docs'] })
    expect(templateToInput(template)).toMatchObject({ preferredProviderId: 'codex', model: 'gpt-5', modelProviderId: 'codex', mode: 'saver', skillIds: ['docs'] })
  })

  it('uses the first prompt, not follow-ups, and saves no attachments', () => {
    const template = from({ turns: [{ id: 'u', role: 'user', content: 'Fix the import', attachments: [{ id: 'i', kind: 'image', name: 'a.png', path: '/a.png' }], at: 'now' }, { id: 'f', role: 'user', content: 'and more', at: 'now' }] })
    expect(template.prompt).toBe('Fix the import')
    expect(templateToInput(template).attachments).toBeUndefined()
  })
})

describe('templateProblem', () => {
  const providers = [provider('a', 'Alpha'), { ...provider('b', 'Beta'), enabled: false }]
  it('is silent while every saved agent is there', () => {
    expect(templateProblem(from(), [])).toBeUndefined()
    expect(templateProblem(from({ preferredProviderId: 'a' }), providers)).toBeUndefined()
  })
  it('names a removed or disabled agent', () => {
    expect(templateProblem(from({ preferredProviderId: 'gone' }), providers)).toBe('The agent this template uses has been removed.')
    expect(templateProblem(from({ preferredProviderId: 'b' }), providers)).toContain('Beta is turned off')
    expect(templateProblem({ ...from(), runMode: 'bench', benchProviderIds: ['a', 'gone'] }, providers)).toBe('An agent this template compares has been removed.')
    expect(templateProblem(from({ modelOverride: 'm', modelOverrideProviderId: 'gone' }), providers)).toContain('model belongs to')
  })
})

describe('names and descriptions', () => {
  it('takes the first line, collapses whitespace and cuts between words', () => {
    expect(defaultTemplateName('  Fix   the\timport \nmore detail')).toBe('Fix the import')
    const cut = defaultTemplateName('Add refresh token rotation to the auth service and cover it with tests please')
    expect(cut).toBe('Add refresh token rotation to the auth service and cover it')
    expect(cut.length).toBeLessThanOrEqual(60)
    expect(defaultTemplateName('x'.repeat(90))).toHaveLength(60)
    expect(defaultTemplateName('   ')).toBe('Untitled template')
  })
  it('describes a template on one line with the folder name only', () => {
    const providers = [provider('a', 'Claude Code'), provider('b', 'Codex')]
    expect(describeTemplate({ ...from(), runMode: 'bench', benchProviderIds: ['a', 'b'] }, providers)).toBe('Compare · Claude Code, Codex · todo-api')
    expect(describeTemplate(from({ mode: 'quality' }), providers)).toBe('One agent · Automatic · Quality first · todo-api')
  })
})

describe('engine templates', () => {
  async function setup(): Promise<{ directory: string; cwd: string; store: JsonStore; engine: OrchestrationEngine }> {
    const directory = await mkdtemp(join(tmpdir(), 'frontier-templates-'))
    const cwd = join(directory, 'project'); await mkdir(cwd)
    const store = new JsonStore(join(directory, 'state.json'))
    const settings = freshDefaults()
    // Defaults are merged back on load; keep them off so no real CLI is ever launched.
    settings.providers = [...settings.providers.map((item) => ({ ...item, enabled: false })), provider('fake', 'Fake')]
    await store.save({ settings, tasks: [task({ cwd, status: 'completed', preferredProviderId: 'fake', modelOverride: 'm1', modelOverrideProviderId: 'fake', mode: 'saver', skillIds: ['docs'] })] })
    return { directory, cwd, store, engine: await start(store) }
  }
  async function start(store: JsonStore): Promise<OrchestrationEngine> {
    const engine = new OrchestrationEngine(store, undefined, undefined, undefined, undefined, noopHydrate)
    await engine.initialize()
    return engine
  }
  async function settled(engine: OrchestrationEngine, id: string): Promise<ProxyTask> {
    for (;;) {
      const found = engine.snapshot().tasks.find((item) => item.id === id)!
      if (found.status !== 'queued' && found.status !== 'running') return found
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
  }

  it('saves, persists, and runs with identical settings after a reload', async () => {
    const { cwd, store, engine } = await setup()
    const saved = await engine.saveTemplate('t', '  Nightly  ')
    expect(saved.settings.templates).toEqual([expect.objectContaining({ name: 'Nightly', cwd, preferredProviderId: 'fake' })])

    const reloaded = await start(store)
    const id = reloaded.snapshot().settings.templates[0].id
    const created = await reloaded.runTemplate(id)
    expect(created).toMatchObject({ prompt: 'Fix the import', cwd, mode: 'saver', preferredProviderId: 'fake', modelOverride: 'm1', modelOverrideProviderId: 'fake', skillIds: ['docs'] })
    const done = await settled(reloaded, created.id)
    expect(done.status).toBe('completed')
    expect(done.selectedProviderId).toBe('fake')
  })

  it('refuses a removed agent and creates no task', async () => {
    const { store, engine } = await setup()
    await engine.saveTemplate('t', 'Nightly')
    await engine.removeProvider('fake')
    const before = engine.snapshot().tasks.length
    const id = engine.snapshot().settings.templates[0].id
    await expect(engine.runTemplate(id)).rejects.toThrow('has been removed')
    expect(engine.snapshot().tasks).toHaveLength(before)
    expect((await store.load()).tasks).toHaveLength(before)
  })

  it('rejects empty, over-long and duplicate names, then renames and deletes', async () => {
    const { engine } = await setup()
    await expect(engine.saveTemplate('t', '   ')).rejects.toThrow('Give the template a name')
    await expect(engine.saveTemplate('t', 'x'.repeat(81))).rejects.toThrow('at most 80')
    await engine.saveTemplate('t', 'Nightly')
    await expect(engine.saveTemplate('t', 'nightly')).rejects.toThrow('already exists')
    const [first] = (await engine.saveTemplate('t', 'Weekly')).settings.templates
    await expect(engine.renameTemplate(first.id, 'WEEKLY')).rejects.toThrow('already exists')
    expect((await engine.renameTemplate(first.id, 'NIGHTLY')).settings.templates[0].name).toBe('NIGHTLY')
    expect((await engine.deleteTemplate(first.id)).settings.templates.map((item) => item.name)).toEqual(['Weekly'])
    await expect(engine.runTemplate(first.id)).rejects.toThrow('no longer exists')
  })

  it('caps the number of templates', async () => {
    const { engine } = await setup()
    for (let index = 0; index < 100; index += 1) await engine.saveTemplate('t', `Template ${index}`)
    await expect(engine.saveTemplate('t', 'One more')).rejects.toThrow('up to 100')
  })

  it('names the folder when it is gone', async () => {
    const { cwd, engine } = await setup()
    await engine.saveTemplate('t', 'Nightly')
    await rm(cwd, { recursive: true })
    await expect(engine.runTemplate(engine.snapshot().settings.templates[0].id)).rejects.toThrow(cwd)
  })
})
