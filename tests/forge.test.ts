// Nothing here reaches a real forge: PATH holds only a fake `gh`/`glab`/`ssh` and a link to git, and
// every push lands in a bare repository in a temp directory.
import { execFile, execFileSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { deleteTaskBranch, listRepoBranches } from '../src/main/branches'
import { OrchestrationEngine } from '../src/main/engine'
import { forgeKindFor, forgeStatus, openPullRequest, parseRemoteUrl, pullRequestPageUrl, pushTaskBranch } from '../src/main/forge'
import { JsonStore } from '../src/main/store'
import { freshDefaults } from '../src/shared/defaults'
import { pullRequestDraft } from '../src/shared/pull-request'
import type { ProxyTask, TaskBranch } from '../src/shared/types'
import { noopHydrate } from './test-helpers'

const run = promisify(execFile)
const AUTHOR = ['-c', 'user.name=Frontier Tests', '-c', 'user.email=tests@frontier.local']
const BRANCH = 'frontier/abc12345/1-add-docs'
const PR = 'https://github.com/demo/todo-api/pull/7'
const TOKEN = 'ghp_secrettoken123456'

const FAKE_CLI = `#!/bin/sh
name=\${0##*/}
printf '%s\\n' "$name $*" >> "$FAKE_LOG"
case "$1 $2" in
  "auth status") [ "$name" = gh ] && exit \${FAKE_GH_AUTH:-0}; exit \${FAKE_GLAB_AUTH:-1} ;;
  "pr list"|"mr list") printf '%s' "\${FAKE_LIST:-[]}" ;;
  "pr create"|"mr create")
    [ "$name" = gh ] && /bin/cat > "$FAKE_LOG.stdin"
    if [ -n "$FAKE_FAIL" ]; then printf '%s\\n' "$FAKE_FAIL" >&2; exit 1; fi
    printf 'Creating...\\n%s\\n' "$FAKE_URL" ;;
esac
`

const saved = { ...process.env }
let bin: string
let log: string

beforeEach(async () => {
  bin = await mkdtemp(join(tmpdir(), 'frontier-forge-bin-'))
  log = join(bin, 'calls.log')
  await symlink(execFileSync('/bin/sh', ['-c', 'command -v git']).toString().trim(), join(bin, 'git'))
  Object.assign(process.env, { PATH: bin, FAKE_LOG: log, FAKE_URL: PR, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' })
  delete process.env.GIT_SSH_COMMAND
})
afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key]
  Object.assign(process.env, saved)
})

async function fake(name: string, script = FAKE_CLI): Promise<void> {
  await writeFile(join(bin, name), script)
  await chmod(join(bin, name), 0o755)
}
const git = async (cwd: string, ...args: string[]): Promise<string> => (await run('git', ['-C', cwd, ...args])).stdout.trim()
const calls = async (): Promise<string[]> => (await readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean)

async function commit(cwd: string, file: string): Promise<void> {
  await writeFile(join(cwd, file), `${file}\n`)
  await git(cwd, 'add', '-A')
  await git(cwd, ...AUTHOR, 'commit', '-m', `Add ${file}`)
}

async function repo(): Promise<string> {
  const cwd = await mkdtemp(join(tmpdir(), 'frontier-forge-'))
  await git(cwd, 'init', '-b', 'main')
  await commit(cwd, 'app.js')
  await git(cwd, 'checkout', '-b', BRANCH)
  await commit(cwd, 'DOCS.md')
  await git(cwd, 'checkout', 'main')
  return cwd
}

// `origin` is a bare repo on disk; with a `url`, it reads as that forge while pushes still go to disk.
async function withRemote(url?: string): Promise<{ cwd: string; bare: string }> {
  const cwd = await repo()
  const bare = await mkdtemp(join(tmpdir(), 'frontier-forge-bare-'))
  await git(bare, 'init', '--bare', '-b', 'main')
  await git(cwd, 'remote', 'add', 'origin', url ?? bare)
  if (url) await git(cwd, 'config', `url.${bare}.pushInsteadOf`, url)
  await git(cwd, 'push', 'origin', 'main')
  return { cwd, bare }
}
const GITHUB = 'https://github.com/demo/todo-api.git'
const input = { title: '-Add docs', body: 'The body.\nTwo lines.', draft: true }

