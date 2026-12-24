import { app, BrowserWindow, dialog, ipcMain, Notification, safeStorage, shell } from 'electron'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'
import { OrchestrationEngine } from './engine'
import { JsonStore } from './store'
import { McpAuthManager } from './mcp-auth'
import { AdvisorKeyManager } from './advisor'
import { hydrateExecutablePath } from './env'
import { WorkspaceRuntime } from './workspace'
import { CliParticipantRunner } from './participants'
import type { AdvisorPreviewInput, ChatContextItem, CreateTaskInput, McpServerConfig, ProviderPatch, ProxyTask, SelectedImage, WorkspaceParticipant } from '../shared/types'

let engine: OrchestrationEngine
let workspaceRuntime: WorkspaceRuntime
const MAX_IMAGE_BYTES = 20 * 1024 * 1024
const IMAGE_MIME_BY_EXTENSION: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' }

async function selectedImage(path: string, name = basename(path), id: string = randomUUID()): Promise<SelectedImage> {
  const mimeType = IMAGE_MIME_BY_EXTENSION[extname(path).toLowerCase()]
  if (!mimeType) throw new Error('Only PNG, JPEG, GIF, and WebP images can be attached.')
  const info = await stat(path)
  if (!info.isFile() || info.size > MAX_IMAGE_BYTES) throw new Error('Images must be smaller than 20 MB.')
  const data = await readFile(path)
  return {
    attachment: { id, kind: 'image', name, path, mimeType },
    previewUrl: `data:${mimeType};base64,${data.toString('base64')}`
  }
}

function broadcast(channel: string, payload: unknown): void {
  for (const window of BrowserWindow.getAllWindows()) window.webContents.send(channel, payload)
}

// Agent runs take minutes, so the useful moment to be told about one is after you
// have tabbed away. Clicking the notification brings the app forward; the renderer
// already opens the task from the queue.
function notifyTaskFinished(task: ProxyTask, settings: { enabled: boolean; onlyWhenUnfocused: boolean }): void {
  if (!settings.enabled || !Notification.isSupported()) return
  if (settings.onlyWhenUnfocused && BrowserWindow.getAllWindows().some((window) => window.isFocused())) return
  const title = task.status === 'completed' ? 'Task finished' : 'Task failed'
  const summary = task.prompt.replace(/\s+/g, ' ').trim().slice(0, 120)
  const notification = new Notification({ title, body: task.error ? `${summary}\n${task.error.slice(0, 120)}` : summary })
  notification.on('click', () => {
    const window = BrowserWindow.getAllWindows()[0]
    if (!window) return
    if (window.isMinimized()) window.restore()
    window.focus()
  })
  notification.show()
}

function createWindow(): void {
  const window = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 720,
    minHeight: 560,
    show: false,
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    backgroundColor: '#131316',
    webPreferences: {
      preload: join(__dirname, '../preload/index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })

  window.once('ready-to-show', () => window.show())
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))

  if (process.env.ELECTRON_RENDERER_URL) void window.loadURL(process.env.ELECTRON_RENDERER_URL)
  else void window.loadFile(join(__dirname, '../renderer/index.html'))
}

