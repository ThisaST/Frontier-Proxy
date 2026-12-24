// "Test connection" for one MCP server (Settings → Context & Tools): start it (or call it), run the
// MCP handshake, count its tools, and put it away again. It launches the user's real command, so it
// only runs on an explicit click. Never throws — a failure is a result carrying the server's own
// words, with the server's secrets redacted.
import type { ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import spawn from 'cross-spawn'
import type { McpServerConfig, McpTestResult } from '../shared/types'

export interface McpTestOptions {
  fetch?: typeof fetch
  timeoutMs?: number
  cwd?: string
  // Sent as clientInfo.version.
  version?: string
}

const PROTOCOL_VERSION = '2025-06-18'
const DETAIL_LIMIT = 2_000
// Kept larger than what is shown, so redaction sees a secret whole before the final cut.
const BUFFER_LIMIT = 64_000
const BODY_LIMIT = 4_000_000
const KILL_GRACE_MS = 500
const EXIT_GRACE_MS = 150
const TOOLS_TIMEOUT_MS = 10_000
const SECRET_NAME = /key|token|secret|passw|pwd|auth|credential|sig|code|(^|_)pat($|_)/i

type Json = Record<string, unknown>
interface Reached { serverName?: string; serverVersion?: string; toolCount?: number }

class Failure extends Error {
  constructor(message: string, readonly detail?: string) { super(message) }
}

const isRecord = (value: unknown): value is Json => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const tail = (text: string, limit = BUFFER_LIMIT): string => text.length > limit ? text.slice(-limit) : text

function parseJson(text: string): unknown {
  try { return JSON.parse(text) } catch { return undefined }
}

// The response (not a server-initiated request) carrying our id, alone or inside a batch.
function replyFor(value: unknown, id: number): Json | undefined {
  return (Array.isArray(value) ? value : [value]).find((item): item is Json => isRecord(item) && item.id === id && !('method' in item) && ('result' in item || 'error' in item))
}

// ---- `${VAR}` / `${VAR:-default}`, as Claude Code expands them in MCP config ----

function expandServer(server: McpServerConfig, secrets: Set<string>): McpServerConfig {
  const expand = (value: string): string => value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_match, name: string, fallback: string | undefined) => {
    const found = process.env[name]
    if (found && SECRET_NAME.test(name)) secrets.add(found)
    if (fallback !== undefined) return found || fallback
    if (found === undefined) throw new Failure(`The environment variable ${name} is not set in Frontier's environment and has no default.`)
    return found
  })
  const values = (record: Record<string, string> | undefined): Record<string, string> =>
    Object.fromEntries(Object.entries(record ?? {}).map(([key, value]) => [key, expand(String(value))]))
  return server.transport === 'stdio'
    ? { ...server, command: expand(server.command?.trim() ?? ''), args: (server.args ?? []).map(expand), env: values(server.env), url: undefined, headers: undefined }
    : { ...server, url: expand(server.url?.trim() ?? ''), headers: values(server.headers), command: undefined, args: undefined, env: undefined }
}

// ---- Redaction ----

