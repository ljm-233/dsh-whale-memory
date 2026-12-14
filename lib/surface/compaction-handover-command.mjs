import { isAmbiguousHandover, recentVerifiedCompaction } from '../domain/compaction-handover.mjs'
import { CATALOG_BATCH, readWorkCatalog, renderWorkCatalog } from '../domain/work-catalog.mjs'

export const HANDOVER_COMMAND = 'whale-handover'

export function createCompactionHandover({enabled,sessionIds,workspaceRoot,catalog}) {
  const displayed = new WeakMap()
  const receipts = new WeakMap()
  const allows = session => {
    const sid = session?.id
    const ids = sessionIds()
    return enabled && typeof sid === 'string' && /^session-[a-f0-9-]+$/i.test(sid) &&
      Array.isArray(ids) && ids.includes(sid)
  }
  return {
    allows,
    readReceipt(session) {
      if (!allows(session)) {
        if (session) receipts.delete(session)
        return null
      }
      return receipts.get(session) ?? null
    },
    async gate(step, next) {
      const session=step.agent?.session
      if(step.step!==1 || !allows(session))return next()
      const message=step.messages?.findLast?.(value=>value?.source?.kind==='user')
      if(message && isAmbiguousHandover(message) && await recentVerifiedCompaction(session,HANDOVER_COMMAND))
        return {kind:'reject'}
      return next()
    },
    register(commands) {
      return commands.register({
        name:HANDOVER_COMMAND,
        description:'只查看已授权会话的压缩交接摘录，不执行任务',
        recordInput:false,
        async handler({agent,rawInput,attachments,signal}) {
          if(signal?.aborted || rawInput.trim() || attachments?.length)
            return {kind:'error',text:'请只输入 /whale-handover。'}
          const session=agent?.session
          const unavailable={kind:'error',text:'这个会话没有获准查看压缩交接。'}
          if(!allows(session))return unavailable
          const current=await recentVerifiedCompaction(session,HANDOVER_COMMAND)
          if(signal?.aborted || !allows(session))return unavailable
          if(!current)return {kind:'error',text:'未找到最近成功的压缩记录，未读取资料。'}
          if(current.viewed || displayed.get(session)===current.seq)
            return {kind:'success',text:`压缩交接 #${current.seq} 本轮已查看，未再次读取资料。`}
          const entries=Array.isArray(catalog) ? catalog.slice(0,CATALOG_BATCH).filter(
            entry=>entry?.role==='guide'||entry?.role==='handover') : []
          if(!entries.length)return {kind:'error',text:'未登记工作指引或交接文件，未读取资料。'}
          const files=[]
          const view=readWorkCatalog(workspaceRoot,entries,{showProgress:true,onRead: row => files.push(row)})
          receipts.set(session,{compactionSeq:current.seq,files})
          const text=`压缩交接 #${current.seq}（只读）\n`+renderWorkCatalog(view)
          if(entries.some((entry,i)=>entry.role==='handover'&&entry.section!==undefined&&entry.section!==''&&view.rows[i]?.status!=='progress'))
            return {kind:'error',text:text+'\n\n登记进度未完整读取；修正资料后可以重试。'}
          displayed.set(session,current.seq)
          return {kind:'success',sourceEventSeq:current.seq,
            text:text+'\n\n仅查看；要继续工作，请另发具体任务。'}
        },
      })
    },
  }
}
