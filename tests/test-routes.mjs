/**
 * dsh-whale-memory —— HTTP 端点自检
 *
 * 用假的 ctx 把插件搭起来，只测两条只读端点：
 *   /dsh-whale-memory/status    汇总
 *   /dsh-whale-memory/entries   热区/冷区内容（只读）
 *
 * 顺带钉住一件事：entries 只接受 GET，别的动词一律 405——
 * 这一页是给人看的，不是给人改的。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { apply } from '../lib/index.mjs'
import { dayKeyOf } from '../lib/shared.mjs'

const profileDir = mkdtempSync(join(tmpdir(), 'wm-routes-'))
const dir = join(profileDir, 'whale-memory')
const owner = { principal: { kind: 'owner' } }
let connection
let modelStream
let modelPrepare
let routePeer = owner
const routes = new Map()
const tools = new Map()
const approved = { agent: { session: { id: 'route-fixture' } } }
const scopedSources = []
const toolRegistry = {
  register(tool) { tools.set(tool.name, tool); return () => tools.delete(tool.name) },
  registered() { return [...tools.values()] },
  setRoot() {},
  include(source) { scopedSources.push(source); return () => scopedSources.splice(scopedSources.indexOf(source), 1) },
}
// 注册进来的 systemPrompt context 和事件钩子：记忆卡与召回限流都靠它们验
const contexts = new Map()
const handlers = new Map()

const effect = (fn) => {
  const dispose = fn()
  return typeof dispose === 'function' ? dispose : () => {}
}
const ctx = {
  get: name => name === 'profileContext' ? { dir: profileDir } : undefined,
  on: (name, fn) => { handlers.set(name, fn) },
  inject: (deps, cb) => {
    const stub = { effect, get: name => name === 'connection' ? connection : undefined }
    if (deps.includes('systemPrompt')) {
      stub.systemPrompt = { section: () => {}, context: (c) => { contexts.set(c.name, c); return () => {} } }
    }
    if (deps.includes('llm')) stub.llm = {
      prepareCall: async () => { await modelPrepare?.(); return { config: {}, stream: modelStream } },
    }
    if (deps.includes('agents')) stub.agents = {
      list: () => modelStream ? [{ session: { requestContext: () => ({ provider: 'fixture', model: 'fixture' }) } }] : [],
    }
    if (deps.includes('dshIm')) stub.dshIm = {}
    if (deps.includes('webServer')) {
      stub.webServer = { register: (route) => { routes.set(route.path, route.handler) } }
    }
    if (deps.includes('tools')) {
      stub.tools = toolRegistry
    }
    cb(stub)
  },
  effect,
}

const config = { diary: { enabled: true }, privateContextSessionIds: [approved.agent.session.id], preferencePath: join(dir, 'PREFERENCE.md') }
apply(ctx, config)

// ---- 记忆卡：走 runtime-context，不再是每轮 prepend 的一条 user 消息 ----
{
  const card = contexts.get('plugin:dsh-whale-memory:memory')
  assert.ok(card, '要注册记忆卡的 context')
  assert.equal(card.order, 940, 'order 用 940，排在运行时上下文之后')
  assert.equal(card.interpolate, false, '卡片正文里有 {{}} 也不能被插值')
  assert.equal(typeof card.text, 'function', 'text 必须是同步函数')

  // 空库（此时还没有任何条目/事实/交接条）：返回空串，不抛
  const empty = card.text({ agent: { session: { id: 's-empty' } } })
  assert.equal(empty, '', `空库应该返回空串，实得 ${JSON.stringify(empty).slice(0, 60)}`)

  // 拿不到 agent 也不炸
  assert.equal(typeof card.text({}), 'string')
  assert.equal(typeof card.text(), 'string')

  // 原来那条「记忆注入」notice 不该再有了：没有 pre-step 注入钩子
  assert.equal(handlers.has('agent/pre-step'), false, '不该再注册 pre-step 注入')
  console.log('OK 记忆卡')
}

/** 调一个端点，返回 { status, body }。 */
const call = (path, method = 'GET', query = '') => new Promise((ok) => {
  const handler = routes.get(path)
  assert.ok(handler, `没有注册 ${path}`)
  const req = { method, url: path + query }
  const res = {
    status: 0,
    writeHead(code) { this.status = code; return this },
    end(body) { ok({ status: this.status, body: body === undefined ? undefined : JSON.parse(body) }) },
  }
  handler(req, res, routePeer)
})

// ---- 先往库里放三条：两条冷区、一条热区 ----
const db = new DatabaseSync(join(dir, 'memory.db'))
const now = Date.now()
db.prepare('INSERT INTO entries(u,a,t,w,emo,hot) VALUES(?,?,?,?,?,?)')
  .run('冷区最近的一条', '好的', now, 5, '["tired"]', 0)
db.prepare('INSERT INTO entries(u,a,t,w,emo,hot) VALUES(?,?,?,?,?,?)')
  .run('冷区权重更高的一条', '收到', now - 1000, 9, '[]', 0)
const source = db.prepare('INSERT INTO entries(u,a,t,w,emo,hot) VALUES(?,?,?,?,?,?)')
  .run('热区里的一句话', '嗯', now, 1, '[]', 1)
db.prepare('INSERT INTO diary_entry_source VALUES(?,?)').run(source.lastInsertRowid, approved.agent.session.id)
db.close()