function collectSecrets(server: McpServerConfig, secrets: Set<string>): void {
  for (const value of [...Object.values(server.env ?? {}), ...Object.values(server.headers ?? {})]) {
    const text = String(value)
    secrets.add(text)
    const token = /^\s*(?:bearer|basic|token|apikey)\s+(\S+)/i.exec(text)?.[1]
    if (token) secrets.add(token)
  }
  const args = server.args ?? []
  args.forEach((arg, index) => {
    const flag = /^--?([^=]+)(?:=(.*))?$/.exec(arg)
    if (flag && SECRET_NAME.test(flag[1])) secrets.add(flag[2] ?? args[index + 1] ?? '')
  })
  for (const value of [server.url, ...args]) {
    if (!value || !/^https?:\/\//i.test(value)) continue
    let url: URL
    try { url = new URL(value) } catch { continue }
    for (const part of [url.username, url.password]) if (part) { secrets.add(part); secrets.add(safeDecode(part)) }
    for (const [name, item] of url.searchParams) if (SECRET_NAME.test(name) || item.length >= 20) secrets.add(item)
  }
}

function safeDecode(value: string): string {
  try { return decodeURIComponent(value) } catch { return value }
}

function safeEncode(value: string): string {
  try { return encodeURIComponent(value) } catch { return value }
}

function redactor(secrets: Set<string>): (text: string) => string {
  return (text) => {
    // Each secret also as it looks trimmed, JSON-escaped and URL-encoded; longest first.
    const forms = [...secrets].flatMap((secret) => [secret, secret.trim(), JSON.stringify(secret).slice(1, -1), safeEncode(secret)])
    let clean = text.replace(/\x1b(?:\[[0-?]*[ -\/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-_])/g, '')
    for (const form of [...new Set(forms)].filter((item) => item.length >= 6).sort((a, b) => b.length - a.length)) clean = clean.split(form).join('[redacted]')
    return clean
  }
}

// ---- The handshake, shared by every transport ----

interface Channel {
  request(id: number, method: string, params: Json, signal: AbortSignal): Promise<Json>
  notify(method: string): Promise<void>
}

async function handshake(channel: Channel, version: string, deadline: AbortSignal): Promise<Reached> {
  const reply = await channel.request(1, 'initialize', { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'frontier-proxy', version } }, deadline)
  if (reply.error !== undefined) {
    const error = isRecord(reply.error) ? reply.error : {}
    throw new Failure(`The server rejected initialize: ${String(error.message ?? JSON.stringify(reply.error))}${error.code === undefined ? '' : ` (code ${String(error.code)})`}.`, error.data === undefined ? undefined : JSON.stringify(error.data))
  }
  if (!isRecord(reply.result)) throw new Failure('The server answered initialize without a result.', JSON.stringify(reply))
  const info = isRecord(reply.result.serverInfo) ? reply.result.serverInfo : {}
  const reached: Reached = {
    serverName: typeof info.name === 'string' ? info.name : undefined,
    serverVersion: typeof info.version === 'string' ? info.version : undefined
  }
  // From here on the server is reachable: nothing below may turn it into a failure.
  try {
    await channel.notify('notifications/initialized')
    if (isRecord(reply.result.capabilities) && reply.result.capabilities.tools !== undefined) {
      const listed = await channel.request(2, 'tools/list', {}, AbortSignal.any([deadline, AbortSignal.timeout(TOOLS_TIMEOUT_MS)]))
      // A paginated list's first page is not the count, so none is reported.
      if (isRecord(listed.result) && Array.isArray(listed.result.tools) && !listed.result.nextCursor) reached.toolCount = listed.result.tools.length
    }
  } catch { /* the count is a bonus */ }
  return reached
}

// ---- stdio ----

const liveGroups = new Set<number>()
let exitHooked = false

function signalGroup(child: ChildProcess, signal: NodeJS.Signals | 0): boolean {
  if (!child.pid) return false
  try {
    if (process.platform !== 'win32') process.kill(-child.pid, signal)
    else if (signal) spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('error', () => undefined)
    else return child.exitCode === null && child.signalCode === null
    return true
  } catch { return false }
}

// SIGTERM to the whole group (npx has children), SIGKILL after a bounded grace. Never waits for pipes.
async function killGroup(child: ChildProcess): Promise<void> {
  if (signalGroup(child, 'SIGTERM')) {
    const until = Date.now() + KILL_GRACE_MS
    while (Date.now() < until && signalGroup(child, 0)) await new Promise((resolve) => setTimeout(resolve, 20))
    signalGroup(child, 'SIGKILL')
  }
  if (child.pid) liveGroups.delete(child.pid)
  child.stdin?.destroy(); child.stdout?.destroy(); child.stderr?.destroy(); child.unref()
}

async function testStdio(server: McpServerConfig, options: McpTestOptions, deadline: AbortSignal): Promise<Reached> {
  const command = server.command ?? ''
  if (!command) throw new Failure('No command is set for this server.')
  const child = spawn(command, server.args ?? [], {
    cwd: options.cwd, env: { ...process.env, ...server.env }, shell: false, windowsHide: true,
    detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe']
  })
  if (child.pid) {
    liveGroups.add(child.pid)
    if (!exitHooked) {
      exitHooked = true
      process.on('exit', () => { for (const pid of liveGroups) try { process.kill(-pid, 'SIGKILL') } catch { /* gone */ } })
    }
  }
  let stderr = ''
  let noise = ''
  let line = ''
  let dead: Failure | undefined
  let waiting: { id: number; resolve: (reply: Json) => void; reject: (error: Failure) => void } | undefined
  let exitTimer: ReturnType<typeof setTimeout> | undefined
  // stderr last: the report keeps the tail.
  const output = (): string | undefined => [noise.trim() && `stdout:\n${noise.trim()}`, stderr.trim() && (noise.trim() ? `stderr:\n${stderr.trim()}` : stderr.trim())].filter(Boolean).join('\n') || undefined
  // `detail` is read when the failure is reported, so output still in flight is included.
  const fail = (message: string): void => {
    if (dead) return
    dead = new Failure(message)
    waiting?.reject(new Failure(message, output()))
  }
  const send = (message: Json): void => {
    if (child.stdin?.writable) child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
  }
  const receive = (text: string): void => {
    const message = parseJson(text)
    if (!isRecord(message) && !Array.isArray(message)) { if (text.trim()) noise = tail(`${noise}${text}\n`); return }
    if (isRecord(message) && typeof message.method === 'string') {
      if (message.id !== undefined) send(message.method === 'ping' ? { id: message.id, result: {} } : { id: message.id, error: { code: -32601, message: 'Method not found' } })
      return
    }
    const reply = waiting && replyFor(message, waiting.id)
    if (reply) waiting!.resolve(reply)
  }
  child.stdout?.setEncoding('utf8')
  child.stderr?.setEncoding('utf8')
  child.stdout?.on('data', (chunk: string) => {
    const lines = `${line}${chunk}`.split('\n')
    line = lines.pop() ?? ''
    if (line.length > BODY_LIMIT) line = ''
    lines.forEach(receive)
  })
  child.stderr?.on('data', (chunk: string) => { stderr = tail(stderr + chunk) })
  // EPIPE from a server that is already gone is reported by its exit, not thrown.
  child.stdin?.on('error', () => undefined)
  child.on('error', (error: NodeJS.ErrnoException) => fail(error.code === 'ENOENT'
    ? options.cwd && !existsSync(options.cwd) ? `The working directory does not exist: ${options.cwd}` : `Command not found: ${command}`
    : `Could not start ${command}: ${error.message}`))
  const exited = (code: number | null, signal: NodeJS.Signals | null): void => {
    clearTimeout(exitTimer)
    receive(line); line = ''
    fail(`The server exited before answering (${signal ? `signal ${signal}` : `exit code ${code}`}).`)
  }
  // `close` means the pipes are drained; a grandchild can hold them open, so `exit` only waits briefly.
  child.on('exit', (code, signal) => { exitTimer = setTimeout(() => exited(code, signal), EXIT_GRACE_MS) })
  child.on('close', (code, signal) => { if (exitTimer) exited(code, signal) })

  const channel: Channel = {
    request: (id, method, params, signal) => new Promise<Json>((resolve, reject) => {
      if (dead) { reject(new Failure(dead.message, output())); return }
      const abort = (): void => reject(new Failure(`No answer to ${method} within the time limit. A first run through npx may still be downloading the package; try again.`, output()))
      if (signal.aborted) { abort(); return }
      signal.addEventListener('abort', abort, { once: true })
      waiting = {
        id,
        resolve: (reply) => { signal.removeEventListener('abort', abort); resolve(reply) },
        reject: (error) => { signal.removeEventListener('abort', abort); reject(error) }
      }
      send({ id, method, params })
    }),
    notify: async (method) => send({ method })
  }
  try { return await handshake(channel, options.version ?? '0.0.0', deadline) }
  finally { clearTimeout(exitTimer); exitTimer = undefined; dead ??= new Failure('closed'); await killGroup(child) }
}

// ---- http (Streamable HTTP) and legacy sse ----

interface SseEvent { event: string; data: string }

async function* sseEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<SseEvent, void> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return
      buffer += decoder.decode(value, { stream: true })
      if (buffer.length > BODY_LIMIT) throw new Failure('The server sent an event that is too large to read.')
      for (let gap = /\r?\n\r?\n|\r\r/.exec(buffer); gap; gap = /\r?\n\r?\n|\r\r/.exec(buffer)) {
        const block = buffer.slice(0, gap.index)
        buffer = buffer.slice(gap.index + gap[0].length)
        let event = 'message'
        const data: string[] = []
        for (const field of block.split(/\r\n|\n|\r/)) {
          if (field.startsWith('event:')) event = field.slice(6).trim()
          else if (field.startsWith('data:')) data.push(field.slice(5).replace(/^ /, ''))
        }
        if (data.length) yield { event, data: data.join('\n') }
      }
    }
  } finally { void reader.cancel().catch(() => undefined) }
}

