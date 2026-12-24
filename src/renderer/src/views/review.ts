// Review — the branch inbox: checks, files and diff, merge and delete, for branches left behind by
// split & delegate, bench, and workspace runs. The check results are information for the person
// deciding; merging is never blocked on them (CLAUDE.md, Verification lane).
import type { BranchRepo, ForgeStatus, TaskBranch } from '../../../shared/types'
import { pullRequestDraft } from '../../../shared/pull-request'
import { restoreFocusOnClose, sectionTitle, status, tag } from '../ui/components'
import { byId, element } from '../ui/dom'
import { icon } from '../ui/icons'
import { confirmAction, errorMessage, reportError, showToast } from '../ui/feedback'
import { baseName, formatDuration, timeAgo } from '../ui/format'
import { highlightSourceLine, parseUnifiedDiff } from '../syntax'
import { verificationChip } from '../task-helpers'
import { onProjectChange, projectMatches } from '../project'

export let reviewRepos: BranchRepo[] = []
export let reviewLoaded = false
export let reviewSelection: { cwd: string; branch: string } | undefined
export let reviewFilePath: string | undefined
let reviewDiffRequest = 0
// cwd, branch and file of the diff on screen, so an unrelated re-render does not refetch and flash it.
let renderedDiffKey: string | undefined

// Forge status per repo: kept on screen while it is refetched, so a reload never flickers the buttons.
const forge = new Map<string, ForgeStatus>()
const forgeFresh = new Set<string>()
// `cwd\nbranch` of pushes in flight, so a re-render keeps the button busy.
const pushing = new Set<string>()
// What the action row was last built from; an unchanged row is left alone, keeping focus.
let renderedActions = ''

// Listeners run after every inbox load (the Office view shows the pending count).
const reviewListeners: Array<() => void> = []
export function onReviewChange(listener: () => void): void { reviewListeners.push(listener) }

export function setReviewSelection(selection: { cwd: string; branch: string } | undefined): void { reviewSelection = selection }
export function setReviewFilePath(path: string | undefined): void { reviewFilePath = path }

export async function loadReview(showToastOnError = false): Promise<void> {
  try {
    reviewRepos = await window.frontier.listBranchInbox()
    reviewLoaded = true
    if (reviewSelection && !reviewRepos.some((repo) => repo.branches.some((branch) => branch.cwd === reviewSelection!.cwd && branch.branch === reviewSelection!.branch))) {
      reviewSelection = undefined
      reviewFilePath = undefined
    }
    renderedDiffKey = undefined
    forgeFresh.clear()
    renderReview()
    renderReviewBadge()
  } catch (error) {
    reviewLoaded = true
    if (showToastOnError) reportError('Could not read task branches', error)
  }
  reviewListeners.forEach((listener) => listener())
}

function selectedBranch(): TaskBranch | undefined {
  if (!reviewSelection) return undefined
  return reviewRepos.flatMap((repo) => repo.branches).find((branch) => branch.cwd === reviewSelection!.cwd && branch.branch === reviewSelection!.branch)
}

function repoFor(branch: TaskBranch): BranchRepo | undefined {
  return reviewRepos.find((repo) => repo.cwd === branch.cwd)
}

const LANGUAGE_BY_EXTENSION: Record<string, string> = {
  ts: 'typescript', tsx: 'typescript', js: 'javascript', jsx: 'javascript', json: 'json', md: 'markdown',
  css: 'css', scss: 'scss', html: 'xml', py: 'python', rb: 'ruby', go: 'go', rs: 'rust', java: 'java',
  sh: 'bash', yml: 'yaml', yaml: 'yaml', sql: 'sql', toml: 'ini'
}

function languageFor(path: string): string {
  return LANGUAGE_BY_EXTENSION[path.split('.').pop()?.toLowerCase() ?? ''] ?? 'plaintext'
}

function note(text: string): HTMLElement { return element('p', 'review-note', text) }

function emptyBlock(title: string, detail: string): HTMLElement {
  const empty = element('div', 'empty')
  empty.append(element('p', 'review-empty-title', title), element('p', undefined, detail))
  return empty
}