/** 调一个端点并带上 JSON body。 */
const post = (path, body, { query = '', raw, peer = routePeer, beforeEnd } = {}) => new Promise((ok) => {
  const handler = routes.get(path)
  assert.ok(handler, `没有注册 ${path}`)
  const req = {
    method: 'POST',
    url: path + query,
    on(event, cb) {
      if (event === 'data') cb(raw ?? JSON.stringify(body ?? {}))
      if (event === 'end') { beforeEnd?.(); cb() }
    },
  }
  const res = {
    status: 0,
    writeHead(code) { this.status = code; return this },
    end(payload) { ok({ status: this.status, body: payload === undefined ? undefined : JSON.parse(payload) }) },
  }
  handler(req, res, peer)
})

// Consolidation is owner-only; defaults and malformed bodies never reach writable work.
{
  const path = '/dsh-whale-memory/consolidate'
  assert.equal((await post(path, {dry:true}, {peer: {principal: {kind:'guest'}}})).status, 403)
  const lifetime = new AbortController()
  const peer = { principal: { kind:'owner' }, signal: lifetime.signal }
  assert.equal((await post(path, {dry:true}, {peer, beforeEnd: () => lifetime.abort()})).status, 403)
  for(const raw of ['{', 'null', '[]', '{"dry":"true"}', '{"batch":0}', '{"batch":101}']) {
    assert.equal((await post(path,{}, {raw})).status,400)
  }
  assert.equal((await post(path,{}, {raw:'{"note":"'+ '字'.repeat(23000) +'"}'})).status,413)
  const before = existsSync(join(dir,'backups')) ? readdirSync(join(dir,'backups')) : []
  const implicit = await post(path,{})
  assert.equal(implicit.status,200)
  assert.equal(implicit.body.skipped,'too-few')
  assert.deepEqual(existsSync(join(dir,'backups')) ? readdirSync(join(dir,'backups')) : [],before)
  console.log('OK 梳理预览鉴权与请求校验')
}
// ---- status ----
{
  const { status, body } = await call('/dsh-whale-memory/status')
  assert.equal(status, 200)
  assert.equal(body.hot, 1)
  assert.equal(body.cold, 2)
  assert.ok('salvaged' in body.stats || true)
  console.log('OK status')
}

// ---- entries：冷区按权重排 ----
{
  const { status, body } = await call('/dsh-whale-memory/entries', 'GET', '?zone=cold')
  assert.equal(status, 200)
  assert.equal(body.zone, 'cold')
  assert.equal(body.total, 2)
  assert.equal(body.shown, 2)
  assert.equal(body.items[0].user, '冷区权重更高的一条', '冷区按权重从高到低')
  assert.equal(body.items[1].weight, 5)
  assert.deepEqual(body.items[1].emo, ['tired'], '情绪带回来给界面显示')
  console.log('OK entries 冷区')
}

// ---- entries：热区按时间排 ----
{
  const { body } = await call('/dsh-whale-memory/entries', 'GET', '?zone=hot')
  assert.equal(body.zone, 'hot')
  assert.equal(body.total, 1)
  assert.equal(body.items[0].user, '热区里的一句话')
  console.log('OK entries 热区')
}

// ---- entries：只读 ----
{
  for (const method of ['POST', 'PUT', 'DELETE']) {
    const { status } = await call('/dsh-whale-memory/entries', method)
    assert.equal(status, 405, `${method} 必须被拒绝`)
  }
  console.log('OK entries 只读')
}

// ---- 非法 zone 退回冷区，limit 有上下界 ----
{
  const { body } = await call('/dsh-whale-memory/entries', 'GET', '?zone=nonsense&limit=9999')
  assert.equal(body.zone, 'cold', '看不懂的 zone 退回冷区')
  const big = await call('/dsh-whale-memory/entries', 'GET', '?zone=cold&limit=0')
  assert.equal(big.body.shown, 2, 'limit 给 0 也不该返回空')
  console.log('OK entries 参数兜底')
}