async function bodyText(response: Response): Promise<string> {
  if (!response.body) return ''
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  try {
    while (text.length < BODY_LIMIT) {
      const { done, value } = await reader.read()
      if (done) break
      text += decoder.decode(value, { stream: true })
    }
  } finally { void reader.cancel().catch(() => undefined) }
  return text
}

function networkCause(error: unknown): string {
  const cause = (error as { cause?: unknown }).cause as (NodeJS.ErrnoException & { errors?: Error[] }) | undefined
  if (!cause) return error instanceof Error ? error.message : String(error)
  const message = cause.message || cause.errors?.[0]?.message || ''
  return cause.code && !message.includes(cause.code) ? `${cause.code} ${message}`.trim() : message || String(cause)
}

// Redirects are followed by hand and only within the origin: the server's headers carry secrets.
async function send(options: McpTestOptions, url: URL, init: RequestInit): Promise<Response> {
  const fetcher = options.fetch ?? fetch
  let target = url
  for (let hop = 0; ; hop += 1) {
    let response: Response
    try { response = await fetcher(target, { ...init, redirect: 'manual' }) }
    catch (error) { throw new Failure(`Could not connect: ${networkCause(error)}`) }
    const location = response.status >= 300 && response.status < 400 ? response.headers.get('location') : null
    if (!location) return response
    void response.body?.cancel().catch(() => undefined)
    const next = new URL(location, target)
    if (next.origin !== url.origin || hop >= 3) throw new Failure(`The server redirected (HTTP ${response.status}) to ${next.origin}${next.pathname}. Set that as the server URL if you trust it.`)
    target = next
  }
}

