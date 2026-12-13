#!/usr/bin/env node
import { maxPurposeCatalogBytes, previewWorkFilePurpose } from '../lib/domain/work-catalog-purpose.mjs'

const [root, query, ...scopes] = process.argv.slice(2)
try {
  if (!root || !query || !scopes.length || process.stdin.isTTY) {
    throw new Error('Usage: node scripts/work-file-purpose.mjs <absolute-workspace> <purpose> <work-subdirectory> [...]  (JSON catalog on stdin)')
  }
  let bytes = 0
  const chunks = []
  for await (const chunk of process.stdin) {
    bytes += chunk.length
    if (bytes > maxPurposeCatalogBytes) throw new Error('Catalog is larger than 128 KiB')
    chunks.push(chunk)
  }
  let catalog
  try {
    catalog = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
  } catch {
    throw new Error('Catalog is not valid UTF-8 JSON')
  }
  const result = previewWorkFilePurpose({ root, scopes, catalog, query })
  console.log(JSON.stringify(result, null, 2))
  process.exitCode = result.status === 'single' ? 0 : 1
} catch (error) {
  console.error(error.message)
  process.exitCode = 2
}