function registerIpc(): void {
  ipcMain.handle('frontier:snapshot', () => engine.snapshot())
  ipcMain.handle('frontier:create-task', (_event, input: CreateTaskInput) => engine.createTask(input))
  ipcMain.handle('frontier:cancel-task', (_event, taskId: string) => engine.cancelTask(taskId))
  ipcMain.handle('frontier:retry-task', (_event, taskId: string) => engine.retryTask(taskId))
  ipcMain.handle('frontier:save-template', (_event, taskId: string, name: string) => engine.saveTemplate(taskId, name))
  ipcMain.handle('frontier:rename-template', (_event, templateId: string, name: string) => engine.renameTemplate(templateId, name))
  ipcMain.handle('frontier:delete-template', (_event, templateId: string) => engine.deleteTemplate(templateId))
  ipcMain.handle('frontier:run-template', (_event, templateId: string) => engine.runTemplate(templateId))
  ipcMain.handle('frontier:change-task-provider', (_event, taskId: string, providerId: string) => engine.changeTaskProvider(taskId, providerId))
  ipcMain.handle('frontier:continue-task', (_event, taskId: string, message: string, attachments?: ChatContextItem[]) => engine.continueTask(taskId, message, attachments))
  ipcMain.handle('frontier:read-task-file', (_event, taskId: string, path: string) => engine.readTaskFile(taskId, path))
  ipcMain.handle('frontier:task-workspace', (_event, taskId: string) => engine.getTaskWorkspace(taskId))
  ipcMain.handle('frontier:list-workspace-entries', (_event, cwd: string, query: string) => engine.listWorkspaceEntries(cwd, query))
  ipcMain.handle('frontier:choose-images', async () => {
    const window = BrowserWindow.getFocusedWindow()
    const options = {
      title: 'Attach images', buttonLabel: 'Attach', properties: ['openFile', 'multiSelections'] as Array<'openFile' | 'multiSelections'>,
      filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp'] }]
    }
    const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options)
    if (result.canceled) return []
    return await Promise.all(result.filePaths.slice(0, 12).map((path) => selectedImage(path)))
  })
  ipcMain.handle('frontier:save-pasted-image', async (_event, input: { dataUrl: string; name?: string }) => {
    const match = /^data:(image\/(?:png|jpeg|gif|webp));base64,([a-z0-9+/=]+)$/i.exec(input.dataUrl)
    if (!match) throw new Error('The pasted item is not a supported image.')
    const data = Buffer.from(match[2], 'base64')
    if (!data.length || data.length > MAX_IMAGE_BYTES) throw new Error('Images must be smaller than 20 MB.')
    const id = randomUUID()
    const extension = match[1].toLowerCase() === 'image/jpeg' ? '.jpg' : `.${match[1].split('/')[1].toLowerCase()}`
    const directory = join(app.getPath('userData'), 'frontier-attachments')
    await mkdir(directory, { recursive: true })
    const path = join(directory, `${id}${extension}`)
    await writeFile(path, data)
    return await selectedImage(path, input.name?.trim() || `Pasted image${extension}`, id)
  })
  ipcMain.handle('frontier:attachment-preview', async (_event, taskId: string, attachmentId: string) => selectedImage(engine.attachmentPath(taskId, attachmentId), undefined, attachmentId).then((value) => value.previewUrl))
  ipcMain.handle('frontier:branch-inbox', () => engine.listBranchInbox())
  ipcMain.handle('frontier:branch-file', (_event, cwd: string, branch: string, path: string) => engine.readBranchFile(cwd, branch, path))
  ipcMain.handle('frontier:merge-branch', (_event, cwd: string, branch: string) => engine.mergeBranch(cwd, branch))
  ipcMain.handle('frontier:delete-branch', (_event, cwd: string, branch: string) => engine.deleteBranch(cwd, branch))
  ipcMain.handle('frontier:forge-status', (_event, cwd: string) => engine.forgeStatus(cwd))
  ipcMain.handle('frontier:push-branch', (_event, cwd: string, branch: string) => engine.pushBranch(cwd, branch))
  ipcMain.handle('frontier:open-pull-request', (_event, cwd: string, branch: string, input) => engine.openPullRequest(cwd, branch, input))
  // The renderer names a branch, never a URL: the address is looked up and validated here.
  ipcMain.handle('frontier:open-pull-request-page', async (_event, cwd: string, branch: string) => { await shell.openExternal(await engine.pullRequestPage(cwd, branch)) })
  ipcMain.handle('frontier:clear-finished', () => engine.clearFinishedTasks())
  ipcMain.handle('frontier:check-providers', () => engine.checkProviders())
  ipcMain.handle('frontier:update-provider', (_event, patch: ProviderPatch) => engine.updateProvider(patch))
  ipcMain.handle('frontier:add-custom-provider', () => engine.addCustomProvider())
  ipcMain.handle('frontier:remove-provider', (_event, providerId: string) => engine.removeProvider(providerId))
  ipcMain.handle('frontier:update-settings', (_event, changes) => engine.updateSettings(changes))
  ipcMain.handle('frontier:update-control-plane', (_event, profile) => engine.updateControlPlane(profile))
  ipcMain.handle('frontier:preview-control-plane', (_event, providerId: string, profile, options?: { cwd?: string; skillIds?: string[] }) => engine.previewControlPlane(providerId, profile, options))
  ipcMain.handle('frontier:list-skills', (_event, cwd: string, refresh?: boolean) => engine.listSkills(cwd, refresh))
  ipcMain.handle('frontier:authenticate-mcp', (_event, serverId: string) => engine.authenticateMcpServer(serverId))
  ipcMain.handle('frontier:disconnect-mcp', (_event, serverId: string) => engine.disconnectMcpServer(serverId))
  ipcMain.handle('frontier:test-mcp', (_event, server: McpServerConfig, cwd?: string) => engine.testMcpServer(server, cwd, app.getVersion()))
  ipcMain.handle('advisor:set-key', (_event, key: string) => engine.setAdvisorKey(key))
  ipcMain.handle('advisor:clear-key', () => engine.clearAdvisorKey())
  ipcMain.handle('advisor:test', () => engine.testAdvisor())
  ipcMain.handle('advisor:preview', (_event, input: AdvisorPreviewInput) => engine.previewAdvisor(input))
  ipcMain.handle('frontier:create-workspace', (_event, name: string, cwd: string) => {
    workspaceRuntime.createWorkspace(name, cwd)
    return engine.snapshot()
  })
  ipcMain.handle('frontier:update-workspace', (_event, workspaceId: string, name: string) => {
    workspaceRuntime.renameWorkspace(workspaceId, name)
    return engine.snapshot()
  })
  ipcMain.handle('frontier:delete-workspace', (_event, workspaceId: string) => {
    // WorkspaceRuntime.deleteWorkspace aborts any in-flight turn controllers before
    // removing the workspace; each turn's own executeTurn finally-block still tears
    // down its worktree and releases the provider slot once the abort lands, so no
    // extra cleanup is needed here.
    workspaceRuntime.deleteWorkspace(workspaceId)
    return engine.snapshot()
  })
  ipcMain.handle('frontier:upsert-participant', (_event, workspaceId: string, participant: Omit<WorkspaceParticipant, 'id'> & { id?: string }) => {
    workspaceRuntime.upsertParticipant(workspaceId, participant)
    return engine.snapshot()
  })
  ipcMain.handle('frontier:remove-participant', (_event, workspaceId: string, participantId: string) => {
    workspaceRuntime.removeParticipant(workspaceId, participantId)
    return engine.snapshot()
  })
  ipcMain.handle('frontier:post-workspace-message', async (_event, workspaceId: string, text: string) => {
    await workspaceRuntime.postMessage(workspaceId, text)
    return engine.snapshot()
  })
  ipcMain.handle('frontier:retry-workspace-turn', async (_event, workspaceId: string, turnId: string) => {
    await workspaceRuntime.retryTurn(workspaceId, turnId)
    return engine.snapshot()
  })
  ipcMain.handle('frontier:cancel-workspace-turn', (_event, workspaceId: string, turnId: string) => {
    workspaceRuntime.cancelTurn(workspaceId, turnId)
  })
  ipcMain.handle('frontier:choose-directory', (_event, currentPath?: string) => {
    const window = BrowserWindow.getFocusedWindow()
    const options = {
      title: 'Choose an agent working directory',
      buttonLabel: 'Use this folder',
      defaultPath: currentPath?.trim() || undefined,
      properties: ['openDirectory', 'createDirectory'] as Array<'openDirectory' | 'createDirectory'>
    }
    // Keep the native panel app-modal and visible above the renderer's HTML dialog.
    const paths = window ? dialog.showOpenDialogSync(window, options) : dialog.showOpenDialogSync(options)
    return paths?.[0] ?? null
  })
}

