import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { OrchestrationEngine } from '../src/main/engine'
import { McpAuthManager } from '../src/main/mcp-auth'
import { testMcpServer } from '../src/main/mcp-test'
import { JsonStore } from '../src/main/store'
import { freshDefaults } from '../src/shared/defaults'
import type { McpServerConfig } from '../src/shared/types'
import { noopHydrate } from './test-helpers'

// A fake stdio MCP server; FAKE picks how it misbehaves.
const FAKE = `
const { spawn } = require('node:child_process')
const mode = process.env.FAKE || 'ok'
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n')
if (mode === 'crash') { process.stderr.write('\\u001b[31mboom: token ' + (process.env.API_TOKEN || '') + '\\u001b[0m\\n'); process.exit(3) }
if (mode === 'hang') {
  const child = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'], { stdio: 'inherit' })
  require('node:fs').writeFileSync(process.env.PIDS, process.pid + ' ' + child.pid)
}
let buffer = ''
process.stdin.on('data', (chunk) => {
  buffer += chunk
  const lines = buffer.split('\\n'); buffer = lines.pop()
  for (const line of lines) {
    const { id, method, params } = JSON.parse(line)
    if (mode === 'hang') continue
    if (method === 'initialize') {
      if (mode === 'noisy') process.stdout.write('starting up...\\n{"level":"info"}\\n')
      if (mode === 'error') send({ id, error: { code: -32602, message: 'bad protocol' } })
      else send({ id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake', version: process.argv[2] || '1.0' } } })
    } else if (method === 'tools/list') {
      send(mode === 'notools' ? { id, error: { code: -32000, message: 'no tools today' } } : { id, result: { tools: [{ name: 'a' }, { name: 'b' }] } })
    }
  }
})
`

let script = ''
let directory = ''
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'frontier-mcp-test-'))
  script = join(directory, 'fake.cjs')
  await writeFile(script, FAKE)
})

const stdio = (mode = 'ok', extra: Partial<McpServerConfig> = {}): McpServerConfig => ({
  id: 's', name: 's', enabled: true, transport: 'stdio', command: process.execPath, args: [script], ...extra,
  env: { FAKE: mode, ...extra.env }
})
const remote = (url: string, extra: Partial<McpServerConfig> = {}): McpServerConfig => ({ id: 'r', name: 'r', enabled: true, transport: 'http', url, ...extra })

const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true } catch { return false } }

describe('stdio', () => {
  it('reports the server and its tool count', async () => {
    expect(await testMcpServer(stdio())).toMatchObject({ serverId: 's', ok: true, serverName: 'fake', serverVersion: '1.0', toolCount: 2 })
  })

  it('ignores non-JSON output before the reply', async () => {
    expect(await testMcpServer(stdio('noisy'))).toMatchObject({ ok: true, toolCount: 2 })
  })

  it('stays reachable when tools/list fails', async () => {
    const result = await testMcpServer(stdio('notools'))
    expect(result.ok).toBe(true)
    expect(result.toolCount).toBeUndefined()
  })

  it('names a missing command, and one that does not exist', async () => {
    expect((await testMcpServer(stdio('ok', { command: ' ' }))).message).toMatch(/No command/)
    expect((await testMcpServer(stdio('ok', { command: 'frontier-no-such-command' }))).message).toBe('Command not found: frontier-no-such-command')
  })

  it('shows stderr and the exit code, with env secrets redacted', async () => {
    const result = await testMcpServer(stdio('crash', { env: { API_TOKEN: 'sk-very-secret-123' } }))
    expect(result.ok).toBe(false)
    expect(result.message).toMatch(/exit code 3/)
    expect(result.detail).toBe('boom: token [redacted]')
    expect(JSON.stringify(result)).not.toContain('sk-very-secret')
  })

  it('reports a JSON-RPC error', async () => {
    expect((await testMcpServer(stdio('error'))).message).toMatch(/rejected initialize: bad protocol \(code -32602\)/)
  })

  it.skipIf(process.platform === 'win32')('times out and leaves no process or grandchild behind', async () => {
    const pids = join(directory, 'pids')
    const result = await testMcpServer(stdio('hang', { env: { PIDS: pids } }), { timeoutMs: 1_500 })
    expect(result.ok).toBe(false)
    expect(result.message).toMatch(/npx/)
    const found = (await readFile(pids, 'utf8')).split(' ').map(Number)
    expect(found).toHaveLength(2)
    await expect.poll(() => found.filter(alive), { timeout: 2_000 }).toEqual([])
  })

  it('expands ${VAR} and ${VAR:-default}, and names an unset variable', async () => {
    process.env.FRONTIER_TEST_SCRIPT = script
    try {
      const result = await testMcpServer(stdio('ok', { args: ['${FRONTIER_TEST_SCRIPT}', '${FRONTIER_TEST_UNSET:-9.9}'] }))
      expect(result).toMatchObject({ ok: true, serverVersion: '9.9' })
      expect((await testMcpServer(stdio('ok', { env: { KEY: '${FRONTIER_TEST_UNSET}' } }))).message).toMatch(/FRONTIER_TEST_UNSET is not set/)
    } finally { delete process.env.FRONTIER_TEST_SCRIPT }
  })
})

