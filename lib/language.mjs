/**
 * 语言侧：情绪识别、线索词、相似度、记忆打分。
 *
 * 全是纯函数，不碰库、不碰网络。
 */
import { EMOTION_WORDS, STOPWORDS, IMPORTANT_WEIGHT } from './constants.mjs'

export function detectEmotions(text) {
  const s = String(text ?? '')
  const hits = []
  for (const [name, words] of Object.entries(EMOTION_WORDS)) {
    if (words.some((w) => s.includes(w))) hits.push(name)
  }
  return hits
}

/**
 * 抽线索词（滑动 2~4 字 n-gram）。
 * @param {string} text
 * @returns {string[]}
 */
const CUE_CACHE = new Map()
/** 缓存上限：够覆盖一轮里的几句话，别无限长。 */
const CUE_CACHE_MAX = 256

export function cueWords(text) {
  const key = String(text ?? '')
  const hit = CUE_CACHE.get(key)
  if (hit !== undefined) return hit
  const value = cueWordsUncached(key)
  if (CUE_CACHE.size >= CUE_CACHE_MAX) CUE_CACHE.clear()
  CUE_CACHE.set(key, value)
  return value
}

/**
 * 真正干活的那版：抽线索词（滑动 2~4 字 n-gram + 拉丁词）。
 * @param {string} text
 * @returns {string[]}
 */
function cueWordsUncached(text) {
  const s = String(text ?? '')
  const out = []
  const seen = new Set()
  for (const run of s.matchAll(/[\u4e00-\u9fa5]+/gu)) {
    const seg = run[0]
    for (let n = 4; n >= 2; n--) {
      for (let i = 0; i + n <= seg.length; i++) {
        const w = seg.slice(i, i + n)
        if (STOPWORDS.has(w)) continue
        if (seen.has(w)) continue
        seen.add(w)
        out.push(w)
      }
    }
  }
  // 拉丁词单独抽：中文 n-gram 那套对 bot、deepseek 这类词完全失明，
  // 而它们恰恰是排查和项目话题的主线索。统一小写，去重后再进词表。
  for (const run of s.matchAll(/[A-Za-z][A-Za-z0-9_-]{1,}/g)) {
    const w = run[0].toLowerCase()
    if (STOPWORDS.has(w) || seen.has(w)) continue
    seen.add(w)
    out.push(w)
  }
  return out
}

/**
 * 字符二元组集合（降级路径用）。
 * @param {string} text
 * @returns {Set<string>}
 */
export function bigrams(text) {
  const s = String(text ?? '').replace(/\s+/gu, '')
  const set = new Set()
  for (let i = 0; i + 2 <= s.length; i++) set.add(s.slice(i, i + 2))
  return set
}

/**
 * 二元组重叠度（0~1）。
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
export function overlap(a, b) {
  const A = bigrams(a)
  const B = bigrams(b)
  if (A.size === 0 || B.size === 0) return 0
  let hit = 0
  for (const g of A) if (B.has(g)) hit += 1
  return hit / Math.min(A.size, B.size)
}

/**
 * 两个向量的余弦相似度（都已归一化，所以点积即余弦）。
 * @param {Float32Array|null} a
 * @param {Float32Array|null} b
 * @returns {number}
 */
export function cosine(a, b) {
  if (!a || !b || a.length !== b.length) return 0
  let dot = 0
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i]
  return dot
}

/**
 * 抽稳定事实（保守）。
 * @param {string} text
 * @returns {string[]}
 */
