// Task templates in the renderer: the "Save as template" dialog and the two ways to start one.
// The list in Settings → General is views/templates.ts.
import type { ProxyTask } from '../../shared/types'
import { defaultTemplateName, describeTemplate, templateFromTask } from '../../shared/templates'
import { byId } from './ui/dom'
import { restoreFocusOnClose } from './ui/components'
import { errorMessage, reportError, showToast } from './ui/feedback'
import { currentProject, setCurrentProject } from './project'
import { setSnapshot, snapshot } from './state'
import { persistControlPlaneDraft } from './views/control'
import { openTask } from './views/tasks'
import { renderTemplateList } from './views/templates'
import { switchView } from './main'

let dialogTaskId: string | undefined

export function openTemplateDialog(task: ProxyTask): void {
  dialogTaskId = task.id
  const input = byId<HTMLInputElement>('template-name')
  input.value = defaultTemplateName(task.prompt)
  const hasAttachments = Boolean(task.turns?.[0]?.attachments?.length)
  byId('template-summary').textContent = `Saves the prompt and how it runs: ${describeTemplate(templateFromTask(task, '', '', ''), snapshot.settings.providers)}.${hasAttachments ? ' Attached images, files and folders are not saved.' : ''}`
  byId('template-error').textContent = ''
  byId<HTMLButtonElement>('template-submit').disabled = false
  byId<HTMLDialogElement>('template-dialog').showModal()
  input.select()
}

async function submitTemplate(): Promise<void> {
  const button = byId<HTMLButtonElement>('template-submit')
  if (!dialogTaskId || button.disabled) return
  const failure = byId('template-error'); failure.textContent = ''
  button.disabled = true
  try {
    setSnapshot(await window.frontier.saveTemplate(dialogTaskId, byId<HTMLInputElement>('template-name').value))
    renderTemplateList()
    byId<HTMLDialogElement>('template-dialog').close()
    showToast('Template saved')
  } catch (error) {
    failure.textContent = errorMessage(error)
    byId('template-name').focus()
  } finally {
    button.disabled = false
  }
}

export async function runTemplate(templateId: string): Promise<void> {
  try {
    await persistControlPlaneDraft()
    const task = await window.frontier.runTemplate(templateId)
    // Tasks only lists the scoped project, so follow the run into its own.
    if (currentProject && currentProject !== task.cwd) setCurrentProject(task.cwd)
    openTask(task.id)
    showToast('Task started from the template')
  } catch (error) { reportError('Could not run the template', error) }
}

export function showTemplateSettings(): void {
  switchView('settings', 'general')
  const title = byId('templates-title')
  // After the palette's own close has restored focus to its opener.
  window.setTimeout(() => { title.scrollIntoView({ block: 'start' }); title.focus() }, 0)
}

export function initTemplateDialog(): void {
  const dialog = byId<HTMLDialogElement>('template-dialog')
  restoreFocusOnClose(dialog)
  // The button that opened it is rebuilt on every snapshot: fall back to its replacement.
  dialog.addEventListener('close', () => {
    if (document.activeElement === document.body) byId('surface-actions').querySelector<HTMLButtonElement>('[data-action="template"]')?.focus()
  })
  byId('template-cancel').addEventListener('click', () => dialog.close())
  byId('template-form').addEventListener('submit', (event) => { event.preventDefault(); void submitTemplate() })
}