// The unified diff on the kit's `.diff`: one mono line-number column (the new line, or the old one for a
// deletion), a visible +/− marker so a change never depends on colour alone, hunks as muted rows.
function renderDiff(target: HTMLElement, diff: string, language: string): void {
  const rows = element('div', 'diff-in')
  for (const line of parseUnifiedDiff(diff)) {
    if (line.kind === 'header') continue
    const row = element('div', `diff-row${line.kind === 'addition' ? ' add' : line.kind === 'deletion' ? ' del' : line.kind === 'hunk' ? ' hunk' : ''}`)
    const code = element('code', 'diff-code')
    if (line.kind === 'hunk') code.textContent = line.source
    // highlight.js escapes source text and emits only span markup for token classes.
    else code.innerHTML = `${line.marker}${highlightSourceLine(line.source, language)}`
    row.append(element('span', 'diff-ln', String((line.kind === 'deletion' ? line.oldNumber : line.newNumber) ?? '')), code)
    rows.append(row)
  }
  target.replaceChildren(rows)
}

async function loadReviewDiff(branch: TaskBranch, path: string): Promise<void> {
  const request = ++reviewDiffRequest
  const target = byId('review-diff')
  target.replaceChildren(note('Loading diff…'))
  try {
    const diff = await window.frontier.readBranchFile(branch.cwd, branch.branch, path)
    if (request !== reviewDiffRequest) return
    if (!diff.trim()) { target.replaceChildren(note('No textual diff for this file.')); return }
    renderDiff(target, diff, languageFor(path))
  } catch (error) {
    if (request !== reviewDiffRequest) return
    renderedDiffKey = undefined
    target.replaceChildren(note(errorMessage(error)))
  }
}

// The checks that ran against this branch's worktree. `ran === false` means nothing was detected, which
// is not a pass, and the section says so instead of showing a tick.
function renderReviewChecks(branch: TaskBranch): void {
  const host = byId('review-checks')
  const verification = branch.verification
  if (!verification) {
    host.replaceChildren()
    host.hidden = true
    return
  }
  host.hidden = false
  const head = element('div', 'review-checks-head')
  head.append(sectionTitle('Checks'), verificationChip(verification) ?? element('span'))
  const nodes: HTMLElement[] = [head]
  if (!verification.ran || !verification.checks.length) {
    nodes.push(note('Frontier found no test, lint, or typecheck command in this project, so nothing was run. That is not a passing result. Add one in Settings → Verification to check future branches.'))
  } else {
    for (const check of verification.checks) {
      const summary = element(check.output ? 'summary' : 'div', 'review-check-row')
      summary.append(
        status(check.ok ? 'ok' : 'danger', '', { ariaLabel: check.ok ? 'Passed' : 'Failed' }),
        element('span', 'review-check-name', check.name),
        element('span', 'review-check-command', check.command),
        element('span', 'review-check-time', `${check.timedOut ? 'timed out · ' : !check.ok ? `exit ${check.exitCode ?? 1} · ` : ''}${formatDuration(check.durationMs)}`)
      )
      if (!check.output) { nodes.push(summary); continue }
      const row = element('details', 'review-check') as HTMLDetailsElement
      row.open = !check.ok // the failing output is what the reviewer came for
      row.append(summary, element('pre', 'code review-check-output', check.output))
      nodes.push(row)
    }
  }
  host.replaceChildren(...nodes)
}

function branchRow(branch: TaskBranch): HTMLElement {
  const selected = reviewSelection?.branch === branch.branch && reviewSelection.cwd === branch.cwd
  const row = element('button', `row review-branch${selected ? ' is-selected' : ''}`) as HTMLButtonElement
  row.type = 'button'
  row.setAttribute('aria-current', String(selected))
  const main = element('div', 'row-main')
  const title = element('div', 'row-title', branch.subject); title.title = branch.subject
  const additions = branch.files.reduce((total, file) => total + file.additions, 0)
  const deletions = branch.files.reduce((total, file) => total + file.deletions, 0)
  main.append(title, element('div', 'row-meta review-meta', `${branch.files.length} file${branch.files.length === 1 ? '' : 's'} · +${additions} −${deletions} · ${timeAgo(branch.committedAt)}`))
  // A branch whose run predates verification has no report; say so rather than imply anything about it.
  main.append(verificationChip(branch.verification) ?? status('neutral', 'No checks recorded'))
  row.append(main)
  if (branch.merged) row.append(tag('merged'))
  row.addEventListener('click', () => { reviewSelection = { cwd: branch.cwd, branch: branch.branch }; reviewFilePath = undefined; renderReview() })
  return row
}