// Only one Frontier instance may run: a second process would share the same
// frontier-state.json and clobber it (last-writer-wins), silently dropping tasks
// and usage. Refuse the second launch and focus the existing window instead.
if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    const existing = BrowserWindow.getAllWindows()[0]
    if (existing) {
      if (existing.isMinimized()) existing.restore()
      existing.focus()
    }
  })
  startApp()
}

function startApp(): void {
app.whenReady().then(async () => {
  // Unpackaged (pnpm dev) runs show Electron's default Dock icon because there's no
  // app bundle for macOS to read one from — point it at the built PNG ourselves.
  if (process.platform === 'darwin' && !app.isPackaged) {
    const devIconPath = join(app.getAppPath(), 'build', 'icon.png')
    if (existsSync(devIconPath)) app.dock?.setIcon(devIconPath)
  }

  await hydrateExecutablePath()
  const userData = app.getPath('userData')
  const store = new JsonStore(join(userData, 'frontier-state.json'))
  const mcpAuth = new McpAuthManager(join(userData, 'frontier-mcp-auth.json'), {
    cipher: {
      encrypt: (value) => {
        if (!safeStorage.isEncryptionAvailable()) throw new Error('Secure credential storage is unavailable on this system.')
        return safeStorage.encryptString(value).toString('base64')
      },
      decrypt: (value) => {
        if (!safeStorage.isEncryptionAvailable()) throw new Error('Secure credential storage is unavailable on this system.')
        return safeStorage.decryptString(Buffer.from(value, 'base64'))
      }
    },
    openExternal: async (url) => { await shell.openExternal(url) }
  })
  const advisorKeys = new AdvisorKeyManager(join(userData, 'frontier-advisor.json'), {
    encrypt: (value) => {
      if (!safeStorage.isEncryptionAvailable()) throw new Error('Secure credential storage is unavailable on this system.')
      return safeStorage.encryptString(value).toString('base64')
    },
    decrypt: (value) => {
      if (!safeStorage.isEncryptionAvailable()) throw new Error('Secure credential storage is unavailable on this system.')
      return safeStorage.decryptString(Buffer.from(value, 'base64'))
    }
  })
  engine = new OrchestrationEngine(store, mcpAuth, advisorKeys)
  await engine.initialize()
  engine.on('snapshot', (snapshot) => broadcast('frontier:snapshot-changed', snapshot))
  engine.on('stream', (event) => broadcast('frontier:stream', event))
  engine.on('workspace-stream', (event) => broadcast('frontier:workspace-stream', event))
  engine.on('task-finished', (task: ProxyTask) => notifyTaskFinished(task, engine.snapshot().settings.notifications))

  const participantRunner = new CliParticipantRunner({
    findProvider: (providerId) => engine.listProviders().find((item) => item.id === providerId),
    modelOwners: () => engine.modelOwners(),
    controlPlane: () => engine.controlPlaneProfile(),
    resolveSkills: (cwd) => engine.resolveSkillsForCwd(cwd),
    memory: () => engine.frontierMemory()
  })
  workspaceRuntime = new WorkspaceRuntime({
    runner: participantRunner,
    listProviders: () => engine.listProviders(),
    providerRuntime: (providerId) => engine.providerRuntime(providerId),
    claimProviderSlot: (providerId) => engine.claimProviderSlot(providerId),
    releaseProviderSlot: (providerId) => engine.releaseProviderSlot(providerId),
    persist: () => engine.persistWorkspaces(workspaceRuntime.list(), workspaceRuntime.snapshot()),
    emitStream: (event) => engine.emitWorkspaceStream(event),
    verify: (workdir, signal) => engine.verifyRunWorktree(workdir, signal)
  }, engine.loadedWorkspaces())
  // Publish the loaded workspaces into the snapshot straight away. The engine serves
  // `workspacesView` to the renderer, and only a mutation used to populate it — so
  // restoring a saved workspace looked like "No workspaces yet" until you changed something.
  engine.persistWorkspaces(workspaceRuntime.list(), workspaceRuntime.snapshot())

  registerIpc()
  createWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
}
