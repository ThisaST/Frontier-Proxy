// Runs axe-core over every screen of the built renderer and fails on any violation.
//
//   pnpm build && pnpm check:a11y
//
// It opens out/renderer in headless Chrome with a canned bridge (renderer-harness.mjs), so no agent
// CLI, Electron binary or profile is involved. It uses the Chrome already on the machine (GitHub's
// runners ship one); set CHROME_PATH to point at another Chromium.
import { createRequire } from 'node:module'
import { chromium } from 'playwright-core'
import { demoStorage, serveRenderer } from './renderer-harness.mjs'

const AXE = createRequire(import.meta.url).resolve('axe-core/axe.min.js')
const SETTINGS_TABS = ['general', 'appearance', 'routing', 'control', 'skills', 'verification']

const nav = (view) => async (page) => { await page.click(`.nav-item[data-view="${view}"]`) }
// Each screen: its name, how to reach it, something that must be on it (so a screen that failed to
// open is an error rather than a clean audit of the previous one), and how to leave it if it is modal.
const SCREENS = [
  ['tasks: compose', async (page) => { await nav('tasks')(page); await page.click('#new-task-button') }, '#compose-prompt'],
  ['tasks: conversation', async (page) => { await nav('tasks')(page); await page.evaluate(() => document.querySelector('#task-list .task-row').click()) }, '#surface-thread'],
  ['tasks: save template dialog', async (page) => { await nav('tasks')(page); await page.evaluate(() => [...document.querySelectorAll('#task-list .task-row')].find((row) => row.textContent.includes('Add refresh-token')).click()); await page.click('#surface-actions [data-action="template"]') }, '#template-dialog[open]', async (page) => { await page.click('#template-cancel') }],
  ['workspaces', nav('workspace'), '#workspace-thread'],
  ['review', async (page) => { await nav('review')(page); await page.click('#review-list .review-branch') }, '#review-files .review-file'],
  ['review: pull request dialog', async (page) => { await nav('review')(page); await page.click('#review-list .review-branch'); await page.click('#review-branch-actions [data-action="pr"]:not([disabled])') }, '#pull-request-dialog[open]', async (page) => { await page.click('#pull-request-cancel') }],
  ['agents', nav('agents'), '#agents-table'],
  ['agents: sheet', async (page) => { await nav('agents')(page); await page.click('#agents-table .agents-row') }, '#agent-drawer[open]', async (page) => { await page.click('#agent-drawer-close') }],
  ['office', nav('office'), '#office-roster li'],
  ...SETTINGS_TABS.map((tab) => [`settings: ${tab}`, async (page) => { await nav('settings')(page); await page.click(`[data-settings-tab="${tab}"]`) }, `[data-settings-tab="${tab}"][aria-selected="true"]`]),
  // The fixture has no MCP server, so add a row: its fields are part of the tab.
  ['settings: MCP server', async (page) => { await nav('settings')(page); await page.click('[data-settings-tab="control"]'); await page.click('#cp-add-server') }, '.cp-server'],
  ['command palette', async (page) => { await page.keyboard.press('ControlOrMeta+k') }, '#command-palette[open] .command-palette-item']
]

const server = await serveRenderer()
const browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' })
const failures = []
let audited = 0
async function audit(width, scheme) {
  // Reduced motion: axe must not read a colour halfway through a transition.
  const context = await browser.newContext({ viewport: { width, height: 900 }, colorScheme: scheme, reducedMotion: 'reduce' })
  await context.addInitScript((storage) => { for (const [key, value] of Object.entries(storage)) localStorage.setItem(key, value) }, demoStorage({ scheme }))
  const page = await context.newPage()
  page.setDefaultTimeout(30_000)
  await page.goto(server.url)
  await page.addScriptTag({ path: AXE })
  for (const [name, open, landmark, leave] of SCREENS) {
    const label = `${name} · ${scheme} · ${width}px`
    try {
      await open(page)
      await page.waitForSelector(landmark)
    } catch (error) { throw new Error(`Could not open "${label}": ${error.message}`) }
    await page.waitForTimeout(250)
    const { violations } = await page.evaluate(() => globalThis.axe.run(document, { resultTypes: ['violations'] }))
    audited += 1
    console.log(`${violations.length ? 'FAIL' : 'ok  '}  ${label}`)
    for (const violation of violations) failures.push({ label, violation })
    await leave?.(page)
  }
  await context.close()
}

try {
  // 1440 is the design width and 720 is Electron's minWidth, where the panes become overlays.
  await Promise.all([1440, 720].flatMap((width) => ['light', 'dark'].map((scheme) => audit(width, scheme))))
} finally {
  await browser.close()
  server.close()
}

for (const { label, violation } of failures) {
  console.error(`\n${label}\n  ${violation.id} (${violation.impact}): ${violation.help}\n  ${violation.helpUrl}`)
  for (const node of violation.nodes.slice(0, 5)) console.error(`  - ${node.target.join(' ')}\n    ${(node.failureSummary ?? '').replace(/\n\s*/g, ' ')}`)
  if (violation.nodes.length > 5) console.error(`  … and ${violation.nodes.length - 5} more`)
}
if (failures.length) { console.error(`\n${failures.length} violation(s) across ${audited} screens.`); process.exit(1) }
console.log(`\nNo axe violations on ${audited} screens.`)