function renderList(): void {
  const list = byId('review-list')
  const scopedRepos = reviewRepos.filter((repo) => projectMatches(repo.cwd))
  if (!reviewLoaded) { list.replaceChildren(note('Looking for task branches…')); return }
  if (!scopedRepos.length) {
    list.replaceChildren(emptyBlock('No branches to review', 'Split & delegate and Compare runs commit their work to isolated branches. They will appear here.'))
    return
  }
  const nodes: HTMLElement[] = []
  for (const repo of scopedRepos) {
    const head = element('div', 'review-repo')
    head.append(element('strong', 'review-repo-name', repo.name), element('span', 'review-repo-branch', `on ${repo.currentBranch}`))
    if (repo.dirty) { const dirty = status('warn', 'uncommitted changes'); dirty.classList.add('review-repo-dirty'); head.append(dirty) }
    head.title = repo.cwd
    nodes.push(head)
    for (const branch of repo.branches) nodes.push(branchRow(branch))
  }
  list.replaceChildren(...nodes)
}

// Asked once per repo and inbox load, and never awaited by a render.
function requestForge(cwd: string): void {
  if (forgeFresh.has(cwd)) return
  forgeFresh.add(cwd)
  void window.frontier.forgeStatus(cwd)
    .catch((error): ForgeStatus => ({ cwd, ready: false, canPush: false, reason: errorMessage(error) }))
    .then((next) => { forge.set(cwd, next); renderReview() })
}

function requestNoun(info: ForgeStatus | undefined): string { return info?.kind === 'gitlab' ? 'merge request' : 'pull request' }

function actionButton(className: string, action: string, name: Parameters<typeof icon>[0], label: string): HTMLButtonElement {
  const button = element('button', `btn ${className}`) as HTMLButtonElement
  button.type = 'button'
  button.dataset.action = action
  button.append(icon(name, 16), label)
  return button
}

function useInbox(repos: BranchRepo[]): void {
  reviewRepos = repos
  renderReview()
  renderReviewBadge()
}

async function pushBranch(branch: TaskBranch, info: ForgeStatus): Promise<void> {
  const where = info.host && info.repo ? ` (${info.host}/${info.repo})` : ''
  const confirmed = await confirmAction('Push this branch?', `${branch.branch} will be pushed to the remote "${info.remote}"${where}. Its commits leave this machine, and their messages can quote the start of your prompt.`, 'Push')
  const key = `${branch.cwd}\n${branch.branch}`
  if (!confirmed || pushing.has(key)) return
  pushing.add(key); renderReview()
  try {
    const repos = await window.frontier.pushBranch(branch.cwd, branch.branch)
    pushing.delete(key); useInbox(repos); showToast(`Pushed ${branch.branch}`)
  } catch (error) { pushing.delete(key); renderReview(); reportError('Push failed', error) }
}

function viewButton(branch: TaskBranch, info: ForgeStatus | undefined): HTMLButtonElement {
  const view = actionButton('btn-secondary', 'pr', 'pull-request', `View ${requestNoun(info)}`)
  view.addEventListener('click', () => { window.frontier.openPullRequestPage(branch.cwd, branch.branch).catch((error) => reportError(`Could not open the ${requestNoun(info)}`, error)) })
  return view
}