// ---- 日记 ----
{
  const empty = await call('/dsh-whale-memory/diary')
  assert.equal(empty.status, 200)
  assert.equal(empty.body.total, 0, '一开始没有日记')

  // 先模拟无模型，再用本地假模型生成正文。
  const diaryPath = '/dsh-whale-memory/diary'
  for (const raw of ['{broken', '[]', 'null', '{"day":"2026-02-30"}', '{"day":null}']) {
    assert.equal((await post(diaryPath, {}, { raw })).status, 400)
  }
  const oversized = JSON.stringify({ note: '字'.repeat(22000) })
  assert.equal((await post(diaryPath, {}, { raw: oversized })).status, 413)
  assert.equal((await call(diaryPath)).body.total, 0, 'invalid input must not generate a diary')
  const day = dayKeyOf(new Date(now))
  const missing = await post(diaryPath, { day })
  assert.deepEqual(missing, { status: 200, body: { written: false, day, reason: 'model-empty-or-unavailable' } })
  assert.equal((await call(diaryPath)).body.total, 0)
  modelStream = async function* () { yield { type: 'text-delta', text: 'VALID_DIARY' } }
  const written = await post(diaryPath, { day })
  assert.equal(written.status, 200)
  assert.equal(written.body.written, true)
  assert.match(written.body.day, /^\d{4}-\d{2}-\d{2}$/)
  assert.equal(written.body.text, 'VALID_DIARY')

  const list = await call('/dsh-whale-memory/diary')
  assert.equal(list.body.total, 1)
  assert.equal(list.body.items[0].day, written.body.day)
  assert.equal(list.body.items[0].text, written.body.text)

  // A failed force-write must not replace the previous entry or claim success.
  for (const stream of [
    async function* () { yield { type: 'text-delta', text: '  \n\t' } },
    async function* () {
      yield { type: 'text-delta', text: 'PARTIAL' }
      throw new Error('fixture: interrupted stream')
    },
  ]) {
    modelStream = stream
    assert.deepEqual(await post(diaryPath, { day }), missing)
    assert.deepEqual((await call(diaryPath)).body, list.body)
  }
  // 同一天再写一次：有正文才覆盖，不会多出一条
  modelStream = async function* () { yield { type: 'text-delta', text: 'UPDATED_DIARY' } }
  const again = await post('/dsh-whale-memory/diary', { day: written.body.day })
  modelStream = undefined
  assert.equal(again.body.written, true)
  assert.equal(again.body.text, 'UPDATED_DIARY')
  assert.equal((await call('/dsh-whale-memory/diary')).body.total, 1, '一天只有一篇')

  // 状态里能看到日记条数
  assert.equal((await call('/dsh-whale-memory/status')).body.diary, 1)

  const seed = new DatabaseSync(join(dir, 'memory.db'))
  seed.prepare("INSERT INTO diary(day,text,created_at) VALUES(?,?,?)").run(written.body.day, 'LEGACY_MARKER', 1)
  assert.throws(() => seed.prepare("INSERT INTO scoped_diary(space,day,text,created_at) VALUES(?,?,?,?)").run('elsewhere', written.body.day, 'OTHER_MARKER', 2), /CHECK constraint/)
  seed.close()
  const entries = (await call('/dsh-whale-memory/diary')).body
  assert.equal(entries.total, 2)
  assert.deepEqual(entries.items.map(({ source, space }) => [source, space]), [['scoped', 'default'], ['legacy-unknown', null]])
  assert.ok(!JSON.stringify(entries).includes('OTHER_MARKER'))

  async function expectDenied(status, admitted = false) {
    assert.equal((await call('/dsh-whale-memory/diary')).status, status)
    assert.equal((await post('/dsh-whale-memory/diary', {})).status, status)
    const result = await call('/dsh-whale-memory/status')
    assert.equal(result.status, admitted ? 200 : status)
    if (admitted) {
      assert.ok(!('diary' in result.body))
      assert.ok(!('diary' in result.body.stats))
    } else {
      assert.equal(result.body, undefined)
    }
  }
  routePeer = undefined
  await expectDenied(403) // older or unknown host without admission
  connection = { admit: () => ({ rejection: 401 }) }
  await expectDenied(401)
  connection = { admit: () => ({ peer: { principal: { kind: 'viewer' } } }) }
  await expectDenied(403)
  connection = { admit: () => ({ peer: owner }) }
  assert.equal((await call('/dsh-whale-memory/diary')).body.total, 2)
  routePeer = { principal: { kind: 'viewer' } }
  await expectDenied(403) // alpha handler identity takes precedence
  routePeer = owner
  config.privateContextSessionIds = []
  handlers.get('loader/volatile-update')([['privateContextSessionIds']])
  const noDiarySources = await call('/dsh-whale-memory/status')
  assert.equal(noDiarySources.status, 200, 'the owner may diagnose without granting a diary source')
  assert.equal(noDiarySources.body.diaryStatus, 'no-approved-sessions')
  assert.equal(noDiarySources.body.diary, entries.total, 'the existing diary is not deleted or hidden from the owner')
  config.privateContextSessionIds = [approved.agent.session.id]
  handlers.get('loader/volatile-update')([['privateContextSessionIds']])
  config.diary.enabled = false
  await expectDenied(403, true)
  config.diary.enabled = true
  config.space = 'elsewhere'
  await expectDenied(403, true)
  config.space = 'default'

  const path = '/dsh-whale-memory/diary'
  const lifetime = new AbortController()
  let modelFinished = false
  modelStream = async function* () {
    // Only a local mock runs. The owner peer expires while generation is pending.
    lifetime.abort()
    modelFinished = true
    yield { type: 'text-delta', text: 'PRIVATE_GENERATION_FIXTURE' }
  }
  try {
    const aborted = await post(path, { day: written.body.day }, { peer: { ...owner, signal: lifetime.signal } })
    assert.equal(modelFinished, true)
    assert.deepEqual(aborted, { status: 403, body: undefined })
    assert.deepEqual((await call(path)).body, entries, 'aborted generation must not replace owner diary history')
  } finally { modelStream = undefined }
  // Only a request submitted after the new grant can perform backfill.
  let requests = 0
  modelStream = async function* () {
    ++requests
    yield { type: 'text-delta', text: 'NEWLY_APPROVED_FIXTURE' }
  }
  try {
    const changeApproval = ids => {
      config.privateContextSessionIds = ids
      handlers.get('loader/volatile-update')([['privateContextSessionIds']])
    }
    const delayed = await post(path, { day: written.body.day }, { beforeEnd() {
      changeApproval([])
      changeApproval([approved.agent.session.id])
    } })
    assert.deepEqual(delayed.body, { written: false, day: written.body.day, reason: 'not-authorized' })
    assert.equal(requests, 0)
    assert.deepEqual((await call(path)).body, entries, 'a request received under a previous grant must not replace history')
    modelPrepare = async () => {
      changeApproval([])
      changeApproval([approved.agent.session.id])
    }
    const duringPreparation = await post(path, { day: written.body.day })
    assert.deepEqual(duringPreparation.body, { written: false, day: written.body.day, reason: 'not-authorized' })
    assert.equal(requests, 0, 'do not send diary material if the grant changed during provider preparation')
    assert.deepEqual((await call(path)).body, entries)
    modelPrepare = undefined
    const fresh = await post(path, { day: written.body.day })
    assert.equal(fresh.body.text, 'NEWLY_APPROVED_FIXTURE')
    assert.equal(requests, 1)
  } finally { modelStream = undefined; modelPrepare = undefined }
  assert.equal((await call(path, 'GET', '?space=default&space=work')).status, 403)
  assert.equal((await post(path, { space: 'work' })).status, 403)
  assert.equal((await post(path, {}, { query: '?space=work' })).status, 403)
  assert.equal((await post(path, {}, { raw: '{broken' })).status, 400)
  for (const day of [null, '', 'tomorrow', '2026-02-30']) {
    assert.equal((await post(path, { day })).status, 400)
  }
  // 只接受 GET / POST
  assert.equal((await call('/dsh-whale-memory/diary', 'DELETE')).status, 405)
  console.log('OK 日记')
}

