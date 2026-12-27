/**
 * 向量与嵌入服务客户端。
 */
import { EMBED_URL, EMBED_TIMEOUT_MS } from './constants.mjs'

export function vecToBlob(vec) {
  if (!vec) return null
  const f32 = vec instanceof Float32Array ? vec : Float32Array.from(vec)
  const bytes = new Uint8Array(f32.length * 4)
  for (let i = 0; i < f32.length; i++) {
    // 手动写小端 float32，避免依赖 DataView 端序
    const v = f32[i]
    const buf = new Uint8Array(4)
    new DataView(buf.buffer).setFloat32(0, v, true)
    bytes.set(buf, i * 4)
  }
  return bytes
}

// Validate the stored precision: an all-zero embedding has no direction.
function readVector(length, read) {
  const out = new Float32Array(length)
  let nonzero = false
  for (let i = 0; i < length; i++) {
    const x = read(i)
    if (typeof x !== 'number') return null
    out[i] = x
    if (!Number.isFinite(out[i])) return null
    if (out[i] !== 0) nonzero = true
  }
  return nonzero ? out : null
}

/** BLOB → Float32Array。 */
export function blobToVec(blob) {
  if (!blob || blob.length === 0) return null
  const n = blob.length / 4
  const out = new Float32Array(n)
  const dv = new DataView(blob.buffer, blob.byteOffset, blob.length)
  for (let i = 0; i < n; i++) out[i] = dv.getFloat32(i * 4, true)
  return out
}

/** 召回只读：非法旧值视同缺失，不改变整理器的原有解码契约。 */
export function recallBlobToVec(blob) {
  if (!ArrayBuffer.isView(blob) || blob.BYTES_PER_ELEMENT !== 1 || blob.byteLength % 4 !== 0) return null
  const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength)
  return readVector(blob.byteLength / 4, i => dv.getFloat32(i * 4, true))
}

const EMBED_CACHE = new Map()
const EMBED_CACHE_MAX = 64

/**
 * 编码一段文本，带一层小缓存：同一句话在同一轮里会被问到多次（图谱/场景/召回），
 * 没必要每次都打一次服务。
 *
 * @param {string[]} texts 文本
 * @returns {Promise<Float32Array[]|null>} 向量
 */
export async function embedTexts(texts) {
  if (texts.length === 0) return null

  const single = texts.length === 1 ? texts[0] : null
  if (single !== null && EMBED_CACHE.has(single)) return [EMBED_CACHE.get(single)]

  // Keep each request small; one failed batch still returns null for the original call.
  const BATCH = 8
  const out = []
  for (let i = 0; i < texts.length; i += BATCH) {
    const chunk = texts.slice(i, i + BATCH)
    const got = await embedChunk(chunk)
    if (!got || (out.length > 0 && got[0].length !== out[0].length)) return null
    out.push(...got)
  }

  if (single !== null) {
    if (EMBED_CACHE.size >= EMBED_CACHE_MAX) EMBED_CACHE.clear()
    EMBED_CACHE.set(single, out[0])
  }
  return out
}

/**
 * 一批（≤8 条）打一次嵌入服务。失败返回 null，调用方决定降级。
 * 单独抽出来只为了 embedTexts 里那个分批循环好读。
 */
async function embedChunk(texts) {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), EMBED_TIMEOUT_MS)
  try {
    const res = await fetch(`${EMBED_URL}/embed`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ texts }),
      signal: ac.signal,
    })
    if (!res.ok) return null
    const data = await res.json()
    if (!Array.isArray(data.vectors) || data.vectors.length !== texts.length) return null
    // Reject a malformed response before coercing values or caching it. Custom
    // services may use another dimension; a single response must be consistent.
    const dim = Array.isArray(data.vectors[0]) ? data.vectors[0].length : 0
    if (dim === 0 || (data.dims !== undefined && data.dims !== dim)) return null
    const batch = []
    for (const v of data.vectors) {
      if (!Array.isArray(v) || v.length !== dim) return null
      const vec = readVector(dim, i => v[i])
      if (!vec) return null
      batch.push(vec)
    }
    return batch
  } catch {
    return null   // 服务挂了/超时 → 降级，不阻塞对话
  } finally {
    // fetch resolves at the headers; consuming the body still needs the deadline.
    clearTimeout(timer)
  }
}

