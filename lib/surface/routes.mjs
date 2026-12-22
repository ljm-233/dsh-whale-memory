/**
 * HTTP 端点：只读查询 + 少量手动触发。
 *
 * 整块原样搬出来，只把外层包成 registerRoutes(ctx, deps)，
 * 内部引用的 db / readStats / backupNow 之类都从 deps 解构，名字不变。
 */
import { existsSync } from 'node:fs'
import { readPolicy } from '../policy.mjs'
import { recentEvents } from '../events.mjs'
import { searchEntries, correctEntry, retractEntry, keywordIds, literalLike } from '../core/entries.mjs'
import { localStamp } from '../format.mjs'
import { EMBED_URL } from '../constants.mjs'
import { deleteScene, sceneRecallAt } from '../domain/scenes.mjs'
import { readGraph, entityEntries, DEFAULT_NODES } from '../graph.mjs'
import { noteFiles } from '../desk.mjs'
import { listFacts, recentConflicts } from '../core/facts.mjs'
import { tally } from '../admission.mjs'
import { listPeople, personEntries } from '../domain/people.mjs'
import { CONSOLIDATE_MAX_BATCH } from '../domain/consolidate.mjs'
import { admitWebOwner, registerOwnerRoute, sendOwnerDiagnostics } from './web-owner.mjs'

const INVALID_BODY = Symbol('invalid-json-body')

/**
 * 注册全部端点。
 *
 * @param {object} ctx 插件上下文
 * @param {object} deps 端点需要的依赖
 */