describe('remote URLs and forge kinds', () => {
  it.each([
    ['https://github.com/o/r.git', 'github.com', 'o/r'],
    ['https://user:tok@github.com:8443/o/r/', 'github.com:8443', 'o/r'],
    ['ssh://git@gitlab.example.com:2222/group/sub/repo.git', 'gitlab.example.com', 'group/sub/repo'],
    ['git@github.com:owner/repo.git', 'github.com', 'owner/repo'],
    ['work:owner/repo', 'work', 'owner/repo']
  ])('parses %s', (url, host, path) => expect(parseRemoteUrl(url)).toEqual({ host, path }))

  it.each(['/srv/repo.git', '../repo.git', 'file:///srv/repo.git', 'C:\\repos\\app', 'ext::sh -c x', 'https://github.com/only-owner', '-oProxyCommand=x:a/b', 'https://user:123/abc@github.com/o/r'])(
    'rejects %s', (url) => expect(parseRemoteUrl(url)).toBeUndefined())

  it('names the forge from the host', () => {
    expect([forgeKindFor('github.com'), forgeKindFor('acme.ghe.com'), forgeKindFor('gitlab.com'), forgeKindFor('gitlab.acme.io:8443'), forgeKindFor('bitbucket.org'), forgeKindFor('notgithub.com')])
      .toEqual(['github', 'github', 'gitlab', 'gitlab', undefined, undefined])
  })
})

describe.skipIf(process.platform === 'win32')('forge status', () => {
  it('has nowhere to push without a remote', async () => {
    const status = await forgeStatus(await repo())
    expect(status).toMatchObject({ ready: false, canPush: false })
    expect(status.reason).toContain('no remote')
  })

  it('can push to a local remote but opens no pull request there', async () => {
    const { cwd } = await withRemote()
    expect(await forgeStatus(cwd)).toMatchObject({ remote: 'origin', canPush: true, ready: false, reason: expect.stringContaining('GitHub or GitLab') })
  })

  it('reports gh missing, signed out, then ready', async () => {
    const { cwd } = await withRemote(GITHUB)
    expect((await forgeStatus(cwd)).reason).toContain('not installed')
    await fake('gh')
    process.env.FAKE_GH_AUTH = '1'
    expect((await forgeStatus(cwd)).reason).toContain('gh auth login --hostname github.com')
    process.env.FAKE_GH_AUTH = '0'
    expect(await forgeStatus(cwd)).toEqual({ cwd, remote: 'origin', host: 'github.com', repo: 'demo/todo-api', kind: 'github', cli: 'gh', ready: true, canPush: true, baseBranch: 'main' })
    expect((await calls()).every((call) => call.startsWith('gh auth status --hostname github.com'))).toBe(true)
  })

  it('probes an unknown host and resolves an SSH alias', async () => {
    await fake('gh')
    await fake('glab')
    const { cwd } = await withRemote('https://code.acme.test/group/app.git')
    Object.assign(process.env, { FAKE_GH_AUTH: '1', FAKE_GLAB_AUTH: '0' })
    expect(await forgeStatus(cwd)).toMatchObject({ kind: 'gitlab', cli: 'glab', ready: true })
    await fake('ssh', '#!/bin/sh\nprintf "user git\\nhostname github.com\\n"\n')
    await git(cwd, 'remote', 'set-url', 'origin', 'git@work:demo/todo-api.git')
    process.env.FAKE_GH_AUTH = '0'
    expect(await forgeStatus(cwd)).toMatchObject({ host: 'github.com', kind: 'github', ready: true })
  })
})

describe.skipIf(process.platform === 'win32')('pushing', () => {
  it('lands the branch, sets its upstream, and tracks what is still unpushed', async () => {
    const { cwd, bare } = await withRemote()
    expect((await listRepoBranches(cwd))!.branches[0].pushed).toBeUndefined()
    await pushTaskBranch(cwd, BRANCH, 'origin')
    expect(await git(bare, 'rev-parse', BRANCH)).toBe(await git(cwd, 'rev-parse', BRANCH))
    expect(await git(cwd, 'rev-parse', '--abbrev-ref', `${BRANCH}@{upstream}`)).toBe(`origin/${BRANCH}`)
    expect((await listRepoBranches(cwd))!.branches[0].pushed).toBe('current')
    await git(cwd, 'checkout', BRANCH)
    await commit(cwd, 'more.md')
    await git(cwd, 'checkout', 'main')
    expect((await listRepoBranches(cwd))!.branches[0].pushed).toBe('behind')
  })

  it('refuses other branches, refspecs and option-like remotes', async () => {
    const { cwd } = await withRemote()
    await expect(pushTaskBranch(cwd, 'main', 'origin')).rejects.toThrow('Only Frontier task branches')
    await expect(pushTaskBranch(cwd, `${BRANCH}:refs/heads/main`, 'origin')).rejects.toThrow('no branch')
    await expect(pushTaskBranch(cwd, BRANCH, '--mirror')).rejects.toThrow('not a remote')
    await expect(pushTaskBranch(cwd, BRANCH, 'elsewhere')).rejects.toThrow('not a remote')
  })

  it('never forces over a diverged remote', async () => {
    const { cwd, bare } = await withRemote()
    await git(cwd, 'push', 'origin', `${BRANCH}:${BRANCH}`)
    const remoteHead = await git(bare, 'rev-parse', BRANCH)
    await git(cwd, 'checkout', BRANCH)
    await git(cwd, ...AUTHOR, 'commit', '--amend', '-m', 'Rewritten')
    await git(cwd, 'checkout', 'main')
    await expect(pushTaskBranch(cwd, BRANCH, 'origin')).rejects.toThrow(/never force-pushes[\s\S]*Git said:/)
    expect(await git(bare, 'rev-parse', BRANCH)).toBe(remoteHead)
  })
})