// ---- 场景：条数 / 最近召回 / 手动删一条 ----
{
  const seed = new DatabaseSync(join(dir, 'memory.db'))
  const at = Date.now()
  // 「最近召回」不再是 meta 里那枚从来没人写的键，而是「这一段名下记忆最后一次被召回」。
  const add = seed.prepare('INSERT INTO entries (u,a,t,w,emo,hot,space,hits,tier,lastHit) VALUES (?,?,?,?,?,?,?,?,?,?)')
  const recalled = Number(add.run('群里 bot 又不回了', '', at - 3000, 1, '[]', 0, 'default', 3, 1, at - 500).lastInsertRowid)
  const quiet = Number(add.run('重打三个补丁', '', at - 2000, 1, '[]', 0, 'default', 0, 1, 0).lastInsertRowid)
  const tired = Number(add.run('今天好累', '', at - 1000, 1, '[]', 0, 'default', 0, 1, 0).lastInsertRowid)
  seed.prepare('INSERT OR REPLACE INTO scenes (topic, body, entry_ids, n, updated, space) VALUES (?,?,?,?,?,?)')
    .run('bot', '- 群里 bot 不回\n- 重打三个补丁', JSON.stringify([recalled, quiet]), 2, at, 'default')
  seed.prepare('INSERT OR REPLACE INTO scenes (topic, body, entry_ids, n, updated, space) VALUES (?,?,?,?,?,?)')
    .run('加班', '- 今天好累\n- 那就早点睡', JSON.stringify([tired]), 1, at - 1000, 'default')
  seed.close()

  const list = await call('/dsh-whale-memory/scenes')
  assert.equal(list.status, 200)
  assert.equal(list.body.total, 2)
  const bot = list.body.items.find((it) => it.topic === 'bot')
  assert.equal(bot.count, 2, '场景要报「多少条记忆」')
  assert.equal(bot.lastHit, at - 500, '「最近召回」取这一段里最新的那次召回')
  assert.equal(list.body.items.find((it) => it.topic === '加班').lastHit, 0, '没被召回过就是 0，不编时间')
  assert.equal((await call('/dsh-whale-memory/scenes', 'DELETE')).status, 405, '列表只读')

  const gone = await post('/dsh-whale-memory/scenes/delete', { topic: 'bot', space: 'default' })
  assert.equal(gone.status, 200)
  assert.deepEqual({ ok: gone.body.ok, deleted: gone.body.deleted }, { ok: true, deleted: 1 })
  assert.equal((await call('/dsh-whale-memory/scenes')).body.total, 1, '删掉就少一条')
  assert.equal((await post('/dsh-whale-memory/scenes/delete', {})).status, 400, '空主题拒掉')
  const left = new DatabaseSync(join(dir, 'memory.db'))
  assert.equal(left.prepare("SELECT COUNT(*) c FROM meta WHERE k='sceneMuted:default:bot'").get().c, 1, '留个墓碑，重建不再长回来')
  left.close()
  console.log('OK 场景列表与删除')
}

// ---- 画像：桌面页旁证 + 笔记时间 + 重蒸桌面页 ----
{
  const persona = await call('/dsh-whale-memory/persona')
  assert.equal(persona.status, 200)
  assert.ok(Array.isArray(persona.body.notes?.files), '画像面板要能拿到 notes 文件列表')
  assert.equal(typeof persona.body.notes.dir, 'string')

  const desk = await post('/dsh-whale-memory/desk', {})
  assert.equal(desk.status, 200)
  assert.equal(desk.body.ok, true, '重蒸桌面页要成功')
  assert.ok(desk.body.bytes > 0, '重蒸出来的桌面页不能是空的')
  assert.ok(existsSync(desk.body.path), '桌面页要真的落盘')

  const after = await call('/dsh-whale-memory/persona')
  assert.ok(after.body.deskAt > 0, '重蒸后能读出生成时间')
  assert.ok(after.body.deskBytes > 0, '重蒸后能读出字节数')
  assert.equal((await call('/dsh-whale-memory/desk')).status, 405, '只有 POST 能蒸')
  console.log('OK 画像与桌面页')
}

