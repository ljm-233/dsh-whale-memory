import assert from 'node:assert/strict'
import test from 'node:test'
import { buildWebReplyPreview } from '../lib/surface/web-preview-only.mjs'

const fixture = () => ({
  requested: 2, turn: 4,
  receipt: { type:'tool/result', data:{ turn:4, message:{isError:false,source:{callId:'fictional'}},
    meta:{whaleReplyPreview:{v:1,parts:['灯塔亮了','晚安']}} } },
  end:{type:'turn/end',data:{turn:4,reason:{kind:'completed'}}},
})
test('only an exact completed preview renders; the output has no send or routing fields',()=>{
  assert.deepEqual(buildWebReplyPreview(fixture()),{kind:'whale-web-preview-only',heading:'仅预览 · 未发送',parts:['灯塔亮了','晚安']})
})
test('rejects earlier or failed receipts, ordinary replies, and any delivery metadata',()=>{
  for (const change of [
    p=>p.receipt.data.turn--,
    p=>p.receipt.data.message.isError=true,
    p=>p.end.data.reason.kind='failed',
    p=>p.requested=3,
    p=>delete p.receipt.data.meta,
    p=>p.receipt.data.meta.whaleQqReplyDelivery={v:1},
    p=>p.receipt.data.meta.whaleReplyPreview.parts[1]=' '.repeat(15),
  ]) {
    const p=fixture();change(p)
    assert.equal(buildWebReplyPreview(p),null)
  }
})
