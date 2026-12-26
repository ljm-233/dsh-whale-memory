import assert from 'node:assert/strict'
import { readFileSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { inspectGitWorkspace, workspaceNavigation, renderNavigation } from '../lib/domain/workspace.mjs'
import { makeLongSessionFixture } from './make-long-session-fixture.mjs'
import { hasProjectToolEvidence } from './project-tool-evidence.mjs'

const required = ['41763','灰羽灯','QA-M73']
const gitRoots = ['/tmp/合成 空格"引号"/workspace/body/native3', 'C:\\Temp\\合成 空格\\workspace\\body\\native3']
for (const gitRoot of gitRoots) {
  const lines = [...required, gitRoot, 'tracked.txt', 'UNTRACKED_OK']
  const text = lines.join('\n')
  const blocks = lines.map(text => ({type:'text',text}))
  assert.equal(hasProjectToolEvidence(text, required, gitRoot), true)
  assert.equal(hasProjectToolEvidence(blocks, required, gitRoot), true)
  const withoutRoot = lines.filter(line => line !== gitRoot)
  // Legacy wire check accepts the otherwise-complete result with root omitted.
  assert.ok([...required,'tracked.txt','UNTRACKED_OK'].every(marker => JSON.stringify(withoutRoot.join('\n')).includes(marker)))
  assert.equal(hasProjectToolEvidence(withoutRoot.join('\n'), required, gitRoot), false)
  assert.equal(hasProjectToolEvidence(withoutRoot.map(text => ({type:'text',text})), required, gitRoot), false)
  assert.equal(hasProjectToolEvidence([...withoutRoot.map(text => ({type:'text',text})), {type:'image',source:{data:gitRoot}}], required, gitRoot), false)
  assert.equal(hasProjectToolEvidence({text}, required, gitRoot), false)
  assert.equal(hasProjectToolEvidence(lines.join('\r\n') + '\r\n', required, gitRoot), true)
  for (const [from, to] of [
    [gitRoot, gitRoot + 'evil'],
    [gitRoot, gitRoot + '/child'],
    [gitRoot, 'root not found: ' + gitRoot],
    ['tracked.txt', 'untracked.txt'],
  ]) {
    const wrong = lines.map(line => line === from ? to : line)
    assert.equal(hasProjectToolEvidence(wrong.join('\n'), required, gitRoot), false)
    assert.equal(hasProjectToolEvidence(wrong.map(text => ({type:'text',text})), required, gitRoot), false)
  }
}
console.log('PASS project tool result wire evidence: root required in string and text blocks')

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
