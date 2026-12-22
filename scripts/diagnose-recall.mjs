#!/usr/bin/env node
import { DatabaseSync } from 'node:sqlite'
import { parseArgs } from 'node:util'
import { diagnoseCardRecall } from '../lib/core/entries.mjs'

const usage = 'node scripts/diagnose-recall.mjs --db <SQLite snapshot> --space <space> --id <entry ID> [--zone any|hot|cold] [--owner <owner>] [--limit 1–8] [--tool-evidence unknown|not-registered|whale|other] [--store-evidence unknown|same|different] [--keyword-stdin] [--posting-evidence]'
let db
try {
  const { values: v } = parseArgs({ options: {
    help: { type: 'boolean' }, db: { type: 'string' }, space: { type: 'string' }, id: { type: 'string' },
    zone: { type: 'string', default: 'any' }, owner: { type: 'string' }, limit: { type: 'string' },
    'tool-evidence': { type: 'string', default: 'unknown' },
    'store-evidence': { type: 'string', default: 'unknown' },
    'keyword-stdin': { type: 'boolean' }, 'posting-evidence': { type: 'boolean' },
  } })
  if (v.help) console.log(usage)
  else {
    if (!['unknown', 'not-registered', 'whale', 'other'].includes(v['tool-evidence']) ||
        !['unknown', 'same', 'different'].includes(v['store-evidence']) ||
        !['any', 'hot', 'cold'].includes(v.zone)) throw new Error('invalid option')
    const report = { toolEvidence: v['tool-evidence'], storeEvidence: v['store-evidence'], replay: null }
    if (report.toolEvidence === 'not-registered') report.outcome = 'tool-not-registered'
    else if (report.toolEvidence === 'other') report.outcome = 'other-tool'
    else if (report.storeEvidence === 'different') report.outcome = 'different-store'
    else {
      if (!v.db || !v.space?.trim() || !/^\d+$/.test(v.id ?? '') || !Number.isSafeInteger(Number(v.id)) || Number(v.id) < 1) {
        throw new Error('missing database snapshot, space or entry ID')
      }
      let keyword = ''
      if (v['keyword-stdin']) {
        const parts = []
        let size = 0
        for await (const chunk of process.stdin) {
          size += chunk.length
          if (size > 4096) throw new Error('keyword stdin too large')
          parts.push(chunk)
        }
        keyword = Buffer.concat(parts).toString('utf8').trim()
        if (!keyword) throw new Error('keyword stdin is empty')
      }
      // Never open the application's default database, and never permit FTS repair.
      db = new DatabaseSync(v.db, { readOnly: true })
      db.exec('PRAGMA query_only = ON; BEGIN')
      report.outcome = 'snapshot-replay'
      report.replay = diagnoseCardRecall(db, {
        targetId: v.id, space: v.space, keyword, zone: v.zone, owner: v.owner, limit: v.limit,
        postingEvidence: v['posting-evidence'] === true,
      })
    }
    console.log(JSON.stringify(report))
  }
} catch {
  // Do not serialize query, paths, SQL, IDs, or SQLite exception details.
  console.error('Recall diagnostic could not complete. Check options, snapshot integrity and schema. Use --help.')
  process.exitCode = 1
} finally {
  db?.close()
}