async function assertOk(response: Response): Promise<Response> {
  if (response.ok) return response
  const body = (await bodyText(response).catch(() => '')).trim() || undefined
  if (response.status === 401 || response.status === 403) {
    throw new Failure(`The server needs authentication (HTTP ${response.status}). Use Authenticate, or add an Authorization header.`, body)
  }
  throw new Failure(`The server answered HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}.`, body)
}

function serverUrl(server: McpServerConfig): URL {
  if (!server.url) throw new Failure('No URL is set for this server.')
  let url: URL
  try { url = new URL(server.url) } catch { throw new Failure(`Not a valid URL: ${server.url}`) }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Failure(`The URL must start with http:// or https://, not ${url.protocol}//`)
  return url
}

async function testHttp(server: McpServerConfig, options: McpTestOptions, deadline: AbortSignal, expires: number): Promise<Reached> {
  const url = serverUrl(server)
  const headers = new Headers(server.headers)
  headers.set('Accept', 'application/json, text/event-stream')
  headers.set('Content-Type', 'application/json')
  const post = async (message: Json, signal: AbortSignal): Promise<Response> =>
    assertOk(await send(options, url, { method: 'POST', headers: new Headers(headers), body: JSON.stringify({ jsonrpc: '2.0', ...message }), signal }))
  const channel: Channel = {
    async request(id, method, params, signal) {
      const response = await post({ id, method, params }, signal)
      const session = response.headers.get('mcp-session-id')
      if (session) headers.set('Mcp-Session-Id', session)
      const type = response.headers.get('content-type') ?? ''
      let reply: Json | undefined
      let body = ''
      if (type.includes('text/event-stream') && response.body) {
        for await (const event of sseEvents(response.body)) {
          reply = replyFor(parseJson(event.data), id)
          if (reply) break
          body = tail(`${body}${event.data}\n`)
        }
      } else {
        body = await bodyText(response)
        reply = replyFor(parseJson(body), id)
      }
      if (!reply) throw new Failure(`The server answered HTTP ${response.status} but not with an MCP reply to ${method}${type ? ` (${type})` : ''}.`, body.trim() || undefined)
      if (method === 'initialize') {
        const negotiated = isRecord(reply.result) ? reply.result.protocolVersion : undefined
        headers.set('MCP-Protocol-Version', typeof negotiated === 'string' ? negotiated : PROTOCOL_VERSION)
      }
      return reply
    },
    async notify(method) { void (await post({ method }, deadline)).body?.cancel().catch(() => undefined) }
  }
  try { return await handshake(channel, options.version ?? '0.0.0', deadline) }
  finally {
    const left = Math.min(1_000, expires - Date.now())
    if (headers.has('Mcp-Session-Id') && left > 0) {
      await send(options, url, { method: 'DELETE', headers, signal: AbortSignal.timeout(left) })
        .then((response) => response.body?.cancel()).catch(() => undefined)
    }
  }
}

