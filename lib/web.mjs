/**
 * 读网页：绕开本机代理给的假地址。
 */
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { Resolver } from 'node:dns/promises'
import { BlockList, isIP } from 'node:net'

const PUBLIC_DNS = ['223.5.5.5', '119.29.29.29']
/** 网页读取的 UA：有些站点对脚本 UA 直接拦。 */
const WEB_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36'

const MAX_RESPONSE_BYTES = 1024 * 1024
const MAX_REDIRECTS = 3
const nonPublicV4 = new BlockList()
for (const [base, bits] of [
  ['0.0.0.0',8], ['10.0.0.0',8], ['100.64.0.0',10], ['127.0.0.0',8], ['169.254.0.0',16],
  ['172.16.0.0',12], ['192.0.0.0',24], ['192.0.2.0',24], ['192.88.99.0',24], ['192.168.0.0',16],
  ['198.18.0.0',15], ['198.51.100.0',24], ['203.0.113.0',24], ['224.0.0.0',3],
]) nonPublicV4.addSubnet(base,bits,'ipv4')
nonPublicV4.addAddress('168.63.129.16','ipv4')
const globalV6 = new BlockList()
globalV6.addSubnet('2000::',3,'ipv6')
const specialV6 = new BlockList()
for (const [base,bits] of [['2001::',23],['2001:db8::',32],['2002::',16],['3fff::',20]]) {
  specialV6.addSubnet(base,bits,'ipv6')
}

function isPublicAddress(address) {
  switch (isIP(address)) {
    case 4: return !nonPublicV4.check(address,'ipv4')
    case 6: return globalV6.check(address,'ipv6') && !specialV6.check(address,'ipv6')
    default: return false
  }
}

async function resolveAddresses(host, signal) {
  for (const server of PUBLIC_DNS) {
    signal.throwIfAborted()
    const resolver = new Resolver({ timeout: 2000, tries: 1 })
    resolver.setServers([server])
    const cancel = () => resolver.cancel()
    signal.addEventListener('abort',cancel,{once:true})
    try {
      const records = await Promise.allSettled([resolver.resolve4(host),resolver.resolve6(host)])
      const addresses = records.flatMap(result=>result.status==='fulfilled' ? result.value : [])
      if(addresses.length) return addresses
    } finally { signal.removeEventListener('abort',cancel) }
  }
  return []
}

function openResponse(secure, options) {
  return new Promise((resolve,reject)=>{
    const req = (secure ? httpsRequest : httpRequest)(options,resolve)
    req.on('error',reject)
    req.end()
  })
}

/**
 * 把 HTML 拍成纯文本。够用就行，不做完整的解析器。
 *
 * @param {string} html 原始内容
 * @returns {string}
 */
export function htmlToText(html) {
  return String(html ?? '')
    .replace(/<script[\s\S]*?<\/script>/giu, ' ')
    .replace(/<style[\s\S]*?<\/style>/giu, ' ')
    .replace(/<[^>]+>/gu, ' ')
    .replace(/&nbsp;/gu, ' ')
    .replace(/&amp;/gu, '&')
    .replace(/&lt;/gu, '<')
    .replace(/&gt;/gu, '>')
    .replace(/&quot;/gu, '"')
    .replace(/&#(\d+);/gu, (_, code) => String.fromCharCode(Number(code)))
    .replace(/[ \t]+/gu, ' ')
    .replace(/\n\s*\n\s*\n+/gu, '\n\n')
    .trim()
}

function connectionOptions(target, hostname, address, signal) {
  const family = isIP(address)
  return {
    hostname, port:target.port || undefined, family, agent:false, signal,
    method:'GET', path:target.pathname+target.search,
    headers:{
      host:target.host,
      'user-agent':WEB_UA,
      accept:'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
      'accept-language':'zh-CN,zh;q=0.9,en;q=0.8', 'accept-encoding':'identity',
    },
    // Keep the original hostname for HTTP Host, TLS SNI and certificate checks,
    // but connect to exactly the address checked above; never resolve again.
    lookup(_host, options, done) {
      if (options?.all) done(null,[{address,family}])
      else done(null,address,family)
    },
  }
}

async function readResponse(response, maxChars) {
  const declared = Number(response.headers['content-length'])
  if (declared > MAX_RESPONSE_BYTES) {
    response.destroy()
    return {ok:false,reason:'response-too-large'}
  }
  const chunks = []
  let bytes = 0
  for await (const part of response) {
    const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part)
    bytes += chunk.length
    if (bytes > MAX_RESPONSE_BYTES) {
      response.destroy()
      return {ok:false,reason:'response-too-large'}
    }
    chunks.push(chunk)
  }
  const body = Buffer.concat(chunks,bytes).toString('utf8')
  return {ok:true,text:htmlToText(body).slice(0,maxChars),bytes:body.length}
}

/** One bounded public HTTP(S) fetch. Dependency seam is for offline tests. */
export function createPageReader({ resolveHost = resolveAddresses, request = openResponse } = {}) {
  return async function readPage(url, opts = {}) {
    const maxChars = Math.min(20_000,Math.max(200,Number(opts.maxChars)||4000))
    const timeoutMs = Math.min(30_000,Math.max(1,Math.trunc(Number(opts.timeoutMs)||12_000)))
    const signal = AbortSignal.timeout(timeoutMs)
    let target
    try { target = new URL(url) } catch { return {ok:false,reason:'bad-url'} }
    const startRedirect = Math.max(0,Math.min(MAX_REDIRECTS,Math.trunc(Number(opts.redirects)||0)))
    try {
      for(let redirects=startRedirect; ; ++redirects) {
        signal.throwIfAborted()
        if (target.protocol!=='http:' && target.protocol!=='https:') return {ok:false,reason:'unsupported-scheme'}
        if (target.username || target.password) return {ok:false,reason:'unsupported-auth'}
        const hostname = target.hostname.replace(/^\[|\]$/gu,'')
        const answers = isIP(hostname) ? [hostname] : await resolveHost(hostname,signal)
        signal.throwIfAborted()
        if (!Array.isArray(answers) || answers.length===0) return {ok:false,reason:'dns-failed'}
        if (!answers.every(isPublicAddress)) return {ok:false,reason:'non-public-address'}
        const response = await request(target.protocol==='https:',connectionOptions(target,hostname,answers[0],signal))
        const status = Number(response.statusCode)||0
        const location = response.headers.location
        if (status>=300 && status<400 && typeof location==='string') {
          response.destroy()
          if (redirects>=MAX_REDIRECTS) return {ok:false,reason:'too-many-redirects'}
          try { target = new URL(location,target) } catch { return {ok:false,reason:'bad-redirect'} }
          continue
        }
        const output = await readResponse(response,maxChars)
        return output.ok ? { ...output, status, url:target.href } : output
      }
    } catch { return {ok:false,reason:signal.aborted ? 'timeout' : 'request-failed'} }
  }
}

export const readPage = createPageReader()

/** 本地时区的 YYYY-MM-DD HH:mm，给工具输出用。 */
