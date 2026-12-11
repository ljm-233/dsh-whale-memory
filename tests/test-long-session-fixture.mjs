import assert from 'node:assert/strict'
import { readFileSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { inspectGitWorkspace, workspaceNavigation, renderNavigation } from '../lib/domain/workspace.mjs'
import { makeLongSessionFixture } from './make-long-session-fixture.mjs'

const { root, workspace } = makeLongSessionFixture()
try {
  const read = (name) => readFileSync(join(root, name), 'utf8')
  const history = JSON.parse(read('history.json'))
  const prompts = read('prompts.json')
  const expected = JSON.parse(read('expected.json'))
  assert.equal(history.length, 256)
  assert.ok(history.reduce((n, message) => n + message.content.length, 0) > 50_000)
  const nav = workspaceNavigation({ workspaceRoot: workspace })
  assert.deepEqual(nav.available, expected.required.map(([file]) => file))
  const links = ['../notes/VOICE.md', '../INDEX.md', 'body/native3/']
  for (const [i, [file, , value]] of expected.required.entries()) {
    const doc = readFileSync(join(workspace, file), 'utf8')
    assert.ok(doc.includes(value))
    assert.ok(doc.includes(`(${links[i]})`))
    assert.ok(!renderNavigation(nav).includes(value))
    assert.ok(!prompts.includes(value) && history.every((m) => !m.content.includes(value)))
  }
  for (const [file, tracked] of [['tracked.txt', true], ['scratch.txt', false]]) {
    const result = await inspectGitWorkspace(workspace, join(expected.gitRoot, file))
    assert.equal(result.status, 'repository')
    assert.equal(realpathSync.native(result.root), realpathSync.native(join(workspace, expected.gitRoot)))
    assert.equal(result.tracked, tracked ? 'yes' : 'no')
  }
  console.log('PASS synthetic long-session snapshot: 3 hidden markers and 2 nested Git cases')
} finally {
  rmSync(root, { force: true, recursive: true })
}
