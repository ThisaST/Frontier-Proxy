// Pushing a Frontier branch and opening its pull request, delegated to the CLI the user is already
// signed in to (`gh` for GitHub, `glab` for GitLab). Frontier holds no forge token: it never reads,
// stores or asks for one, never runs a login command, and never force-pushes. No Electron import.
import spawn from 'cross-spawn'
import type { ForgeStatus, PullRequestInput } from '../shared/types'
import { assertTaskBranch, PULL_REQUEST_KEY, validPullRequestUrl } from './branches'

type ForgeKind = NonNullable<ForgeStatus['kind']>
interface Result { code: number | null; stdout: string; stderr: string; missing?: boolean; timedOut?: boolean }
interface RunOptions { cwd: string; timeout?: number; env?: NodeJS.ProcessEnv; input?: string }

const CLI = { github: 'gh', gitlab: 'glab' } as const
const INSTALL = {
  github: 'The GitHub CLI (gh) is not installed. Install it from https://cli.github.com (macOS: brew install gh), then Refresh.',
  gitlab: 'The GitLab CLI (glab) is not installed. Install it from https://gitlab.com/gitlab-org/cli (macOS: brew install glab), then Refresh.'
}
const MAX_OUTPUT = 1_000_000

// Never a shell, and always bounded: on the deadline the whole process group goes, so an ssh or a
// hook that git started cannot keep the call hanging.
function run(command: string, args: string[], { cwd, timeout = 15_000, env, input }: RunOptions): Promise<Result> {
  return new Promise((resolve) => {
    const grouped = process.platform !== 'win32'
    const child = spawn(command, args, { cwd, shell: false, detached: grouped, windowsHide: true, env: { ...process.env, ...env } })
    let stdout = '', stderr = '', done = false
    let drain: NodeJS.Timeout | undefined
    const finish = (result: Partial<Result>): void => {
      if (done) return
      done = true
      clearTimeout(timer); clearTimeout(drain)
      child.stdout?.destroy(); child.stderr?.destroy()
      resolve({ code: null, stdout, stderr, ...result })
    }
    const timer = setTimeout(() => {
      try { if (grouped && child.pid) process.kill(-child.pid, 'SIGKILL'); else child.kill('SIGKILL') } catch { /* already gone */ }
      finish({ timedOut: true })
    }, timeout)
    child.stdout?.on('data', (chunk) => { if (stdout.length < MAX_OUTPUT) stdout += String(chunk) })
    child.stderr?.on('data', (chunk) => { if (stderr.length < MAX_OUTPUT) stderr += String(chunk) })
    child.on('error', (error: NodeJS.ErrnoException) => finish({ missing: error.code === 'ENOENT', stderr: error.message }))
    // A lingering grandchild (ssh ControlPersist) can hold the pipes open after the exit.
    child.on('exit', (code) => { drain = setTimeout(() => finish({ code }), 1_000) })
    child.on('close', (code) => finish({ code }))
    child.stdin?.on('error', () => {})
    child.stdin?.end(input ?? '')
  })
}

async function git(cwd: string, args: string[]): Promise<string> {
  const result = await run('git', ['-C', cwd, ...args], { cwd })
  return result.code === 0 ? result.stdout.trim() : ''
}

export function parseRemoteUrl(value: string): { host: string; path: string } | undefined {
  const url = value.trim()
  let host = '', path = ''
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
    try {
      const parsed = new URL(url)
      const protocol = parsed.protocol.slice(0, -1)
      if (!['https', 'http', 'ssh', 'git+ssh', 'git'].includes(protocol)) return undefined
      // Only a web port says anything about where the forge's pages and API are.
      host = protocol.startsWith('http') ? parsed.host : parsed.hostname
      path = parsed.pathname
    } catch { return undefined }
  } else {
    // scp-like `user@host:path`. A one-letter host is a Windows drive, `::` a remote helper.
    const match = /^(?:[^@/\\:]+@)?([^@/\\:]{2,}):(?!:)(.+)$/.exec(url)
    if (!match) return undefined
    ;[, host, path] = match
  }
  path = path.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '')
  const parts = path.split('/')
  if (!/^[a-z0-9][a-z0-9._-]*(:\d+)?$/i.test(host) || parts.length < 2 || path.includes('@') || parts.some((part) => !part || part.startsWith('-') || part === '..')) return undefined
  return { host: host.toLowerCase(), path }
}

