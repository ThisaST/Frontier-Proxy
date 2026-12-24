// Settings → General → Task templates: the saved runs, with Run, Open in composer, Rename and
// Delete. Re-rendered only when what it shows changes, so a streamed snapshot never takes focus or
// an inline rename away.
import type { TaskTemplate } from '../../../shared/types'
import { describeTemplate, templateProblem } from '../../../shared/templates'
import { byId, element } from '../ui/dom'
import { status } from '../ui/components'
import { confirmAction, errorMessage, reportError, showToast } from '../ui/feedback'
import { setSnapshot, snapshot } from '../state'
import { runTemplate } from '../templates'
import { composeFromTemplate } from './compose'
import { kitButton, type ButtonVariant } from './settings-parts'

// The input outlives a re-render, so what was typed stays.
let renaming: { id: string; input: HTMLInputElement; error: HTMLElement } | undefined
let signature: string | undefined

const focusKey = (action: string, id: string): string => `${action}:${id}`
function focusOn(key: string): void { byId('templates-list').querySelector<HTMLElement>(`[data-focus="${CSS.escape(key)}"]`)?.focus() }

function action(template: TaskTemplate, name: string, text: string, variant: ButtonVariant, run: () => void): HTMLButtonElement {
  const button = kitButton(variant, text, undefined, true)
  button.dataset.focus = focusKey(name, template.id)
  button.setAttribute('aria-label', `${text}: ${template.name}`)
  button.addEventListener('click', run)
  return button
}

function startRename(template: TaskTemplate): void {
  const input = element('input', 'input') as HTMLInputElement
  input.value = template.name; input.maxLength = 80
  input.setAttribute('aria-label', `New name for ${template.name}`)
  input.dataset.focus = focusKey('name', template.id)
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') { event.preventDefault(); void saveRename() }
    else if (event.key === 'Escape') { event.preventDefault(); stopRename() }
  })
  const error = element('p', 'form-error template-row-error'); error.setAttribute('role', 'alert')
  renaming = { id: template.id, input, error }
  renderTemplateList()
  input.select()
}

function stopRename(): void {
  const id = renaming?.id
  renaming = undefined
  renderTemplateList()
  if (id) focusOn(focusKey('rename', id))
}

async function saveRename(): Promise<void> {
  const edit = renaming
  if (!edit) return
  try { setSnapshot(await window.frontier.renameTemplate(edit.id, edit.input.value)); stopRename() }
  catch (error) { edit.error.textContent = errorMessage(error); edit.input.focus() }
}

async function remove(template: TaskTemplate): Promise<void> {
  if (!await confirmAction('Delete this template?', `“${template.name}” will be removed. Tasks already started from it are kept.`, 'Delete template')) return
  const index = snapshot.settings.templates.findIndex((item) => item.id === template.id)
  try {
    setSnapshot(await window.frontier.deleteTemplate(template.id))
    renderTemplateList()
    showToast('Template deleted')
    const next = snapshot.settings.templates[Math.min(index, snapshot.settings.templates.length - 1)]
    // The dialog restores focus as it closes, to a button that no longer exists.
    window.setTimeout(() => { if (next) focusOn(focusKey('rename', next.id)); else byId('templates-title').focus() }, 0)
  } catch (error) { reportError('Could not delete the template', error) }
}

function templateRow(template: TaskTemplate): HTMLElement {
  const row = element('li', 'template-row')
  const problem = templateProblem(template, snapshot.settings.providers)
  const main = element('div', 'template-row-main')
  const actions = element('div', 'template-row-actions')
  if (renaming?.id === template.id) {
    main.append(renaming.input, renaming.error)
    actions.append(action(template, 'save', 'Save name', 'primary', () => void saveRename()), action(template, 'cancel', 'Cancel', 'ghost', stopRename))
  } else {
    main.append(element('strong', 'template-row-name', template.name), element('span', 'template-row-meta', describeTemplate(template, snapshot.settings.providers)))
    if (problem) main.append(status('warn', problem))
    const run = action(template, 'run', 'Run', 'secondary', () => void runTemplate(template.id))
    run.disabled = Boolean(problem)
    actions.append(run,
      action(template, 'open', 'Open in composer', 'ghost', () => composeFromTemplate(template)),
      action(template, 'rename', 'Rename', 'ghost', () => startRename(template)),
      action(template, 'delete', 'Delete', 'ghost', () => void remove(template)))
  }
  row.append(main, actions)
  return row
}

export function renderTemplateList(): void {
  const templates = snapshot.settings.templates ?? []
  const next = JSON.stringify([templates, snapshot.settings.providers.map((provider) => [provider.id, provider.name, provider.enabled]), renaming?.id])
  if (next === signature) return
  signature = next
  if (renaming && !templates.some((item) => item.id === renaming!.id)) renaming = undefined
  const host = byId('templates-list')
  const focused = document.activeElement instanceof HTMLElement && host.contains(document.activeElement) ? document.activeElement.dataset.focus : undefined
  if (!templates.length) { host.replaceChildren(element('p', 'settings-help', 'No templates yet. Open a finished task and choose Save as template beside Run again.')); return }
  const list = element('ul', 'settings-box template-list')
  list.append(...templates.map(templateRow))
  host.replaceChildren(list)
  if (focused) focusOn(focused)
}