export function registerRoutes(ctx, deps) {
  const {
    db, dbPath, readStats, bumpStat, budgetChars,
    backupDir, backupKeep, backupNow, listBackups,
    dayKeyOf, writeDiary, diaryAllowed, diaryStatus, diaryGeneration, consolidateNow, nightly,
    readMood,
    PLUGIN_VERSION, memoryDir, rebuildDesk,
    configuredSpace, axesInfo, admitShadow, installInfo,
    factMax, contextStatus, workspaceRoot, readCompactionReminder, readWorkFileReceipt, readHandoverStatus,
    // 「往私聊说一句」和「自己压一次」原来各占一段 ctx.inject(['webServer'])，
    // 现在并进同一个块，排在上面的端点之后，顺序不变。
    resolveNotifyTarget, getIm, compactNow,
} = deps

  ctx.inject(['webServer'], (webCtx) => {
    // 2026-11-08：注册失败会静悄悄——整块 effect 抛错就一条端点都没了，
    // 表现成设置页全 404、但只要别处正常就没人发现。这里把失败喊出来。
    if (typeof webCtx?.effect !== 'function' || typeof webCtx?.webServer?.register !== 'function') {
      console.error('[whale-memory] webServer 服务拿不到（effect/register 不是函数），HTTP 端点整块没注册')
      return
    }
    const readOwnerHandover = async (req, res, peer, empty, read) => {
      const { principal, signal } = peer
      const denied = () => res.writeHead(403, { 'cache-control': 'no-store' }).end()
      if (signal?.aborted !== false) return denied()
      let id
      try { id = new URL(req.url, 'http://localhost').searchParams.get('session') } catch {}
      const access = readCompactionReminder?.captureAccess?.(id, signal)
      const details = access ? await read(id, signal) : empty
      if (peer.principal !== principal || peer.signal !== signal) return denied()
      return sendOwnerDiagnostics(webCtx, req, res, peer, access?.isCurrent() ? details : empty)
    }
    if (typeof readCompactionReminder === 'function') webCtx.effect(
      () => registerOwnerRoute(webCtx, {
        kind: 'exact',
        path: '/dsh-whale-memory/handover-reminder',
        handler: async (req, res, peer) => {
          if (req.method !== 'GET') return res.writeHead(405, { allow: 'GET' }).end()
          const check = typeof readHandoverStatus === 'function' && req.headers?.['x-whale-receipt-check'] === '1'
          const empty = check ? { seq: null, receiptSeq: null, receiptRevision: null } : { seq: null }
          return readOwnerHandover(req, res, peer, empty, async (id, signal) => check
            ? (await readHandoverStatus(id, signal)) ?? empty
            : { seq: await readCompactionReminder(id, signal) })
        },
      }),
      'dsh-whale-memory: private Web handover reminder',
    )
    if (typeof readWorkFileReceipt === 'function') webCtx.effect(
      () => registerOwnerRoute(webCtx, {
        kind: 'exact',
        path: '/dsh-whale-memory/work-file-receipt',
        handler: async (req, res, peer) => {
          if (req.method !== 'GET') return res.writeHead(405, { allow: 'GET' }).end()
          return readOwnerHandover(req, res, peer, { receipt: null }, async (id, signal) => ({
            receipt: await readWorkFileReceipt(id, signal),
          }))
        },
      }),
      'dsh-whale-memory: private work file receipt',
    )
    const diaryAccess = (req, peer) => {
      const { code: access } = admitWebOwner(webCtx, req, peer)
      return access === 200 && diaryAllowed?.() !== true ? 403 : access
    }
    const diaryCount = () => db.prepare(`
      SELECT (SELECT COUNT(*) FROM diary) + (SELECT COUNT(*) FROM scoped_diary WHERE space = 'default') AS total
    `).get().total

    webCtx.effect(
      () => registerOwnerRoute(webCtx, {
        kind: 'exact',
        path: '/dsh-whale-memory/status',
        handler: async (req, res, peer) => {
          // 只读页：非 GET 一律 405，别让 PUT 也顺手回一份 200 的体面话。
          if (req.method !== 'GET') { res.writeHead(405, { allow: 'GET' }).end(); return }
          const hot = db.prepare('SELECT COUNT(*) c FROM entries WHERE hot=1').get().c
          const cold = db.prepare('SELECT COUNT(*) c FROM entries WHERE hot=0').get().c
          const important = db.prepare('SELECT COUNT(*) c FROM entries WHERE w >= ?').get().c
          const facts = db.prepare('SELECT COUNT(*) c FROM facts').get().c
          // 探一下向量服务
          let embedOk = false
          try {
            const r = await fetch(`${EMBED_URL}/health`, { signal: AbortSignal.timeout(500) })
            embedOk = r.ok
          } catch { embedOk = false }

          const showDiary = diaryAccess(req, peer) === 200
          const stats = { ...readStats() }
          if (!showDiary) delete stats.diary

          return sendOwnerDiagnostics(webCtx, req, res, peer, {
            pluginVersion: PLUGIN_VERSION,
            // 旧字段：库里最后一条记忆的 space。别处（或旧客户端）可能还在读，留着不动。
            space: (() => { try { return String(db.prepare("SELECT space FROM entries ORDER BY t DESC LIMIT 1").get()?.space ?? 'default') } catch { return 'default' } })(),
            // 新字段：配置里真正生效的 space。设置页显示「当前空间」只认这个——
            // 前者会随着写入漂走，看着像切了空间其实没切。
            spaceConfigured: (() => {
              try {
                const v = typeof configuredSpace === 'function' ? configuredSpace() : configuredSpace
                const text = String(v ?? '').trim()
                return text === '' ? 'default' : text
              } catch { return 'default' }
            })(),
            dbPath, hot, cold, facts, important,
            embedOk, embedUrl: EMBED_URL,
            stats, budgetChars: budgetChars(),
            context: contextStatus?.() ?? null,
            diary: showDiary ? diaryCount() : undefined,
            diaryStatus: diaryStatus?.(),
            scenes: (() => { try { return db.prepare('SELECT COUNT(*) c FROM scenes').get().c } catch { return 0 } })(),
            spaces: (() => { try { return db.prepare('SELECT COUNT(DISTINCT space) c FROM entries').get().c } catch { return 0 } })(),
            personaChars: (() => {
              try { return String(db.prepare("SELECT v FROM meta WHERE k='persona'").get()?.v ?? '').length } catch { return 0 }
            })(),
            policy: readPolicy(db),
            // 三维打分：当前公式（axes/legacy）、场景与三套权重、本次用的门槛、调试开关。
            // 场景权重的唯一来源是 lib/axes.mjs 的 SCENE，这里只回传它算出来的结果。
            axes: (() => {
              try {
                return typeof axesInfo === 'function' ? axesInfo() : null
              } catch { return null }
            })(),
            // 记忆卡的闸门状态：今天记了几次命中、上次为何没有计数（数据在 meta 的 cardInject）。
            // lastText 是整卡原文，这里不回传，只给长度。
            cardInject: (() => {
              try {
                const v = JSON.parse(String(db.prepare("SELECT v FROM meta WHERE k='cardInject'").get()?.v ?? '{}'))
                if (!v || typeof v !== 'object') return {}
                const { lastText, ...rest } = v
                return { ...rest, lastChars: rest.lastChars ?? (typeof lastText === 'string' ? lastText.length : 0) }
              } catch { return {} }
            })(),
            // 只报告与当前 profile 的安装位置关系，不返回绝对路径。
            install: (() => {
              try { return typeof installInfo === 'function' ? installInfo() : null } catch { return null }
            })(),
            // 任务栈现状：`task` 表由 NEXT.md 单向导出，这里只报「栈里有几条、栈顶是什么」。
            // 设置页顶栏和「任务栈」预览都读这一份，不再单独请求。
            taskStack: (() => {
              try {
                const sp2 = (() => {
                  try { return String((typeof configuredSpace === 'function' ? configuredSpace() : configuredSpace) ?? 'default') || 'default' } catch { return 'default' }
                })()
                const open = db.prepare("SELECT COUNT(*) c FROM task WHERE space=? AND status IN ('doing','blocked')").get(sp2).c
                const top = db.prepare("SELECT title, status FROM task WHERE space=? AND status IN ('doing','blocked') ORDER BY (status='doing') DESC, updated_at DESC LIMIT 3").all(sp2)
                return { open, top }
              } catch { return { open: 0, top: [], missing: true } }
            })(),
            // 说话人覆盖率：spk 是后加的列，老库没迁移时这里是 null（不是 0%，别看着像「全没填」）。
            speaker: (() => {
              try {
                const total = db.prepare("SELECT COUNT(*) c FROM entries WHERE u<>''").get().c
                const covered = db.prepare("SELECT COUNT(*) c FROM entries WHERE u<>'' AND spk<>''").get().c
                return { total, covered, ratio: total === 0 ? 0 : Math.round((covered / total) * 1000) / 1000, migrated: true }
              } catch { return { total: 0, covered: 0, ratio: 0, migrated: false } }
            })(),
            // 取舍层影子账：近 7 天判了几条、各档几条、真的拦下几条（applied=1 才拦）。
            admit: (() => {
              try {
                const since = Date.now() - 7 * 86400000
                const rows = tally(db, since)
                const sum = (f) => rows.filter(f).reduce((n, r) => n + Number(r.n ?? 0), 0)
                return {
                  days: 7,
                  total: sum(() => true),
                  keep: sum((r) => r.decision === 'keep'),
                  logOnly: sum((r) => r.decision === 'log-only'),
                  drop: sum((r) => r.decision === 'drop'),
                  applied: sum((r) => Number(r.applied) === 1),
                  enforcing: typeof admitShadow === 'function' ? admitShadow() === false : false,
                }
              } catch { return { days: 7, total: 0, missing: true } }
            })(),
          })
        },
      }),
      registerOwnerRoute(webCtx, {
        kind: 'exact',
        path: '/dsh-whale-memory/selfcheck',
        handler: (req, res, peer) => {
          if (req.method !== 'GET') { res.writeHead(405, { allow: 'GET' }).end(); return }
          // 自证：四个数。说不出来的就是没做，不装。
          let body = { ok: false, reason: 'nightly-unavailable' }
          if (nightly && typeof nightly.selfCheck === 'function') {
            try { body = { ok: true, ...nightly.selfCheck() } } catch (error) { body = { ok: false, reason: String(error?.message ?? error) } }
          }
          return sendOwnerDiagnostics(webCtx, req, res, peer, body)
        },
      }),
      registerOwnerRoute(webCtx, {
        kind: 'exact',
        path: '/dsh-whale-memory/nightly',
        handler: async (req, res) => {
          if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }).end(); return }
          let result = { ok: false, reason: 'nightly-unavailable' }
          if (nightly && typeof nightly.run === 'function') {
            try { result = nightly.run({}) } catch (error) { result = { ok: false, reason: String(error?.message ?? error) } }
          }
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify(result))
        },
      }),
      registerOwnerRoute(webCtx, {
        kind: 'exact',
        path: '/dsh-whale-memory/entries',
        handler: (req, res) => {
          if (req.method !== 'GET') { res.writeHead(405, { allow: 'GET' }).end(); return }
          // 只读：看一眼热区/冷区里到底存了什么，不给任何写入口。
          const url = new URL(req.url ?? '/', 'http://dsh.invalid')
          const zone = url.searchParams.get('zone') === 'hot' ? 'hot' : 'cold'
          const space = String(url.searchParams.get('space') ?? (url.searchParams.get('all') === '1' ? '' : 'default'))
          const keyword = String(url.searchParams.get('keyword') ?? '').trim().slice(0, 60)
          const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit')) || 50))
          const flag = zone === 'hot' ? 1 : 0

          const where = ['hot = ?']
          const args = [flag]
          if (space !== '') { where.push('space = ?'); args.push(space) }
          if (keyword !== '') {
            const ids = keywordIds(db, keyword)
            if (ids === null) {
              where.push("(u LIKE ? ESCAPE '!' OR a LIKE ? ESCAPE '!')")
              args.push(literalLike(keyword), literalLike(keyword))
            } else if (ids.length === 0) {
              where.push('0')
            } else {
              where.push(`id IN (${ids.map(() => '?').join(',')})`)
              args.push(...ids)
            }
          }
          const clause = `WHERE ${where.join(' AND ')}`
          // 计数条两个数都要：同一个空间/关键字口径下，热和冷各几条。
          const scopeWhere = where.slice(1)
          const scopeClause = scopeWhere.length === 0 ? '' : ` AND ${scopeWhere.join(' AND ')}`
          const countOf = (f) => db.prepare(`SELECT COUNT(*) c FROM entries WHERE hot = ?${scopeClause}`).get(f, ...args.slice(1)).c

          const total = db.prepare(`SELECT COUNT(*) c FROM entries ${clause}`).get(...args).c
          // 老库可能还没有后加的那几列（spk/imp/hits/tier/lastHit）：缺列就退回老查询，不整页报错。
          let rows = []
          try {
            rows = db.prepare(`
              SELECT id,u,a,t,w,emo,space,spk,imp,hits,tier,lastHit FROM entries
              ${clause}
              ORDER BY ${zone === 'hot' ? 't DESC' : 'w DESC, t DESC'}
              LIMIT ?
            `).all(...args, limit)
          } catch {
            rows = db.prepare(`
              SELECT id,u,a,t,w,emo FROM entries
              ${clause}
              ORDER BY ${zone === 'hot' ? 't DESC' : 'w DESC, t DESC'}
              LIMIT ?
            `).all(...args, limit)
          }

          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify({
            zone,
            total,
            shown: rows.length,
            counts: { hot: countOf(1), cold: countOf(0) },
            items: rows.map((r) => ({
              id: r.id,
              at: r.t,
              weight: r.w,
              emo: JSON.parse(r.emo || '[]'),
              user: String(r.u ?? '').slice(0, 300),
              assistant: String(r.a ?? '').slice(0, 300),
              // 每条记忆的来处与分量：设置页第二行那些小字全从这里取。
              space: String(r.space ?? 'default'),
              spk: String(r.spk ?? ''),
              imp: r.imp === null || r.imp === undefined ? null : Number(r.imp),
              hits: Number(r.hits ?? 0),
              tier: Number(r.tier ?? 0),
              lastHit: Number(r.lastHit ?? 0),
              hot: flag === 1,
            })),
          }))
        },
      }),
      registerOwnerRoute(webCtx, {
        kind: 'exact',
        path: '/dsh-whale-memory/entries/correct',
        handler: async (req, res) => {
          if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }).end(); return }
          const body = await readJsonBody(req)
          if (body === null) {
            res.writeHead(413, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify({ ok: false, reason: 'too-large' }))
            return
          }
          const r = correctEntry(db, {
            id: Number(body.id), text: String(body.text ?? ''), assistant: body.assistant,
            reason: String(body.reason ?? 'setting-page'), actor: 'setting-page',
          })
          res.writeHead(r.ok ? 200 : 400, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify(r))
          if (r.ok) bumpStat('corrected')
        },
      }),
      registerOwnerRoute(webCtx, {
        kind: 'exact',
        path: '/dsh-whale-memory/entries/retract',
        handler: async (req, res) => {
          if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }).end(); return }
          const body = await readJsonBody(req)
          if (body === null) {
            res.writeHead(413, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify({ ok: false, reason: 'too-large' }))
            return
          }
          const r = retractEntry(db, {
            id: Number(body.id), reason: String(body.reason ?? 'setting-page'), actor: 'setting-page',
          })
          res.writeHead(r.ok ? 200 : 400, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify(r))
          if (r.ok) bumpStat('retracted')
        },
      }),
      registerOwnerRoute(webCtx, {
        kind: 'exact',
        path: '/dsh-whale-memory/graph',
        handler: (req, res) => {
          if (req.method !== 'GET') { res.writeHead(405, { allow: 'GET' }).end(); return }
          const url = new URL(req.url ?? '/', 'http://dsh.invalid')
          const space = String(url.searchParams.get('space') ?? 'default')
          // limit 超上限就截断，不报错；客户端拿 total 自己说「已省略 N 个」。
          const raw = Number(url.searchParams.get('limit'))
          const g = readGraph(db, {
            space,
            limit: Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_NODES,
            sort: url.searchParams.get('sort') ?? 'count',
          })
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify({
            space: g.space,
            sort: g.sort,
            limit: g.limit,
            nodes: g.nodes,
            edges: g.edges,
            total: g.total,
            omitted: Math.max(0, g.total - g.nodes.length),
          }))
        },
      }),
      registerOwnerRoute(webCtx, {
        kind: 'exact',
        path: '/dsh-whale-memory/graph/entity',
        handler: (req, res) => {
          if (req.method !== 'GET') { res.writeHead(405, { allow: 'GET' }).end(); return }
          // 点一个实体看它最近的几条记忆。查不到就说查不到，不拿空数组冒充。
          const url = new URL(req.url ?? '/', 'http://dsh.invalid')
          const name = String(url.searchParams.get('name') ?? '').trim().slice(0, 60)
          const space = String(url.searchParams.get('space') ?? 'default')
          const limit = Math.min(50, Math.max(1, Number(url.searchParams.get('limit')) || 5))
          if (name === '') {
            res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' })
              .end(JSON.stringify({ ok: false, reason: 'empty-name' }))
            return
          }
          const items = entityEntries(db, { name, space, limit })
          if (items.length === 0) {
            res.writeHead(404, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
              .end(JSON.stringify({ ok: false, reason: 'not-found', name, space }))
            return
          }
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify({ ok: true, name, space, count: items.length, items }))
        },
      }),
      registerOwnerRoute(webCtx, {
        kind: 'exact',
        path: '/dsh-whale-memory/trend',
        handler: (req, res) => {
          if (req.method !== 'GET') { res.writeHead(405, { allow: 'GET' }).end(); return }
          const url = new URL(req.url ?? '/', 'http://dsh.invalid')
          const days = Math.min(90, Math.max(1, Number(url.searchParams.get('days')) || 14))
          const from = new Date(Date.now() - (days - 1) * 86400000)
          const fromKey = `${from.getFullYear()}-${String(from.getMonth() + 1).padStart(2, '0')}-${String(from.getDate()).padStart(2, '0')}`
          let rows = []
          try {
            rows = db.prepare('SELECT day, k, v FROM daily_stats WHERE day >= ? ORDER BY day ASC').all(fromKey)
          } catch { /* 表还没建就返回空 */ }
          const byDay = new Map()
          for (const r of rows) {
            if (!byDay.has(r.day)) byDay.set(r.day, {})
            byDay.get(r.day)[r.k] = r.v
          }
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify({
            days,
            series: [...byDay.entries()].map(([day, v]) => ({ day, ...v })),
          }))
        },
      }),
      registerOwnerRoute(webCtx, {
        kind: 'exact',
        path: '/dsh-whale-memory/mood',
        handler: (req, res) => {
          if (req.method !== 'GET') { res.writeHead(405, { allow: 'GET' }).end(); return }
          const url = new URL(req.url ?? '/', 'http://dsh.invalid')
          // 参数越界就截断，不报错：这是给人看的只读页，不该因为多敲了一个 0 就 400。
          const days = Math.min(90, Math.max(1, Number(url.searchParams.get('days')) || 7))
          const space = String(url.searchParams.get('space') ?? '').trim()
          const out = typeof readMood === 'function'
            ? readMood(db, { days, space })
            : { days: [], recent: [] }
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify(out))
        },
      }),
      registerOwnerRoute(webCtx, {
        kind: 'exact',
        path: '/dsh-whale-memory/spaces',
        handler: (req, res) => {
          if (req.method !== 'GET') { res.writeHead(405, { allow: 'GET' }).end(); return }
          let rows = []
          try {
            rows = db.prepare('SELECT space, COUNT(*) c FROM entries GROUP BY space ORDER BY c DESC').all()
          } catch { rows = [] }
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify({ spaces: rows.map((r) => ({ id: r.space, count: r.c })) }))
        },
      }),
      registerOwnerRoute(webCtx, {
        kind: 'exact',
        path: '/dsh-whale-memory/scenes',
        handler: (req, res) => {
          if (req.method !== 'GET') { res.writeHead(405, { allow: 'GET' }).end(); return }
          let rows = []
          try {
            rows = db.prepare('SELECT topic, body, entry_ids, n, updated, space FROM scenes ORDER BY updated DESC LIMIT 50').all()
          } catch {
            try { rows = db.prepare('SELECT topic, body, entry_ids, n, updated FROM scenes ORDER BY updated DESC LIMIT 50').all() } catch { rows = [] }
          }
          // 最近一次被召回：取这一段里各条记忆的最近召回时间，最大的那个。
          const hits = sceneRecallAt(db, rows)
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify({
            total: rows.length,
            items: rows.map((r) => {
              const space = String(r.space ?? 'default')
              return {
                topic: r.topic,
                body: String(r.body ?? ''),
                count: r.n,
                at: r.updated,
                space,
                lastHit: hits.get(`${space}\t${r.topic}`) ?? 0,
              }
            }),
          }))
        },
      }),
      registerOwnerRoute(webCtx, {
        kind: 'exact',
        path: '/dsh-whale-memory/scenes/delete',
        handler: async (req, res) => {
          if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }).end(); return }
          const body = await readJsonBody(req)
          if (body === null) {
            res.writeHead(413, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify({ ok: false, reason: 'too-large' }))
            return
          }
          const result = deleteScene(db, {
            topic: String(body.topic ?? ''),
            space: String(body.space ?? 'default'),
          })
          res.writeHead(result.ok ? 200 : 400, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify(result))
          if (result.ok) bumpStat('sceneDeleted')
        },
      }),
      registerOwnerRoute(webCtx, {
        kind: 'exact',
        path: '/dsh-whale-memory/persona',
        handler: (req, res) => {
          if (req.method !== 'GET') { res.writeHead(405, { allow: 'GET' }).end(); return }
          let text = ''
          try {
            text = String(db.prepare("SELECT v FROM meta WHERE k='persona'").get()?.v ?? '')
          } catch { text = '' }
          // 画像旁边的两样旁证：桌面页什么时候蒸的、笔记文件什么时候动过。
          let deskAt = 0
          let deskBytes = 0
          try {
            deskAt = Number(db.prepare("SELECT v FROM meta WHERE k='deskAt'").get()?.v ?? 0) || 0
            deskBytes = Buffer.byteLength(String(db.prepare("SELECT v FROM meta WHERE k='desk'").get()?.v ?? ''), 'utf8')
          } catch { /* 还没蒸过桌面页 */ }
          const notes = memoryDir === undefined ? { dir: '', files: [] } : noteFiles(String(workspaceRoot || memoryDir))
          // 「关于你的事实」那一段卡片里实际带的是哪几条：和 recall.mjs 同一口径
          // （listFacts + factMax），设置页只照着念，不另算一份。
          const space = (() => {
            try {
              const v = typeof configuredSpace === 'function' ? configuredSpace() : configuredSpace
              const t = String(v ?? '').trim()
              return t === '' ? 'default' : t
            } catch { return 'default' }
          })()
          const cap = (() => {
            try { return Math.max(0, Number(typeof factMax === 'function' ? factMax() : 0) || 0) } catch { return 0 }
          })()
          let facts = []
          try {
            facts = cap === 0 ? [] : listFacts(db, { space, limit: cap }).map((r) => r.f)
          } catch { facts = [] }
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify({ text, deskAt, deskBytes, notes, space, factMax: cap, facts }))
        },
      }),
      registerOwnerRoute(webCtx, {
        kind: 'exact',
        path: '/dsh-whale-memory/desk',
        handler: (req, res) => {
          if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }).end(); return }
          // 只做「重新蒸一次桌面页」：走夜班同一套 buildDesk/writeDeskFile，
          // 不调模型、不并入记忆，所以点一下就是几毫秒。
          let result = { ok: false, reason: 'desk-unavailable' }
          if (typeof rebuildDesk === 'function') {
            try { result = rebuildDesk() } catch (error) { result = { ok: false, reason: String(error?.message ?? error) } }
          }
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify(result))
          if (result.ok) bumpStat('deskRebuilt')
        },
      }),
      registerOwnerRoute(webCtx, {
        kind: 'exact',
        path: '/dsh-whale-memory/backups',
        handler: (req, res) => {
          if (req.method === 'GET') {
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
            res.end(JSON.stringify({ dir: backupDir(), keep: backupKeep(), items: listBackups() }))
            return
          }
          if (req.method !== 'POST') { res.writeHead(405, { allow: 'GET, POST' }).end(); return }
          // 手动新建一份，校验后按保留份数轮转。恢复仍由人操作。
          const result = backupNow({ force: true })
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify(result))
        },
      }),
      registerOwnerRoute(webCtx, {
        kind: 'exact',
        path: '/dsh-whale-memory/conflicts',
        handler: (req, res) => {
          if (req.method !== 'GET') { res.writeHead(405, { allow: 'GET' }).end(); return }
          // 只读：最近被改口的事实。旧文本已下架时 evidence 里还有摘要，不留空白。
          const url = new URL(req.url ?? '/', 'http://dsh.invalid')
          const limit = Math.min(100, Math.max(1, Number(url.searchParams.get('limit')) || 20))
          let items = []
          try {
            items = recentConflicts(db, { limit }).map((r) => ({ ...r, day: localStamp(r.created) }))
          } catch { /* 表还没建就返回空 */ }
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify({ count: items.length, items }))
        },
      }),
      registerOwnerRoute(webCtx, {
        kind: 'exact',
        path: '/dsh-whale-memory/timeline',
        handler: (req, res) => {
          if (req.method !== 'GET') { res.writeHead(405, { allow: 'GET' }).end(); return }
          const url = new URL(req.url ?? '/', 'http://dsh.invalid')
          const rows = recentEvents(db, {
            hours: url.searchParams.get('hours') ?? undefined,
            kind: url.searchParams.get('kind') ?? 'any',
            session: url.searchParams.get('session') ?? '',
            limit: url.searchParams.get('limit') ?? undefined,
          })
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify({
            count: rows.length,
            items: rows.map((r) => ({ ...r, day: localStamp(r.at) })),
          }))
        },
      }),
      registerOwnerRoute(webCtx, {
        kind: 'exact',
        path: '/dsh-whale-memory/diary',
        handler: async (req, res, peer) => {
          const access = diaryAccess(req, peer)
          if (access !== 200) { res.writeHead(access, { 'cache-control': 'no-store' }).end(); return }
          const url = new URL(req.url ?? '/', 'http://dsh.invalid')
          if (url.searchParams.getAll('space').some(space => space !== 'default')) {
            res.writeHead(403, { 'cache-control': 'no-store' }).end(); return
          }
          if (req.method === 'GET') {
            const limit = Math.min(365, Math.max(1, Number(url.searchParams.get('limit')) || 30))
            const total = diaryCount()
            const rows = db.prepare(`
              SELECT day, text, created_at, 'legacy-unknown' AS source, NULL AS space FROM diary
              UNION ALL
              SELECT day, text, created_at, 'scoped' AS source, space FROM scoped_diary WHERE space = 'default'
              ORDER BY day DESC, created_at DESC, source LIMIT ?
            `).all(Math.trunc(limit))
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
            res.end(JSON.stringify({
              total,
              items: rows.map((r) => ({ day: r.day, text: r.text, createdAt: r.created_at, source: r.source, space: r.space })),
            }))
            return
          }
          if (req.method !== 'POST') { res.writeHead(405, { allow: 'GET, POST' }).end(); return }
          // 手动补写一篇（测试用）。不传 day 就写今天的。
          const generation = diaryGeneration()
          const sameGeneration = () => generation !== null && diaryGeneration() === generation
          const body = await readJsonBody(req, { strict: true })
          if (body === null) { res.writeHead(413, { 'cache-control': 'no-store' }).end(); return }
          if (body === INVALID_BODY) { res.writeHead(400, { 'cache-control': 'no-store' }).end(); return }
          if ('space' in body && body.space !== 'default') { res.writeHead(403).end(); return }
          const day = 'day' in body ? body.day : dayKeyOf()
          const date = typeof day === 'string' ? new Date(`${day}T00:00:00Z`) : null
          if (!date || day.length !== 10 || !/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(+date) || date.toISOString().slice(0, 10) !== day) {
            res.writeHead(400).end(); return
          }
          const currentAccess = diaryAccess(req, peer)
          if (currentAccess !== 200) { res.writeHead(currentAccess, { 'cache-control': 'no-store' }).end(); return }
          const denied = { written: false, day, reason: 'not-authorized' }
          const result = sameGeneration() ? await writeDiary(day, {
            force: true, requestAllowed: () => sameGeneration() && diaryAccess(req, peer) === 200,
          }) : denied
          const responseAccess = diaryAccess(req, peer)
          if (responseAccess !== 200) { res.writeHead(responseAccess, { 'cache-control': 'no-store' }).end(); return }
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify(sameGeneration() ? result : denied))
        },
      }),
      registerOwnerRoute(webCtx, {
        kind: 'exact',
        path: '/dsh-whale-memory/consolidate',
        handler: async (req, res, peer) => {
          if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }).end(); return }
          const body = await readJsonBody(req, { strict: true })
          if (body === null) { res.writeHead(413, { 'cache-control': 'no-store' }).end(); return }
          if (body === INVALID_BODY || (Object.hasOwn(body,'dry') && typeof body.dry !== 'boolean') ||
              (Object.hasOwn(body,'batch') && (!Number.isSafeInteger(body.batch) || body.batch < 1 || body.batch > CONSOLIDATE_MAX_BATCH))) {
            res.writeHead(400, { 'cache-control': 'no-store' }).end()
            return
          }
          const { code: currentAccess } = admitWebOwner(webCtx, req, peer)
          if (currentAccess !== 200) { res.writeHead(currentAccess, { 'cache-control': 'no-store' }).end(); return }
          // An explicit false is required for writes. Missing isn't permission.
          const result = await consolidateNow({ dry: body.dry !== false, batch: body.batch })
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify(result))
        },
      }),
      // ── 人这一维：谁说过话、说过几句、最近一次什么时候 ──
      // 两条都只读。空库也要能打开（返回 0 个人 + 覆盖率 0），页面靠空状态说话。
      registerOwnerRoute(webCtx, {
        kind: 'exact',
        path: '/dsh-whale-memory/people',
        handler: (req, res) => {
          if (req.method !== 'GET') { res.writeHead(405, { allow: 'GET' }).end(); return }
          const url = new URL(req.url ?? '/', 'http://dsh.invalid')
          const out = listPeople(db, {
            limit: url.searchParams.get('limit'),
            space: String(url.searchParams.get('space') ?? ''),
          })
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify(out))
        },
      }),
      registerOwnerRoute(webCtx, {
        kind: 'exact',
        path: '/dsh-whale-memory/people/entries',
        handler: (req, res) => {
          if (req.method !== 'GET') { res.writeHead(405, { allow: 'GET' }).end(); return }
          const url = new URL(req.url ?? '/', 'http://dsh.invalid')
          const out = personEntries(db, {
            spk: url.searchParams.get('spk'),
            limit: url.searchParams.get('limit'),
          })
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify(out))
        },
      }),
      'dsh-whale-memory: status route',
    )

  // 往某个会话说一句话（私聊用）：POST { text } -> 发到我的私聊目标
  webCtx.effect(() => registerOwnerRoute(webCtx, {
    kind: 'exact',
    path: '/dsh-whale-memory/say',
    handler: async (req, res) => {
      const out = (code, obj) => {
        res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end(JSON.stringify(obj))
      }
      if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }).end(); return }
      let body = {}
      try {
        body = JSON.parse(String(await new Promise((ok) => {
          let d = ''
          req.on('data', (c) => { d += c })
          req.on('end', () => ok(d))
        })) || '{}')
      } catch { body = {} }
      const text = String(body.text ?? '').trim()
      if (text === '') { out(400, { ok: false, reason: 'empty' }); return }
      const dshImRef = getIm()
      if (!dshImRef) { out(503, { ok: false, reason: 'no-im' }); return }
      const nt = await resolveNotifyTarget()
      if (!nt) { out(503, { ok: false, reason: 'no-target' }); return }
      try {
        await dshImRef.send(nt.botId, nt.targetId, text, { format: 'plain' })
        out(200, { ok: true, to: nt.targetId })
      } catch (error) {
        out(500, { ok: false, reason: String(error?.message ?? error) })
      }
    },
  }), 'dsh-whale-memory: say route')

  // 自己压缩的入口：POST 一下就压一次
  webCtx.effect(() => registerOwnerRoute(webCtx, {
    kind: 'exact',
    path: '/dsh-whale-memory/compact',
    handler: async (req, res) => {
      if (req.method !== 'POST') { res.writeHead(405, { allow: 'POST' }).end(); return }
      const result = await compactNow({ reason: 'http' })
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify(result))
    },
  }), 'dsh-whale-memory: compact route')
  })
}