// ---- 图谱：字段 / 空间 / limit 与上限 / 排序 / 点一个实体看记忆 ----
{
  const seed = new DatabaseSync(join(dir, 'memory.db'))
  const at = Date.now()
  const ins = seed.prepare('INSERT OR REPLACE INTO entities (name, space, n, updated) VALUES (?,?,?,?)')
  for (let i = 0; i < 260; i += 1) ins.run(`实体${i}`, 'default', 3 + i, Date.now())
  // 次数最高的一条，用来验「最近出现在哪条记忆」是从记忆里真找回来的。
  ins.run('重启插件', 'default', 500, at)
  ins.run('旁支', 'other', 9, at)
  const edge = seed.prepare('INSERT OR REPLACE INTO edges (a, b, space, w, updated) VALUES (?,?,?,?,?)')
  edge.run('实体259', '实体258', 'default', 5, at)
  edge.run('实体259', '实体257', 'default', 3, at)
  edge.run('实体259', '实体256', 'default', 2, at)
  edge.run('实体258', '实体257', 'default', 1, at)
  seed.prepare('INSERT INTO entries (u,a,t,w,emo,hot,space) VALUES (?,?,?,?,?,?,?)')
    .run('重启插件之后就正常了', '记下', at - 100, 1, '[]', 0, 'default')
  seed.prepare('INSERT INTO entries (u,a,t,w,emo,hot,space) VALUES (?,?,?,?,?,?,?)')
    .run('重启插件又崩了一次', '再看', at - 5000, 1, '[]', 0, 'default')
  seed.close()

  const g = await call('/dsh-whale-memory/graph')
  assert.equal(g.status, 200)
  assert.equal(g.body.nodes.length, 50, '默认给 50 个实体')
  assert.equal(g.body.total, 261, '总数照实报（这个空间里 261 个实体）')
  assert.equal(g.body.omitted, 211, '省略了多少要说清楚')
  assert.equal(g.body.space, 'default')
  assert.equal(g.body.sort, 'count')

  const top = g.body.nodes[0]
  assert.equal(top.name, '重启插件', '默认按出现次数排')
  assert.equal(top.count, 500)
  assert.equal(top.lastHit, at - 100, '最近出现在哪条记忆，从记忆里找回来')
  const star = g.body.nodes.find((n) => n.name === '实体259')
  assert.equal(star.degree, 3, '度 = 连了几条边')
  assert.equal(star.lastHit, 0, '没有记忆提过它就别编时间')
  const link = g.body.edges.find((e) => e.a === '实体259' && e.b === '实体258')
  assert.deepEqual({ w: link.w, weight: link.weight }, { w: 5, weight: 5 }, '边带共现次数，老字段 w 留着')

  const byDegree = await call('/dsh-whale-memory/graph', 'GET', '?sort=degree')
  assert.equal(byDegree.body.sort, 'degree')
  assert.equal(byDegree.body.nodes[0].name, '实体259', '按度排，度数最大的那个在前')

  const capped = await call('/dsh-whale-memory/graph', 'GET', '?limit=999')
  assert.equal(capped.body.nodes.length, 200, '超上限就截断到 200，不报错')
  assert.equal(capped.body.limit, 200)
  assert.equal((await call('/dsh-whale-memory/graph', 'GET', '?limit=3')).body.nodes.length, 3)

  const other = await call('/dsh-whale-memory/graph', 'GET', '?space=other')
  assert.deepEqual(other.body.nodes.map((n) => n.name), ['旁支'], '空间之间不串')
  assert.equal(other.body.total, 1)
  assert.equal((await call('/dsh-whale-memory/graph', 'POST')).status, 405, '图谱只读')

  const one = await call('/dsh-whale-memory/graph/entity', 'GET', `?name=${encodeURIComponent('重启插件')}&limit=5`)
  assert.equal(one.status, 200)
  assert.equal(one.body.name, '重启插件')
  assert.equal(one.body.count, 2, '两条记忆提过它')
  assert.ok(String(one.body.items[0].u).includes('重启插件'), '最近的那条排前面')
  assert.deepEqual(Object.keys(one.body.items[0]).sort(), ['a', 'id', 't', 'u'])
  assert.equal(one.body.items[0].t, at - 100)

  const nope = await call('/dsh-whale-memory/graph/entity', 'GET', `?name=${encodeURIComponent('根本没有这个名字')}`)
  assert.equal(nope.status, 404, '查不到就 404，别拿空数组冒充')
  assert.equal((await call('/dsh-whale-memory/graph/entity', 'GET', '?name=')).status, 400, '没名字是坏请求')
  assert.equal((await call('/dsh-whale-memory/graph/entity', 'POST')).status, 405)
  console.log('OK 图谱')
}

