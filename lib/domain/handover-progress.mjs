/** Exact, operator-chosen Markdown section. No date guessing or file-header fallback. */
const fields = ['当前任务','停在哪','下一步']
const heading = /^ {0,3}(#{1,6})[ \t]+(.+?)\s*$/u
const field = /^ {0,3}(?:[-+*][ \t]+)?((?:\*\*)?(?:当前任务|停在哪|下一步)(?:\*\*)?)[ \t]*[:：][ \t]*(.*)$/u
const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/u
export const MAX_PROGRESS_BYTES = 64 * 1024
const FIELD_LIMIT = 42
const short = value => {
  const chars = Array.from(value)
  return chars.length <= FIELD_LIMIT ? value : chars.slice(0, FIELD_LIMIT - 1).join('') + '…'
}

export function selectHandoverProgress(text, title) {
  let depth=0, matches=0, insideCode='', repeated=false
  const values=new Map()
  for(const line of text.split(/\r?\n/u)){
    const delim=fence.exec(line)
    if(insideCode){
      if(delim && delim[1][0]===insideCode[0] && delim[1].length>=insideCode.length && !delim[2].trim())insideCode=''
      continue
    }
    if(delim){insideCode=delim[1];continue}
    const head=heading.exec(line)
    if(head){
      const name=head[2].replace(/[ \t]+#+[ \t]*$/u,'').trim()
      if(name===title){
        if(++matches>1)return {status:'section-duplicate'}
        depth=head[1].length
      }else if(head[1].length<=depth)depth=0
      continue
    }
    if(!depth)continue
    const pair=field.exec(line)
    if(!pair)continue
    const key=pair[1].replaceAll('*','')
    const value=pair[2].trim()
    if(values.has(key))repeated=true
    values.set(key,value)
  }
  if(!matches)return {status:'section-missing'}
  if(repeated)return {status:'fields-duplicate'}
  if(fields.some(key=>!values.get(key)))return {status:'fields-incomplete'}
  return {status:'progress',progress:fields.map(key=>[key,short(values.get(key))])}
}