/**
 * 读一个小 JSON 请求体：设置页只发几百字节，超过 64KB 直接当非法。
 *
 * @param {import('node:http').IncomingMessage} req 请求
 * @returns {Promise<object>} 解析后的对象，坏了就当空对象
 */
function readJsonBody(req, { strict = false } = {}) {
  return new Promise((resolve) => {
    let raw = ''
    let tooBig = false
    let bytes = 0
    const chunks = []
    req.on('data', (chunk) => {
      if (tooBig) return
      if (strict) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        bytes += buffer.byteLength
        if (bytes > 65536) { tooBig = true; chunks.length = 0; return }
        chunks.push(buffer)
        return
      }
      raw += chunk
      // 超过 64KB 就不收了：标记一下，等 end 时交给调用方回 413，别直接掐连接让客户端一脸懵。
      if (raw.length > 65536) { tooBig = true; raw = '' }
    })
    req.on('end', () => resolve(tooBig ? null : (() => {
      try {
        const parsed = JSON.parse((strict ? Buffer.concat(chunks, bytes).toString('utf8') : raw) || '{}')
        return strict && (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) ? INVALID_BODY : parsed
      } catch { return strict ? INVALID_BODY : {} }
    })()))
    req.on('error', () => resolve(strict ? INVALID_BODY : {}))
    req.on('aborted', () => resolve(strict ? INVALID_BODY : {}))
  })
}
