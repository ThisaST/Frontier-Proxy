import { execFile } from 'node:child_process'
import { basename } from 'node:path'
import { promisify } from 'node:util'
import type { BranchFileChange, BranchRepo, TaskBranch, VerificationReport } from '../shared/types'

// Verification results live on the task/turn that produced a branch, not in git.
// The inbox joins them on the branch name through this lookup so `branches.ts`
// stays a pure git module with no knowledge of tasks or workspaces.
export type VerificationLookup = (cwd: string, branch: string) => VerificationReport | undefined

const run = promisify(execFile)
const OPTIONS = { encoding: 'utf8' as const, timeout: 30_000, maxBuffer: 8_000_000 }

// Orchestration commits every subtask onto a `frontier/<task>/<n>-<slug>` branch.
// Only those branches are ever listed, merged, or deleted here — a branch the
// user created themselves is never a candidate for destructive actions.
const BRANCH_PREFIX = 'frontier/'

export function isTaskBranch(branch: string): boolean {
  return branch.startsWith(BRANCH_PREFIX) && !branch.includes('..') && !branch.includes(' ')
}

export function assertTaskBranch(branch: string): void {
  if (!isTaskBranch(branch)) throw new Error('Only Frontier task branches can be modified from here.')
}

// Where forge.ts keeps a branch's pull request: in the branch's own config section, which git
// removes together with the branch.
export const PULL_REQUEST_KEY = 'frontier-pull-request'

export function validPullRequestUrl(value: string): string | undefined {
  try {
    const url = new URL(value.trim())
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : undefined
  } catch { return undefined }
}

async function pullRequestUrls(cwd: string): Promise<Map<string, string>> {
  const urls = new Map<string, string>()
  const listed = await gitOrEmpty(cwd, ['config', '-z', '--get-regexp', `^branch\\.${BRANCH_PREFIX}.*\\.${PULL_REQUEST_KEY}$`])
  for (const record of listed.split('\0')) {
    const [key, value = ''] = record.split('\n')
    const url = validPullRequestUrl(value)
    if (url) urls.set(key.slice('branch.'.length, -(PULL_REQUEST_KEY.length + 1)), url)
  }
  return urls
}

// The upstream counts only when it is this branch's own remote copy, not (say) a base it tracks.
function pushState(branch: string, upstream: string, track: string): TaskBranch['pushed'] {
  if (!upstream.startsWith('refs/remotes/') || !upstream.endsWith(`/${branch}`) || track.includes('gone')) return undefined
  return track.includes('ahead') ? 'behind' : 'current'
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await run('git', ['-C', cwd, ...args], OPTIONS)
  return stdout
}

async function gitOrEmpty(cwd: string, args: string[]): Promise<string> {
  try { return await git(cwd, args) } catch { return '' }
}

// Files a branch would bring in, measured from its merge base with HEAD so an
// unrelated commit on the main branch is not reported as part of the subtask.
async function branchFiles(cwd: string, branch: string): Promise<BranchFileChange[]> {
  const [names, counts] = await Promise.all([
    gitOrEmpty(cwd, ['diff', '--name-status', '-z', `HEAD...${branch}`]),
    gitOrEmpty(cwd, ['diff', '--numstat', '-z', `HEAD...${branch}`])
  ])
  const sizes = new Map<string, { additions: number; deletions: number }>()
  const numstat = counts.split('\0').filter(Boolean)
  for (let index = 0; index < numstat.length; index += 1) {
    const match = /^(\d+|-)\t(\d+|-)\t(.*)$/.exec(numstat[index])
    if (!match) continue
    // A rename emits its two paths as the following records.
    const path = match[3] || numstat[index += 2] || ''
    if (path) sizes.set(path, { additions: Number(match[1]) || 0, deletions: Number(match[2]) || 0 })
  }

  const records = names.split('\0').filter(Boolean)
  const files: BranchFileChange[] = []
  for (let index = 0; index < records.length; index += 1) {
    const status = records[index]
    if (!/^[A-Z]/.test(status)) continue
    const path = status.startsWith('R') || status.startsWith('C') ? records[index += 2] : records[++index]
    if (!path) continue
    const action: BranchFileChange['action'] = status.startsWith('A') ? 'create' : status.startsWith('D') ? 'delete' : 'edit'
    files.push({ path, action, ...(sizes.get(path) ?? { additions: 0, deletions: 0 }) })
  }
  return files
}

// Totals for one branch, measured the same way the inbox measures it (from the
// merge base with HEAD), for the head-to-head scoreboard.
export async function branchChangeStats(cwd: string, branch: string): Promise<{ files: number; additions: number; deletions: number }> {
  if (!isTaskBranch(branch)) return { files: 0, additions: 0, deletions: 0 }
  const files = await branchFiles(cwd, branch)
  return {
    files: files.length,
    additions: files.reduce((total, file) => total + file.additions, 0),
    deletions: files.reduce((total, file) => total + file.deletions, 0)
  }
}