export function extractFacts(text) {
  // 只收整条独立自述；去掉句号不是截取内容，超长则整条略过。
  const s = String(text ?? '').trim().replace(/[。.]$/u, '')
  if (!s || s.length > 30) return []
  // 先排除疑问、未完句、转述标记和批注。普通对话与来源证据仍照常保存。
  if (!/^[\p{L}\p{N}\p{M} _·-]+$/u.test(s) ||
      /(?:吗|嘛|么|吧|呢|是不是|对不对|如何|怎么样|怎么办|但是|因为|所以|而且|以及|的话|的|和|与|及)$/u.test(s) || /(?:不过|但是|而且|所以|并且|另外|然后)/u.test(s)) return []
  const name = s.match(/^我(叫|的名字是|名字叫) ?([\p{L}\p{N}\p{M}·_-]+(?: [\p{L}\p{N}\p{M}·_-]+)*)$/u)
  if (name) {
    const [, prefix, value] = name
    if (/^(?:谁|什么|哪位|哪个)$/u.test(value)) return []
    // 只有简写“我叫”也可表示呼唤、叫车或点单；明确姓名句式不受这条影响。
    if (prefix === '叫' &&
        /^(?:[你您他她它]|(?:一)?[个位名份声辆只杯][\p{L}]|[了过][\p{L}]|醒了|救护车$)/u.test(value)) return []
    return [s]
  }
  const home = s.match(/^我住在 ?(\p{L}.*)$/u)
  if (home) {
    // 明确住宿时长只留原对话（即使带“了”或空格），不把会变化的时长收成长期住址。
    if (/(?:家|旅馆|宾馆|酒店|民宿|宿舍) ?[0-9０-９一二两三四五六七八九十半百]+ ?(?:个 ?)?(?:天|周|星期|月|晚)(?:了)?$/u.test(home[1])) return []
    return /^(?:这里|那里|这儿|那儿|这边|那边|楼上|楼下|这家|那家)|还是|(?:附近|旁边|对面|几天)$/u.test(home[1]) ? [] : [s]
  }
  const preference = s.match(/^我(喜欢|爱) ?([\p{L}\p{N}].*)$/u)
  if (preference) {
    const [, verb, target] = preference
    if (target.startsWith('不' + verb) ||
        /^(?:什么|谁|哪个|哪种|哪款|哪位|就试试|这次|现在|今天|刚才|这句|这段|这张|那句|那段|那张)|^[你您他她它](?:先|刚|正在|这次|现在)/u.test(target)) return []
    return [s]
  }
  return []
}

/** 事实去重相似度。 */
export function similarity(a, b) {
  const A = new Set([...String(a)])
  const B = new Set([...String(b)])
  let hit = 0
  for (const c of A) if (B.has(c)) hit += 1
  return hit / Math.max(A.size, B.size, 1)
}

/**
 * 语义相似度（0..1）：有真向量用余弦，没有就退回二元组重叠。
 *
 * 一个定义两处用：旧公式 scoreMemory 和新公式的 rel 轴都用它，
 * 免得「两种精度」变成两套口径——A/B 的时候比的是权重，不是相似度算法。
 *
 * @param {{u?:string, a?:string, vec?:Float32Array|null}} entry 条目
 * @param {{queryVec?:Float32Array|null, text?:string}} c 这一轮的查询
 * @returns {number}
 */
export function simOf(entry, { queryVec, text }) {
  if (queryVec && entry.vec && entry.vec.length === queryVec.length) {
    const sim = cosine(queryVec, entry.vec)
    // 余弦阈值：低于 0.35 视为无关（与模型 manifest 的 min_score 一致）
    return sim < 0.35 ? 0 : sim
  }
  return overlap(`${entry.u ?? ''} ${entry.a ?? ''}`, String(text ?? ''))
}

/**
 * 给记忆打分：情绪吻合 + 向量余弦 + 线索命中 + 累积权重 + 新近度。
 *
 * 有真向量时用它，没有就退回二元组重叠——同一个函数两种精度。
 *
 * 这是**旧公式**（legacy）：`lib/recall.mjs` 的 `scoreMode=legacy` 还走它做 A/B，
 * 新路径是 `lib/axes.mjs` 的三轴合成（0..1 刻度）。
 *
 * @param {object} entry 记忆条目
 * @param {object} c 上下文
 * @param {string[]} c.emotions 当前情绪
 * @param {string} c.text 当前消息
 * @param {string[]} c.cues 当前线索词
 * @param {Float32Array|null} c.queryVec 当前消息向量
 * @param {number} c.now
 * @returns {number}
 */
export function scoreMemory(entry, { emotions, text, cues, queryVec, now }) {
  let score = 0

  // 1. 情绪吻合
  const emoOverlap = (entry.emo ?? []).filter((e) => emotions.includes(e)).length
  if (emoOverlap > 0) score += emoOverlap * 2.5

  // 2. 语义相似：有向量用余弦，没有退回重叠度
  score += simOf(entry, { queryVec, text }) * 4

  // 3. 线索命中
  const hay = `${entry.u}\n${entry.a}`
  score += Math.min(cues.filter((c) => hay.includes(c)).length, 6) * 0.5

  // 4. 累积权重
  score += (entry.w ?? 1) * 0.8

  // 5. 新近度（高权重不罚）
  const ageDays = (now - (entry.t ?? now)) / 86400000
  if ((entry.w ?? 1) < IMPORTANT_WEIGHT) score -= Math.min(ageDays / 30, 2)

  return score
}
