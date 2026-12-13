#!/usr/bin/env node
import { openSync, fstatSync, lstatSync, readSync, closeSync, constants } from 'node:fs'
import { parseArgs } from 'node:util'
import { previewStoreOwnership } from '../lib/domain/store-ownership-preflight.mjs'

const limit = 65536
try {
  const { values } = parseArgs({ options:{ plan:{type:'string'}, check:{type:'boolean'}, help:{type:'boolean'} } })
  if (values.help) console.log('Usage: node scripts/preview-store-ownership.mjs --plan <json-file> [--check]')
  else {
    if (!values.plan) throw new Error('Provide an explicit JSON plan.')
    const before = lstatSync(values.plan,{bigint:true})
    if (!before.isFile() || before.size>BigInt(limit)) throw new Error('Expected a small JSON plan.')
    const fd = openSync(values.plan,constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    try {
      const info = fstatSync(fd,{bigint:true})
      if (!info.isFile() || info.dev!==before.dev || info.ino!==before.ino || info.size>BigInt(limit)) {
        throw new Error('Plan changed.')
      }
      const data = Buffer.alloc(limit+1)
      let size=0
      while(size<data.length) {
        const count=readSync(fd,data,size,data.length-size,size)
        if (!count) break
        size+=count
      }
      if (size>limit) throw new Error('Plan is too large.')
      const report = previewStoreOwnership(JSON.parse(data.subarray(0,size).toString('utf8')))
      console.log(JSON.stringify(report,null,2))
      if (values.check && report.some(row => !['observed','not-created'].includes(row.status))) process.exitCode=1
    } finally { closeSync(fd) }
  }
} catch {
  // Don't print private filesystem paths or the manifest when parsing fails.
  console.error('Unable to check the plan. Use --help and the documented profile format.')
  process.exitCode=2
}
