import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MAX_PROGRESS_BYTES, selectHandoverProgress } from '../lib/domain/handover-progress.mjs'
import { readWorkCatalog, renderWorkCatalog } from '../lib/domain/work-catalog.mjs'

const titled='## 进度卡'
const good=[titled,'- **当前任务**：核对注入','- 停在哪: 已完成试点','- 下一步：补回归测试'].join('\n')
const entry={role:'handover',path:'notes.md',section:'进度卡'}

test('progress parser selects exact heading and three ordered fields, skipping fences and old sections',()=>{
  const sample=['# 旧介绍','当前任务：旧的不能采用','```md',good,'```','## 进度卡（旧）','下一步：不应采用',good,'## 其他','下一步：也不应采用'].join('\r\n')
  assert.deepEqual(selectHandoverProgress(sample,'进度卡'),{
    status:'progress',progress:[['当前任务','核对注入'],['停在哪','已完成试点'],['下一步','补回归测试']],
  })
})
test('missing, duplicate and incomplete evidence never takes values from another section',()=>{
  assert.equal(selectHandoverProgress(good,'不存在').status,'section-missing')
  assert.equal(selectHandoverProgress(good+'\n'+good,'进度卡').status,'section-duplicate')
  assert.equal(selectHandoverProgress(good+'\n- 下一步：冲突','进度卡').status,'fields-duplicate')
  assert.equal(selectHandoverProgress(good.replace('- 下一步：补回归测试','## 历史\n- 下一步：旧任务'),'进度卡').status,'fields-incomplete')
})
test('native progress uses bounded read without legacy fallback; legacy catalog output is unchanged',t=>{
  const root=mkdtempSync(join(tmpdir(),'whale-progress-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const file=join(root,entry.path)
  const put=text=>writeFileSync(file,text)
  const read=(e=entry,opts={showProgress:true})=>readWorkCatalog(root,[e],opts)
  put('INTRO_ONLY\n'+'旧介绍'.repeat(600)+'\n'+good+'\n')
  const report=renderWorkCatalog(read())
  assert.match(report,/当前任务："核对注入"/)
  assert.match(report,/停在哪："已完成试点"/)
  assert.match(report,/下一步："补回归测试"/)
  assert.doesNotMatch(report,/INTRO_ONLY/)
  assert.equal(read(entry,{}).rows[0].status,'read')
  assert.equal(read({...entry,section:undefined}).rows[0].status,'header-only')
  assert.equal(read({...entry,section:'  '}).rows[0].status,'section-invalid')
  put('INTRO_ONLY\n'+good+'\n'+good)
  assert.doesNotMatch(renderWorkCatalog(read()),/INTRO_ONLY|核对注入/)
  put(good+'\n'+'x'.repeat(MAX_PROGRESS_BYTES))
  assert.equal(read().rows[0].status,'section-oversize')
})
test('field output is bounded and truncation preserves Unicode code points',()=>{
  const r=selectHandoverProgress(good.replace('核对注入','🐟'.repeat(80)),'进度卡')
  assert.equal(r.progress[0][1],'🐟'.repeat(41)+'…')
})