export async function listRepoBranches(cwd: string, verificationFor?: VerificationLookup): Promise<BranchRepo | undefined> {
  const inside = (await gitOrEmpty(cwd, ['rev-parse', '--is-inside-work-tree'])).trim()
  if (inside !== 'true') return undefined

  const listed = await gitOrEmpty(cwd, ['for-each-ref', '--format=%(refname:short)%09%(committerdate:iso-strict)%09%(upstream)%09%(upstream:track)%09%(contents:subject)', `refs/heads/${BRANCH_PREFIX}`])
  const rows = listed.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  if (!rows.length) return undefined

  const [currentBranch, status, mergedList, pullRequests] = await Promise.all([
    gitOrEmpty(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']),
    gitOrEmpty(cwd, ['status', '--porcelain']),
    gitOrEmpty(cwd, ['branch', '--merged', 'HEAD', '--list', `${BRANCH_PREFIX}*`]),
    pullRequestUrls(cwd)
  ])
  const merged = new Set(mergedList.split(/\r?\n/).map((line) => line.replace(/^[*+]?\s*/, '').trim()).filter(Boolean))

  const branches: TaskBranch[] = []
  for (const row of rows) {
    const [branch, committedAt, upstream = '', track = '', ...rest] = row.split('\t')
    if (!isTaskBranch(branch)) continue
    const ahead = Number((await gitOrEmpty(cwd, ['rev-list', '--count', `HEAD..${branch}`])).trim()) || 0
    branches.push({
      cwd,
      branch,
      taskId: branch.split('/')[1],
      subject: rest.join('\t') || branch,
      committedAt: committedAt || new Date().toISOString(),
      ahead,
      merged: merged.has(branch),
      files: await branchFiles(cwd, branch),
      verification: verificationFor?.(cwd, branch),
      pushed: pushState(branch, upstream, track),
      pullRequestUrl: pullRequests.get(branch)
    })
  }
  branches.sort((left, right) => right.committedAt.localeCompare(left.committedAt))
  return { cwd, name: basename(cwd) || cwd, currentBranch: currentBranch.trim() || 'HEAD', dirty: Boolean(status.trim()), branches }
}

export async function listBranchInbox(cwds: string[], verificationFor?: VerificationLookup): Promise<BranchRepo[]> {
  const unique = [...new Set(cwds)]
  const repos = await Promise.all(unique.map((cwd) => listRepoBranches(cwd, verificationFor).catch(() => undefined)))
  return repos.filter((repo): repo is BranchRepo => Boolean(repo))
    .sort((left, right) => left.name.localeCompare(right.name))
}

export async function branchFileDiff(cwd: string, branch: string, path: string): Promise<string> {
  assertTaskBranch(branch)
  return await gitOrEmpty(cwd, ['diff', '--no-ext-diff', '--unified=4', `HEAD...${branch}`, '--', path])
}

// `--no-ff` always writes a merge commit, and git refuses to create one without
// a committer identity. Most machines have one, but a fresh install or a
// container does not, and the merge then fails with "empty ident name". Fall
// back to Frontier's own identity only when none is configured, so a user who
// has set one still gets the commit attributed to them.
async function identityArgs(cwd: string): Promise<string[]> {
  const [name, email] = await Promise.all([
    gitOrEmpty(cwd, ['config', 'user.name']),
    gitOrEmpty(cwd, ['config', 'user.email'])
  ])
  return name.trim() && email.trim() ? [] : ['-c', 'user.name=Frontier Proxy', '-c', 'user.email=frontier@local']
}

// Merging rewrites the user's checkout, so refuse on a dirty tree rather than
// risk mixing their uncommitted work into a merge or a conflict.
export async function mergeTaskBranch(cwd: string, branch: string): Promise<{ merged: boolean; message: string }> {
  assertTaskBranch(branch)
  const status = await gitOrEmpty(cwd, ['status', '--porcelain'])
  if (status.trim()) throw new Error('Commit or stash your current changes before merging this branch.')
  try {
    await git(cwd, [...await identityArgs(cwd), 'merge', '--no-ff', '-m', `Merge Frontier subtask ${branch}`, branch])
    return { merged: true, message: `Merged ${branch}` }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    if (/conflict/i.test(detail)) {
      await gitOrEmpty(cwd, ['merge', '--abort'])
      throw new Error(`${branch} conflicts with your current branch. The merge was aborted; resolve it in your terminal.`)
    }
    throw new Error(detail)
  }
}

export async function deleteTaskBranch(cwd: string, branch: string): Promise<void> {
  assertTaskBranch(branch)
  await git(cwd, ['branch', '-D', branch])
}