function branchActions(branch: TaskBranch, repo: BranchRepo | undefined, info: ForgeStatus | undefined): HTMLElement {
  const wrap = element('div')
  const controls = element('div', 'review-actions')
  wrap.append(controls)
  const busy = pushing.has(`${branch.cwd}\n${branch.branch}`)
  const remove = actionButton('btn-danger', 'delete', 'trash', 'Delete branch')
  remove.disabled = busy
  remove.addEventListener('click', async () => {
    const kept = branch.pushed || branch.pullRequestUrl ? ' The copy already pushed to the remote is not touched.' : ''
    const confirmed = await confirmAction('Delete this branch?', `${branch.branch} and its commits will be deleted from ${branch.cwd}. This cannot be undone.${kept}`, 'Delete')
    if (!confirmed) return
    try {
      reviewRepos = await window.frontier.deleteBranch(branch.cwd, branch.branch)
      reviewSelection = undefined; reviewFilePath = undefined
      showToast('Branch deleted'); renderReview(); renderReviewBadge()
    } catch (error) { reportError('Could not delete branch', error) }
  })
  controls.append(remove)
  if (branch.merged) {
    controls.append(tag('already merged'))
    if (branch.pullRequestUrl) controls.append(viewButton(branch, info))
    return wrap
  }

  // Until the status arrives the two buttons are there but inert, so the row does not jump.
  const noRemote = info !== undefined && !info.canPush
  if (branch.pullRequestUrl ? branch.pushed === 'behind' && !noRemote : branch.pushed !== 'current' && !noRemote) {
    const push = actionButton('btn-secondary', 'push', 'push', busy ? 'Pushing…' : branch.pullRequestUrl ? 'Push updates' : 'Push branch')
    push.disabled = busy || !info
    push.addEventListener('click', () => { if (info) void pushBranch(branch, info) })
    controls.append(push)
  }
  if (branch.pullRequestUrl) controls.append(viewButton(branch, info))
  else if (!noRemote) {
    const create = actionButton('btn-secondary', 'pr', 'pull-request', `Create ${requestNoun(info)}`)
    create.disabled = busy || !info?.ready
    create.addEventListener('click', () => { if (info) openPullRequestDialog(branch, info) })
    controls.append(create)
  }

  const merge = actionButton('btn-primary', 'merge', 'merge', `Merge into ${repo?.currentBranch ?? 'HEAD'}`)
  merge.disabled = busy || Boolean(repo?.dirty)
  merge.title = repo?.dirty ? 'Commit or stash your changes first' : `Merge ${branch.branch}`
  merge.addEventListener('click', async () => {
    const confirmed = await confirmAction(
      'Merge this branch?',
      `${branch.branch} will be merged into ${repo?.currentBranch ?? 'HEAD'} in ${branch.cwd}. This changes files in your repository.`,
      'Merge'
    )
    if (!confirmed) return
    merge.disabled = true
    try { reviewRepos = await window.frontier.mergeBranch(branch.cwd, branch.branch); showToast(`Merged ${branch.branch}`); renderReview(); renderReviewBadge() }
    catch (error) { reportError('Merge failed', error); merge.disabled = false }
  })
  controls.append(merge)

  // Why there is no pull request button, or why it is disabled, in words rather than a tooltip.
  if (info?.reason && (noRemote || (!info.ready && !branch.pullRequestUrl))) wrap.append(element('p', 'review-forge-note', info.reason))
  return wrap
}

// The dialog is filled once, when it opens: later inbox or snapshot renders never touch its fields.
let dialogTarget: { branch: TaskBranch; info: ForgeStatus } | undefined
let dialogRequest = 0

function setSubmitting(submitting: boolean): void {
  const submit = byId<HTMLButtonElement>('pull-request-submit')
  submit.disabled = submitting
  submit.textContent = submitting ? 'Opening…' : `Create ${requestNoun(dialogTarget?.info)}`
}

function openPullRequestDialog(branch: TaskBranch, info: ForgeStatus): void {
  dialogTarget = { branch, info }
  dialogRequest += 1
  const draft = pullRequestDraft(branch)
  byId('pull-request-title').textContent = `Create ${requestNoun(info)}`
  byId<HTMLInputElement>('pull-request-name').value = draft.title
  byId<HTMLTextAreaElement>('pull-request-body').value = draft.body
  byId<HTMLInputElement>('pull-request-draft').checked = true
  byId('pull-request-target').textContent = `Pushes ${branch.branch} to ${info.host}/${info.repo} and opens a ${requestNoun(info)} into ${info.baseBranch ?? "the repository's default branch"} with your signed-in ${info.cli}. Commit messages can quote the start of your prompt.`
  byId('pull-request-error').textContent = ''
  setSubmitting(false)
  byId<HTMLDialogElement>('pull-request-dialog').showModal()
}

async function submitPullRequest(): Promise<void> {
  if (!dialogTarget || byId<HTMLButtonElement>('pull-request-submit').disabled) return
  const { branch, info } = dialogTarget
  const request = dialogRequest
  const dialog = byId<HTMLDialogElement>('pull-request-dialog')
  const failure = byId('pull-request-error')
  const title = byId<HTMLInputElement>('pull-request-name').value.trim()
  if (!title) { failure.textContent = 'Give it a title.'; return }
  failure.textContent = ''
  setSubmitting(true)
  // Closed (or reopened for another branch) while the request ran: report by toast only.
  const current = (): boolean => request === dialogRequest && dialog.open
  try {
    const repos = await window.frontier.openPullRequest(branch.cwd, branch.branch, { title, body: byId<HTMLTextAreaElement>('pull-request-body').value, draft: byId<HTMLInputElement>('pull-request-draft').checked })
    reviewRepos = repos
    renderReview(); renderReviewBadge()
    if (current()) dialog.close()
    showToast(`Opened the ${requestNoun(info)} for ${branch.branch}`)
  } catch (error) {
    if (current()) { failure.textContent = errorMessage(error); setSubmitting(false) }
    else reportError(`Could not create the ${requestNoun(info)}`, error)
    // A push may have landed even though the request failed.
    void loadReview()
  }
}

