import { dayKeyOf } from './shared.mjs'

export const DIARY_INJECT_MAX = 2
export const DIARY_MAX_CHARS = 400

/** The legacy diary table has no source information and is never a model input. */
export function createDiary({ db, askModel, diaryApproval, diarySessionIds, diaryGeneration, bumpStat, clamp }) {
  const inProgress = new Map()

  async function writeDiary(day = dayKeyOf(), { force = false, requestAllowed = () => true } = {}) {
    const skipped = reason => ({ written: false, day, reason })
    const generation = diaryGeneration()
    if (generation === null) return skipped('not-authorized')
    const approval = diaryApproval()
    const stillAllowed = () => diaryGeneration() === generation && diaryApproval() === approval && requestAllowed()
    if (!approval || !requestAllowed()) return skipped('not-authorized')
    const start = new Date(`${day}T00:00:00`)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || dayKeyOf(start) !== day) return skipped('invalid-day')
    if (inProgress.get(day) === generation) return skipped('in-progress')
    if (!force && db.prepare("SELECT 1 FROM scoped_diary WHERE space='default' AND day=?").get(day)) return skipped('already')

    const end = new Date(start)
    end.setDate(end.getDate() + 1)
    const mem = db.prepare(`SELECT e.u FROM entries e JOIN diary_entry_source p ON p.entry_id=e.id
      WHERE e.space='default' AND e.t>=? AND e.t<? AND p.session_id IN (SELECT value FROM json_each(?))
      ORDER BY e.t DESC,e.id DESC LIMIT 40`).all(+start, +end, JSON.stringify(diarySessionIds())).reverse()
    if (!mem.length) return skipped('empty')
    const prompt = [
      '这一天你记下的对话：', mem.map(row => clamp(row.u, 60)).join('\n'),
      '用第一人称写一篇不超过 150 字的中文日记。只写上面有依据的事。直接输出日记正文。',
    ].join('\n')
    inProgress.set(day, generation)
    try {
      const reply = await askModel(prompt, 800, { canStart: stillAllowed })
      if (!stillAllowed()) return skipped('not-authorized')
      const body = String(reply ?? '').replace(/\s+/gu, ' ').trim()
      if (!body) return skipped('model-empty-or-unavailable')
      // #3: reject only the reported count-status template, not prose that contains it.
      if (/^我记下 ?[0-9]+ ?段[。.]?$/u.test(body)) return skipped('model-placeholder')
      const line = body.slice(0, DIARY_MAX_CHARS)
      const conflict = force ? 'DO UPDATE SET text=excluded.text, created_at=excluded.created_at' : 'DO NOTHING'
      db.exec('SAVEPOINT whale_diary')
      let result
      try {
        result = db.prepare(`INSERT INTO scoped_diary(space,day,text,created_at)
          VALUES('default',?,?,?) ON CONFLICT(space,day) ${conflict}`).run(day, line, Date.now())
        if (result.changes) db.prepare(`INSERT INTO diary_source_scope(day,approval) VALUES(?,?)
          ON CONFLICT(day) DO UPDATE SET approval=excluded.approval`).run(day, approval)
        db.exec('RELEASE whale_diary')
      } catch (error) {
        db.exec('ROLLBACK TO whale_diary; RELEASE whale_diary')
        throw error
      }
      if (!result.changes) return skipped('already')
      bumpStat('diary')
      return { written: true, day, text: line }
    } finally {
      if (inProgress.get(day) === generation) inProgress.delete(day)
    }
  }

  return { dayKeyOf, writeDiary }
}