export function forgeKindFor(host: string): ForgeKind | undefined {
  const name = host.toLowerCase().replace(/:\d+$/, '')
  if (name === 'github.com' || name.endsWith('.ghe.com')) return 'github'
  return name === 'gitlab.com' || name.split('.').some((label) => label.includes('gitlab')) ? 'gitlab' : undefined
}

// A remote URL may embed a token. Everything that leaves this module goes through here.
function redactor(urls: string[]): (text: string) => string {
  const secrets = urls.flatMap((url) => /^[a-z][a-z0-9+.-]*:\/\/([^/\s]*)@/i.exec(url)?.[1].split(':') ?? []).filter((part) => part.length >= 6)
  return (text) => secrets.reduce((out, secret) => out.split(secret).join('***'), text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s'"]*@/gi, '$1'))
}

function words(result: Result, redact: (text: string) => string): string {
  if (result.timedOut) return 'It did not finish in time.'
  const text = redact((result.stderr.trim() || result.stdout.trim())).trim()
  return text.length > 800 ? `…${text.slice(-800)}` : text || `Exit code ${result.code}.`
}

async function currentBranch(cwd: string): Promise<string> { return await git(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']) }

async function chooseRemote(cwd: string): Promise<string | undefined> {
  const remotes = (await git(cwd, ['remote'])).split(/\r?\n/).filter((name) => name && !name.startsWith('-'))
  const current = await currentBranch(cwd)
  const upstream = current ? await git(cwd, ['config', `branch.${current}.remote`]) : ''
  return [upstream, 'origin'].find((name) => remotes.includes(name)) ?? (remotes.length === 1 ? remotes[0] : undefined)
}

// The forge repository a remote points at. An SSH alias (`git@work:org/repo`) is resolved through
// the user's own ssh config, and the SSH-over-443 hosts map back to their forge.
async function remoteTarget(cwd: string, remote: string): Promise<{ host: string; path: string } | undefined> {
  const url = await git(cwd, ['remote', 'get-url', remote])
  const target = parseRemoteUrl(url)
  if (!target) return undefined
  let host = target.host
  if (!host.includes('.') && !/^https?:/i.test(url)) {
    const config = await run('ssh', ['-G', host], { cwd, timeout: 5_000 })
    const resolved = /^hostname (\S+)$/im.exec(config.stdout)?.[1]?.toLowerCase()
    if (config.code === 0 && resolved && /^[a-z0-9][a-z0-9._-]*$/.test(resolved)) host = resolved
  }
  if (host === 'ssh.github.com') host = 'github.com'
  if (host === 'altssh.gitlab.com') host = 'gitlab.com'
  return { host, path: target.path }
}

const CLI_ENV = { GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', NO_COLOR: '1', NO_PROMPT: '1' }

async function signedIn(cwd: string, kind: ForgeKind, host: string): Promise<'yes' | 'no' | 'missing'> {
  const result = await run(CLI[kind], ['auth', 'status', '--hostname', host], { cwd, env: CLI_ENV })
  return result.missing ? 'missing' : result.code === 0 ? 'yes' : 'no'
}

const signedOut = (kind: ForgeKind, host: string): string =>
  `${CLI[kind]} is not signed in to ${host} (or could not reach it). Run \`${CLI[kind]} auth login --hostname ${host}\` in a terminal, then Refresh.`

async function baseBranch(cwd: string, remote: string): Promise<string | undefined> {
  const prefix = `refs/remotes/${remote}/`
  const head = await git(cwd, ['symbolic-ref', '--quiet', `${prefix}HEAD`])
  if (head.startsWith(prefix)) return head.slice(prefix.length)
  const current = await currentBranch(cwd)
  for (const name of [current.startsWith('frontier/') ? '' : current, 'main', 'master']) {
    if (name && await git(cwd, ['rev-parse', '--verify', '--quiet', `${prefix}${name}`])) return name
  }
  return undefined
}

export async function forgeStatus(cwd: string): Promise<ForgeStatus> {
  const remote = await chooseRemote(cwd)
  if (!remote) {
    const several = await git(cwd, ['remote'])
    return { cwd, ready: false, canPush: false, reason: several ? 'This repository has several remotes and none is called origin. Set an upstream for your current branch to choose one.' : 'This repository has no remote, so there is nowhere to push.' }
  }
  const status: ForgeStatus = { cwd, remote, ready: false, canPush: true }
  const target = await remoteTarget(cwd, remote)
  const unsupported = 'Pull requests need a GitHub or GitLab remote.'
  if (!target) return { ...status, reason: unsupported }
  Object.assign(status, { host: target.host, repo: target.path, baseBranch: await baseBranch(cwd, remote) })
  let kind = forgeKindFor(target.host)
  let auth: Awaited<ReturnType<typeof signedIn>>
  if (kind) auth = await signedIn(cwd, kind, target.host)
  else {
    // A self-hosted forge: whichever CLI is signed in to this host says what it is.
    auth = await signedIn(cwd, 'github', target.host)
    if (auth === 'yes') kind = 'github'
    else if ((auth = await signedIn(cwd, 'gitlab', target.host)) === 'yes') kind = 'gitlab'
    else return { ...status, reason: `${unsupported} If ${target.host} is GitHub Enterprise or a self-hosted GitLab, sign in with \`gh auth login --hostname ${target.host}\` or \`glab auth login --hostname ${target.host}\`, then Refresh.` }
  }
  Object.assign(status, { kind, cli: CLI[kind] })
  if (auth === 'yes') return { ...status, ready: true }
  return { ...status, reason: auth === 'missing' ? INSTALL[kind] : signedOut(kind, target.host) }
}

async function remoteUrls(cwd: string, remote: string): Promise<string[]> {
  return [await git(cwd, ['remote', 'get-url', '--all', remote]), await git(cwd, ['remote', 'get-url', '--push', '--all', remote])].join('\n').split(/\r?\n/).filter(Boolean)
}

async function assertLocalBranch(cwd: string, branch: string): Promise<void> {
  assertTaskBranch(branch)
  // check-ref-format refuses `:`, `*` and the rest of what would turn a name into a different refspec.
  const valid = await run('git', ['-C', cwd, 'check-ref-format', `refs/heads/${branch}`], { cwd })
  if (valid.code !== 0 || !await git(cwd, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`])) throw new Error(`There is no branch called ${branch} here.`)
}

export async function pushTaskBranch(cwd: string, branch: string, remote: string): Promise<void> {
  await assertLocalBranch(cwd, branch)
  if (remote.startsWith('-') || !(await git(cwd, ['remote'])).split(/\r?\n/).includes(remote)) throw new Error('That is not a remote of this repository.')
  const env: NodeJS.ProcessEnv = { GIT_TERMINAL_PROMPT: '0' }
  // Never wait on a passphrase or host-key prompt nobody can see; a user's own ssh command wins.
  if (!process.env.GIT_SSH_COMMAND && !process.env.GIT_SSH && !await git(cwd, ['config', 'core.sshCommand'])) env.GIT_SSH_COMMAND = 'ssh -o BatchMode=yes'
  const ref = `refs/heads/${branch}`
  const result = await run('git', ['-C', cwd, 'push', '--set-upstream', remote, `${ref}:${ref}`], { cwd, env, timeout: 120_000 })
  if (result.code === 0) return
  const said = words(result, redactor(await remoteUrls(cwd, remote)))
  const why = /non-fast-forward|fetch first/i.test(said) ? `${remote} already has commits on ${branch} that this copy does not, so the push was refused. Frontier never force-pushes.`
    : /authentication failed|permission denied|could not read (username|password)|terminal prompts disabled|returned error: 40[13]/i.test(said) ? `Git could not sign in to ${remote}. Check that you can push from a terminal.`
      : `Could not push ${branch} to ${remote}.`
  throw new Error(`${why} Git said: ${said}`)
}

const hostname = (host: string): string => host.replace(/:\d+$/, '')

// Only a plain https address on the repository's own host is ever remembered or opened.
function onHost(value: unknown, host: string): string | undefined {
  const url = typeof value === 'string' ? validPullRequestUrl(value) : undefined
  return url && new URL(url).hostname === hostname(host) ? url : undefined
}

async function existingRequest(cwd: string, kind: ForgeKind, repo: string, branch: string): Promise<unknown> {
  const args = kind === 'github'
    ? ['pr', 'list', '--repo', repo, '--head', branch, '--state', 'open', '--json', 'url']
    : ['mr', 'list', '--repo', repo, '--source-branch', branch, '--output', 'json']
  const result = await run(CLI[kind], args, { cwd, env: CLI_ENV, timeout: 30_000 })
  if (result.code !== 0) throw new Error(words(result, (text) => text))
  const listed = JSON.parse(result.stdout || '[]') as Array<{ url?: string; web_url?: string }>
  return kind === 'github' ? listed[0]?.url : listed[0]?.web_url
}

export async function openPullRequest(cwd: string, branch: string, input: PullRequestInput): Promise<string> {
  await assertLocalBranch(cwd, branch)
  const title = String(input?.title ?? '').trim()
  if (!title) throw new Error('A pull request needs a title.')
  const status = await forgeStatus(cwd)
  const { kind, host, remote, baseBranch: base } = status
  if (!status.ready || !kind || !host || !remote) throw new Error(status.reason ?? 'Pull requests are not available for this repository.')
  await pushTaskBranch(cwd, branch, remote)
  const redact = redactor(await remoteUrls(cwd, remote))
  try {
    // glab reads a bare HOST/group/project as a group path, so it gets the full URL.
    const repo = kind === 'github' ? `${host}/${status.repo}` : `https://${host}/${status.repo}`
    let url = onHost(await existingRequest(cwd, kind, repo, branch), host)
    if (!url) {
      const body = String(input.body ?? '')
      const args = kind === 'github'
        ? ['pr', 'create', '--repo', repo, '--head', branch, ...(base ? ['--base', base] : []), `--title=${title}`, '--body-file', '-']
        // A description of just "-" would make glab open an editor.
        : ['mr', 'create', '--repo', repo, '--source-branch', branch, ...(base ? ['--target-branch', base] : []), `--title=${title}`, `--description=${body.trim() === '-' ? '' : body}`, '--yes']
      if (input.draft) args.push('--draft')
      const result = await run(CLI[kind], args, { cwd, env: CLI_ENV, timeout: 60_000, input: kind === 'github' ? body : undefined })
      if (result.code !== 0) throw new Error(words(result, redact))
      url = (result.stdout.match(/https:\/\/\S+/g) ?? []).map((found) => onHost(found, host)).filter(Boolean).pop()
      if (!url) throw new Error(`${CLI[kind]} did not report an address on ${host}. Check the repository on the forge.`)
    }
    await git(cwd, ['config', `branch.${branch}.${PULL_REQUEST_KEY}`, url])
    return url
  } catch (error) {
    throw new Error(`The branch was pushed, but the ${kind === 'gitlab' ? 'merge' : 'pull'} request could not be created: ${redact(error instanceof Error ? error.message : String(error))}`)
  }
}

// The stored address, re-checked against the repository's remote before anything opens it.
export async function pullRequestPageUrl(cwd: string, branch: string): Promise<string> {
  assertTaskBranch(branch)
  const stored = await git(cwd, ['config', `branch.${branch}.${PULL_REQUEST_KEY}`])
  const remote = await chooseRemote(cwd)
  const target = remote ? await remoteTarget(cwd, remote) : undefined
  const url = target ? onHost(stored, target.host) : undefined
  if (!url) throw new Error('There is no pull request address for this branch on its repository’s host.')
  return url
}
