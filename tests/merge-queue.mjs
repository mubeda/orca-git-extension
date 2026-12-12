// Merge queue test against a fake GitLab: node tests/merge-queue.mjs
// Project 42 has !1 and !2 (same target), project 43 has !5. After !1 merges, GitLab first "checks"
// !2, then says it needs a rebase; the queue must rebase it and merge it only after !1. !5 (another
// project) must not wait for project 42. !1 is approved first; nothing is merged twice.
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/(\w:)/, '$1')))
const W = fs.mkdtempSync(path.join(process.env.TEMP || '/tmp', 'gitx-queue-'))
const gcfg = path.join(W, 'global.gitconfig')
fs.writeFileSync(gcfg, `[credential]\n\thelper = "!f() { echo username=u; echo password=TESTTOKEN; }; f"\n`)
process.env.GIT_CONFIG_GLOBAL = gcfg
process.env.GIT_CONFIG_NOSYSTEM = '1'
process.env.GITX_NO_BROWSER = '1'
process.env.GITX_CACHE = 'off'
process.env.GITX_API_KIND = 'gitlab'
process.env.GITX_QUEUE_POLL = '150'

let fails = 0
const ok = (cond, name, extra = '') => {
  if (!cond) fails++
  console.log(`${cond ? 'PASS' : 'FAIL'} queue ${name}${extra && !cond ? ' :: ' + extra : ''}`)
}