async function testSse(server: McpServerConfig, options: McpTestOptions, deadline: AbortSignal): Promise<Reached> {
  const url = serverUrl(server)
  const headers = new Headers(server.headers)
  headers.set('Accept', 'text/event-stream')
  const stream = await assertOk(await send(options, url, { headers, signal: deadline }))
  const type = stream.headers.get('content-type') ?? ''
  if (!type.includes('text/event-stream') || !stream.body) {
    throw new Failure(`The server did not open an event stream${type ? ` (${type})` : ''}.`, (await bodyText(stream)).trim() || undefined)
  }
  const events = sseEvents(stream.body)
  const nextEvent = async (): Promise<SseEvent> => {
    const { done, value } = await events.next()
    if (done) throw new Failure('The event stream closed before the server answered.')
    return value
  }
  try {
    let endpoint: URL | undefined
    while (!endpoint) {
      const event = await nextEvent()
      if (event.event === 'endpoint') endpoint = new URL(event.data.trim(), url)
    }
    if (endpoint.origin !== url.origin) throw new Failure(`The server named an endpoint on another origin (${endpoint.origin}); refusing to send this server's headers there.`)
    const target = endpoint
    const postHeaders = new Headers(server.headers)
    postHeaders.set('Content-Type', 'application/json')
    const post = async (message: Json, signal: AbortSignal): Promise<void> => {
      const response = await assertOk(await send(options, target, { method: 'POST', headers: postHeaders, body: JSON.stringify({ jsonrpc: '2.0', ...message }), signal }))
      void response.body?.cancel().catch(() => undefined)
    }
    return await handshake({
      async request(id, method, params, signal) {
        await post({ id, method, params }, signal)
        // The stream only ends with the overall deadline, so a shorter one is raced against it.
        let abort!: () => void
        const aborted = new Promise<never>((_resolve, reject) => { abort = () => reject(new Failure(`No answer to ${method} within the time limit.`)) })
        signal.addEventListener('abort', abort, { once: true })
        const answer = (async () => {
          for (;;) {
            const reply = replyFor(parseJson((await nextEvent()).data), id)
            if (reply) return reply
          }
        })()
        try { return await Promise.race([answer, aborted]) }
        finally { signal.removeEventListener('abort', abort); answer.catch(() => undefined) }
      },
      notify: (method) => post({ method }, deadline)
    }, options.version ?? '0.0.0', deadline)
  } finally { void events.return().catch(() => undefined) }
}

export async function testMcpServer(server: McpServerConfig, options: McpTestOptions = {}): Promise<McpTestResult> {
  const started = Date.now()
  const timeoutMs = options.timeoutMs ?? 30_000
  const secrets = new Set<string>()
  const redact = redactor(secrets)
  const clean = (text: string | undefined, limit: number): string | undefined => text === undefined ? undefined : tail(redact(text).trim(), limit) || undefined
  const deadline = new AbortController()
  const timer = setTimeout(() => deadline.abort(), timeoutMs)
  try {
    // Collected before expansion too, so a failure while expanding is already covered.
    collectSecrets(server, secrets)
    const expanded = expandServer(server, secrets)
    collectSecrets(expanded, secrets)
    const reached = expanded.transport === 'stdio' ? await testStdio(expanded, options, deadline.signal)
      : expanded.transport === 'sse' ? await testSse(expanded, options, deadline.signal)
        : await testHttp(expanded, options, deadline.signal, started + timeoutMs)
    return {
      serverId: server.id, ok: true, message: 'Reachable', durationMs: Date.now() - started,
      serverName: clean(reached.serverName, 100), serverVersion: clean(reached.serverVersion, 40), toolCount: reached.toolCount
    }
  } catch (error) {
    const failure = error instanceof Failure ? error : undefined
    // A stdio timeout words itself (with the server's output); a fetch aborted by the deadline does not.
    const message = deadline.signal.aborted && server.transport !== 'stdio'
      ? `The server did not answer within ${Math.round(timeoutMs / 100) / 10} s.`
      : failure?.message ?? (error instanceof Error ? error.message : String(error))
    return {
      serverId: server.id, ok: false, message: redact(message).slice(0, 500), detail: clean(failure?.detail, DETAIL_LIMIT), durationMs: Date.now() - started
    }
  } finally {
    clearTimeout(timer)
    deadline.abort()
  }
}
