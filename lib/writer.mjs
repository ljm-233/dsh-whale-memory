/**
 * 交互落库：一轮说完，把这一问一答整理成一条记忆。
 *
 * 包含热区挤占、冷区合并、硬上限兜底——都是「记得住但不撑爆」的部分。
 */
import { PART_CAP, WEIGHT_DECAY_PER_TURN } from './constants.mjs'
import { detectEmotions, extractFacts } from './language.mjs'
import { recordFact } from './core/facts.mjs'
import { clamp } from './format.mjs'
import { vecToBlob, embedTexts } from './vector.mjs'
import { ensurePersonRow } from './domain/speaker.mjs'
import { GENERATED_INPUT_PREFIXES } from './domain/generated-input.mjs'

/** 证据原文的截断长度：留着能说清「哪句话支撑的」，不至于把整段又搬一遍。 */
const EVIDENCE_CAP = 500

// A cut between a valid surrogate pair would persist U+FFFD in SQLite.
// Keep the existing cap and paragraph boundary policy; drop only the cut half.
function clampStoredText(text, cap) {
  const clipped = clamp(text, cap)
  const cut = clipped.length - 1
  if (text.length > cap && cut > 0 && clipped.endsWith('…') &&
      /[\uD800-\uDBFF]/u.test(clipped[cut - 1]) &&
      /[\uDC00-\uDFFF]/u.test(text[cut] ?? '')) {
    return clipped.slice(0, -2) + '…'
  }
  return clipped
}

/**
 * 造交互记录器。
 *
 * @param {object} deps 依赖
 * @returns {{setUser:Function, setAssistant:Function, flush:Function, stop:Function}}
 */
