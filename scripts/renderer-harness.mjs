// Serves the built renderer (out/renderer) with the canned bridge in
// site/scripts/screenshots/demo.js instead of Electron's preload, so the real UI can be opened in a
// plain browser. Shared by check-a11y.mjs and the site's screenshot script.
//
// The CSP meta is dropped (a localhost origin on a random port would otherwise need connect-src for
// nothing), and demo.js goes ahead of the bundle, which reads `window.frontier` at import time.
import { createServer } from 'node:http'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, extname, join, normalize, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const RENDERER = join(ROOT, 'out', 'renderer')
const DEMO = join(ROOT, 'site', 'scripts', 'screenshots', 'demo.js')
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2', '.woff': 'font/woff', '.svg': 'image/svg+xml', '.png': 'image/png' }

// The fixture's made-up project.
export const DEMO_CWD = '/Users/Shared/demo/todo-api'

// The appearance and project keys as theme-model.ts and project.ts read them.
// `fp-agents-setup-dismissed` hides the Agents screen's getting-started notice.
export function demoStorage({ family = 'neutral', scheme = 'light' } = {}) {
  return { 'fp-family': family, 'fp-scheme': scheme, 'fp-current-project': DEMO_CWD, 'fp-projects': JSON.stringify([DEMO_CWD]), 'fp-agents-setup-dismissed': 'true' }
}

function page() {
  return readFileSync(join(RENDERER, 'index.html'), 'utf8')
    .replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/, '')
    .replace('<script type="module"', '<script src="/demo.js"></script><script type="module"')
}

export async function serveRenderer() {
  if (!existsSync(join(RENDERER, 'index.html'))) throw new Error('out/renderer is missing: run `pnpm build` at the repo root first')
  const server = createServer((request, response) => {
    const path = normalize(decodeURIComponent(new URL(request.url, 'http://x').pathname)).replace(/^([/\\])+/, '')
    if (path === '' || path === 'index.html') { response.writeHead(200, { 'content-type': 'text/html' }).end(page()); return }
    const file = path === 'demo.js' ? DEMO : join(RENDERER, path)
    if (!(file === DEMO || file.startsWith(RENDERER + sep)) || !existsSync(file) || !statSync(file).isFile()) { response.writeHead(404).end(); return }
    response.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' }).end(readFileSync(file))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { url: `http://127.0.0.1:${server.address().port}/`, close: () => server.close() }
}