describe.skipIf(process.platform === 'win32')('pull requests', () => {
  beforeEach(async () => { await fake('gh') })

  it('pushes, passes exact arguments with the body on stdin, and remembers the address with the branch', async () => {
    const { cwd, bare } = await withRemote(GITHUB)
    expect(await openPullRequest(cwd, BRANCH, input)).toBe(PR)
    expect(await git(bare, 'rev-parse', BRANCH)).toBe(await git(cwd, 'rev-parse', BRANCH))
    expect((await calls()).slice(-2)).toEqual([
      `gh pr list --repo github.com/demo/todo-api --head ${BRANCH} --state open --json url`,
      `gh pr create --repo github.com/demo/todo-api --head ${BRANCH} --base main --title=-Add docs --body-file - --draft`
    ])
    expect(await readFile(`${log}.stdin`, 'utf8')).toBe(input.body)
    expect((await listRepoBranches(cwd))!.branches[0]).toMatchObject({ pullRequestUrl: PR, pushed: 'current' })
    expect(await pullRequestPageUrl(cwd, BRANCH)).toBe(PR)
    await deleteTaskBranch(cwd, BRANCH)
    await expect(git(cwd, 'config', `branch.${BRANCH}.frontier-pull-request`)).rejects.toThrow()
  })

  it('returns the open pull request instead of creating a second one', async () => {
    const { cwd } = await withRemote(GITHUB)
    process.env.FAKE_LIST = JSON.stringify([{ url: PR }])
    expect(await openPullRequest(cwd, BRANCH, input)).toBe(PR)
    expect((await calls()).some((call) => call.startsWith('gh pr create'))).toBe(false)
  })

  it('opens a merge request with glab', async () => {
    await fake('glab')
    const { cwd } = await withRemote('https://gitlab.com/group/sub/app.git')
    const url = 'https://gitlab.com/group/sub/app/-/merge_requests/3'
    Object.assign(process.env, { FAKE_GLAB_AUTH: '0', FAKE_URL: url })
    expect(await openPullRequest(cwd, BRANCH, { ...input, body: 'Body', draft: false })).toBe(url)
    expect((await calls()).slice(-1)[0]).toBe(`glab mr create --repo https://gitlab.com/group/sub/app --source-branch ${BRANCH} --target-branch main --title=-Add docs --description=Body --yes`)
  })

  it('rejects an address on another host and says the push happened', async () => {
    const { cwd } = await withRemote(GITHUB)
    process.env.FAKE_URL = 'https://evil.example/demo/todo-api/pull/1'
    await expect(openPullRequest(cwd, BRANCH, input)).rejects.toThrow(/The branch was pushed, but .*did not report an address on github.com/)
    expect((await listRepoBranches(cwd))!.branches[0].pullRequestUrl).toBeUndefined()
    await git(cwd, 'config', `branch.${BRANCH}.frontier-pull-request`, 'https://evil.example/x')
    await expect(pullRequestPageUrl(cwd, BRANCH)).rejects.toThrow('no pull request address')
  })

  it('keeps a token in the remote URL out of every value and error', async () => {
    const url = `https://someone:${TOKEN}@github.com/demo/todo-api.git`
    const { cwd } = await withRemote(url)
    expect(JSON.stringify(await forgeStatus(cwd))).not.toContain(TOKEN)
    process.env.FAKE_FAIL = `HTTP 422 for ${url} (token ${TOKEN})`
    const failed = await openPullRequest(cwd, BRANCH, input).then(() => '', (error: Error) => error.message)
    expect(failed).toContain('The branch was pushed, but')
    expect(failed).not.toContain(TOKEN)
    expect(JSON.stringify(await listRepoBranches(cwd))).not.toContain(TOKEN)
    // A push to a closed local port: git fails at once, without leaving the machine.
    await git(cwd, 'config', 'remote.origin.pushurl', `https://someone:${TOKEN}@127.0.0.1:1/demo/todo-api.git`)
    const refused = await pushTaskBranch(cwd, BRANCH, 'origin').then(() => '', (error: Error) => error.message)
    expect(refused).toContain('Git said:')
    expect(refused).not.toContain(TOKEN)
  })
})