function initPullRequestDialog(): void {
  const dialog = byId<HTMLDialogElement>('pull-request-dialog')
  restoreFocusOnClose(dialog)
  // The button that opened it may have been rebuilt meanwhile: fall back to its replacement.
  dialog.addEventListener('close', () => {
    if (document.activeElement === document.body) byId('review-branch-actions').querySelector<HTMLButtonElement>('[data-action="pr"], button')?.focus()
  })
  byId('pull-request-cancel').addEventListener('click', () => dialog.close())
  byId('pull-request-form').addEventListener('submit', (event) => { event.preventDefault(); void submitPullRequest() })
}

function fileRow(file: TaskBranch['files'][number]): HTMLElement {
  const selected = file.path === reviewFilePath
  const row = element('button', `row review-file${selected ? ' is-selected' : ''}`) as HTMLButtonElement
  row.type = 'button'
  row.setAttribute('aria-current', String(selected))
  const top = element('span', 'review-file-top')
  top.append(tag(file.action === 'create' ? 'new' : file.action === 'delete' ? 'deleted' : 'edit'), element('span', 'review-file-name', baseName(file.path)), element('span', 'review-file-stat', `+${file.additions} −${file.deletions}`))
  const path = element('span', 'review-file-path', file.path); path.title = file.path
  row.append(top, path)
  row.addEventListener('click', () => { reviewFilePath = file.path; renderReview() })
  return row
}

export function renderReview(): void {
  renderList()

  const branch = selectedBranch()
  const title = byId('review-branch-title')
  const subtitle = byId('review-branch-subtitle')
  const actions = byId('review-branch-actions')
  const files = byId('review-files')
  const diff = byId('review-diff')
  diff.parentElement?.classList.toggle('is-empty', !branch)

  if (!branch) {
    title.textContent = 'Select a branch'
    subtitle.textContent = ''
    actions.replaceChildren(); files.replaceChildren()
    renderedActions = ''
    byId('review-checks').hidden = true
    diff.replaceChildren(emptyBlock('Nothing selected', 'Choose a branch to see its checks, changed files and diff.'))
    renderedDiffKey = undefined
    return
  }
  const repo = repoFor(branch)
  title.textContent = branch.subject
  subtitle.textContent = `${branch.branch} · ${repo?.name ?? ''}`
  subtitle.title = branch.cwd
  requestForge(branch.cwd)
  const info = forge.get(branch.cwd)
  const built = JSON.stringify([branch.cwd, branch.branch, branch.merged, branch.pushed, branch.pullRequestUrl, repo?.currentBranch, repo?.dirty, info, pushing.has(`${branch.cwd}\n${branch.branch}`)])
  if (built !== renderedActions) { renderedActions = built; actions.replaceChildren(branchActions(branch, repo, info)) }
  renderReviewChecks(branch)

  if (!branch.files.length) {
    files.replaceChildren(note('This branch changes no files.'))
    diff.replaceChildren()
    renderedDiffKey = undefined
    return
  }
  if (!reviewFilePath || !branch.files.some((file) => file.path === reviewFilePath)) reviewFilePath = branch.files[0].path
  files.replaceChildren(...branch.files.map((file) => fileRow(file)))
  diff.setAttribute('aria-label', `Diff for ${reviewFilePath}`)
  const key = `${branch.cwd}\n${branch.branch}\n${reviewFilePath}`
  if (key !== renderedDiffKey) { renderedDiffKey = key; void loadReviewDiff(branch, reviewFilePath) }
}

// The dock's Review badge: unmerged branches in the current project, hidden at zero. Its own
// writer (it used to be a side effect of renderHome), called from loadReview and every render.
// Unmerged branches in the current project scope.
export function reviewPendingCount(): number {
  return reviewRepos.filter((repo) => projectMatches(repo.cwd)).reduce((sum, repo) => sum + repo.branches.filter((branch) => !branch.merged).length, 0)
}

export function renderReviewBadge(): void {
  const count = reviewPendingCount()
  const badge = byId('nav-review-count')
  badge.hidden = count === 0
  badge.textContent = String(count)
  const item = badge.closest<HTMLElement>('.nav-item')
  item?.setAttribute('aria-label', count ? `Review, ${count} branch${count === 1 ? '' : 'es'} waiting` : 'Review')
}

export function initReviewView(): void {
  onProjectChange(() => { renderReview(); renderReviewBadge() })
  initPullRequestDialog()
  byId('review-refresh').addEventListener('click', () => void loadReview(true))
}