export function createWriter(deps) {
  const {
    db, space, hotMax = () => 30, embed = embedTexts,
    // 说话人：拿到就写 spk，拿不到（默认）就写空串——空串永远是「不知道谁说的」。
    speakerOf = () => '',
    // 取舍层：返回 'drop' 表示这一轮真的不许入库（只在影子模式关掉时才可能）。
    admit = () => '',
    authorizeDiarySource = () => false,
  } = deps
  const spaceOf = () => String(space?.() ?? 'default')

  const pending = new Map()
  const commitTails = new Map()
  const readyToDrain = new Map()
  let stopped = false
  const keep = (key, value) => {
    if (stopped) return
    pending.delete(key)
    pending.set(key, value)
    // Reclaimed sessions can terminate without emitting turn/end.
    if (pending.size > 1024) {
      pending.delete(pending.keys().next().value)
      console.warn('[whale-memory] 轮次缓冲已满，丢弃最早的未完成轮次')
    }
  }
  // 单独分桶；旧的直接调用仍走默认桶，以兼容现有脚本和测试。
  const setUser = (text, spk = '', key = '', diarySource = null) => {
    keep(key, { ...pending.get(key), user: String(text ?? ''), spk: String(spk ?? ''), space: spaceOf(), diarySource })
  }
  const setAssistant = (text, key = '') => {
    const turn = pending.get(key) ?? { space: spaceOf() }
    keep(key, { ...turn, assistant: String(text ?? '') })
  }

  /**
   * `spk` 列到底在不在：老库没迁移（ensureSpeakerColumns 失败或没跑到）时退化成不带该列写入。
   * 探一次缓存结果；写失败再探一次，免得「列刚补上却还在用旧 SQL」。
   */
  let spkCol = null
  const spkColumn = () => {
    if (spkCol !== null) return spkCol
    try {
      spkCol = db.prepare("SELECT name FROM pragma_table_info('entries')").all().some((c) => c.name === 'spk')
    } catch { spkCol = false }
    return spkCol
  }

  const flush = async (key = '') => {
    if (stopped) return
    // 在第一次 await 前取走这轮；再来的消息、空间切换都不能改变它。
    const snapshot = pending.get(key)
    pending.delete(key)
    if (!snapshot) return
    const { user = '', assistant = '', spk: knownSpeaker = '', space: targetSpace, diarySource = null } = snapshot
    if (user === '' && assistant === '') return

    if (GENERATED_INPUT_PREFIXES.some((prefix) => user.startsWith(prefix))) return

    const at = Date.now()
    const emotions = detectEmotions(user)
    // Reserve write order before starting the embedding. Embedding can complete
    // out of order, but an older turn must not supersede a newer fact. Keep
    // embedding parallel and only order the commits within the same space.
    const previous = commitTails.get(targetSpace)
    let release
    const settled = new Promise((resolve) => { release = resolve })
    commitTails.set(targetSpace, settled)
    let vec = null
    const commit = () => {
      if (!readyToDrain.delete(settled)) return
      try {
        writeTurn({ user, assistant, knownSpeaker, targetSpace, at, emotions, vec, diarySource })
      } finally {
        if (commitTails.get(targetSpace) === settled) commitTails.delete(targetSpace)
        release()
      }
    }
    readyToDrain.set(settled, commit)
    if (user !== '') {
      try { vec = (await embed([user]))?.[0] ?? null } catch { /* allow text-only storage */ }
    }
    if (previous) await previous
    commit()
  }

  // The DSH disposer does not wait for the detached embedding request. Commit
  // only turns that reached turn/end, without waiting for missing vectors.
  const stop = () => {
    if (stopped) return
    stopped = true
    pending.clear()
    for (const commit of readyToDrain.values()) {
      try { commit() }
      catch (err) { console.warn('[whale-memory] 关闭时对话落库失败:', err?.message ?? err) }
    }
  }

  const writeTurn = ({ user, assistant, knownSpeaker, targetSpace, at, emotions, vec, diarySource }) => {
    let spk = knownSpeaker
    if (spk === '' && user !== '') {
      try { spk = String(speakerOf(user, at) ?? '') } catch { /* unknown speaker */ }
    }
    if (user !== '') {
      try { if (admit(user, at, targetSpace) === 'drop') return } catch { /* fail open */ }
    }

    let skippedFactCandidates = 0
    db.exec('SAVEPOINT whale_write_turn')
    try {
      // 有 spk 列才写它：缺列的老库上照样落库（少一列「谁说的」，不丢整条记忆）。
      const base = [clampStoredText(user, PART_CAP), clampStoredText(assistant, PART_CAP), at, 1 + emotions.length * 0.5, JSON.stringify(emotions), vecToBlob(vec), targetSpace]
      const write = (withSpk) => db.prepare(withSpk
        ? 'INSERT INTO entries(u,a,t,w,emo,vec,hot,space,spk) VALUES(?,?,?,?,?,?,1,?,?)'
        : 'INSERT INTO entries(u,a,t,w,emo,vec,hot,space) VALUES(?,?,?,?,?,?,1,?)')
        .run(...(withSpk ? [...base, spk] : base))
      let info
      try {
        info = write(spkColumn())
      } catch {
        // 旧库列结构可能刚变：重探一次；仍失败就回滚，由调用方记录错误。
        spkCol = null
        info = write(spkColumn())
      }

      // 证据链：新条目落库后，把这一轮的原话各留一行，指回 entry_id。
      // 只在新插入时写——合并/更新路径不碰证据，事后还能说清结论是哪句话支撑的。
      const entryId = Number(info?.lastInsertRowid ?? 0)
      if (entryId > 0 && targetSpace === 'default' && diarySource && user) {
        // Missing diary metadata must not make an otherwise durable turn disappear.
        try {
          if (authorizeDiarySource(diarySource)) {
            db.prepare('INSERT INTO diary_entry_source(entry_id,session_id) VALUES(?,?)').run(entryId, diarySource.sid)
          }
        } catch { /* fail closed for diary provenance only */ }
      }
      // 新号自动建档：在 `entries.spk` 落库的同一处补 person 行（已有行不动）。
      if (entryId > 0 && spk !== '') ensurePersonRow(db, spk, targetSpace, at)
      if (entryId > 0) {
        const at = Date.now()
        for (const [text, kind] of [[user, 'user'], [assistant, 'assistant']]) {
          const source = clampStoredText(text ?? '', EVIDENCE_CAP).trim()
          if (source === '') continue
          try {
            db.prepare('INSERT INTO entry_evidence(entry_id, source, source_kind, created) VALUES(?,?,?,?)')
              .run(entryId, source, kind, at)
          } catch { /* 老库没这张表就跳过：证据是附加物，不能拖垮落库 */ }
        }
      }

      if (user !== '') {
        const space = targetSpace
        // 改口不再并排躺着：旧事实盖上 valid_until，新事实顶上，冲突留一行痕迹。
        for (const f of extractFacts(user)) {
          const fact = recordFact(db, { text: f, space })
          if (fact.reason === 'expired-fact-duplicate') skippedFactCandidates += 1
        }
        // factMax limits retrieval, never erases history implicitly.
      }

      // 超出热区的降温：上限用 hotMax（设置页可调），排序按权重再按时间，
      // 和 recomputeTiers 同序；以前误用注入窗口 recentPairs()=4，热区永远只剩 4 条。
      const hotCount = db.prepare('SELECT COUNT(*) c FROM entries WHERE hot=1 AND space=?').get(targetSpace).c
      const hotCap = hotMax()
      if (hotCount > hotCap) {
        db.prepare(`
          UPDATE entries SET hot=0, tier=CASE WHEN tier=0 THEN 1 ELSE tier END WHERE id IN (
            SELECT id FROM entries WHERE hot=1 AND space=? ORDER BY w ASC,t ASC,id ASC LIMIT ?
          )`).run(targetSpace,hotCount - hotCap)
      }

      // 轻度衰减
      db.prepare(`UPDATE entries SET w = MAX(1, w - ${WEIGHT_DECAY_PER_TURN}) WHERE hot=0 AND w > 1 AND space=?`).run(targetSpace)
      db.exec('RELEASE whale_write_turn')
    } catch (error) {
      db.exec('ROLLBACK TO whale_write_turn; RELEASE whale_write_turn')
      throw error
    }
    if (skippedFactCandidates > 0) {
      // Do not include the fact text or report a fact update that did not happen.
      try {
        console.warn('[whale-memory] 对话已保存；旧事实候选未更新:', skippedFactCandidates)
      } catch { /* logging is not part of turn persistence */ }
    }
  }

  return { setUser, setAssistant, flush, stop }
}