describe.skipIf(process.platform === 'win32')('engine', () => {
  async function engineFor(cwd: string): Promise<OrchestrationEngine> {
    const store = new JsonStore(join(await mkdtemp(join(tmpdir(), 'frontier-forge-state-')), 'state.json'))
    const settings = freshDefaults()
    const task = {
      id: 'abc12345', prompt: 'docs', cwd, mode: 'balanced', type: 'coding', status: 'completed', createdAt: new Date().toISOString(), output: '', attempts: [],
      subtasks: [{ id: 's1', title: 'Add docs', prompt: 'docs', type: 'coding', status: 'completed', output: '', providerId: 'claude', branch: BRANCH, committed: true }]
    } as unknown as ProxyTask
    await store.save({ settings, tasks: [task] })
    const engine = new OrchestrationEngine(store, undefined, undefined, undefined, undefined, noopHydrate)
    await engine.initialize()
    return engine
  }
  const outcomes = (engine: OrchestrationEngine) => engine.snapshot().providers.find((provider) => provider.id === 'claude')?.runtime.outcomes?.coding

  it('refuses a folder that is not under review', async () => {
    const { cwd } = await withRemote()
    const engine = await engineFor(cwd)
    const other = (await withRemote()).cwd
    await expect(engine.forgeStatus(other)).rejects.toThrow('not one of the repositories')
    await expect(engine.pushBranch(other, BRANCH)).rejects.toThrow('not one of the repositories')
    await expect(engine.openPullRequest(other, BRANCH, input)).rejects.toThrow('not one of the repositories')
    await expect(engine.pullRequestPage(other, BRANCH)).rejects.toThrow('not one of the repositories')
  })

  it('records nothing for pushing, opening, or deleting a branch that has a pull request', async () => {
    await fake('gh')
    const { cwd } = await withRemote(GITHUB)
    const engine = await engineFor(cwd)
    await engine.pushBranch(cwd, BRANCH)
    const [inbox] = await engine.openPullRequest(cwd, BRANCH, input)
    expect(inbox.branches[0].pullRequestUrl).toBe(PR)
    await engine.deleteBranch(cwd, BRANCH)
    expect(outcomes(engine)).toBeUndefined()
  })

  it('still counts deleting a pushed branch with no pull request as discarded', async () => {
    const { cwd } = await withRemote()
    const engine = await engineFor(cwd)
    await engine.pushBranch(cwd, BRANCH)
    await engine.deleteBranch(cwd, BRANCH)
    expect(outcomes(engine)).toMatchObject({ discarded: 1 })
  })
})

describe('pull request draft', () => {
  const branch: TaskBranch = {
    cwd: '/Users/someone/secret', branch: BRANCH, taskId: 'abc12345', subject: 'Frontier subtask: Add docs', committedAt: '', ahead: 1, merged: false,
    files: Array.from({ length: 23 }, (_, index) => ({ path: `src/f${index}.ts`, action: 'edit' as const, additions: 2, deletions: 1 }))
  }
  const check = (name: string, ok: boolean) => ({ name, command: `/Users/someone/bin/${name}`, ok, exitCode: ok ? 0 : 2, durationMs: 1, output: 'log' })

  it('summarises files and checks without a local path', () => {
    const draft = pullRequestDraft({ ...branch, verification: { ran: true, ok: false, at: '', checks: [check('lint', true), check('/opt/tools/test', false)] } })
    expect(draft.title).toBe('Frontier subtask: Add docs')
    expect(draft.body).toContain('Changed files (23, +46 −23):')
    expect(draft.body).toContain('- and 3 more')
    expect(draft.body).not.toContain('src/f20.ts')
    expect(draft.body).toContain('- lint: passed\n- test: failed (exit 2)')
    expect(draft.body).not.toMatch(/\/Users|\/opt/)
    expect(draft.body.endsWith('Prepared with Frontier Proxy.')).toBe(true)
  })

  it('never claims a pass when nothing ran', () => {
    for (const verification of [undefined, { ran: false, ok: false, at: '', checks: [] }]) {
      const { body } = pullRequestDraft({ ...branch, verification })
      expect(body).not.toContain('passed')
      expect(body).toMatch(/nothing was run|No checks were recorded/)
    }
  })
})
