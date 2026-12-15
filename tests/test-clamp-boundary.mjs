import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { clamp as mainClamp } from '../lib/format.mjs'
import { clamp as sharedClamp, clampText } from '../lib/shared.mjs'
import { clamp as corpusClamp } from '../corpus/lib/shared.mjs'
import { clamp as proactiveClamp } from '../proactive/lib/shared.mjs'

test('all three generated shared helpers match the canonical source', () => {
  const script = fileURLToPath(new URL('../scripts/sync-shared.mjs', import.meta.url))
  execFileSync(process.execPath, [script, '--check'])
})

test('the main formatter preserves the latest nearby newline or fullwidth semicolon', () => {
  const newline = '0123456789abc\n下一段原文足够长'
  const semicolon = '0123456789abc；下一段原文足够长'
  assert.equal(mainClamp(newline, 20), '0123456789abc…')
  assert.equal(mainClamp(semicolon, 20), '0123456789abc…')
  assert.equal(mainClamp('0123456789abc\nxy；最后一段足够长', 20), '0123456789abc\nxy…')
  assert.equal(mainClamp('0123456789abc；xy\n最后一段足够长', 20), '0123456789abc；xy…')
  assert.equal(mainClamp('够短；\n不截', 20), '够短；\n不截')
})

test('exactly 60 percent, earlier boundaries, and plain text still use the old hard cut', () => {
  for (const s of [
    '0123456789ab\n下一段原文足够长',
    '0123456789ab；下一段原文足够长',
    '很早；下一段原文远远超过上限并有更多无边界字',
    '没有可用边界而这一段长文必须在同样的字符数处截断',
  ]) assert.equal(mainClamp(s, 20), s.slice(0, 19) + '…')
  assert.equal(mainClamp('非空', 1), '…')
  assert.equal(mainClamp(null, 20), '')
})

test('all shared copies keep their original hard cut and the one-line helper stays unchanged', () => {
  const input = '0123456789abc；下一段原文足够长'
  const hardCut = input.slice(0, 19) + '…'
  for (const clamp of [sharedClamp, corpusClamp, proactiveClamp]) {
    assert.equal(clamp(input, 20), hardCut)
  }
  assert.equal(clampText(' 甲\n 乙 ', 10), '甲 乙')
})