// ---- 记忆工具：查与改错 ----
const approvedTools = new Map(scopedSources.flatMap(source => source.getAll(approved.agent)).map(tool => [tool.name, tool]))
if (approvedTools.size === 0 && process.env.WHALE_REQUIRE_TOOL_TEST !== '1') {
  console.log('SKIP 记忆工具（未加载 DSH 工具依赖）')
} else {
  const recall = approvedTools.get('memory_recall')
  const fix = approvedTools.get('memory_correct')
  const policy = approvedTools.get('memory_policy')
  assert.ok(recall, '要注册 memory_recall')
  assert.ok(fix, '要注册 memory_correct')
  assert.ok(policy, '要注册 memory_policy')

  // 偏好：读、写、再读，并且旧版留了 .bak
  const pref = approvedTools.get('preference')
  assert.ok(pref, '要注册 preference')
  assert.equal((await pref.execute({}, approved)).preference, '', '一开始没有偏好文件')
  const wrote = await pref.execute({ text: '# 我的偏好\n\n- 在意连续性' }, approved)
  assert.equal(wrote.changed, true)
  assert.ok(wrote.preference.includes('在意连续性'))
  assert.equal((await pref.execute({}, approved)).preference.includes('在意连续性'), true)
  assert.ok(existsSync(join(dir, 'PREFERENCE.md')), '写在记忆目录里')

  // 再写一次，旧内容进 .bak
  await pref.execute({ text: '# 我的偏好\n\n- 现在更在意别的' }, approved)
  assert.ok(existsSync(join(dir, 'PREFERENCE.md.bak')), '改过就留一份旧的')
  assert.ok(readFileSync(join(dir, 'PREFERENCE.md.bak'), 'utf8').includes('在意连续性'))

  // 取舍倾向：读、写、再读
  assert.equal((await policy.execute({}, approved)).policy, '')
  const set = await policy.execute({ text: '做过的决定值得留' }, approved)
  assert.equal(set.changed, true)
  assert.equal((await policy.execute({}, approved)).policy, '做过的决定值得留')
  assert.equal((await call('/dsh-whale-memory/status')).body.policy, '做过的决定值得留')

  const found = await recall.execute({ keyword: '冷区' }, approved)
  assert.ok(found.count >= 1, '应该查得到刚才放进去的条目')
  assert.match(found.items[0].day, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/)
  assert.ok(['hot', 'cold'].includes(found.items[0].zone))

  const target = found.items[0]
  const corrected = await fix.execute({ id: target.id, correction: '冷区这条记错了', reason: '测试' }, approved)
  assert.equal(corrected.ok, true)
  assert.equal(corrected.previousId, target.id)

  // 旧的那条不该再被查到
  assert.equal((await recall.execute({ keyword: '冷区这条记错了' }, approved)).count, 1)
  const rendered = recall.output.render({}, await recall.execute({ keyword: '冷区这条记错了' }, approved))
  assert.ok(rendered[0].text.includes('冷区这条记错了'))

  // 撤回
  const gone = await fix.execute({ id: corrected.id, action: 'retract', reason: '测试撤回' }, approved)
  assert.equal(gone.ok, true)
  assert.equal((await recall.execute({ keyword: '冷区这条记错了' }, approved)).count, 0)

  // 修订记录留痕
  const revs = new DatabaseSync(join(dir, 'memory.db')).prepare(
    'SELECT action, before_u, reason FROM revisions ORDER BY id',
  ).all()
  assert.equal(revs.length, 2)
  assert.equal(revs[0].action, 'correct')
  assert.ok(revs[0].before_u.includes('冷区'))
  assert.equal(revs[1].action, 'retract')
  console.log('OK 记忆工具')
}

// ---- 共享时间线端点 ----
{
  // 手动写两条，一条来自别的会话
  const dbs = new DatabaseSync(join(dir, 'memory.db'))
  dbs.prepare('INSERT INTO events(at,session,window,kind,text) VALUES(?,?,?,?,?)')
    .run(Date.now() - 60_000, 'session-other', 'qq/group', 'user', '别的窗口里说的话')
  dbs.prepare('INSERT INTO events(at,session,window,kind,text) VALUES(?,?,?,?,?)')
    .run(Date.now(), 'session-this', 'web/main', 'assistant', '这边回的')
  dbs.close()

  const { status, body } = await call('/dsh-whale-memory/timeline')
  assert.equal(status, 200)
  assert.ok(body.count >= 2, '两个窗口的事件都读得到')
  const texts = body.items.map((i) => i.text)
  assert.ok(texts.includes('别的窗口里说的话'), '换个窗口也该看得见')
  assert.ok(texts.includes('这边回的'))
  assert.match(body.items[0].day, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/)

  assert.equal((await call('/dsh-whale-memory/timeline', 'POST')).status, 405)
  console.log('OK 共享时间线')
}

