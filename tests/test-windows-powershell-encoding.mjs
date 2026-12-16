import assert from 'node:assert/strict'
import { Buffer, isUtf8 } from 'node:buffer'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const bom = Buffer.from([0xef, 0xbb, 0xbf])

// Windows PowerShell 5.1 may read unmarked source using a legacy code page.
function isPortablePs51Source(bytes) {
  if (bytes.includes(0)) return false
  if (bytes.every(byte => byte < 0x80)) return true
  if (!bytes.subarray(0, bom.length).equals(bom)) return false
  const body = bytes.subarray(bom.length)
  return !body.subarray(0, bom.length).equals(bom) && isUtf8(body)
}

test('PowerShell 5.1 source encoding distinguishes marked UTF-8 from legacy fallback', () => {
  const ascii = Buffer.from('# ASCII source\n')
  const chinesePath = Buffer.from("New-Item -Path 'D:\\测试 工具' -ItemType Directory\n", 'utf8')

  assert.equal(isPortablePs51Source(ascii), true)
  assert.equal(isPortablePs51Source(Buffer.concat([bom, chinesePath])), true)
  assert.equal(isPortablePs51Source(chinesePath), false)
  assert.equal(isPortablePs51Source(Buffer.concat([bom, Buffer.from([0xc3, 0x28])])), false)
  assert.equal(isPortablePs51Source(Buffer.concat([bom, bom, chinesePath])), false)
  assert.equal(isPortablePs51Source(Buffer.from('# ASCII source\n', 'utf16le')), false)
})

// Only the shipped Windows embedding scripts; the PS7-only fixture is separate.
for (const name of [
  'install-embed-startup.ps1',
  'register-embed-task.ps1',
  'run-embed.ps1',
  'setup-embed.ps1',
]) {
  test(`${name}: Windows PowerShell 5.1-safe source bytes`, () => {
    const bytes = readFileSync(new URL(`../scripts/${name}`, import.meta.url))
    assert.ok(isPortablePs51Source(bytes), 'Use ASCII or UTF-8 with a single BOM')
  })
}
