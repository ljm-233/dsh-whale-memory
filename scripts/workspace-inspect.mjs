#!/usr/bin/env node
import { inspectGitWorkspace } from '../lib/domain/workspace.mjs'
const [root, path] = process.argv.slice(2)
if (!root || !path || process.argv.length !== 4) {
  console.error('Usage: node scripts/workspace-inspect.mjs <workspace-root> <file-or-directory>')
  process.exitCode = 2
} else {
  const result = await inspectGitWorkspace(root, path)
  console.log(JSON.stringify(result, null, 2))
  process.exitCode = result.status === 'repository' ? 0 : 1
}
