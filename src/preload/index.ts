import { contextBridge, ipcRenderer } from 'electron'
import type { AdvisorPreviewInput, AdvisorPreviewResult, AdvisorTestResult, AppSettings, AppSnapshot, BranchRepo, ChatContextItem, ControlPlaneProfile, CreateTaskInput, ForgeStatus, FrontierApi, McpServerConfig, McpTestResult, ProviderPatch, ProxyTask, PullRequestInput, SelectedImage, SkillCatalog, StreamEvent, TaskFileContent, TaskWorkspaceSnapshot, WorkspaceEntry, WorkspaceParticipant, WorkspaceStreamEvent } from '../shared/types'

const api: FrontierApi = {
  getSnapshot: () => ipcRenderer.invoke('frontier:snapshot') as Promise<AppSnapshot>,
  createTask: (input: CreateTaskInput) => ipcRenderer.invoke('frontier:create-task', input) as Promise<ProxyTask>,
  cancelTask: (taskId: string) => ipcRenderer.invoke('frontier:cancel-task', taskId) as Promise<void>,
  retryTask: (taskId: string) => ipcRenderer.invoke('frontier:retry-task', taskId) as Promise<ProxyTask>,
  saveTemplate: (taskId: string, name: string) => ipcRenderer.invoke('frontier:save-template', taskId, name) as Promise<AppSnapshot>,
  renameTemplate: (templateId: string, name: string) => ipcRenderer.invoke('frontier:rename-template', templateId, name) as Promise<AppSnapshot>,
  deleteTemplate: (templateId: string) => ipcRenderer.invoke('frontier:delete-template', templateId) as Promise<AppSnapshot>,
  runTemplate: (templateId: string) => ipcRenderer.invoke('frontier:run-template', templateId) as Promise<ProxyTask>,
  changeTaskProvider: (taskId: string, providerId: string) => ipcRenderer.invoke('frontier:change-task-provider', taskId, providerId) as Promise<ProxyTask>,
  continueTask: (taskId: string, message: string, attachments?: ChatContextItem[]) => ipcRenderer.invoke('frontier:continue-task', taskId, message, attachments) as Promise<ProxyTask>,
  readTaskFile: (taskId: string, path: string) => ipcRenderer.invoke('frontier:read-task-file', taskId, path) as Promise<TaskFileContent>,
  getTaskWorkspace: (taskId: string) => ipcRenderer.invoke('frontier:task-workspace', taskId) as Promise<TaskWorkspaceSnapshot>,
  listWorkspaceEntries: (cwd: string, query: string) => ipcRenderer.invoke('frontier:list-workspace-entries', cwd, query) as Promise<WorkspaceEntry[]>,
  chooseImages: () => ipcRenderer.invoke('frontier:choose-images') as Promise<SelectedImage[]>,
  savePastedImage: (input: { dataUrl: string; name?: string }) => ipcRenderer.invoke('frontier:save-pasted-image', input) as Promise<SelectedImage>,
  getAttachmentPreview: (taskId: string, attachmentId: string) => ipcRenderer.invoke('frontier:attachment-preview', taskId, attachmentId) as Promise<string>,
  listBranchInbox: () => ipcRenderer.invoke('frontier:branch-inbox') as Promise<BranchRepo[]>,
  readBranchFile: (cwd: string, branch: string, path: string) => ipcRenderer.invoke('frontier:branch-file', cwd, branch, path) as Promise<string>,
  mergeBranch: (cwd: string, branch: string) => ipcRenderer.invoke('frontier:merge-branch', cwd, branch) as Promise<BranchRepo[]>,
  deleteBranch: (cwd: string, branch: string) => ipcRenderer.invoke('frontier:delete-branch', cwd, branch) as Promise<BranchRepo[]>,
  forgeStatus: (cwd: string) => ipcRenderer.invoke('frontier:forge-status', cwd) as Promise<ForgeStatus>,
  pushBranch: (cwd: string, branch: string) => ipcRenderer.invoke('frontier:push-branch', cwd, branch) as Promise<BranchRepo[]>,
  openPullRequest: (cwd: string, branch: string, input: PullRequestInput) => ipcRenderer.invoke('frontier:open-pull-request', cwd, branch, input) as Promise<BranchRepo[]>,
  openPullRequestPage: (cwd: string, branch: string) => ipcRenderer.invoke('frontier:open-pull-request-page', cwd, branch) as Promise<void>,
  clearFinishedTasks: () => ipcRenderer.invoke('frontier:clear-finished') as Promise<void>,
  checkProviders: () => ipcRenderer.invoke('frontier:check-providers') as Promise<AppSnapshot>,
  updateProvider: (patch: ProviderPatch) => ipcRenderer.invoke('frontier:update-provider', patch) as Promise<AppSnapshot>,
  addCustomProvider: () => ipcRenderer.invoke('frontier:add-custom-provider') as Promise<AppSnapshot>,
  removeProvider: (providerId: string) => ipcRenderer.invoke('frontier:remove-provider', providerId) as Promise<AppSnapshot>,
  updateSettings: (changes: Partial<Pick<AppSettings, 'maxParallelTasks' | 'quotaCooldownMinutes' | 'memory' | 'skills' | 'verification' | 'notifications' | 'learnFromOutcomes' | 'advisor'>>) =>
    ipcRenderer.invoke('frontier:update-settings', changes) as Promise<AppSnapshot>,
  updateControlPlane: (profile: ControlPlaneProfile) =>
    ipcRenderer.invoke('frontier:update-control-plane', profile) as Promise<AppSnapshot>,
  previewControlPlane: (providerId: string, profile?: ControlPlaneProfile, options?: { cwd?: string; skillIds?: string[] }) =>
    ipcRenderer.invoke('frontier:preview-control-plane', providerId, profile, options) as Promise<string[]>,
  listSkills: (cwd: string, refresh?: boolean) =>
    ipcRenderer.invoke('frontier:list-skills', cwd, refresh) as Promise<SkillCatalog>,
  authenticateMcpServer: (serverId: string) =>
    ipcRenderer.invoke('frontier:authenticate-mcp', serverId) as Promise<AppSnapshot>,
  disconnectMcpServer: (serverId: string) =>
    ipcRenderer.invoke('frontier:disconnect-mcp', serverId) as Promise<AppSnapshot>,
  testMcpServer: (server: McpServerConfig, cwd?: string) =>
    ipcRenderer.invoke('frontier:test-mcp', server, cwd) as Promise<McpTestResult>,
  setAdvisorKey: (key: string) => ipcRenderer.invoke('advisor:set-key', key) as Promise<AppSnapshot>,
  clearAdvisorKey: () => ipcRenderer.invoke('advisor:clear-key') as Promise<AppSnapshot>,
  testAdvisor: () => ipcRenderer.invoke('advisor:test') as Promise<AdvisorTestResult>,
  previewAdvisor: (input: AdvisorPreviewInput) => ipcRenderer.invoke('advisor:preview', input) as Promise<AdvisorPreviewResult>,
  chooseDirectory: (currentPath?: string) => ipcRenderer.invoke('frontier:choose-directory', currentPath) as Promise<string | null>,
  createWorkspace: (name: string, cwd: string) => ipcRenderer.invoke('frontier:create-workspace', name, cwd) as Promise<AppSnapshot>,
  updateWorkspace: (workspaceId: string, name: string) => ipcRenderer.invoke('frontier:update-workspace', workspaceId, name) as Promise<AppSnapshot>,
  deleteWorkspace: (workspaceId: string) => ipcRenderer.invoke('frontier:delete-workspace', workspaceId) as Promise<AppSnapshot>,
  upsertParticipant: (workspaceId: string, participant: Omit<WorkspaceParticipant, 'id'> & { id?: string }) =>
    ipcRenderer.invoke('frontier:upsert-participant', workspaceId, participant) as Promise<AppSnapshot>,
  removeParticipant: (workspaceId: string, participantId: string) =>
    ipcRenderer.invoke('frontier:remove-participant', workspaceId, participantId) as Promise<AppSnapshot>,
  postWorkspaceMessage: (workspaceId: string, text: string) => ipcRenderer.invoke('frontier:post-workspace-message', workspaceId, text) as Promise<AppSnapshot>,
  retryWorkspaceTurn: (workspaceId: string, turnId: string) => ipcRenderer.invoke('frontier:retry-workspace-turn', workspaceId, turnId) as Promise<AppSnapshot>,
  cancelWorkspaceTurn: (workspaceId: string, turnId: string) => ipcRenderer.invoke('frontier:cancel-workspace-turn', workspaceId, turnId) as Promise<void>,
  onSnapshot: (callback: (snapshot: AppSnapshot) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, snapshot: AppSnapshot): void => callback(snapshot)
    ipcRenderer.on('frontier:snapshot-changed', listener)
    return () => ipcRenderer.removeListener('frontier:snapshot-changed', listener)
  },
  onStream: (callback: (event: StreamEvent) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, streamEvent: StreamEvent): void => callback(streamEvent)
    ipcRenderer.on('frontier:stream', listener)
    return () => ipcRenderer.removeListener('frontier:stream', listener)
  },
  onWorkspaceStream: (callback: (event: WorkspaceStreamEvent) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, streamEvent: WorkspaceStreamEvent): void => callback(streamEvent)
    ipcRenderer.on('frontier:workspace-stream', listener)
    return () => ipcRenderer.removeListener('frontier:workspace-stream', listener)
  }
}

contextBridge.exposeInMainWorld('frontier', api)
