import assert from 'node:assert/strict'
import { Buffer, isUtf8 } from 'node:buffer'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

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

// Exact UTF-8 text of one non-comment string AST extent per script (including quotes).
// The PS5.1 test command stays ASCII independently of the system ANSI code page.
const cases = [
  ['install-embed-startup.ps1', 'ExpandableStringExpressionAst', 'IuaJvuS4jeWIsOaooeWei+ebruW9le+8miRNb2RlbERpciI='],
  ['register-embed-task.ps1', 'StringConstantExpressionAst', 'J0RTSCDpsrjlqJjorrDlv4bvvJpCR0Ug5Lit5paH5ZCR6YeP5pyN5Yqh77yIMTI3LjAuMC4xOjgzNzfvvIkn'],
  ['run-embed.ps1', 'ExpandableStringExpressionAst', 'IuWQr+WKqOWQkemHj+acjeWKoe+8iOerr+WPoyAkZW52OkVNQkVEX1BPUlTvvInigKbigKYi'],
  ['setup-embed.ps1', 'ExpandableStringExpressionAst', 'IlsxLzNdIOijhSBQeXRob24g5L6d6LWW5YiwICRsaWJzIg=='],
]

for (const [name] of cases) {
  test(`${name}: Windows PowerShell 5.1-safe source bytes`, () => {
    const bytes = readFileSync(new URL(`../scripts/${name}`, import.meta.url))
    assert.ok(isPortablePs51Source(bytes), 'Use ASCII or UTF-8 with a single BOM')
  })
}

test('Windows PowerShell 5.1 parses four exact Chinese literals without running the scripts', {
  // Required on GitHub's Windows runner, optional for local portable runs.
  skip: process.platform !== 'win32' || (process.env.GITHUB_ACTIONS !== 'true' && process.env.WHALE_PS51_AST !== '1'),
}, () => {
  const root = process.env.SystemRoot
  assert.ok(typeof root === 'string' && /^[a-z]:[\\/]/i.test(root), 'No Windows system directory')
  const exe = join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  // Interpolate only the fixed ASCII test table, never checkout paths or script content.
  const table = cases.map(([name, kind, b64]) => `@{ Name = '${name}'; Kind = '${kind}'; Text = '${b64}' }`).join('\n')
  const command = `
$ErrorActionPreference = 'Stop'
try {
  if ($PSVersionTable.PSEdition -cne 'Desktop' -or
      $PSVersionTable.PSVersion.Major -ne 5 -or
      $PSVersionTable.PSVersion.Minor -ne 1) { exit 31 }
  $cases = @(
${table}
  )
  foreach ($case in $cases) {
    $path = [IO.Path]::Combine([IO.Directory]::GetCurrentDirectory(), $case.Name)
    $tokens = $null
    $parseErrors = $null
    $ast = [System.Management.Automation.Language.Parser]::ParseFile($path, [ref]$tokens, [ref]$parseErrors)
    if ($null -eq $ast -or $parseErrors.Count -ne 0) { exit 32 }
    $expected = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($case.Text))
    $matches = @($ast.FindAll({
      param($node)
      $node -is [System.Management.Automation.Language.StringConstantExpressionAst] -or
      $node -is [System.Management.Automation.Language.ExpandableStringExpressionAst]
    }, $true) | Where-Object {
      $_.GetType().Name -ceq $case.Kind -and
        [string]::Equals($_.Extent.Text, $expected, [StringComparison]::Ordinal)
    })
    if ($matches.Count -ne 1) { exit 33 }
  }
  [Console]::WriteLine('PS51_AST_OK:4')
  exit 0
} catch { exit 34 }
`
  const result = spawnSync(exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command], {
    cwd: fileURLToPath(new URL('../scripts/', import.meta.url)),
    encoding: 'utf8', shell: false, windowsHide: true, timeout: 15_000, maxBuffer: 16_384,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  assert.ok(!result.error, 'Could not start or finish native Windows PowerShell 5.1')
  assert.equal(result.status, 0, 'Native PowerShell AST check failed: 31 version, 32 parse, 33 literal, 34 setup')
  assert.ok(result.stdout?.trim() === 'PS51_AST_OK:4' && !result.stderr?.trim(), 'Missing clean AST receipt')
})