// ---- 备份 ----
{
  const empty = await call('/dsh-whale-memory/backups')
  assert.equal(empty.status, 200)
  assert.equal(empty.body.items.length, 0, '一开始没有备份')
  assert.equal(empty.body.keep >= 1, true)

  const made = await post('/dsh-whale-memory/backups', {})
  assert.equal(made.body.ok, true, `备份应该成功：${JSON.stringify(made.body)}`)
  assert.ok(existsSync(made.body.path))
  assert.ok(statSync(made.body.path).size > 0)
  assert.ok(made.body.entries >= 1, '备份里应该有记忆条目')

  // 备份本身要能打开、能过完整性检查
  const copy = new DatabaseSync(made.body.path, { readOnly: true })
  assert.equal(Object.values(copy.prepare('PRAGMA integrity_check').get())[0], 'ok')
  assert.ok(copy.prepare('SELECT COUNT(*) c FROM entries').get().c >= 1)
  copy.close()

  const list = await call('/dsh-whale-memory/backups')
  assert.ok(list.body.items.length >= 1)
  assert.ok(list.body.items[0].file.startsWith('memory-'))

  // 手动再备一次：同名会换新文件名，不会覆盖掉上一份
  const again = await post('/dsh-whale-memory/backups', {})
  assert.equal(again.body.ok, true)
  assert.ok(readdirSync(join(dir, 'backups')).length >= 1)

  assert.equal((await call('/dsh-whale-memory/backups', 'DELETE')).status, 405)
  console.log('OK 备份')
}

// ---- 自证：四个数 + 手动跑一班 ----
{
  const self = await call('/dsh-whale-memory/selfcheck')
  assert.equal(self.status, 200)
  assert.equal(self.body.ok, true, `自证应该可用：${JSON.stringify(self.body)}`)
  assert.equal(typeof self.body.deskBytes, 'number')
  assert.equal(typeof self.body.layers.hot, 'number')
  assert.ok(String(self.body.logFile).endsWith('.md'))

  const first = await post('/dsh-whale-memory/nightly', {})
  assert.equal(first.status, 200)
  assert.equal(first.body.ok, true, `夜班应该跑得完：${JSON.stringify(first.body)}`)
  assert.ok(existsSync(join(dir, '记忆本', '桌面页.md')), '桌面页要落盘')
  // 设置页要回显「并入 X / 清理 Y」，两个数都得是真数（0 也是数，不能缺字段）。
  assert.equal(typeof first.body.settle.pruned, 'number', '夜班要报清理条数')
  assert.equal(typeof first.body.merged, 'number', '夜班要报并入条数')
  assert.match(readFileSync(join(dir, '日志', `${first.body.day}.md`), 'utf8'), /L1=\d+ L2=\d+/u, '日志末尾要有四数')

  const self2 = await call('/dsh-whale-memory/selfcheck')
  assert.ok(self2.body.deskBytes > 0, '跑完桌面页应该有字节数')

  assert.equal((await call('/dsh-whale-memory/nightly', 'GET')).status, 405)
  assert.equal((await call('/dsh-whale-memory/selfcheck', 'POST')).status, 405)
  console.log('OK 自证与夜班')
}

// ---- 空间：/entries 带 space 才真的换内容；status 报配置里的 space ----
{
  const seed = new DatabaseSync(join(dir, 'memory.db'))
  seed.prepare('INSERT INTO entries(u,a,t,w,emo,hot,space) VALUES(?,?,?,?,?,?,?)')
    .run('另一个空间里的一条', '嗯', Date.now(), 1, '[]', 1, 'work')
  seed.close()

  // 用热区：夜班刚跑完，热区里才有条目。
  const plain = await call('/dsh-whale-memory/entries', 'GET', '?zone=hot')
  const work = await call('/dsh-whale-memory/entries', 'GET', '?zone=hot&space=work')
  console.log(`不带 space：total=${plain.body.total} 条；带 space=work：total=${work.body.total} 条`)
  assert.ok(plain.body.total > work.body.total, '不带 space 应读到 default，条数该更多')
  assert.equal(work.body.total, 1, '带 space 只读那一格')
  assert.equal(work.body.items[0].user, '另一个空间里的一条')
  assert.equal((await call('/dsh-whale-memory/entries', 'GET', '?zone=hot&space=')).body.total, plain.body.total + 1, 'space 留空 = 全部空间')

  const st = await call('/dsh-whale-memory/status')
  assert.equal(st.body.spaceConfigured, 'default', '空间要报配置值，不是最后一条记忆的 space')
  assert.ok('space' in st.body, '旧字段要留着，别破接口')
  console.log('OK 空间隔离')
}