// the fake projects
const mrs = {
  '42/1': { state: 'opened', st: 'mergeable', approved: false },
  '42/2': { state: 'opened', st: 'mergeable' },
  '43/5': { state: 'opened', st: 'mergeable' }
}
const events = []
const mergeBodies = {}
let checks = 0
const server = http.createServer((rq, rs) => {
  let body = ''
  rq.on('data', (d) => (body += d))
  rq.on('end', () => {
    const send = (code, obj, headers = {}) => (rs.writeHead(code, { 'Content-Type': 'application/json', ...headers }), rs.end(JSON.stringify(obj)))
    if (rq.headers['private-token'] !== 'TESTTOKEN' && rq.headers.authorization !== 'Bearer TESTTOKEN') return send(401, { message: 'no' })
    const u = rq.url.replace(/^\/api\/v4/, '')
    if (u === '/user') return send(200, { username: 'me' })
    const m = u.match(/^\/projects\/(\d+)\/merge_requests\/(\d+)(\/[a-z]+)?(\?.*)?$/)
    if (!m) return send(404, { message: 'no route ' + u })
    const key = `${m[1]}/${m[2]}`
    const mr = mrs[key]
    const sub = m[3] || ''
    if (mr?.always429) {
      mr.hits = (mr.hits || 0) + 1
      return send(429, { message: 'Too many requests' }, { 'Retry-After': String(mr.retryAfter || 1) })
    }
    if (mr?.once429 && !sub && rq.method === 'GET') {
      mr.hits = (mr.hits || 0) + 1
      if (mr.hits === 1) return send(429, { message: 'Too many requests' }, { 'Retry-After': '1' })
      if (mr.hits === 2 && mr.holdRetry) {
        mr.onRetry?.()
        mr.holdRetry.then(() => {
          const st = mr.st
          send(200, { state: mr.state, force_remove_source_branch: !!mr.force, squash: !!mr.squash, merge_when_pipeline_succeeds: !!mr.auto, detailed_merge_status: st, title: key, source_branch: 'f' + m[2], target_branch: 'main', author: { username: 'ann' }, user: { can_merge: true }, head_pipeline: { status: mr.pipe || 'success' } })
        })
        return
      }
    }
    if (mr?.holdGetAt && !sub && rq.method === 'GET') {
      mr.getHits = (mr.getHits || 0) + 1
      if (mr.getHits === 1) mr.onGet1?.()
      if (mr.getHits === mr.holdGetAt) {
        mr.onHoldGet?.()
        mr.holdGet.then(() => {
          const st = key === '42/1' && !mr.approved ? 'not_approved' : mr.st
          send(200, { state: mr.state, force_remove_source_branch: !!mr.force, squash: !!mr.squash, merge_when_pipeline_succeeds: !!mr.auto, detailed_merge_status: st, title: key, source_branch: 'f' + m[2], target_branch: 'main', author: { username: 'ann' }, user: { can_merge: true }, head_pipeline: { status: mr.pipe || 'success' } })
        })
        return
      }
    }
    if (rq.method === 'POST' && sub === '/notes') {
      events.push(`comment ${key}`)
      if (mr?.holdComment) {
        mr.onHoldComment?.()
        mr.holdComment.then(() => send(201, {}))
        return
      }
      return send(201, {})
    }
    if (rq.method === 'POST' && sub === '/approve') {
      mr.approved = true
      events.push(`approve ${key}`)
      return send(201, {})
    }
    if (rq.method === 'PUT' && sub === '/rebase') {
      events.push(`rebase ${key}`)
      mr.st = 'checking'
      setTimeout(() => (mr.st = 'mergeable'), 400)
      return send(202, { rebase_in_progress: true })
    }
    if (rq.method === 'PUT' && !sub) {
      // the merge request's own settings change (delete source branch, squash)
      const b = JSON.parse(body || '{}')
      events.push(`update ${key} ${JSON.stringify(b)}`)
      if ('remove_source_branch' in b) mr.force = b.remove_source_branch
      if ('squash' in b) mr.squash = b.squash
      return send(200, { state: mr.state, force_remove_source_branch: !!mr.force, squash: !!mr.squash })
    }
    if (rq.method === 'PUT' && sub === '/merge') {
      const b = JSON.parse(body || '{}')
      if (b.merge_when_pipeline_succeeds) {
        mr.auto = true
        events.push(`auto ${key}`)
        return send(200, { state: mr.state, merge_when_pipeline_succeeds: true })
      }
      if (mr.st !== 'mergeable') return send(406, { message: 'Branch cannot be merged' })
      mergeBodies[key] = b
      mr.state = 'merged'
      events.push(`merge ${key}`)
      // the other one of the same project: GitLab checks it again, then wants a rebase
      for (const [k, o] of Object.entries(mrs))
        if (k !== key && k.startsWith(m[1] + '/') && o.state === 'opened') {
          o.st = 'checking'
          setTimeout(() => (o.st = 'need_rebase'), 500)
        }
      return send(200, { state: 'merged' })
    }
    if (sub === '/approvals') return send(200, { approvals_required: 1, approved_by: mr.approved ? [{ user: { username: 'me' } }] : [], user_has_approved: !!mr.approved, user_can_approve: true })
    if (sub === '/notes' || sub === '/commits') return send(200, [])
    if (!sub) {
      if (mr.st === 'checking') checks++
      const st = key === '42/1' && !mr.approved ? 'not_approved' : mr.st
      return send(200, { state: mr.state, force_remove_source_branch: !!mr.force, squash: !!mr.squash, merge_when_pipeline_succeeds: !!mr.auto, detailed_merge_status: st, title: key, source_branch: 'f' + m[2], target_branch: 'main', author: { username: 'ann' }, user: { can_merge: true }, head_pipeline: { status: mr.pipe || 'success' } })
    }
    send(404, { message: 'no route ' + u })
  })
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const port = server.address().port
process.env.GITX_API_BASE = `http://127.0.0.1:${port}/api/v4`

const handlers = {}
const notes = []
const orca = { panels: { handle: (n, f) => (handlers[n] = f), post() {} }, host: { has: (n) => n === 'notifications.show', call: async (n, a) => (notes.push(a), {}) }, commands: { register() {} }, events: { on() {} }, log() {} }
const mod = await import(pathToFileURL(path.resolve(ROOT, '../worker/main.mjs')).href)
mod.default(orca)

const item = (p, n, extra = {}) => ({ provider: 'gitlab', host: `127.0.0.1:${port}`, protocol: 'http', via: 'git', projectId: p, number: n, repo: `group/p${p}`, url: `http://127.0.0.1:${port}/group/p${p}/-/merge_requests/${n}`, title: `MR ${p}/${n}`, ...extra })
try {
  const first = await handlers['reviews.queue']({ items: [item(42, 1, { wantApprove: true }), item(42, 2), item(43, 5)] })
  const pos = Object.fromEntries(first.jobs.map((j) => [j.number, j]))
  ok(first.jobs.length === 3, 'three queued', JSON.stringify(first.jobs))
  // queueing the same one again does not add it twice
  const again = await handlers['reviews.queue']({ items: [item(42, 2)] })
  ok(again.jobs.length === 3, 'no duplicate job')
  ok(pos[2].state === 'queued' && pos[2].position === 1, 'the second of a project waits in line', JSON.stringify(pos[2]))
  const t0 = Date.now()
  let st
  while (Date.now() - t0 < 20_000) {
    st = await handlers['reviews.queueState']({})
    if (st.jobs.every((j) => ['merged', 'failed', 'auto'].includes(j.state))) break
    await new Promise((r) => setTimeout(r, 100))
  }
  const by = Object.fromEntries(st.jobs.map((j) => [j.number, j]))
  ok(['1', '2', '5'].every((n) => by[n]?.state === 'merged'), 'all merged', JSON.stringify(st.jobs))
  const at = (e) => events.indexOf(e)
  ok(at('approve 42/1') >= 0 && at('approve 42/1') < at('merge 42/1'), 'approved before merging', events.join(', '))
  ok(at('merge 42/1') < at('rebase 42/2') && at('rebase 42/2') < at('merge 42/2'), 'same project: one after the other, rebased in between', events.join(', '))
  ok(at('merge 43/5') < at('merge 42/2'), 'another project does not wait', events.join(', '))
  ok(events.filter((e) => e.startsWith('merge')).length === 3, 'each merged once', events.join(', '))
  ok(checks > 0, 'waited while GitLab was checking')
  ok(notes.filter((n) => n.title === 'Merged').length === 3, 'a notification for each merge', JSON.stringify(notes))
  // something that cannot be merged fails with GitLab's reason and does not block the line
  mrs['42/7'] = { state: 'opened', st: 'conflict' }
  mrs['42/8'] = { state: 'opened', st: 'mergeable' }
  await handlers['reviews.queue']({ items: [item(42, 7), item(42, 8)] })
  const t1 = Date.now()
  while (Date.now() - t1 < 10_000) {
    st = await handlers['reviews.queueState']({})
    const j7 = st.jobs.find((j) => j.number === 7)
    const j8 = st.jobs.find((j) => j.number === 8)
    if (['merged', 'failed'].includes(j7?.state) && ['merged', 'failed'].includes(j8?.state)) break
    await new Promise((r) => setTimeout(r, 100))
  }
  const j7 = st.jobs.find((j) => j.number === 7)
  ok(j7?.state === 'failed' && /conflict/i.test(j7.error), 'conflict: failed with the reason', JSON.stringify(j7))
  ok(st.jobs.find((j) => j.number === 8)?.state === 'merged', 'the next one still merges')
  // made with "delete source branch" on; queued with it off: the merge request is changed first
  mrs['42/9'] = { state: 'opened', st: 'mergeable', force: true }
  await handlers['reviews.queue']({ items: [item(42, 9, { options: { removeSource: false, squash: false } })] })
  const t2 = Date.now()
  while (Date.now() - t2 < 10_000) {
    st = await handlers['reviews.queueState']({})
    if (['merged', 'failed'].includes(st.jobs.find((j) => j.number === 9)?.state)) break
    await new Promise((r) => setTimeout(r, 100))
  }
  ok(mrs['42/9'].force === false && events.some((e) => e.startsWith('update 42/9') && e.includes('"remove_source_branch":false')), 'its own "delete source branch" is turned off before merging', events.filter((e) => e.includes('42/9')).join(' | '))
  ok(mergeBodies['42/9']?.should_remove_source_branch === false, 'and the merge asks not to delete it', JSON.stringify(mergeBodies['42/9']))
  // merged, and a pipeline runs after the merge: it stays in the list (watched), not gone and back
  mrs['42/9'].pipe = 'running'
  const l1 = await handlers['reviews.list']({ fresh: true })
  ok(l1.items.some((i) => i.number === 9 && i.state === 'merged' && i.watched && i.ci === 'running'), 'merged here, pipeline running: still listed, marked', JSON.stringify(l1.items.map((i) => [i.number, i.state, i.ci])))
  mrs['42/9'].pipe = 'success'
  const l2 = await handlers['reviews.list']({ fresh: true })
  ok(!l2.items.some((i) => i.number === 9), 'its pipeline done: it leaves', JSON.stringify(l2.items.map((i) => [i.number, i.state, i.ci])))

  // W1(a): an endpoint answering 429 with a short retry forever fails at the job's deadline and lets the next job start
  const waitFor = async (pred, timeoutMs = 4000) => {
    const end = Date.now() + timeoutMs
    while (Date.now() < end) {
      const v = await pred()
      if (v) return v
      await new Promise((r) => setTimeout(r, 20))
    }
    return null
  }
  const restoreEnv = (k, v) => {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  const prevPoll = process.env.GITX_QUEUE_POLL
  const prevBase = process.env.GITX_API_BASE
  const prevKind = process.env.GITX_API_KIND
  let bbServer = null
  let ghServer = null
  let releaseBb22Task1 = null
  let releaseBb23Branch = null
  let releaseF5Retry = null
  let releaseV1Gitlab = null
  let releaseV1Auto = null
  let releaseV1Comment = null
  let releaseGh31PreMerge = null
  try {
  process.env.GITX_QUEUE_POLL = '20'
  let fakeNow = Date.now()
  mod._test.setNow(() => fakeNow)
  const tStart = fakeNow
  mrs['42/10'] = { state: 'opened', st: 'mergeable', always429: true, hits: 0 }
  mrs['42/11'] = { state: 'opened', st: 'mergeable' }
  await handlers['reviews.queue']({ items: [item(42, 10), item(42, 11)] })
  const firstHit = await waitFor(async () => {
    const q = await handlers['reviews.queueState']({})
    return mrs['42/10'].hits >= 1 && q.jobs.find((j) => j.number === 10)?.state === 'waiting'
  })
  ok(Boolean(firstHit), 'W1(a) endless 429: first 429 enters waiting', JSON.stringify({ hits: mrs['42/10'].hits }))
  // Still before the 1-hour deadline: retries and stays waiting, next job still queued
  fakeNow = tStart + 30 * 60_000
  const midHit = await waitFor(async () => {
    const q = await handlers['reviews.queueState']({})
    return mrs['42/10'].hits >= 2 && q.jobs.find((j) => j.number === 10)?.state === 'waiting' && q.jobs.find((j) => j.number === 11)?.state === 'queued'
  })
  ok(Boolean(midHit), 'W1(a) endless 429: still waiting before deadline', JSON.stringify({ hits: mrs['42/10'].hits }))
  fakeNow = tStart + 59 * 60_000
  const lateHit = await waitFor(async () => {
    const q = await handlers['reviews.queueState']({})
    return mrs['42/10'].hits >= 3 && q.jobs.find((j) => j.number === 10)?.state === 'waiting'
  })
  ok(Boolean(lateHit), 'W1(a) endless 429: still waiting at 59 minutes', JSON.stringify({ hits: mrs['42/10'].hits }))
  // Reach the 1-hour deadline: job 10 fails with a wait message and job 11 merges
  fakeNow = tStart + 60 * 60_000
  const afterDeadline = await waitFor(async () => {
    const q = await handlers['reviews.queueState']({})
    const j10 = q.jobs.find((j) => j.number === 10)
    const j11 = q.jobs.find((j) => j.number === 11)
    return ['merged', 'failed'].includes(j10?.state) && ['merged', 'failed'].includes(j11?.state) ? { j10, j11 } : null
  }, 3000)
  ok(Boolean(afterDeadline), 'W1(a) endless 429: jobs settled at deadline')
  const finalQ = await handlers['reviews.queueState']({})
  const j10 = afterDeadline?.j10 || finalQ.jobs.find((j) => j.number === 10)
  const j11 = afterDeadline?.j11 || finalQ.jobs.find((j) => j.number === 11)
  ok(j10?.state === 'failed' && /wait/i.test(j10.error || ''), 'W1(a) endless 429: job fails at deadline with wait message', JSON.stringify(j10))
  ok(j11?.state === 'merged', 'W1(a) endless 429: next job in queue starts and merges', JSON.stringify(j11))

  // V1(a): ready GitLab job just before deadline, last pre-merge read held past the hour -> merge not called, ends expired
  const tV1 = fakeNow
  let onV1Gitlab = null
  const v1GitlabArrived = new Promise((r) => (onV1Gitlab = r))
  const v1GitlabGate = new Promise((r) => (releaseV1Gitlab = r))
  mrs['42/15'] = {
    state: 'opened',
    st: 'mergeable',
    holdGetAt: 2,
    onGet1: () => (fakeNow = tV1 + 59 * 60_000 + 59_000),
    onHoldGet: onV1Gitlab,
    holdGet: v1GitlabGate
  }
  const notesBeforeV1 = notes.length
  await handlers['reviews.queue']({ items: [item(42, 15)], approve: false })
  const v1GlHeld = await Promise.race([v1GitlabArrived.then(() => true), new Promise((r) => setTimeout(() => r(false), 4000))])
  ok(v1GlHeld, 'V1(a) GitLab ready job: last pre-merge read held before deadline')
  fakeNow = tV1 + 60 * 60_000 + 1_000
  releaseV1Gitlab()
  const j15End = await waitFor(async () => {
    const q = await handlers['reviews.queueState']({})
    const j = q.jobs.find((x) => x.number === 15)
    return ['merged', 'failed', 'auto'].includes(j?.state) ? j : null
  }, 4000)
  ok(!events.includes('merge 42/15'), 'V1(a) GitLab ready job: merge endpoint is not called after deadline', events.filter((e) => e.includes('42/15')).join(', '))
  ok(
    j15End?.state === 'failed' && j15End?.note === 'Not merged' && j15End?.error === 'Waited an hour and it still cannot be merged',
    'V1(a) GitLab ready job: ends expired with same state and error',
    JSON.stringify(j15End)
  )
  const v1Notes = notes.slice(notesBeforeV1)
  ok(
    v1Notes.some((n) => n.title === 'Could not merge' && n.body.includes('!15') && n.body.includes('Waited an hour and it still cannot be merged')),
    'V1(a) GitLab ready job: sends same expired notice',
    JSON.stringify(v1Notes)
  )

  // V1(b): GitLab auto-merge job just before deadline, pre-merge read held past the hour -> auto-merge not called, ends expired
  const tV1Auto = fakeNow
  let onV1Auto = null
  const v1AutoArrived = new Promise((r) => (onV1Auto = r))
  const v1AutoGate = new Promise((r) => (releaseV1Auto = r))
  mrs['42/16'] = {
    state: 'opened',
    st: 'ci_still_running',
    pipe: 'running',
    holdGetAt: 2,
    onGet1: () => (fakeNow = tV1Auto + 59 * 60_000 + 59_000),
    onHoldGet: onV1Auto,
    holdGet: v1AutoGate
  }
  await handlers['reviews.queue']({ items: [item(42, 16)], approve: false })
  const v1AutoHeld = await Promise.race([v1AutoArrived.then(() => true), new Promise((r) => setTimeout(() => r(false), 4000))])
  ok(v1AutoHeld, 'V1(b) GitLab auto-merge: pre-merge read held before deadline')
  fakeNow = tV1Auto + 60 * 60_000 + 1_000
  releaseV1Auto()
  const j16End = await waitFor(async () => {
    const q = await handlers['reviews.queueState']({})
    const j = q.jobs.find((x) => x.number === 16)
    return ['merged', 'failed', 'auto'].includes(j?.state) ? j : null
  }, 4000)
  ok(!events.includes('auto 42/16') && !events.includes('merge 42/16'), 'V1(b) GitLab auto-merge: merge endpoint is not called after deadline', events.filter((e) => e.includes('42/16')).join(', '))
  ok(
    j16End?.state === 'failed' && j16End?.error === 'Waited an hour and it still cannot be merged',
    'V1(b) GitLab auto-merge: ends expired instead of auto',
    JSON.stringify(j16End)
  )

  // V1(c): GitLab job with comment + approve; slow comment finishes past the hour -> approve and merge are not called
  const tV1Comment = fakeNow
  let onV1Comment = null
  const v1CommentArrived = new Promise((r) => (onV1Comment = r))
  const v1CommentGate = new Promise((r) => (releaseV1Comment = r))
  mrs['42/17'] = {
    state: 'opened',
    st: 'mergeable',
    onHoldComment: onV1Comment,
    holdComment: v1CommentGate
  }
  await handlers['reviews.queue']({ items: [item(42, 17, { wantApprove: true, body: 'ship it' })] })
  const v1CommentHeld = await Promise.race([v1CommentArrived.then(() => true), new Promise((r) => setTimeout(() => r(false), 4000))])
  ok(v1CommentHeld, 'V1(c) GitLab approve after slow comment: comment request reached')
  fakeNow = tV1Comment + 60 * 60_000 + 1_000
  releaseV1Comment()
  const j17End = await waitFor(async () => {
    const q = await handlers['reviews.queueState']({})
    const j = q.jobs.find((x) => x.number === 17)
    return ['merged', 'failed', 'auto'].includes(j?.state) ? j : null
  }, 4000)
  ok(!events.includes('approve 42/17') && !events.includes('merge 42/17'), 'V1(c) GitLab approve after slow comment: approve and merge are not called', events.filter((e) => e.includes('42/17')).join(', '))
  ok(
    j17End?.state === 'failed' && j17End?.error === 'Waited an hour and it still cannot be merged',
    'V1(c) GitLab approve after slow comment: ends expired',
    JSON.stringify(j17End)
  )

  // F2(a): MR with canAuto enters pipeline state, then 429 forever past the hour -> ends as "auto", not failed
  const tAuto = fakeNow
  mrs['42/12'] = { state: 'opened', st: 'ci_still_running', pipe: 'running', hits: 0 }
  await handlers['reviews.queue']({ items: [item(42, 12)] })
  const j12Pipe = await waitFor(async () => {
    const q = await handlers['reviews.queueState']({})
    const j = q.jobs.find((x) => x.number === 12)
    return j?.state === 'pipeline' && mrs['42/12'].auto ? j : null
  }, 4000)
  ok(Boolean(j12Pipe), 'F2 canAuto enters pipeline state', JSON.stringify(j12Pipe))
  mrs['42/12'].always429 = true
  const j12Wait = await waitFor(async () => {
    const q = await handlers['reviews.queueState']({})
    const j = q.jobs.find((x) => x.number === 12)
    return mrs['42/12'].hits >= 1 && j?.state === 'waiting' ? j : null
  }, 4000)
  ok(Boolean(j12Wait), 'F2 canAuto hits 429 and enters waiting', JSON.stringify(j12Wait))
  fakeNow = tAuto + 60 * 60_000 + 2_000
  const j12End = await waitFor(async () => {
    const q = await handlers['reviews.queueState']({})
    const j = q.jobs.find((x) => x.number === 12)
    return ['auto', 'merged', 'failed'].includes(j?.state) ? j : null
  }, 4000)
  ok(j12End?.state === 'auto', 'F2 canAuto 429 past deadline ends as auto', JSON.stringify(j12End))

  // F2(b): a hold whose end lies past the job's hour fails with a message saying it is past this job's hour
  mrs['42/13'] = { state: 'opened', st: 'mergeable', always429: true, retryAfter: 7200, hits: 0 }
  await handlers['reviews.queue']({ items: [item(42, 13)] })
  const j13End = await waitFor(async () => {
    const q = await handlers['reviews.queueState']({})
    const j = q.jobs.find((x) => x.number === 13)
    return ['merged', 'failed'].includes(j?.state) ? j : null
  }, 4000)
  ok(
    j13End?.state === 'failed' && /asked to wait until .*past this job's hour/i.test(j13End.error || ''),
    'F2 hold past deadline reports wait time past job hour',
    JSON.stringify(j13End)
  )
  // Advance past the 2-hour hold on the GitLab host so later tests are not held
  fakeNow += 3 * 60 * 60_000

  // F5: after a hold on a running job's first request, resuming must never restore "queued" or give it a queue position
  let onF5Retry = null
  const f5RetryArrived = new Promise((r) => (onF5Retry = r))
  const f5RetryGate = new Promise((r) => (releaseF5Retry = r))
  mrs['42/14'] = { state: 'opened', st: 'mergeable', once429: true, hits: 0, onRetry: onF5Retry, holdRetry: f5RetryGate }
  await handlers['reviews.queue']({ items: [item(42, 14)], approve: false })
  const j14Wait = await waitFor(async () => {
    const q = await handlers['reviews.queueState']({})
    const j = q.jobs.find((x) => x.number === 14)
    return mrs['42/14'].hits >= 1 && j?.state === 'waiting' ? j : null
  }, 4000)
  ok(Boolean(j14Wait), 'F5 first request enters waiting on 429', JSON.stringify(j14Wait))
  fakeNow += 2_000
  const retryHit = await Promise.race([
    f5RetryArrived.then(() => true),
    new Promise((r) => setTimeout(() => r(false), 4000))
  ])
  ok(retryHit, 'F5 retry started after hold lifted')
  const j14Mid = (await handlers['reviews.queueState']({})).jobs.find((x) => x.number === 14)
  ok(
    j14Mid && j14Mid.state !== 'queued' && j14Mid.position === null && j14Mid.note !== 'Waiting for its turn',
    'F5 running job does not revert to queued after hold lifts',
    JSON.stringify(j14Mid)
  )
  releaseF5Retry()
  const j14Done = await waitFor(async () => {
    const q = await handlers['reviews.queueState']({})
    const j = q.jobs.find((x) => x.number === 14)
    return ['merged', 'failed'].includes(j?.state) ? j : null
  }, 4000)
  ok(j14Done?.state === 'merged', 'F5 job merges after hold lifts', JSON.stringify(j14Done))

  // W1(b) + F1: Bitbucket 202 merge whose task-status answers 429 once then success never replays POST /merge,
  // and moving past the 1-hour job deadline after 202 acceptance still finishes merged
  let bbMergePosts = 0
  let bbTaskGets = 0
  let bbMerged = false
  let bb22MergePosts = 0
  let bb22TaskGets = 0
  let bb22Merged = false
  let bb23Gets = 0
  let bb23MergePosts = 0
  let bb23OnGet1 = null
  let bb23HoldBranch = null
  let onBb23Branch = null
  const bb23BranchArrived = new Promise((r) => (onBb23Branch = r))
  const bb23BranchGate = new Promise((r) => (releaseBb23Branch = r))
  let onBb22Task1 = null
  const bb22Task1Arrived = new Promise((r) => (onBb22Task1 = r))
  const bb22Task1Gate = new Promise((r) => (releaseBb22Task1 = r))
  bbServer = http.createServer((rq, rs) => {
    let body = ''
    rq.on('data', (d) => (body += d))
    rq.on('end', () => {
      const send = (code, obj, headers = {}) => (rs.writeHead(code, { 'Content-Type': 'application/json', ...headers }), rs.end(JSON.stringify(obj)))
      const u = new URL(rq.url, 'http://x')
      const p = u.pathname.replace(/^\/2\.0/, '')
      if (p === '/user') return send(200, { uuid: '{11111111-1111-1111-1111-111111111111}', nickname: 'me', display_name: 'Me' })
      if (p === '/repositories/ws/app/refs/branches/main') {
        if (bb23HoldBranch) {
          onBb23Branch?.()
          bb23HoldBranch.then(() => send(200, { name: 'main', merge_strategies: ['merge_commit'] }))
          return
        }
        return send(200, { name: 'main', merge_strategies: ['merge_commit'] })
      }
      const prm = p.match(/^\/repositories\/ws\/app\/pullrequests\/(21|22|23)(\/.*)?$/)
      if (prm) {
        const id = +prm[1]
        const sub = prm[2] || ''
        const isMerged = id === 21 ? bbMerged : id === 22 ? bb22Merged : false
        if (rq.method === 'GET' && !sub) {
          if (id === 23) {
            bb23Gets++
            if (bb23Gets === 1) bb23OnGet1?.()
          }
          return send(200, {
            id,
            title: `BB PR ${id}`,
            state: isMerged ? 'MERGED' : 'OPEN',
            author: { uuid: '{22222222-2222-2222-2222-222222222222}', nickname: 'bob' },
            source: { branch: { name: `feat-${id}` }, commit: { hash: `aaa${id}` } },
            destination: { branch: { name: 'main' } },
            links: { html: { href: `http://127.0.0.1:${bbPort}/ws/app/pull-requests/${id}` } },
            close_source_branch: false
          })
        }
        if (rq.method === 'GET' && (sub === '/comments' || sub === '/commits' || sub === '/diffstat')) return send(200, { values: [] })
        if (rq.method === 'GET' && sub === '/statuses') return send(200, { values: [{ state: 'SUCCESSFUL' }] })
        if (rq.method === 'POST' && sub === '/merge') {
          if (id === 21) bbMergePosts++
          else if (id === 22) bb22MergePosts++
          else bb23MergePosts++
          return send(202, { task_status: 'PENDING', links: { self: { href: `http://127.0.0.1:${bbPort}/2.0/repositories/ws/app/pullrequests/${id}/merge/task-status/t${id}` } } })
        }
        if (rq.method === 'GET' && sub === `/merge/task-status/t${id}`) {
          if (id === 23) return send(200, { task_status: 'SUCCESS', merge_result: { id: 23, state: 'MERGED' } })
          if (id === 21) {
            bbTaskGets++
            if (bbTaskGets === 1) return send(429, { type: 'error', error: { message: 'Rate limit exceeded' } }, { 'Retry-After': '1' })
            bbMerged = true
            return send(200, { task_status: 'SUCCESS', merge_result: { id: 21, state: 'MERGED' } })
          }
          bb22TaskGets++
          if (bb22TaskGets === 1) {
            onBb22Task1?.()
            bb22Task1Gate.then(() => send(200, { task_status: 'PENDING' }))
            return
          }
          if (bb22TaskGets === 2) return send(429, { type: 'error', error: { message: 'Rate limit exceeded' } }, { 'Retry-After': '1' })
          bb22Merged = true
          return send(200, { task_status: 'SUCCESS', merge_result: { id: 22, state: 'MERGED' } })
        }
      }
      send(404, { type: 'error', error: { message: 'no route ' + p } })
    })
  })
  await new Promise((r) => bbServer.listen(0, '127.0.0.1', r))
  const bbPort = bbServer.address().port
  process.env.GITX_API_BASE = `http://127.0.0.1:${bbPort}/2.0`
  process.env.GITX_API_KIND = 'bitbucket'
  const bbItem = {
    provider: 'bitbucket',
    host: `127.0.0.1:${bbPort}`,
    protocol: 'http',
    via: 'git',
    number: 21,
    repo: 'ws/app',
    url: `http://127.0.0.1:${bbPort}/ws/app/pull-requests/21`,
    title: 'BB PR 21'
  }
  await handlers['reviews.queue']({ items: [bbItem], approve: false })
  const bbWait = await waitFor(async () => {
    const q = await handlers['reviews.queueState']({})
    return bbTaskGets >= 1 && q.jobs.find((j) => j.url === bbItem.url)?.state === 'waiting'
  }, 4000)
  ok(Boolean(bbWait), 'W1(b) Bitbucket 202 + task-status 429: enters waiting on 429', JSON.stringify({ bbTaskGets }))
  fakeNow += 2_000
  const bbDone = await waitFor(async () => {
    const q = await handlers['reviews.queueState']({})
    const j = q.jobs.find((x) => x.url === bbItem.url)
    return ['merged', 'failed'].includes(j?.state) ? j : null
  }, 4000)
  ok(bbDone?.state === 'merged', 'W1(b) Bitbucket 202 + task-status 429: job completes as merged', JSON.stringify(bbDone))
  ok(bbMergePosts === 1 && bbTaskGets >= 2, 'W1(b) Bitbucket 202 + task-status 429: exactly one merge request sent', JSON.stringify({ bbMergePosts, bbTaskGets }))

  // F1: Bitbucket 202 already accepted; moving the clock past the 1-hour job deadline while task-status is still pending must still finish merged with 1 POST
  const bbItem22 = {
    provider: 'bitbucket',
    host: `127.0.0.1:${bbPort}`,
    protocol: 'http',
    via: 'git',
    number: 22,
    repo: 'ws/app',
    url: `http://127.0.0.1:${bbPort}/ws/app/pull-requests/22`,
    title: 'BB PR 22'
  }
  await handlers['reviews.queue']({ items: [bbItem22], approve: false })
  const task1Seen = await Promise.race([
    bb22Task1Arrived.then(() => true),
    new Promise((r) => setTimeout(() => r(false), 4000))
  ])
  ok(task1Seen, 'F1 Bitbucket 202 past deadline: first task-status read reached')
  // Move clock past the 1-hour job deadline while task-status is still pending
  fakeNow += 61 * 60_000
  releaseBb22Task1()
  const bb22Waited = await waitFor(async () => {
    const q = await handlers['reviews.queueState']({})
    const j = q.jobs.find((x) => x.url === bbItem22.url)
    return (bb22TaskGets >= 2 && j?.state === 'waiting') || ['merged', 'failed'].includes(j?.state) ? j : null
  }, 4000)
  ok(bb22Waited?.state === 'waiting', 'F1 Bitbucket 202 past deadline: enters waiting on post-deadline 429', JSON.stringify(bb22Waited))
  if (bb22Waited?.state === 'waiting') fakeNow += 2_000
  const bb22Done = await waitFor(async () => {
    const q = await handlers['reviews.queueState']({})
    const j = q.jobs.find((x) => x.url === bbItem22.url)
    return ['merged', 'failed'].includes(j?.state) ? j : null
  }, 4000)
  ok(bb22Done?.state === 'merged', 'F1 Bitbucket 202 past deadline: job ends merged', JSON.stringify(bb22Done))
  ok(bb22MergePosts === 1 && bb22TaskGets === 3, 'F1 Bitbucket 202 past deadline: exactly one merge POST sent', JSON.stringify({ bb22MergePosts, bb22TaskGets }))

  // V1(d): Bitbucket ready job just before deadline, last pre-merge branch read held past the hour -> merge POST not sent, ends expired
  const tBb23 = fakeNow
  bb23OnGet1 = () => (fakeNow = tBb23 + 59 * 60_000 + 59_000)
  bb23HoldBranch = bb23BranchGate
  const bbItem23 = {
    provider: 'bitbucket',
    host: `127.0.0.1:${bbPort}`,
    protocol: 'http',
    via: 'git',
    number: 23,
    repo: 'ws/app',
    url: `http://127.0.0.1:${bbPort}/ws/app/pull-requests/23`,
    title: 'BB PR 23'
  }
  await handlers['reviews.queue']({ items: [bbItem23], approve: false })
  const bb23Held = await Promise.race([bb23BranchArrived.then(() => true), new Promise((r) => setTimeout(() => r(false), 4000))])
  ok(bb23Held, 'V1(d) Bitbucket ready job: last pre-merge read held before deadline')
  fakeNow = tBb23 + 60 * 60_000 + 1_000
  releaseBb23Branch()
  const bb23Done = await waitFor(async () => {
    const q = await handlers['reviews.queueState']({})
    const j = q.jobs.find((x) => x.url === bbItem23.url)
    return ['merged', 'failed', 'auto'].includes(j?.state) ? j : null
  }, 4000)
  ok(bb23MergePosts === 0, 'V1(d) Bitbucket ready job: merge endpoint is not called after deadline', JSON.stringify({ bb23MergePosts }))
  ok(
    bb23Done?.state === 'failed' && bb23Done?.error === 'Waited an hour and it still cannot be merged',
    'V1(d) Bitbucket ready job: ends expired',
    JSON.stringify(bb23Done)
  )

  // V1(e): GitHub ready job just before deadline, last pre-merge PR read held past the hour -> merge PUT not sent, ends expired
  let gh31Gets = 0
  let gh31MergePuts = 0
  let onGh31PreMerge = null
  const gh31PreMergeArrived = new Promise((r) => (onGh31PreMerge = r))
  const gh31PreMergeGate = new Promise((r) => (releaseGh31PreMerge = r))
  let tGh31 = 0
  ghServer = http.createServer((rq, rs) => {
    let body = ''
    rq.on('data', (d) => (body += d))
    rq.on('end', () => {
      const send = (code, obj, headers = {}) => (rs.writeHead(code, { 'Content-Type': 'application/json', ...headers }), rs.end(JSON.stringify(obj)))
      const u = new URL(rq.url, 'http://x').pathname
      const prJson = () => ({
        number: 31,
        title: 'GH PR 31',
        state: 'open',
        merged: false,
        mergeable: true,
        draft: false,
        mergeable_state: 'clean',
        user: { login: 'bob' },
        head: { ref: 'feat-31', sha: 'deadbeef', repo: { full_name: 'org/app' } },
        base: { ref: 'main', repo: { full_name: 'org/app' } },
        html_url: `http://127.0.0.1:${ghPort}/org/app/pull/31`
      })
      if (u === '/user') return send(200, { login: 'me' })
      if (rq.method === 'GET' && u === '/repos/org/app/pulls/31') {
        gh31Gets++
        if (gh31Gets === 1) {
          fakeNow = tGh31 + 59 * 60_000 + 59_000
          return send(200, prJson())
        }
        onGh31PreMerge?.()
        gh31PreMergeGate.then(() => send(200, prJson()))
        return
      }
      if (rq.method === 'GET' && (/^\/repos\/org\/app\/pulls\/31\/(reviews|comments|commits)$/.test(u) || u === '/repos/org/app/issues/31/comments')) return send(200, [])
      if (rq.method === 'PUT' && u === '/repos/org/app/pulls/31/merge') {
        gh31MergePuts++
        return send(200, { merged: true })
      }
      send(404, { message: 'no route ' + u })
    })
  })
  await new Promise((r) => ghServer.listen(0, '127.0.0.1', r))
  const ghPort = ghServer.address().port
  process.env.GITX_API_BASE = `http://127.0.0.1:${ghPort}`
  process.env.GITX_API_KIND = 'github'
  tGh31 = fakeNow
  const ghItem31 = {
    provider: 'github',
    host: `127.0.0.1:${ghPort}`,
    protocol: 'http',
    via: 'git',
    number: 31,
    repo: 'org/app',
    url: `http://127.0.0.1:${ghPort}/org/app/pull/31`,
    title: 'GH PR 31'
  }
  await handlers['reviews.queue']({ items: [ghItem31], approve: false })
  const gh31Held = await Promise.race([gh31PreMergeArrived.then(() => true), new Promise((r) => setTimeout(() => r(false), 4000))])
  ok(gh31Held, 'V1(e) GitHub ready job: last pre-merge read held before deadline')
  fakeNow = tGh31 + 60 * 60_000 + 1_000
  releaseGh31PreMerge()
  const gh31Done = await waitFor(async () => {
    const q = await handlers['reviews.queueState']({})
    const j = q.jobs.find((x) => x.url === ghItem31.url)
    return ['merged', 'failed', 'auto'].includes(j?.state) ? j : null
  }, 4000)
  ok(gh31MergePuts === 0, 'V1(e) GitHub ready job: merge endpoint is not called after deadline', JSON.stringify({ gh31MergePuts }))
  ok(
    gh31Done?.state === 'failed' && gh31Done?.error === 'Waited an hour and it still cannot be merged',
    'V1(e) GitHub ready job: ends expired',
    JSON.stringify(gh31Done)
  )
  } finally {
    releaseF5Retry?.()
    releaseBb22Task1?.()
    releaseBb23Branch?.()
    releaseV1Gitlab?.()
    releaseV1Auto?.()
    releaseV1Comment?.()
    releaseGh31PreMerge?.()
    mod._test.setNow(null)
    restoreEnv('GITX_QUEUE_POLL', prevPoll)
    restoreEnv('GITX_API_BASE', prevBase)
    restoreEnv('GITX_API_KIND', prevKind)
    await mod._test.stop()
    bbServer?.close()
    ghServer?.close()
  }
} catch (e) {
  fails++
  console.log('CRASH', e.stack)
}
console.log(`queue: ${fails ? fails + ' failed' : 'all passed'}`)
process.exit(fails ? 1 : 0)
