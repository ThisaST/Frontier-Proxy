// The starting text of a pull request opened from Review. Pure. It says only what Frontier measured
// (files, line counts, check results): never the user's prompt, and never a path on this machine.
import type { TaskBranch } from './types'

const MAX_FILES = 20

// A custom check is named after its executable, which may be an absolute path.
const checkName = (name: string): string => name.split(/[\\/]/).pop() || name

export function pullRequestDraft(branch: TaskBranch): { title: string; body: string } {
  const additions = branch.files.reduce((total, file) => total + file.additions, 0)
  const deletions = branch.files.reduce((total, file) => total + file.deletions, 0)
  const lines = [`Changed files (${branch.files.length}, +${additions} −${deletions}):`]
  for (const file of branch.files.slice(0, MAX_FILES)) lines.push(`- \`${file.path}\` (+${file.additions} −${file.deletions})`)
  if (branch.files.length > MAX_FILES) lines.push(`- and ${branch.files.length - MAX_FILES} more`)
  lines.push('', 'Checks:')
  const report = branch.verification
  if (!report) lines.push('- No checks were recorded for this branch.')
  else if (!report.ran || !report.checks.length) lines.push('- No test, lint, or typecheck command was found, so nothing was run.')
  else for (const check of report.checks) lines.push(`- ${checkName(check.name)}: ${check.ok ? 'passed' : check.timedOut ? 'timed out' : `failed (exit ${check.exitCode ?? 1})`}`)
  lines.push('', 'Prepared with Frontier Proxy.')
  return { title: branch.subject, body: lines.join('\n') }
}
