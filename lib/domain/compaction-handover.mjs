import { textOf } from '../format.mjs'

const COMPACTION_RESUME_TAIL = 256
const shorthand = /^(?:那[，,\s]*)?(?:现在呢|接下来(?:呢|怎么做|做什么|是(?:什么)?)|然后呢|下一步(?:呢|怎么做|做什么|是(?:什么)?)|继续吧)[。？?!！]?$/u

export const isAmbiguousHandover = message => {
  const text=textOf(message).trim()
  return shorthand.test(text) || /^(?:(?:请|帮我)\s*)?(?:继续|继续(?:上次|之前|昨天)(?:的)?(?:任务|工作)|接着做|上次做到哪(?:了|里)?)[。？?!！]?$/u.test(text)
}

function selectVerifiedCompaction(events, acceptsSummary = () => true) {
  const ended=new Map()
  for(let i=events.length-1;i>=0;i--){
    const e=events[i]
    if(e.type==='compaction/end'&&typeof e.data?.compactionId==='string'&&!ended.has(e.data.compactionId))
      ended.set(e.data.compactionId,e)
    if(e.type!=='compaction/summary'||typeof e.data?.compactionId!=='string'||!acceptsSummary(e))continue
    const id=e.data.compactionId
    const close=ended.get(id), replacement=events[i+1]
    if(!close||close.data.error!==undefined||!Number.isSafeInteger(close.seq)||close.seq<=e.seq+1||
      replacement?.seq!==e.seq+1||replacement.type!=='user/message'||
      replacement.data?.source?.kind!=='compact-checkpoint'||replacement.data.source.compactionId!==id||
      replacement.surfaceOp?.op!=='replace'||replacement.surfaceOp.startSeq!==e.data.shadowedRange?.start||
      replacement.surfaceOp.endSeq!==e.data.shadowedRange?.end||!replacement.sourceEventSeqs?.includes?.(e.seq))continue
    return close.seq
  }
  return null
}

async function readCompactionWindow(session){
  const end=session?.seq
  if(!Number.isSafeInteger(end)||typeof session?.readEvents!=='function')return []
  const inherited=session.inheritedEventCount??0
  if(!Number.isSafeInteger(inherited)||inherited<0||inherited>end)return []
  try{
    const events=await session.readEvents(Math.max(inherited,end-COMPACTION_RESUME_TAIL),end)
    return Array.isArray(events) ? events : []
  }catch{return []}
}

/** Confirm only the durable replacement made by this exact manual command. */
export async function verifyManualCompaction(session, commandId, summarySeq) {
  if (typeof commandId !== 'string' || !commandId || !Number.isSafeInteger(summarySeq) || summarySeq < 1) return false
  const window = await readCompactionWindow(session)
  const run = window.find(event => event.type === 'command/run' && event.data?.name === 'compact' &&
    event.data.commandId === commandId && event.seq < summarySeq)
  return run !== undefined && selectVerifiedCompaction(window,
    event => event.seq === summarySeq && event.data.sourceCommandId === commandId) !== null
}

export async function recentVerifiedCompaction(session, commandName){
  const window=await readCompactionWindow(session)
  const seq=selectVerifiedCompaction(window)
  if(seq===null) return null
  const commands=new Set()
  for(const event of window){
    if(event.seq<=seq)continue
    const data=event.data
    if(event.type==='command/run'&&data?.name===commandName&&data.source?.kind==='user')commands.add(data.commandId)
    if(event.type==='command/done'&&data?.kind==='success'&&data.sourceEventSeq===seq&&commands.has(data.commandId))
      return {seq,viewed:true}
  }
  return {seq,viewed:false}
}