type Handler = (request: IncomingMessage, response: ServerResponse, body: { id?: number; method?: string }) => void
const servers: Server[] = []
async function serve(handler: Handler): Promise<string> {
  const server = createServer((request, response) => {
    let text = ''
    request.on('data', (chunk) => { text += chunk })
    request.on('end', () => handler(request, response, text ? JSON.parse(text) : {}))
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}
afterEach(() => { for (const server of servers.splice(0)) { server.closeAllConnections(); server.close() } })

const answer = (method: string | undefined): unknown =>
  method === 'initialize' ? { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'web', version: '2' } } : { tools: [{ name: 'a' }] }

function mcp(sse: boolean, seen: Array<Record<string, unknown>> = []): Handler {
  return (request, response, body) => {
    seen.push({ verb: request.method, method: body.method, session: request.headers['mcp-session-id'], protocol: request.headers['mcp-protocol-version'], auth: request.headers.authorization })
    if (request.method === 'DELETE' || body.id === undefined) { response.writeHead(202).end(); return }
    const reply = JSON.stringify({ jsonrpc: '2.0', id: body.id, result: answer(body.method) })
    response.writeHead(200, { 'Content-Type': sse ? 'text/event-stream' : 'application/json', 'Mcp-Session-Id': 'session-1' })
    // An SSE reply leaves the stream open: the test must stop at its own id.
    if (sse) response.write(`: hi\r\n\r\nevent: message\r\ndata: ${reply}\r\n\r\n`)
    else response.end(reply)
  }
}

describe('http', () => {
  it('reads a JSON reply and carries the session and protocol headers', async () => {
    const seen: Array<Record<string, unknown>> = []
    const result = await testMcpServer(remote(await serve(mcp(false, seen))))
    expect(result).toMatchObject({ ok: true, serverName: 'web', serverVersion: '2', toolCount: 1 })
    expect(seen.map((item) => item.method ?? item.verb)).toEqual(['initialize', 'notifications/initialized', 'tools/list', 'DELETE'])
    expect(seen.slice(1).every((item) => item.session === 'session-1' && item.protocol === '2025-03-26')).toBe(true)
  })

  it('reads an SSE reply', async () => {
    expect(await testMcpServer(remote(await serve(mcp(true))), { timeoutMs: 5_000 })).toMatchObject({ ok: true, toolCount: 1 })
  })

  it('explains a 401 and shows a 500, redacting header secrets', async () => {
    const url = await serve((request, response) => {
      response.writeHead(request.url === '/auth' ? 401 : 500).end(`nope ${request.headers.authorization}`)
    })
    const headers = { Authorization: 'Bearer abcdef123456' }
    const denied = await testMcpServer(remote(`${url}/auth`, { headers }))
    expect(denied.message).toMatch(/needs authentication \(HTTP 401\)/)
    const broken = await testMcpServer(remote(`${url}/?api_key=querysecret99`, { headers }))
    expect(broken.message).toMatch(/HTTP 500/)
    expect(broken.detail).toBe('nope [redacted]')
    expect(JSON.stringify([denied, broken])).not.toMatch(/abcdef123456|querysecret99/)
  })

  it('gives the underlying network cause', async () => {
    const url = await serve(() => undefined)
    servers.splice(0)[0].close()
    expect((await testMcpServer(remote(url))).message).toMatch(/ECONNREFUSED/)
  })

  it('times out on a server that never answers', async () => {
    const result = await testMcpServer(remote(await serve(() => undefined)), { timeoutMs: 300 })
    expect(result.message).toMatch(/did not answer within 0.3 s/)
  })

  it('does not send headers across a redirect to another origin', async () => {
    let reached = false
    const other = await serve((_request, response) => { reached = true; response.end() })
    const url = await serve((_request, response) => { response.writeHead(307, { Location: other }).end() })
    expect((await testMcpServer(remote(url))).message).toMatch(/redirected/)
    expect(reached).toBe(false)
  })
})

describe('sse', () => {
  const legacy = async (endpoint: string): Promise<McpServerConfig> => {
    let stream: ServerResponse | undefined
    const url = await serve((request, response, body) => {
      if (request.method === 'GET') {
        stream = response
        response.writeHead(200, { 'Content-Type': 'text/event-stream' })
        response.write(`event: endpoint\ndata: ${endpoint}\n\n`)
        return
      }
      response.writeHead(202).end()
      if (body.id !== undefined) stream?.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result: answer(body.method) })}\n\n`)
    })
    return remote(`${url}/sse`, { transport: 'sse' })
  }

  it('posts to the announced endpoint and reads replies from the stream', async () => {
    expect(await testMcpServer(await legacy('/messages?session=1'), { timeoutMs: 5_000 })).toMatchObject({ ok: true, serverName: 'web', toolCount: 1 })
  })

  it('refuses an endpoint on another origin', async () => {
    expect((await testMcpServer(await legacy('http://evil.example/messages'))).message).toMatch(/another origin/)
  })
})

describe('engine', () => {
  it('uses the stored OAuth token and never returns it', async () => {
    const seen: Array<Record<string, unknown>> = []
    const echo = mcp(false, seen)
    const url = await serve((request, response, body) => {
      if (request.url === '/echo') { response.writeHead(500).end(`got ${request.headers.authorization}`); return }
      echo(request, response, body)
    })
    const cipher = { encrypt: (value: string) => Buffer.from(value).toString('base64'), decrypt: (value: string) => Buffer.from(value, 'base64').toString('utf8') }
    const server = remote(`${url}/mcp`)
    const failing = { ...remote(`${url}/echo`), id: 'e' }
    const credentials = join(directory, 'credentials.json')
    await writeFile(credentials, JSON.stringify({ version: 1, credentials: [server, failing].map((item) => ({ serverId: item.id, serverUrl: item.url, encrypted: cipher.encrypt(JSON.stringify({ accessToken: 'oauth-secret-token', tokenType: 'Bearer' })) })) }))
    const store = new JsonStore(join(directory, 'state.json'))
    const settings = freshDefaults()
    settings.providers = settings.providers.map((provider) => ({ ...provider, executable: 'frontier-no-such-cli' }))
    settings.controlPlane.mcpServers = [server, failing]
    await store.save({ settings, tasks: [], providerRuntime: {} })
    const engine = new OrchestrationEngine(store, new McpAuthManager(credentials, { cipher, openExternal: async () => undefined }), undefined, undefined, undefined, noopHydrate)
    await engine.initialize()

    const ok = await engine.testMcpServer(server, directory)
    expect(ok.ok).toBe(true)
    expect(seen[0].auth).toBe('Bearer oauth-secret-token')
    const failed = await engine.testMcpServer(failing)
    expect(failed.detail).toBe('got [redacted]')
    expect(JSON.stringify([ok, failed, engine.snapshot()])).not.toContain('oauth-secret-token')
  })
})
