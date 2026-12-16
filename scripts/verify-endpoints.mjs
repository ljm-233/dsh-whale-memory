// Read-only, local DSH Web probes. Never print response bodies or credentials.
const args = process.argv.slice(2)
if (!args.length) {
  await verifyEndpoints()
} else {
  const usage = '用法：node scripts/verify-endpoints.mjs [--help | -h]'
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
    console.log(usage)
  } else {
    console.error('不支持的参数。' + '\n' + usage)
    process.exitCode = 1
  }
}

async function verifyEndpoints() {
  const targets = {
    status: body => typeof body?.pluginVersion === 'string' && body.pluginVersion.trim() !== '',
    selfcheck: body => body?.ok === true,
    mood: body => Array.isArray(body?.days) && Array.isArray(body?.recent),
  }

  const port = Number(process.env.WHALE_VERIFY_PORT ?? '3080')
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.log('  FAIL WHALE_VERIFY_PORT 必须是有效的本机端口')
    process.exit(1)
  }
  const cookie = process.env.WHALE_VERIFY_COOKIE
  const headers = { accept: 'application/json', ...(cookie ? { cookie } : {}) }
  const checks = await Promise.all(Object.entries(targets).map(async ([name, valid]) => {
    const label = '/' + name
    try {
      const response = await fetch('http://127.0.0.1:' + port + '/dsh-whale-memory' + label, {
        headers, redirect: 'manual', signal: AbortSignal.timeout(5000),
      })
      if (response.status === 200) {
        const json = /^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')
        const body = json ? await response.json().catch(() => null) : null
        return valid(body) ? { label, state: 'OK', detail: '200，响应符合预期' }
          : { label, state: 'FAIL', detail: '200，但响应不符合预期' }
      }
      await response.body?.cancel()
      if (response.status === 401 && !cookie) {
        return { label, state: 'SKIP', detail: '401，匿名请求被拒；端点功能未验证' }
      }
      const detail = response.status === 404 ? '端点未找到'
        : response.status === 401 ? '已提供凭证，仍未通过鉴权'
        : response.status === 403 ? '禁止访问'
        : '非预期 HTTP 状态'
      return { label, state: 'FAIL', detail: response.status + '，' + detail }
    } catch {
      return { label, state: 'FAIL', detail: '连接或读取失败' }
    }
  }))

  for (const { label, state, detail } of checks) console.log('  ' + state + '  ' + label + ' ' + detail)
  const selfcheck = checks.find(c => c.label === '/selfcheck')
  if (selfcheck.state === 'OK') console.log('  selfcheck 通过：运行中的插件已响应')
  else console.log('  未由 selfcheck 确认运行中的插件；源码能导入不等于宿主已加载')
  process.exitCode = checks.some(c => c.state === 'FAIL') ? 1 : checks.some(c => c.state === 'SKIP') ? 2 : 0
}