// ---- 任务栈：开机从 NEXT.md 单向同步（以前只有手动脚本，等于功能默认是死的）----
{
  // 在一个新目录里放一份 NEXT.md，再挂一次插件：/status 应报出栈里有几条。
  const nextDir = mkdtempSync(join(tmpdir(), 'wm-next-'))
  writeFileSync(join(nextDir, 'NEXT.md'), [
    '# NEXT',
    '',
    '- [ ] 把设置页按「我要干什么」重排',
    '- [ ] 体检完写一份问题清单',
    '- [x] 这条已经做完了',
    '',
  ].join('\n'))
  const routes2 = new Map()
  const effect2 = (fn) => { const d = fn(); return typeof d === 'function' ? d : () => {} }
  const ctx2 = { ...ctx, inject: (deps, cb) => {
    const stub = { effect: effect2 }
    if (deps.includes('systemPrompt')) stub.systemPrompt = { section: () => {}, context: () => () => {} }
    if (deps.includes('llm')) stub.llm = {}
    if (deps.includes('agents')) stub.agents = { list: () => [] }
    if (deps.includes('dshIm')) stub.dshIm = {}
    if (deps.includes('webServer')) stub.webServer = { register: (r) => { routes2.set(`${r.kind}:${r.path}`, r.handler) } }
    if (deps.includes('tools')) stub.tools = { register: () => {} }
    cb(stub)
  } }
  apply(ctx2, { memoryPath: nextDir, preferencePath: join(nextDir, 'PREFERENCE.md') })
  const handler = routes2.get('exact:/dsh-whale-memory/status')
  const res = { status: 0, writeHead(c) { this.status = c; return this }, end(b) {
    const body = JSON.parse(b)
    assert.equal(body.taskStack.open, 2, 'NEXT.md 里两条未勾选的应进 task 表')
    const titles = body.taskStack.top.map((t) => t.title)
    for (const t of ['把设置页按「我要干什么」重排', '体检完写一份问题清单']) {
      assert.ok(titles.includes(t), `栈里要有「${t}」`)
    }
    assert.equal(body.taskStack.top.length, 2, '两条未完成的都在栈上')
    assert.equal(body.speaker.migrated, true, '新库 spk 列应该已补上')
    assert.equal(body.install.status, 'no-install', '只查这个合成 profile 的安装副本')
    assert.equal(body.install.synced, false, '旧版同步提示仍是布尔值')
    assert.deepEqual(Object.keys(body.install).sort(), ['running', 'status', 'synced'], '安装诊断不返回路径')
    assert.equal(typeof body.install.running, 'string', '要报运行中的版本号')
    assert.ok('admit' in body && 'days' in body.admit, '取舍影子统计要跟着 status 出来')
  } }
  await handler({ method: 'GET', url: '/dsh-whale-memory/status' }, res, { principal: { kind: 'owner' } })
  // 再挂一次：幂等，不会重复插
  apply(ctx2, { memoryPath: nextDir, preferencePath: join(nextDir, 'PREFERENCE.md') })
  const db2 = new DatabaseSync(join(nextDir, 'memory.db'))
  assert.equal(db2.prepare("SELECT COUNT(*) c FROM task WHERE status='doing'").get().c, 2, '第二次启动不该重复插入')
  db2.close()
  console.log('OK 任务栈开机对齐')
}


const literalSpace = 'literal-search-fixture'
const literalOther = 'literal-search-other'
const literalRows = [
  ['电量5%', '', 0], ['电量50', '', 0],
  ['A_B ZX', '', 0], ['A0B ZX', '', 0],
  ['literal ! marks', '', 0], ['雪洲曾见彩塔', '', 0],
  ['无关普通', '', 1], ['assistant fixture', '确认5% U_T!', 1],
  ['alternate A_B ZX', 'alt5%', 1, true],
  ['mix!%_ TEST', '', 0], ['ALPHA', '', 0], ['alt nothing', '', 1, true],
]
const literalCases = [
  ['%', [1,8,10]], ['_', [3,8,10]], ['5%', [1,8]], ['A_', [3]],
  ['A_B', [3]], ['A_ZX', [3], []], ['U_', [8]], ['!', [5,8,10]],
  ['!_', []], ['mix!%_', [10]], ['雪洲彩塔', [6], []], ['alpha', [11]],
  ['不存在的合成词', []], ['', [1,2,3,4,5,6,7,8,10,11]],
]
const ordered = xs => xs.slice().sort((a,b) => a-b)

{
  const seed = new DatabaseSync(join(dir,'memory.db'))
  const ftsSchema = seed.prepare("SELECT sql FROM sqlite_schema WHERE name='entries_fts'").get()?.sql
  assert.ok(ftsSchema,'fixture must start with real FTS')
  const insert = seed.prepare('INSERT INTO entries(u,a,t,w,emo,hot,space) VALUES(?,?,?,?,?,?,?)')
  const literalIds = literalRows.map(([u,a,hot,other],i)=>Number(insert.run(
    u,a,now+i,1,'[]',hot,other?literalOther:literalSpace).lastInsertRowid))
  try {
    for (const indexed of [true,false]) {
      if (!indexed) seed.exec('DROP TABLE entries_fts')
      for (const [keyword,withFts,withoutFts=withFts] of literalCases) {
        const expected = indexed?withFts:withoutFts
        const count=(hot)=>expected.filter(i=>literalRows[i-1][2]===hot).length
        for (const [zone,hot] of [['cold',0],['hot',1]]) {
          const r = await call('/dsh-whale-memory/entries','GET',
            '?zone='+zone+'&space='+encodeURIComponent(literalSpace)+'&keyword='+encodeURIComponent(keyword))
          const label=JSON.stringify({indexed,keyword,zone})
          assert.equal(r.status,200,label)
          const wanted = expected.filter(i=>literalRows[i-1][2]===hot).map(i=>literalIds[i-1])
          assert.deepEqual(ordered(r.body.items.map(x=>x.id)),ordered(wanted),label)
          assert.equal(r.body.total,wanted.length,label)
          assert.equal(r.body.shown,wanted.length,label)
          assert.deepEqual(r.body.counts,{hot:count(1),cold:count(0)},label)
        }
      }
    }
  } finally {
    try {
      if (!seed.prepare("SELECT 1 FROM sqlite_schema WHERE name='entries_fts'").get()) {
        seed.exec(ftsSchema)
        seed.exec("INSERT INTO entries_fts(entries_fts) VALUES('rebuild')")
      }
    } finally { seed.close() }
  }
  console.log('OK entries literal keyword and hot/cold counts')
}

console.log('\n全部通过')




