// Budget gate wiring for HTTP (Task 3.6) and CLI (Task 3.7): node tests/budget-wiring.mjs
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { pathToFileURL, fileURLToPath } from 'node:url'

const ROOT = path.dirname(fileURLToPath(import.meta.url))
const W = fs.mkdtempSync(path.join(os.tmpdir(), 'gitx-budget-wiring-'))
const gcfg = path.join(W, 'global.gitconfig')
function setCredHost(origin) {
  fs.writeFileSync(
    gcfg,
    `[user]\n\tname = T\n\temail = t@example.test\n[credential "${origin}"]\n\thelper = "!f() { echo username=u; echo password=TESTTOKEN; }; f"\n[init]\n\tdefaultBranch = main\n`
  )
}
setCredHost('http://127.0.0.1')
process.env.GIT_CONFIG_GLOBAL = gcfg
process.env.GIT_CONFIG_NOSYSTEM = '1'
process.env.GITX_NO_BROWSER = '1'
process.env.GITX_CACHE = 'off'
process.env.GIT_CONTROL_ORCA_BIN = path.join(ROOT, 'fake-orca.mjs')
delete process.env.GIT_CONTROL_GH_BIN
delete process.env.GIT_CONTROL_GLAB_BIN
const CLEAN_PATH = process.env.PATH.split(path.delimiter)
  .filter((d) => !['gh.exe', 'glab.exe', 'gh', 'glab'].some((b) => fs.existsSync(path.join(d, b))))
  .join(path.delimiter)
process.env.PATH = CLEAN_PATH

const g = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim()
function makeRepo(name, remoteUrl) {
  const dir = path.join(W, name)
  g(W, 'init', '-q', dir)
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n')
  g(dir, 'add', '.')
  g(dir, 'commit', '-qm', 'first')
  g(dir, 'remote', 'add', 'origin', remoteUrl)
  return dir
}

let importSeq = 0
async function startWorker({ storage = new Map(), clock = () => Date.now(), workspaces = [], withStatusBar = false } = {}) {
  const handlers = {}
  const orca = {
    panels: { handle: (n, f) => (handlers[n] = f), post() {} },
    host: {
      has: (n) =>
        n === 'storage.get' ||
        n === 'storage.set' ||
        (withStatusBar && (n === 'statusBar.update' || n === 'workspace.list')),
      call: async (n, a) => {
        if (n === 'storage.get') return { value: storage.has(a.key) ? structuredClone(storage.get(a.key)) : undefined }
        if (n === 'storage.set') {
          storage.set(a.key, structuredClone(a.value))
          return {}
        }
        if (n === 'workspace.list') return { workspaces }
        if (n === 'settings.get') return { settings: { notifyPullRequests: 'off' } }
        return {}
      }
    },
    commands: { register() {} },
    events: { on() {} },
    log() {}
  }
  const url = pathToFileURL(path.resolve(ROOT, '../worker/main.mjs')).href + `?run=${++importSeq}`
  const mod = await import(url)
  mod._test.setNow(clock)
  mod.default(orca)
  await mod._test.ready
  return { mod, handlers, orca }
}

function startServer(handler) {
  let requests = 0
  let openNow = 0
  let maxOpen = 0
  const log = []
  const server = http.createServer((rq, rs) => {
    requests++
    openNow++
    if (openNow > maxOpen) maxOpen = openNow
    const u = new URL(rq.url, 'http://127.0.0.1')
    log.push({ method: rq.method, path: u.pathname, query: u.search })
    let closed = false
    const done = () => {
      if (!closed) {
        closed = true
        openNow--
      }
    }
    rs.on('finish', done)
    rs.on('close', done)
    const send = (code, body, headers = {}) => {
      const isStr = typeof body === 'string'
      rs.writeHead(code, { 'Content-Type': isStr ? 'text/plain' : 'application/json', ...headers })
      rs.end(isStr ? body : JSON.stringify(body))
    }
    handler(rq, rs, u, send)
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      resolve({
        server,
        port,
        get requests() {
          return requests
        },
        get openNow() {
          return openNow
        },
        get maxOpen() {
          return maxOpen
        },
        log,
        resetCounts() {
          requests = 0
          maxOpen = 0
          log.length = 0
        },
        close: () => new Promise((r) => server.close(r))
      })
    })
  })
}

let fails = 0
function assert(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed')
}
async function check(name, fn) {
  try {
    await fn()
    console.log(`PASS ${name}`)
  } catch (err) {
    fails++
    console.log(`FAIL ${name} :: ${err?.message || err}`)
  }
}

const T0 = 1_700_000_000_000

// (a) GitLab says retry later
await check('3.6a GitLab says retry later', async () => {
  let t = T0
  let limitNext = false
  const srv = await startServer((rq, rs, u, send) => {
    const p = u.pathname.replace(/^\/api\/v4/, '')
    if (p === '/user') return send(200, { username: 'me' })
    if (/\/merge_requests$/.test(p)) {
      if (limitNext) return send(429, 'Retry later', { 'retry-after': '30' })
      return send(200, [
        {
          iid: 1,
          project_id: 5,
          title: 'MR 1',
          author: { username: 'me' },
          state: 'opened',
          web_url: `http://127.0.0.1:${srv.port}/group/proj/-/merge_requests/1`,
          references: { full: 'group/proj!1' },
          source_branch: 'feat',
          target_branch: 'main',
          updated_at: new Date(t).toISOString(),
          reviewers: [],
          assignees: [],
          head_pipeline: { status: 'success' }
        }
      ])
    }
    if (/\/approvals$/.test(p)) return send(200, { approvals_required: 0, approved_by: [], user_has_approved: false })
    if (/^\/projects\/[^/]+\/merge_requests\/1$/.test(p)) return send(200, { iid: 1, project_id: 5, title: 'MR 1', state: 'opened', author: { username: 'me' }, source_branch: 'feat', target_branch: 'main', head_pipeline: { status: 'success' } })
    if (/^\/projects\/[^/]+$/.test(p)) return send(200, { id: 5, permissions: { project_access: { access_level: 30 } } })
    if (/protected_branches/.test(p)) return send(200, [])
    if (/\/pipelines$/.test(p)) return send(200, [])
    send(404, { message: 'no route ' + p })
  })
  const host = `127.0.0.1:${srv.port}`
  const repo = makeRepo('gl-a', `http://${host}/group/proj.git`)
  setCredHost(`http://${host}`)
  process.env.GITX_API_KIND = 'gitlab'
  process.env.GITX_API_BASE = `http://${host}/api/v4`
  const { mod, handlers } = await startWorker({ clock: () => t })
  try {
    const first = await handlers['reviews.list']({ repo, fresh: true })
    assert(first.items.length === 1, 'initial list loaded')
    const item = first.items[0]

    limitNext = true
    await handlers['reviews.list']({ repo, fresh: true })
    const countAfterLimit = srv.requests

    t += 10_000
    const listed = await handlers['reviews.list']({ repo, fresh: true })
    assert(srv.requests === countAfterLimit, `reviews.list sent ${srv.requests - countAfterLimit} requests during hold`)
    assert(
      listed.errors.some((e) => e.includes(host) && /wait|resume/i.test(e)),
      `reviews.list errors should name host and wait: ${JSON.stringify(listed.errors)}`
    )

    let pipeErr = null
    try {
      await handlers.git({ op: 'pipelines', repo, args: { all: true } })
    } catch (e) {
      pipeErr = e
    }
    assert(pipeErr && pipeErr.message.includes(host), `pipelines error should name host: ${pipeErr?.message}`)
    assert(srv.requests === countAfterLimit, `pipelines sent ${srv.requests - countAfterLimit} requests during hold`)

    let detailErr = null
    try {
      await handlers['reviews.detail'](item)
    } catch (e) {
      detailErr = e
    }
    assert(detailErr && detailErr.message.includes(host), `detail error should name host: ${detailErr?.message}`)
    assert(srv.requests === countAfterLimit, `detail sent ${srv.requests - countAfterLimit} requests during hold`)
  } finally {
    await mod._test.stop()
    await srv.close()
  }
})

// (b) GitHub outside search
await check('3.6b GitHub outside search', async () => {
  let t = T0
  let limitApprovals = true
  const srv = await startServer((rq, rs, u, send) => {
    if (u.pathname === '/user') return send(200, { login: 'me' })
    if (u.pathname === '/search/issues') {
      return send(200, {
        items: [
          {
            html_url: 'https://github.com/o/r/pull/1',
            number: 1,
            title: 'PR 1',
            repository_url: 'https://api.github.com/repos/o/r',
            user: { login: 'ann' },
            updated_at: new Date(t).toISOString(),
            state: 'open',
            pull_request: {}
          }
        ]
      })
    }
    if (u.pathname === '/repos/o/r/pulls/1/reviews') {
      if (limitApprovals) {
        return send(
          403,
          { message: 'API rate limit exceeded' },
          { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(Math.floor((t + 120_000) / 1000)) }
        )
      }
      return send(200, [])
    }
    if (u.pathname === '/repos/o/r/pulls/1') return send(200, { number: 1, head: { sha: 'abc' }, requested_reviewers: [] })
    if (u.pathname.includes('/check-runs')) return send(200, { check_runs: [] })
    if (u.pathname.includes('/status')) return send(200, { statuses: [] })
    if (u.pathname === '/repos/o/r') return send(200, { permissions: { push: true } })
    send(404, { message: 'no route ' + u.pathname })
  })
  const repo = makeRepo('gh-b', 'https://github.com/o/r.git')
  setCredHost('https://github.com')
  process.env.GITX_API_KIND = 'github'
  process.env.GITX_API_BASE = `http://127.0.0.1:${srv.port}`
  const { mod, handlers } = await startWorker({ clock: () => t })
  try {
    await handlers['reviews.list']({ repo, fresh: true })
    const countAfterLimit = srv.requests

    // 1 minute later (still inside 2-minute hold): nothing sent
    t += 60_000
    await handlers['reviews.list']({ repo, fresh: true })
    assert(srv.requests === countAfterLimit, `1 min later sent ${srv.requests - countAfterLimit} requests`)

    // Past the 2-minute reset: requests resume
    limitApprovals = false
    t += 65_000
    await handlers['reviews.list']({ repo, fresh: true })
    assert(srv.requests > countAfterLimit, 'after reset requests should resume')
  } finally {
    await mod._test.stop()
    await srv.close()
  }
})

// (c) own action during a hold
await check('3.6c own action during a hold', async () => {
  let t = T0
  let limitNow = false
  const srv = await startServer((rq, rs, u, send) => {
    const p = u.pathname.replace(/^\/api\/v4/, '')
    if (p === '/user') return send(200, { username: 'me' })
    if (limitNow) return send(429, 'Retry later', { 'retry-after': '60' })
    if (/\/merge_requests$/.test(p)) {
      return send(200, [
        {
          iid: 7,
          project_id: 5,
          title: 'MR 7',
          author: { username: 'ann' },
          state: 'opened',
          web_url: `http://127.0.0.1:${srv.port}/group/proj/-/merge_requests/7`,
          references: { full: 'group/proj!7' },
          source_branch: 'feat',
          target_branch: 'main',
          updated_at: new Date(t).toISOString(),
          reviewers: [{ username: 'me' }],
          assignees: [],
          head_pipeline: { status: 'success' }
        }
      ])
    }
    if (/\/approvals$/.test(p)) return send(200, { approvals_required: 0, approved_by: [], user_has_approved: false })
    if (/^\/projects\/[^/]+\/merge_requests\/7$/.test(p)) return send(200, { iid: 7, project_id: 5, title: 'MR 7', state: 'opened', head_pipeline: { status: 'success' } })
    if (/^\/projects\/[^/]+$/.test(p)) return send(200, { id: 5, permissions: { project_access: { access_level: 30 } } })
    if (/protected_branches/.test(p)) return send(200, [])
    send(200, {})
  })
  const host = `127.0.0.1:${srv.port}`
  const repo = makeRepo('gl-c', `http://${host}/group/proj.git`)
  setCredHost(`http://${host}`)
  process.env.GITX_API_KIND = 'gitlab'
  process.env.GITX_API_BASE = `http://${host}/api/v4`
  const { mod, handlers } = await startWorker({ clock: () => t })
  try {
    const first = await handlers['reviews.list']({ repo, fresh: true })
    const item = first.items[0]

    // Trigger hold
    limitNow = true
    await handlers['reviews.list']({ repo, fresh: true })
    const countAfterLimit = srv.requests

    for (const action of ['approve', 'merge']) {
      let err = null
      try {
        await handlers['reviews.act']({ ...item, action })
      } catch (e) {
        err = e
      }
      assert(err && err.message.includes(host) && /wait|resume/i.test(err.message), `${action} error: ${err?.message}`)
      assert(srv.requests === countAfterLimit, `${action} sent requests during hold`)
    }
  } finally {
    await mod._test.stop()
    await srv.close()
  }
})

// (d) search limit
await check('3.6d search limit', async () => {
  let t = T0
  const srv = await startServer((rq, rs, u, send) => {
    if (u.pathname === '/user') return send(200, { login: 'me' })
    if (u.pathname === '/search/issues') {
      return send(
        403,
        { message: 'API rate limit exceeded' },
        {
          'x-ratelimit-remaining': '0',
          'x-ratelimit-reset': String(Math.floor((t + 60_000) / 1000)),
          'x-ratelimit-resource': 'search'
        }
      )
    }
    if (u.pathname === '/repos/o/r/actions/runs') return send(200, { workflow_runs: [] })
    send(404, { message: 'no route ' + u.pathname })
  })
  const repo = makeRepo('gh-d', 'https://github.com/o/r.git')
  setCredHost('https://github.com')
  process.env.GITX_API_KIND = 'github'
  process.env.GITX_API_BASE = `http://127.0.0.1:${srv.port}`
  const { mod, handlers } = await startWorker({ clock: () => t })
  try {
    await handlers['reviews.list']({ repo, fresh: true })
    // Wait for any sibling parallel searches from reviews.list that started before the first 403 to settle
    await new Promise((r) => setTimeout(r, 30))
    const searchCountAfterLimit = srv.log.filter((x) => x.path === '/search/issues').length
    const runsCountBefore = srv.log.filter((x) => x.path === '/repos/o/r/actions/runs').length

    // Pipelines request for same host IS sent
    await handlers.git({ op: 'pipelines', repo, args: { all: true } })
    const runsCountAfter = srv.log.filter((x) => x.path === '/repos/o/r/actions/runs').length
    assert(runsCountAfter > runsCountBefore, 'pipelines request should be sent during search-only hold')

    // Following search is NOT sent
    await handlers['reviews.moreMerged']({ repo, page: 2 })
    const searchCountAfter = srv.log.filter((x) => x.path === '/search/issues').length
    assert(searchCountAfter === searchCountAfterLimit, `search sent ${searchCountAfter - searchCountAfterLimit} requests during search hold`)
  } finally {
    await mod._test.stop()
    await srv.close()
  }
})

// (e) restart during a hold
await check('3.6e restart during a hold', async () => {
  let t = T0
  let limitNext = true
  const srv = await startServer((rq, rs, u, send) => {
    const p = u.pathname.replace(/^\/api\/v4/, '')
    if (limitNext) return send(429, 'Retry later', { 'retry-after': '120' })
    if (p === '/user') return send(200, { username: 'me' })
    if (/\/pipelines$/.test(p)) return send(200, [])
    send(200, [])
  })
  const host = `127.0.0.1:${srv.port}`
  const repo = makeRepo('gl-e', `http://${host}/group/proj.git`)
  setCredHost(`http://${host}`)
  process.env.GITX_API_KIND = 'gitlab'
  process.env.GITX_API_BASE = `http://${host}/api/v4`
  const storage = new Map()

  const w1 = await startWorker({ storage, clock: () => t })
  try {
    await w1.handlers.git({ op: 'pipelines', repo, args: { all: true } }).catch(() => {})
  } finally {
    await w1.mod._test.stop()
  }

  // Restart while hold is still active (t + 30s < t + 120s)
  limitNext = false
  t += 30_000
  const beforeRestart = srv.requests
  const w2 = await startWorker({ storage, clock: () => t })
  try {
    let err = null
    try {
      await w2.handlers.git({ op: 'pipelines', repo, args: { all: true } })
    } catch (e) {
      err = e
    }
    assert(err && err.message.includes(host), `expected hold error after restart: ${err?.message}`)
    assert(srv.requests === beforeRestart, `sent ${srv.requests - beforeRestart} requests during restored hold`)
  } finally {
    await w2.mod._test.stop()
  }

  // Restart after stored hold end is in the past
  t += 100_000
  const w3 = await startWorker({ storage, clock: () => t })
  try {
    const out = await w3.handlers.git({ op: 'pipelines', repo, args: { all: true } })
    assert(Array.isArray(out.items), 'pipelines succeeded after expired stored hold')
    assert(srv.requests > beforeRestart, 'requests should be sent when stored hold is in the past')
  } finally {
    await w3.mod._test.stop()
    await srv.close()
  }
})

// (f) no more than four
await check('3.6f no more than four', async () => {
  let t = T0
  const pipes = Array.from({ length: 25 }, (_, i) => ({
    id: 2000 - i,
    status: i < 2 ? 'running' : 'success',
    ref: 'main',
    sha: `sha${i}`,
    source: 'push',
    created_at: new Date(t - i * 60_000).toISOString(),
    updated_at: new Date(t - i * 60_000).toISOString(),
    web_url: `http://x/p/${2000 - i}`
  }))
  const mrs = Array.from({ length: 12 }, (_, i) => ({
    iid: i + 1,
    project_id: 5,
    title: `MR ${i + 1}`,
    author: { username: 'me' },
    state: 'opened',
    web_url: `http://x/group/proj/-/merge_requests/${i + 1}`,
    references: { full: `group/proj!${i + 1}` },
    source_branch: `b${i + 1}`,
    target_branch: 'main',
    updated_at: new Date(t - i * 1000).toISOString(),
    reviewers: [],
    assignees: [],
    head_pipeline: { status: 'success' }
  }))
  const srv = await startServer((rq, rs, u, send) => {
    setTimeout(() => {
      const p = u.pathname.replace(/^\/api\/v4/, '')
      if (p === '/user') return send(200, { username: 'me' })
      if (/\/pipelines$/.test(p)) return send(200, pipes)
      if (/\/pipelines\/\d+$/.test(p)) return send(200, { ...pipes[0], user: { username: 'me', name: 'Me' }, duration: 10 })
      if (/\/pipelines\/\d+\/jobs$/.test(p)) return send(200, [{ id: 1, stage: 'test', name: 'test', status: 'success' }])
      if (/\/repository\/commits\//.test(p)) return send(200, { title: 'Commit' })
      if (/\/merge_requests$/.test(p)) return send(200, mrs)
      if (/\/merge_requests\/\d+$/.test(p)) return send(200, mrs[0])
      if (/\/approvals$/.test(p)) return send(200, { approvals_required: 0, approved_by: [], user_has_approved: false })
      if (/^\/projects\/[^/]+$/.test(p)) return send(200, { id: 5, permissions: { project_access: { access_level: 30 } } })
      if (/protected_branches/.test(p)) return send(200, [])
      send(404, { message: 'no route ' + p })
    }, 100)
  })
  const host = `127.0.0.1:${srv.port}`
  const repo = makeRepo('gl-f', `http://${host}/group/proj.git`)
  setCredHost(`http://${host}`)
  for (const m of mrs) m.web_url = `http://${host}/group/proj/-/merge_requests/${m.iid}`
  process.env.GITX_API_KIND = 'gitlab'
  process.env.GITX_API_BASE = `http://${host}/api/v4`
  const { mod, handlers } = await startWorker({ clock: () => t })
  try {
    srv.resetCounts()
    await handlers.git({ op: 'pipelines', repo, args: { all: true } })
    assert(srv.requests > 4 && srv.maxOpen <= 4, `pipelines maxOpen=${srv.maxOpen}, requests=${srv.requests}`)

    srv.resetCounts()
    await handlers['reviews.list']({ repo, fresh: true })
    assert(srv.requests > 4 && srv.maxOpen <= 4, `inbox maxOpen=${srv.maxOpen}, requests=${srv.requests}`)
  } finally {
    await mod._test.stop()
    await srv.close()
  }
})

// (g) action during a busy refresh
await check('3.6g action during a busy refresh', async () => {
  let t = T0
  const mrs = Array.from({ length: 12 }, (_, i) => ({
    iid: i + 1,
    project_id: 5,
    title: `MR ${i + 1}`,
    author: { username: 'ann' },
    state: 'opened',
    web_url: '',
    references: { full: `group/proj!${i + 1}` },
    source_branch: `b${i + 1}`,
    target_branch: 'main',
    updated_at: new Date(t - i * 1000).toISOString(),
    reviewers: [{ username: 'me' }],
    assignees: [],
    head_pipeline: { status: 'success' }
  }))
  const held = []
  let holdApprovals = false
  let waitFour = null
  const afterReleaseOrder = []
  let recordingAfterRelease = false

  const srv = await startServer((rq, rs, u, send) => {
    const p = u.pathname.replace(/^\/api\/v4/, '')
    if (recordingAfterRelease) afterReleaseOrder.push(`${rq.method} ${p}`)
    if (p === '/user') return send(200, { username: 'me' })
    if (/\/merge_requests$/.test(p)) return send(200, mrs)
    if (rq.method === 'POST' && /\/approve$/.test(p)) return send(200, { approved: true })
    if (holdApprovals && (/\/approvals$/.test(p) || /\/merge_requests\/\d+$/.test(p))) {
      held.push(() => {
        if (/\/approvals$/.test(p)) send(200, { approvals_required: 0, approved_by: [], user_has_approved: false })
        else send(200, mrs[0])
      })
      if (held.length === 4 && waitFour) {
        const fn = waitFour
        waitFour = null
        fn()
      }
      return
    }
    if (/\/approvals$/.test(p)) return send(200, { approvals_required: 0, approved_by: [], user_has_approved: false })
    if (/\/merge_requests\/\d+$/.test(p)) return send(200, mrs[0])
    if (/^\/projects\/[^/]+$/.test(p)) return send(200, { id: 5, permissions: { project_access: { access_level: 30 } } })
    if (/protected_branches/.test(p)) return send(200, [])
    send(200, {})
  })
  const host = `127.0.0.1:${srv.port}`
  const repo = makeRepo('gl-g', `http://${host}/group/proj.git`)
  setCredHost(`http://${host}`)
  for (const m of mrs) m.web_url = `http://${host}/group/proj/-/merge_requests/${m.iid}`
  process.env.GITX_API_KIND = 'gitlab'
  process.env.GITX_API_BASE = `http://${host}/api/v4`
  process.env.GITX_REVIEWS_POLL = '50'
  const { mod, handlers } = await startWorker({
    clock: () => t,
    withStatusBar: true,
    workspaces: [{ id: 'w', kind: 'folder', name: 'proj', path: repo, hostId: 'local' }]
  })
  delete process.env.GITX_REVIEWS_POLL
  try {
    // Wait until background reviews poll has 4 requests open and more queued
    holdApprovals = true
    await new Promise((resolve, reject) => {
      if (held.length >= 4) return resolve()
      waitFour = resolve
      setTimeout(() => reject(new Error(`timed out waiting for 4 held background requests (got ${held.length})`)), 5000).unref?.()
    })

    // Enqueue a user action (reviews.act approve) while 4 background requests are open and others are queued
    const item = { provider: 'gitlab', host, protocol: 'http', url: mrs[0].web_url, number: 1, projectId: 5 }
    const actP = handlers['reviews.act']({ ...item, action: 'approve' })
    await new Promise((r) => setTimeout(r, 30))

    // Release one slot: the user action must arrive at the server before queued background requests
    recordingAfterRelease = true
    holdApprovals = false
    held.shift()()
    await actP
    while (held.length) held.shift()()

    assert(
      afterReleaseOrder.length > 0 && afterReleaseOrder[0].startsWith('POST ') && afterReleaseOrder[0].endsWith('/approve'),
      `expected approve first after release, got: ${JSON.stringify(afterReleaseOrder.slice(0, 5))}`
    )
  } finally {
    holdApprovals = false
    while (held.length) held.shift()()
    await mod._test.stop()
    await srv.close()
  }
})

// (h) the answer that starts a hold stops the queue
await check('3.6h the answer that starts a hold stops the queue', async () => {
  let t = T0
  const held = []
  let holdInitial = true
  let waitFour = null
  const srv = await startServer((rq, rs, u, send) => {
    if (!holdInitial || held.length >= 4) return send(200, [])
    held.push((status) => {
      if (status === 429) send(429, 'Retry later', { 'retry-after': '60' })
      else send(200, [])
    })
    if (held.length === 4 && waitFour) {
      const fn = waitFour
      waitFour = null
      fn()
    }
  })
  const host = `127.0.0.1:${srv.port}`
  const repo = makeRepo('gl-h', `http://${host}/group/proj.git`)
  setCredHost(`http://${host}`)
  process.env.GITX_API_KIND = 'gitlab'
  process.env.GITX_API_BASE = `http://${host}/api/v4`
  const { mod, handlers } = await startWorker({ clock: () => t })
  try {
    // Send 10 concurrent pipeline list requests: 4 open at server, 6 queued
    const calls = Array.from({ length: 10 }, () =>
      handlers.git({ op: 'pipelines', repo, args: { all: true, light: true } })
    )
    await new Promise((resolve, reject) => {
      if (held.length >= 4) return resolve()
      waitFour = resolve
      setTimeout(() => reject(new Error(`timed out waiting for 4 open requests (got ${held.length})`)), 5000).unref?.()
    })
    await new Promise((r) => setTimeout(r, 30))
    assert(srv.requests === 4, `expected 4 open before answer, got ${srv.requests}`)

    // First open one answers 429; other 3 answer 200; any leaked queued request answers immediately so test fails fast
    holdInitial = false
    held[0](429)
    held[1](200)
    held[2](200)
    held[3](200)

    const settled = await Promise.allSettled(calls)
    assert(srv.requests === 4, `none of the 6 queued should reach server, got ${srv.requests} total requests`)
    const rejected = settled.filter((s) => s.status === 'rejected')
    assert(rejected.length === 7, `expected 7 rejections (1 limit + 6 queued), got ${rejected.length}`)
  } finally {
    while (held.length) {
      try {
        held.shift()(200)
      } catch {}
    }
    await mod._test.stop()
    await srv.close()
  }
})

// ---------- Task 3.7: gh and glab CLI through the gate ----------

const FAKE_CLI = path.join(ROOT, 'fake-forge-cli.mjs')
function clearCreds() {
  fs.writeFileSync(gcfg, '[user]\n\tname = T\n\temail = t@example.test\n[init]\n\tdefaultBranch = main\n')
}
function readCliEvents(file) {
  if (!fs.existsSync(file)) return []
  return fs
    .readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l))
    .filter((x) => !Array.isArray(x) && (x.event === 'start' || x.event === 'end'))
}
function readCliLines(file) {
  if (!fs.existsSync(file)) return []
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean)
}

function setupCliEnv({ kind, url, logFile, delay = '', limit = '' }) {
  clearCreds()
  delete process.env.GITX_API_BASE
  process.env.GITX_API_KIND = kind
  process.env.GIT_CONTROL_GH_BIN = FAKE_CLI
  process.env.GIT_CONTROL_GLAB_BIN = FAKE_CLI
  process.env.FAKE_FORGE_KIND = kind
  process.env.FAKE_FORGE_URL = url
  process.env.FAKE_FORGE_CLI_LOG = logFile
  if (delay) process.env.FAKE_FORGE_CLI_DELAY = String(delay)
  else delete process.env.FAKE_FORGE_CLI_DELAY
  if (limit) process.env.FAKE_FORGE_CLI_LIMIT = String(limit)
  else delete process.env.FAKE_FORGE_CLI_LIMIT
}
function clearCliEnv() {
  delete process.env.GIT_CONTROL_GH_BIN
  delete process.env.GIT_CONTROL_GLAB_BIN
  delete process.env.FAKE_FORGE_KIND
  delete process.env.FAKE_FORGE_URL
  delete process.env.FAKE_FORGE_CLI_LOG
  delete process.env.FAKE_FORGE_CLI_DELAY
  delete process.env.FAKE_FORGE_CLI_LIMIT
}

// (i) hold stops the tools
await check('3.7i hold stops the tools', async () => {
  let t = T0
  let limitNext = false
  const srv = await startServer((rq, rs, u, send) => {
    if (limitNext) return send(403, 'API rate limit exceeded')
    if (u.pathname === '/user') return send(200, { login: 'me' })
    if (u.pathname === '/repos/o/r/actions/runs') return send(200, { workflow_runs: [] })
    if (u.pathname === '/repos/o/r/pulls/1') {
      if (rq.headers.accept === 'application/vnd.github.diff') return send(200, 'diff --git a/a b/a\n')
      return send(200, { number: 1, title: 'PR 1', body: 'hi', state: 'open', head: { ref: 'feat', sha: 'abc' }, base: { ref: 'main' }, requested_reviewers: [] })
    }
    if (u.pathname === '/repos/o/r/pulls/1/reviews') return send(200, [])
    if (u.pathname === '/repos/o/r/actions/jobs/10/logs') return send(200, 'log line\n')
    send(200, [])
  })
  const repo = makeRepo('gh-cli-i', 'https://github.com/o/r.git')
  const cliLog = path.join(W, 'cli-i.log')
  setupCliEnv({ kind: 'github', url: `http://127.0.0.1:${srv.port}`, logFile: cliLog })
  const { mod, handlers } = await startWorker({ clock: () => t })
  try {
    // Prime cliSignedIn while unheld via pipelines (does not populate ghSearchCache)
    await handlers.git({ op: 'pipelines', repo, args: { all: true } })
    // Trigger a host hold via pipelines hitting a CLI limit answer
    limitNext = true
    await handlers.git({ op: 'pipelines', repo, args: { all: true } }).catch(() => {})
    limitNext = false
    const linesBefore = readCliLines(cliLog).length

    const item = { provider: 'github', host: 'github.com', protocol: 'https', url: 'https://github.com/o/r/pull/1', number: 1, repo: 'o/r' }

    const listed = await handlers['reviews.list']({ repo, fresh: true })
    assert(listed.items.filter((x) => x.host === 'github.com').length === 0, 'reviews.list must have no github.com items during hold')
    assert(listed.errors.some((e) => e.includes('github.com') && /wait|resume/i.test(e)), `reviews.list error: ${JSON.stringify(listed.errors)}`)
    assert(readCliLines(cliLog).length === linesBefore, `reviews.list started a tool during hold (${readCliLines(cliLog).length - linesBefore} new lines)`)

    for (const [label, fn] of [
      ['reviews.act', () => handlers['reviews.act']({ ...item, action: 'approve' })],
      ['reviews.detail', () => handlers['reviews.detail'](item)],
      ['reviews.diff', () => handlers['reviews.diff'](item)],
      ['jobLog', () => handlers.git({ op: 'jobLog', repo, args: { id: 10 } })]
    ]) {
      let err = null
      try {
        await fn()
      } catch (e) {
        err = e
      }
      assert(err && err.message.includes('github.com') && /wait|resume/i.test(err.message), `${label} error: ${err?.message}`)
      assert(readCliLines(cliLog).length === linesBefore, `${label} started a tool during hold (${readCliLines(cliLog).length - linesBefore} new lines)`)
    }
  } finally {
    clearCliEnv()
    await mod._test.stop()
    await srv.close()
  }
})

// (j) a tool's limit answer starts a hold
await check('3.7j a tool limit answer starts a hold', async () => {
  let t = T0
  const srv = await startServer((rq, rs, u, send) => {
    if (u.pathname === '/user') return send(200, { login: 'me' })
    if (u.pathname === '/search/issues') return send(200, { items: [] })
    if (u.pathname === '/repos/o/r/actions/runs') return send(200, { workflow_runs: [] })
    send(200, [])
  })
  const repo = makeRepo('gh-cli-j', 'https://github.com/o/r.git')
  const cliLog = path.join(W, 'cli-j.log')
  setupCliEnv({ kind: 'github', url: `http://127.0.0.1:${srv.port}`, logFile: cliLog, limit: '1' })
  const { mod, handlers } = await startWorker({ clock: () => t })
  try {
    await handlers['reviews.list']({ repo, fresh: true })
    await new Promise((r) => setTimeout(r, 30))
    const linesAfterLimit = readCliLines(cliLog).length

    // 30s later (inside 60s hold): next call starts no tool
    t += 30_000
    let err = null
    try {
      await handlers.git({ op: 'pipelines', repo, args: { all: true } })
    } catch (e) {
      err = e
    }
    assert(err && /wait|resume/i.test(err.message), `expected hold error at +30s, got ${err?.message}`)
    assert(readCliLines(cliLog).length === linesAfterLimit, 'no tool should start during 60s hold')

    // Past 60s hold: hold has lifted and the tool is started again
    t += 35_000
    await handlers.git({ op: 'pipelines', repo, args: { all: true } }).catch(() => {})
    assert(readCliLines(cliLog).length > linesAfterLimit, 'tool should start again after 60s hold ends')
  } finally {
    clearCliEnv()
    await mod._test.stop()
    await srv.close()
  }
})

// (k) four tools at once
await check('3.7k four tools at once', async () => {
  let t = T0
  const prs = Array.from({ length: 12 }, (_, i) => ({
    html_url: `https://github.com/o/r/pull/${i + 1}`,
    number: i + 1,
    title: `PR ${i + 1}`,
    repository_url: 'https://api.github.com/repos/o/r',
    user: { login: 'ann' },
    updated_at: new Date(t - i * 1000).toISOString(),
    state: 'open',
    pull_request: {}
  }))
  const srv = await startServer((rq, rs, u, send) => {
    if (u.pathname === '/user') return send(200, { login: 'me' })
    if (u.pathname === '/search/issues') return send(200, { items: prs })
    if (/^\/repos\/o\/r\/pulls\/\d+$/.test(u.pathname)) return send(200, { number: 1, title: 'PR', statusCheckRollup: [], requested_reviewers: [] })
    if (/\/reviews$/.test(u.pathname)) return send(200, [])
    if (u.pathname === '/repos/o/r') return send(200, { permissions: { push: true } })
    send(200, [])
  })
  const repo = makeRepo('gh-cli-k', 'https://github.com/o/r.git')
  const cliLog = path.join(W, 'cli-k.log')
  setupCliEnv({ kind: 'github', url: `http://127.0.0.1:${srv.port}`, logFile: cliLog, delay: 100 })
  const { mod, handlers } = await startWorker({ clock: () => t })
  try {
    const out = await handlers['reviews.list']({ repo, fresh: true })
    assert(out.items.length === 12, `expected 12 items, got ${out.items.length}`)
    const events = readCliEvents(cliLog).filter((e) => e.args[0] !== '--version')
    let alive = 0
    let maxAlive = 0
    let starts = 0
    for (const e of events) {
      assert(typeof e.at === 'number', 'event must have timestamp')
      if (e.event === 'start') {
        starts++
        alive++
        if (alive > maxAlive) maxAlive = alive
      } else {
        alive--
      }
    }
    assert(starts > 4, `expected >4 tool starts, got ${starts}`)
    assert(maxAlive <= 4, `max concurrent tools expected <=4, got ${maxAlive}`)
  } finally {
    clearCliEnv()
    await mod._test.stop()
    await srv.close()
  }
})

// (l) search scope
await check('3.7l search scope', async () => {
  let t = T0
  const srv = await startServer((rq, rs, u, send) => {
    if (u.pathname === '/user') return send(200, { login: 'me' })
    if (u.pathname === '/repos/o/r/actions/runs') return send(200, { workflow_runs: [] })
    send(200, [])
  })
  const repo = makeRepo('gh-cli-l', 'https://github.com/o/r.git')
  const cliLog = path.join(W, 'cli-l.log')
  setupCliEnv({ kind: 'github', url: `http://127.0.0.1:${srv.port}`, logFile: cliLog, limit: 'search' })
  const { mod, handlers } = await startWorker({ clock: () => t })
  try {
    // gh search prs hits limit -> search-only hold
    await handlers['reviews.list']({ repo, fresh: true })
    await new Promise((r) => setTimeout(r, 30))

    // Following gh api call (pipelines) still starts and succeeds
    const apiStartsBefore = readCliEvents(cliLog).filter((e) => e.event === 'start' && e.args[0] === 'api').length
    const out = await handlers.git({ op: 'pipelines', repo, args: { all: true } })
    const apiStartsAfter = readCliEvents(cliLog).filter((e) => e.event === 'start' && e.args[0] === 'api').length
    assert(Array.isArray(out.items) && apiStartsAfter > apiStartsBefore, 'gh api should still run during search-only hold')

    // Following gh search does not start
    const searchStartsBefore = readCliEvents(cliLog).filter((e) => e.event === 'start' && e.args[0] === 'search').length
    await handlers['reviews.moreMerged']({ repo, page: 2 })
    const searchStartsAfter = readCliEvents(cliLog).filter((e) => e.event === 'start' && e.args[0] === 'search').length
    assert(searchStartsAfter === searchStartsBefore, 'gh search should be held during search-only hold')
  } finally {
    clearCliEnv()
    await mod._test.stop()
    await srv.close()
  }
})

// (m) the answer that starts a hold stops the queue
await check('3.7m the answer that starts a hold stops the queue', async () => {
  let t = T0
  const held = []
  let holdInitial = false
  let waitFour = null
  const srv = await startServer((rq, rs, u, send) => {
    if (!holdInitial || held.length >= 4) return send(200, { workflow_runs: [] })
    held.push((status) => {
      if (status === 403) send(403, 'API rate limit exceeded')
      else send(200, { workflow_runs: [] })
    })
    if (held.length === 4 && waitFour) {
      const fn = waitFour
      waitFour = null
      fn()
    }
  })
  const repo = makeRepo('gh-cli-m', 'https://github.com/o/r.git')
  const cliLog = path.join(W, 'cli-m.log')
  setupCliEnv({ kind: 'github', url: `http://127.0.0.1:${srv.port}`, logFile: cliLog })
  const { mod, handlers } = await startWorker({ clock: () => t })
  try {
    // Prime cliSignedIn first so auth status does not occupy a slot
    await handlers.git({ op: 'pipelines', repo, args: { all: true, light: true } })
    const apiStartsBefore = readCliEvents(cliLog).filter((e) => e.event === 'start' && e.args[0] === 'api').length

    holdInitial = true
    const calls = Array.from({ length: 7 }, () =>
      handlers.git({ op: 'pipelines', repo, args: { all: true, light: true } })
    )
    await new Promise((resolve, reject) => {
      if (held.length >= 4) return resolve()
      waitFour = resolve
      setTimeout(() => reject(new Error(`timed out waiting for 4 running tools (got ${held.length})`)), 5000).unref?.()
    })
    await new Promise((r) => setTimeout(r, 30))

    // Answer the first running tool with 403 while the other 3 are still running, then finish the other 3
    holdInitial = false
    held[0](403)
    await Promise.race(calls.map((p) => p.catch(() => {})))
    held[1](200)
    held[2](200)
    held[3](200)

    const settled = await Promise.allSettled(calls)
    const apiStartsAfter = readCliEvents(cliLog).filter((e) => e.event === 'start' && e.args[0] === 'api').length
    assert(apiStartsAfter - apiStartsBefore === 4, `expected 4 tool starts (none of 3 queued), got ${apiStartsAfter - apiStartsBefore}`)
    const rejected = settled.filter((s) => s.status === 'rejected')
    assert(rejected.length === 4, `expected 4 rejections (1 limit + 3 queued), got ${rejected.length}`)
  } finally {
    holdInitial = false
    while (held.length) {
      try {
        held.shift()(200)
      } catch {}
    }
    clearCliEnv()
    await mod._test.stop()
    await srv.close()
  }
})

// K5: forgeApi records a limit identified by status/headers as soon as headers arrive, even if body stalls/fails
await check('K5 forgeApi records limit from headers when body fails', async () => {
  let t = T0
  let firstReq = true
  const srv = await startServer((rq, rs, u, send) => {
    if (firstReq) {
      firstReq = false
      rs.writeHead(429, { 'Content-Type': 'text/plain', 'Retry-After': '60', 'Content-Length': '500' })
      rs.flushHeaders()
      setTimeout(() => rs.destroy(), 20)
      return
    }
    send(200, [])
  })
  const host = `127.0.0.1:${srv.port}`
  const repo = makeRepo('gl-k5', `http://${host}/group/proj.git`)
  setCredHost(`http://${host}`)
  process.env.GITX_API_KIND = 'gitlab'
  process.env.GITX_API_BASE = `http://${host}/api/v4`
  const { mod, handlers } = await startWorker({ clock: () => t })
  try {
    await handlers.git({ op: 'pipelines', repo, args: { all: true, light: true } }).catch(() => {})
    const countAfterFirst = srv.requests

    let err = null
    try {
      await handlers.git({ op: 'pipelines', repo, args: { all: true, light: true } })
    } catch (e) {
      err = e
    }
    assert(srv.requests === countAfterFirst, `expected 0 requests during hold after truncated 429, got ${srv.requests - countAfterFirst}`)
    assert(err && /asked Git Control to wait/i.test(err.message), `expected HoldError message, got ${err?.message}`)
  } finally {
    await mod._test.stop()
    await srv.close()
  }
})

// K6: forgeCli limit reaches caller as HoldError message with no raw tool output
await check('K6 forgeCli limit returns HoldError without tool output', async () => {
  let t = T0
  let limitNext = false
  const srv = await startServer((rq, rs, u, send) => {
    if (limitNext) return send(403, 'API rate limit exceeded RAW_SERVER_BODY_MARKER')
    send(200, { workflow_runs: [] })
  })
  const repo = makeRepo('gh-k6', 'https://github.com/o/r.git')
  const cliLog = path.join(W, 'cli-k6.log')
  setupCliEnv({ kind: 'github', url: `http://127.0.0.1:${srv.port}`, logFile: cliLog })
  const { mod, handlers } = await startWorker({ clock: () => t })
  try {
    await handlers.git({ op: 'pipelines', repo, args: { all: true } })
    limitNext = true
    let err = null
    try {
      await handlers.git({ op: 'pipelines', repo, args: { all: true } })
    } catch (e) {
      err = e
    }
    assert(err, 'expected rejection on CLI limit')
    assert(
      err.message.includes('github.com asked Git Control to wait. Requests resume at '),
      `expected HoldError message, got: ${err.message}`
    )
    assert(!err.message.includes('RAW_SERVER_BODY_MARKER'), `raw tool output leaked into error: ${err.message}`)
  } finally {
    clearCliEnv()
    await mod._test.stop()
    await srv.close()
  }
})

// K3: restart during hold with CLI sign-in resolves with holds and errors (not signedIn: false) and does not cache refusal
await check('K3 restart during hold with CLI sign-in reports hold and recovers', async () => {
  let t = T0
  const srv = await startServer((rq, rs, u, send) => {
    if (u.pathname === '/user') return send(200, { login: 'me' })
    if (u.pathname === '/search/issues') return send(200, { items: [] })
    send(200, [])
  })
  const repo = makeRepo('gh-k3', 'https://github.com/o/r.git')
  const cliLog = path.join(W, 'cli-k3.log')
  setupCliEnv({ kind: 'github', url: `http://127.0.0.1:${srv.port}`, logFile: cliLog })
  const storage = new Map([
    ['holds', { 'github.com': { until: t + 30_000, step: 0, searchUntil: 0, searchStep: 0 } }]
  ])
  const { mod, handlers } = await startWorker({ storage, clock: () => t })
  try {
    const res = await handlers['reviews.list']({ repo, fresh: true })
    const authCallsDuringHold = readCliEvents(cliLog).filter((e) => e.event === 'start' && e.args[0] === 'auth').length
    assert(authCallsDuringHold === 0, `auth status must not run during hold, ran ${authCallsDuringHold} times`)
    const ghHold = res.providers.find((p) => p.host === 'github.com')
    assert(ghHold && ghHold.signedIn === true && ghHold.via === 'gh', `expected signedIn via gh during hold, got ${JSON.stringify(ghHold)}`)
    assert(
      Array.isArray(res.holds) && res.holds.some((h) => h.host === 'github.com' && h.until === t + 30_000),
      `expected github.com hold in res.holds, got ${JSON.stringify(res.holds)}`
    )
    assert(
      Array.isArray(res.errors) && res.errors.some((e) => e.includes('github.com') && /asked Git Control to wait/i.test(e)),
      `expected hold message in res.errors, got ${JSON.stringify(res.errors)}`
    )

    // Advance past the 30s hold (still inside the 60s slow TTL): must NOT have cached false
    t += 35_000
    const after = await handlers['reviews.list']({ repo, fresh: true })
    const gh = after.providers.find((p) => p.host === 'github.com')
    assert(gh && gh.signedIn === true && gh.via === 'gh', `expected signedIn via gh after hold ended, got ${JSON.stringify(gh)}`)
    assert(Array.isArray(after.holds) && after.holds.length === 0, `expected no holds after hold ended, got ${JSON.stringify(after.holds)}`)
  } finally {
    clearCliEnv()
    await mod._test.stop()
    await srv.close()
  }
})

// K4: bitbucketInbox soft retry rejects HoldError immediately with no 800ms sleep
await check('K4 bitbucketInbox rejects HoldError without 800ms retry sleep', async () => {
  let t = T0
  const srv = await startServer((rq, rs, u, send) => {
    send(200, { values: [] })
  })
  const repos = Array.from({ length: 10 }, (_, i) => makeRepo(`bb-k4-${i}`, `https://bitbucket.org/ws/repo${i}.git`))
  const workspaces = repos.map((p, i) => ({ id: `bb-${i}`, kind: 'folder', name: `repo${i}`, path: p, hostId: 'local' }))
  setCredHost('https://bitbucket.org')
  delete process.env.GITX_BB_RETRY
  process.env.GITX_API_KIND = 'bitbucket'
  process.env.GITX_API_BASE = `http://127.0.0.1:${srv.port}/2.0`
  const storage = new Map([
    ['holds', { 'bitbucket.org': { until: t + 60_000, step: 0, searchUntil: 0, searchStep: 0 } }]
  ])
  const { mod, handlers } = await startWorker({ storage, clock: () => t, workspaces, withStatusBar: true })
  try {
    const startMs = Date.now()
    const out = await handlers['reviews.list']({ repo: repos[0], fresh: true })
    const elapsed = Date.now() - startMs
    assert(srv.requests === 0, `expected 0 server requests during hold, got ${srv.requests}`)
    assert(out.errors.some((e) => e.includes('bitbucket.org') && /asked Git Control to wait/i.test(e)), `expected hold error: ${JSON.stringify(out.errors)}`)
    assert(elapsed < 700, `bitbucketInbox slept on HoldError (${elapsed} ms for 10 repos)`)
  } finally {
    await mod._test.stop()
    await srv.close()
  }
})

// K1: a background BudgetError in listShared is not served to the user
await check('K1 background BudgetError is not served to user via listShared', async () => {
  let t = T0
  const srv = await startServer((rq, rs, u, send) => {
    const p = u.pathname.replace(/^\/2\.0/, '')
    if (p === '/user') return send(200, { uuid: '{u1}', username: 'me', nickname: 'me' })
    if (/\/pullrequests$/.test(p)) {
      return send(200, {
        values: [
          {
            id: 21,
            title: 'BB PR 21',
            state: 'OPEN',
            links: { html: { href: 'https://bitbucket.org/ws/app/pull-requests/21' } },
            author: { uuid: '{u2}', username: 'ann', nickname: 'ann' },
            source: { branch: { name: 'feat' }, commit: { hash: 'abc' } },
            destination: { branch: { name: 'main' } },
            updated_on: new Date(t).toISOString(),
            created_on: new Date(t).toISOString(),
            reviewers: [{ uuid: '{u1}', username: 'me' }],
            participants: []
          }
        ]
      })
    }
    if (/\/statuses$/.test(p)) return send(200, { values: [] })
    send(200, { values: [] })
  })
  const repo = makeRepo('bb-k1', 'https://bitbucket.org/ws/app.git')
  setCredHost('https://bitbucket.org')
  process.env.GITX_API_KIND = 'bitbucket'
  process.env.GITX_API_BASE = `http://127.0.0.1:${srv.port}/2.0`
  const curMin = Math.floor(t / 60_000)
  // 691 + 9 (unflushed pad on load) = 700 -> background calls are at hourly limit
  const storage = new Map([['bb.count', { 'local|bitbucket.org': { [curMin]: 691 } }]])

  // Schedule pollReviews at 50ms, then remove GITX_REVIEWS_POLL so listShared keeps its 45s TTL
  process.env.GITX_REVIEWS_POLL = '50'
  const { mod, handlers } = await startWorker({
    storage,
    clock: () => t,
    withStatusBar: true,
    workspaces: [{ id: 'bb-1', kind: 'folder', name: 'app', path: repo, hostId: 'local' }]
  })
  delete process.env.GITX_REVIEWS_POLL
  try {
    // Wait for the background pollReviews to run and hit BudgetError
    await new Promise((r) => setTimeout(r, 200))
    assert(srv.requests === 0, `background poll at 700 must send 0 requests, sent ${srv.requests}`)

    // User opens MR / PR list with no repository selected (same listShared key as pollReviews)
    const userRes = await handlers['reviews.list']({})
    assert(srv.requests > 0, 'user reviews.list must send requests instead of reusing background refusal')
    assert(
      !userRes.errors.some((e) => /Background request allowance/i.test(e)),
      `user got background BudgetError: ${JSON.stringify(userRes.errors)}`
    )
    assert(userRes.items.some((x) => x.number === 21), `user should see PR 21: ${JSON.stringify(userRes)}`)
  } finally {
    delete process.env.GITX_REVIEWS_POLL
    await mod._test.stop()
    await srv.close()
  }
})

// K8: a person's action does not wait behind a background-queued auth status in slow
await check('K8 person action does not wait behind background-queued auth status', async () => {
  let t = T0
  const held = []
  let holdPipes = false
  let holdDetail = false
  let waitFour = null
  const orderAfterRelease = []
  let recordRelease = false

  const srv = await startServer((rq, rs, u, send) => {
    if (recordRelease) orderAfterRelease.push(`${rq.method} ${u.pathname}`)
    if (holdPipes && u.pathname === '/repos/o/r/actions/runs') {
      held.push(() => send(200, { workflow_runs: [] }))
      if (held.length === 4 && waitFour) {
        const fn = waitFour
        waitFour = null
        fn()
      }
      return
    }
    if (holdDetail && u.pathname === '/repos/o/r/pulls/1') {
      held.push(() => send(200, { number: 1, title: 'PR 1', body: '', state: 'open', head: { ref: 'f', sha: 'a' }, base: { ref: 'main' }, requested_reviewers: [] }))
      return
    }
    if (u.pathname === '/repos/o/r/actions/runs') return send(200, { workflow_runs: [] })
    if (u.pathname === '/repos/o/r/pulls/1') return send(200, { number: 1, title: 'PR 1', body: '', state: 'open', head: { ref: 'f', sha: 'a' }, base: { ref: 'main' }, requested_reviewers: [] })
    if (u.pathname === '/repos/o/r/pulls/1/reviews') return send(200, [])
    if (u.pathname === '/user') return send(200, { login: 'me' })
    if (u.pathname === '/search/issues') return send(200, { items: [] })
    send(200, [])
  })
  const repo = makeRepo('gh-k8', 'https://github.com/o/r.git')
  const cliLog = path.join(W, 'cli-k8.log')
  setupCliEnv({ kind: 'github', url: `http://127.0.0.1:${srv.port}`, logFile: cliLog })
  // Also allow a saved Git login so a second user request with via:'git' can enter userQueue directly without cliSignedIn
  setCredHost('https://github.com')
  process.env.GITX_API_BASE = `http://127.0.0.1:${srv.port}`
  process.env.GITX_REVIEWS_POLL = '120'
  const { mod, handlers } = await startWorker({
    clock: () => t,
    withStatusBar: true,
    workspaces: [{ id: 'gh-k8', kind: 'folder', name: 'r', path: repo, hostId: 'local' }]
  })
  delete process.env.GITX_REVIEWS_POLL
  try {
    // Prime cliSignedIn at T0 before pollReviews fires at 50ms
    await handlers.git({ op: 'pipelines', repo, args: { all: true, light: true } })
    holdPipes = true
    const blockers = Array.from({ length: 4 }, () =>
      handlers.git({ op: 'pipelines', repo, args: { all: true, light: true } })
    )
    await new Promise((resolve, reject) => {
      if (held.length >= 4) return resolve()
      waitFour = resolve
      setTimeout(() => reject(new Error(`timed out waiting for 4 held pipelines (got ${held.length})`)), 5000).unref?.()
    })

    // Expire slow('auth|github|github.com') so background pollReviews queues auth status in bgQueue
    const authBefore = readCliEvents(cliLog).filter((e) => e.event === 'start' && e.args[0] === 'auth').length
    t += 61_000
    // Wait for background pollReviews (at 50ms) to call cliSignedIn and queue auth status in bgQueue
    await new Promise((r) => setTimeout(r, 120))

    const item = { provider: 'github', host: 'github.com', protocol: 'https', url: 'https://github.com/o/r/pull/1', number: 1, repo: 'o/r' }
    // User 1 (CLI approve): must NOT join bgQueue's auth status; must enqueue its own auth status in userQueue
    const pCliAct = handlers['reviews.act']({ ...item, via: 'gh', action: 'approve' })
    await new Promise((r) => setTimeout(r, 30))
    // User 2 (via:'git' detail): skips cliSignedIn and goes directly into userQueue AFTER User 1
    const pGitDetail = handlers['reviews.detail']({ ...item, via: 'git' })
    await new Promise((r) => setTimeout(r, 30))

    // Release exactly ONE slot while holding GET /repos/o/r/pulls/1:
    // If User 1 started its own auth status in userQueue ahead of User 2, auth status runs and finishes before User 2 blocks the slot.
    // If User 1 joined bgQueue's auth status, User 2 takes the slot first and blocks it, so authDelta stays 0.
    recordRelease = true
    holdPipes = false
    holdDetail = true
    held.shift()()
    await new Promise((r) => setTimeout(r, 120))
    const authAfterOneSlot = readCliEvents(cliLog).filter((e) => e.event === 'start' && e.args[0] === 'auth').length

    holdDetail = false
    while (held.length) held.shift()()
    await Promise.allSettled([...blockers, pCliAct, pGitDetail])

    assert(
      authAfterOneSlot > authBefore,
      `user action waited behind background auth status: authDelta=${authAfterOneSlot - authBefore}, order=${JSON.stringify(orderAfterRelease.slice(0, 4))}`
    )
  } finally {
    holdPipes = false
    while (held.length) {
      try {
        held.shift()()
      } catch {}
    }
    clearCliEnv()
    delete process.env.GITX_REVIEWS_POLL
    await mod._test.stop()
    await srv.close()
  }
})

// K2: merge queue waits out HoldError until the hold ends instead of failing the queue
await check('K2 merge queue waits out HoldError and merges remaining items', async () => {
  let t = T0
  const mrs = {
    1: { state: 'opened', approved: false },
    2: { state: 'opened', approved: false }
  }
  const srv = await startServer((rq, rs, u, send) => {
    const p = u.pathname.replace(/^\/api\/v4/, '')
    let m
    if ((m = p.match(/^\/projects\/42\/merge_requests\/(\d+)\/approve$/)) && rq.method === 'POST') {
      mrs[m[1]].approved = true
      return send(200, { ok: true })
    }
    if ((m = p.match(/^\/projects\/42\/merge_requests\/(\d+)\/merge$/)) && rq.method === 'PUT') {
      mrs[m[1]].state = 'merged'
      return send(200, { state: 'merged' })
    }
    if ((m = p.match(/^\/projects\/42\/merge_requests\/(\d+)$/))) {
      const x = mrs[m[1]]
      return send(200, {
        iid: +m[1],
        project_id: 42,
        title: `MR ${m[1]}`,
        state: x.state,
        detailed_merge_status: 'mergeable',
        merge_status: 'can_be_merged',
        has_conflicts: false,
        draft: false,
        source_branch: `b${m[1]}`,
        target_branch: 'main',
        author: { username: 'ann' },
        reviewers: [],
        web_url: `http://127.0.0.1:${srv.port}/g/p/-/merge_requests/${m[1]}`
      })
    }
    if (/\/approvals$/.test(p)) return send(200, { approvals_required: 0, approved_by: [], user_has_approved: true })
    if (/\/notes$|\/commits$|\/discussions$/.test(p)) return send(200, [])
    if (/\/pipelines$/.test(p)) return send(200, [])
    send(200, {})
  })
  const host = `127.0.0.1:${srv.port}`
  setCredHost(`http://${host}`)
  process.env.GITX_API_KIND = 'gitlab'
  process.env.GITX_API_BASE = `http://${host}/api/v4`
  process.env.GITX_QUEUE_POLL = '30'
  const storage = new Map([
    ['holds', { [host]: { until: t + 30_000, step: 0, searchUntil: 0, searchStep: 0 } }]
  ])
  const { mod, handlers } = await startWorker({ storage, clock: () => t })
  try {
    const mk = (n) => ({
      provider: 'gitlab',
      host,
      protocol: 'http',
      repo: 'g/p',
      projectId: 42,
      number: n,
      title: `MR ${n}`,
      url: `http://${host}/g/p/-/merge_requests/${n}`,
      wantApprove: true
    })
    await handlers['reviews.queue']({ items: [mk(1), mk(2)], approve: true })
    await new Promise((r) => setTimeout(r, 100))

    const duringHold = await handlers['reviews.queueState']()
    assert(srv.requests === 0, `expected 0 requests during hold, got ${srv.requests}`)
    assert(
      !duringHold.jobs.some((j) => j.state === 'failed'),
      `merge queue failed during hold: ${JSON.stringify(duringHold.jobs)}`
    )

    // Advance clock past the 30s hold: both queued MRs should resume and merge
    t += 31_000
    const deadline = Date.now() + 3000
    let state
    while (Date.now() < deadline) {
      state = await handlers['reviews.queueState']()
      if (state.jobs.every((j) => j.state === 'merged' || j.state === 'failed')) break
      await new Promise((r) => setTimeout(r, 30))
    }
    assert(
      state.jobs.length === 2 && state.jobs.every((j) => j.state === 'merged'),
      `expected both jobs merged after hold lifted, got: ${JSON.stringify(state.jobs)}`
    )
  } finally {
    delete process.env.GITX_QUEUE_POLL
    await mod._test.stop()
    await srv.close()
  }
})

// ---------- K10: mutation-killing wiring checks ----------

function makePushedBranchRepo(name, remoteUrl) {
  const dir = makeRepo(name, remoteUrl)
  g(dir, 'checkout', '-qb', 'feat')
  fs.writeFileSync(path.join(dir, 'b.txt'), 'b\n')
  g(dir, 'add', '.')
  g(dir, 'commit', '-qm', 'feat commit')
  const head = g(dir, 'rev-parse', 'HEAD')
  const main = g(dir, 'rev-parse', 'main')
  g(dir, 'update-ref', 'refs/remotes/origin/main', main)
  g(dir, 'update-ref', 'refs/remotes/origin/feat', head)
  g(dir, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main')
  return dir
}

// K10.1: cliSignedIn auth status runs through the gate (waits when 4 calls are in flight)
await check('K10.1 cliSignedIn auth status waits in the gate behind 4 in-flight calls', async () => {
  let t = T0
  const held = []
  let holdPipes = false
  let waitFour = null
  const srv = await startServer((rq, rs, u, send) => {
    if (holdPipes && u.pathname === '/repos/o/r/actions/runs') {
      held.push(() => send(200, { workflow_runs: [] }))
      if (held.length === 4 && waitFour) {
        const fn = waitFour
        waitFour = null
        fn()
      }
      return
    }
    send(200, { workflow_runs: [] })
  })
  const repo = makeRepo('gh-k10-1', 'https://github.com/o/r.git')
  const cliLog = path.join(W, 'cli-k10-1.log')
  setupCliEnv({ kind: 'github', url: `http://127.0.0.1:${srv.port}`, logFile: cliLog })
  const { mod, handlers } = await startWorker({ clock: () => t })
  try {
    // Prime cliSignedIn at T0
    await handlers.git({ op: 'pipelines', repo, args: { all: true, light: true } })
    holdPipes = true
    const blockers = Array.from({ length: 4 }, () =>
      handlers.git({ op: 'pipelines', repo, args: { all: true, light: true } })
    )
    await new Promise((resolve, reject) => {
      if (held.length >= 4) return resolve()
      waitFour = resolve
      setTimeout(() => reject(new Error(`timed out waiting for 4 held calls (got ${held.length})`)), 5000).unref?.()
    })

    // Expire slow('auth|github|github.com') while 4 calls are in flight
    const authBefore = readCliEvents(cliLog).filter((e) => e.event === 'start' && e.args[0] === 'auth').length
    t += 61_000
    const fifth = handlers.git({ op: 'pipelines', repo, args: { all: true, light: true } })
    await new Promise((r) => setTimeout(r, 120))
    const authWhileFull = readCliEvents(cliLog).filter((e) => e.event === 'start' && e.args[0] === 'auth').length

    holdPipes = false
    while (held.length) held.shift()()
    await Promise.all([...blockers, fifth])
    const authAfterRelease = readCliEvents(cliLog).filter((e) => e.event === 'start' && e.args[0] === 'auth').length

    assert(authWhileFull === authBefore, `auth status ran outside the gate while 4 calls were in flight (delta=${authWhileFull - authBefore})`)
    assert(authAfterRelease > authBefore, 'auth status should run once a slot frees')
  } finally {
    holdPipes = false
    while (held.length) {
      try {
        held.shift()()
      } catch {}
    }
    clearCliEnv()
    await mod._test.stop()
    await srv.close()
  }
})

// K10.2: Bitbucket who and hourly arguments enforced end to end in forgeApi
await check('K10.2 Bitbucket hourly count enforced end to end in forgeApi', async () => {
  let t = T0
  const srv = await startServer((rq, rs, u, send) => {
    const p = u.pathname.replace(/^\/2\.0/, '')
    if (p === '/user') return send(200, { uuid: '{u1}', username: 'me', nickname: 'me' })
    if (/\/pullrequests/.test(p)) return send(200, { values: [] })
    send(200, { values: [] })
  })
  const repo = makeRepo('bb-k10-2', 'https://bitbucket.org/ws/app.git')
  setCredHost('https://bitbucket.org')
  process.env.GITX_API_KIND = 'bitbucket'
  process.env.GITX_API_BASE = `http://127.0.0.1:${srv.port}/2.0`
  const curMin = Math.floor(t / 60_000)
  // 690 + 9 (pad on load) = 699 -> exactly 1 background request allowed before 700 limit blocks the rest
  const storage = new Map([['bb.count', { 'local|bitbucket.org': { [curMin]: 690 } }]])
  process.env.GITX_REVIEWS_POLL = '50'
  const { mod, handlers } = await startWorker({
    storage,
    clock: () => t,
    withStatusBar: true,
    workspaces: [{ id: 'bb-k10-2', kind: 'folder', name: 'app', path: repo, hostId: 'local' }]
  })
  delete process.env.GITX_REVIEWS_POLL
  try {
    await new Promise((r) => setTimeout(r, 200))
    assert(srv.requests === 1, `expected exactly 1 background request before hitting 700 limit, got ${srv.requests}`)

    // User request is not blocked by the 700 background allowance
    const beforeUser = srv.requests
    await handlers['reviews.list']({ repo, fresh: true })
    assert(srv.requests > beforeUser, 'user request should still pass at 700 background count')
  } finally {
    delete process.env.GITX_REVIEWS_POLL
    await mod._test.stop()
    await srv.close()
  }
})

// K10.3: every Task 3.7 CLI call site obeys the gate (including githubCommitCi, mrCreate, reviewCi, reviewLineComment, gitlabGet, reviewAct)
await check('K10.3 every Task 3.7 CLI call site obeys the gate', async () => {
  let t = T0
  // Part A: GitHub CLI call sites
  {
    let limitApi = false
    let limitComment = false
    const srv = await startServer((rq, rs, u, send) => {
      if (limitApi) return send(403, 'API rate limit exceeded')
      if (limitComment && u.pathname.endsWith('/comments') && rq.method === 'POST') return send(403, 'API rate limit exceeded')
      if (u.pathname === '/user') return send(200, { login: 'me' })
      if (u.pathname === '/search/issues') {
        return send(200, {
          items: [
            {
              html_url: 'https://github.com/o/r/pull/1',
              number: 1,
              title: 'PR 1',
              repository_url: 'https://api.github.com/repos/o/r',
              user: { login: 'ann' },
              updated_at: new Date(t).toISOString(),
              state: 'open',
              pull_request: {}
            }
          ]
        })
      }
      if (u.pathname === '/repos/o/r/pulls/1') {
        if (rq.headers.accept === 'application/vnd.github.diff') return send(200, 'diff --git a/a.txt b/a.txt\n@@ -1 +1 @@\n-a\n+b\n')
        return send(200, { number: 1, title: 'PR 1', body: '', state: 'open', head: { ref: 'feat', sha: 'abc123' }, base: { ref: 'main' }, statusCheckRollup: [], requested_reviewers: [] })
      }
      if (u.pathname === '/repos/o/r/pulls/1/reviews') return send(200, [])
      if (u.pathname === '/repos/o/r/actions/runs') return send(200, { workflow_runs: [] })
      if (u.pathname === '/repos/o/r/actions/jobs/10/logs') return send(200, 'log\n')
      if (u.pathname.includes('/check-runs')) return send(200, [])
      if (u.pathname.includes('/status')) return send(200, [])
      if (u.pathname === '/repos/o/r') return send(200, { permissions: { push: true } })
      send(200, [])
    })
    const repo = makePushedBranchRepo('gh-k10-3', 'https://github.com/o/r.git')
    const cliLog = path.join(W, 'cli-k10-3-gh.log')
    setupCliEnv({ kind: 'github', url: `http://127.0.0.1:${srv.port}`, logFile: cliLog })
    const { mod, handlers } = await startWorker({ clock: () => t })
    try {
      // Prime cliSignedIn and ghSearchCache (1 open PR so reviewCi runs on cached PR during host hold)
      const init = await handlers['reviews.list']({ repo, fresh: true })
      assert(init.items.length === 1, 'initial gh list has 1 item')
      const ghItem = init.items[0]

      // Exercise reviewLineComment POST hitting a limit -> proves reviewLineComment's own gh api call goes through forgeCli
      limitComment = true
      let lcErr = null
      try {
        await handlers['reviews.lineComment']({ item: ghItem, path: 'a.txt', line: 1, side: 'new', body: 'hi' })
      } catch (e) {
        lcErr = e
      }
      limitComment = false
      assert(lcErr && /asked Git Control to wait/i.test(lcErr.message), `gh reviewLineComment limit error: ${lcErr?.message}`)

      // Hold is now active on github.com -> assert ZERO new lines in cliLog for EVERY GitHub CLI call site
      const linesBefore = readCliLines(cliLog).length
      // 1. reviewCi (gh pr view statusCheckRollup) + githubInbox (meR / ghRun) via reviews.list (fresh bypasses listShared, ghSearchCache returns PR -> triggers reviewCi)
      await handlers['reviews.list']({ repo, fresh: true })
      assert(readCliLines(cliLog).length === linesBefore, `reviews.list / reviewCi started gh during hold (${readCliLines(cliLog).length - linesBefore} lines)`)
      // 2. githubCommitCi (both check-runs and status via ciStatus), mrCreate, forgeCall, jobLog, reviewAct, reviewMaterial, reviewLineComment
      for (const [label, fn] of [
        ['gh githubCommitCi (ciStatus)', () => handlers.git({ op: 'ciStatus', repo })],
        ['gh mr.create', () => handlers['mr.create']({ repo, target: 'main', source: 'feat', title: 'T', body: 'B' })],
        ['gh pipelines (forgeCall)', () => handlers.git({ op: 'pipelines', repo, args: { all: true } })],
        ['gh jobLog', () => handlers.git({ op: 'jobLog', repo, args: { id: 10 } })],
        ['gh reviewAct', () => handlers['reviews.act']({ ...ghItem, action: 'approve' })],
        ['gh reviewMaterial', () => handlers['reviews.diff'](ghItem)],
        ['gh reviewLineComment', () => handlers['reviews.lineComment']({ item: ghItem, path: 'a.txt', line: 1, side: 'new', body: 'hi' })]
      ]) {
        let err = null
        try {
          await fn()
        } catch (e) {
          err = e
        }
        assert(err && /asked Git Control to wait/i.test(err.message), `${label} expected HoldError, got ${err?.message}`)
        assert(readCliLines(cliLog).length === linesBefore, `${label} started gh during hold`)
      }
    } finally {
      clearCliEnv()
      await mod._test.stop()
      await srv.close()
    }
  }

  // Part B: GitLab CLI call sites
  {
    let limitDiscuss = false
    const srv = await startServer((rq, rs, u, send) => {
      const p = u.pathname.replace(/^\/api\/v4/, '')
      if (limitDiscuss && p.endsWith('/discussions') && rq.method === 'POST') return send(429, 'Retry later')
      if (p === '/user') return send(200, { username: 'me' })
      if (/\/changes$/.test(p)) {
        return send(200, {
          title: 'MR 1',
          description: '',
          source_branch: 'feat',
          target_branch: 'main',
          diff_refs: { base_sha: 'a', start_sha: 'b', head_sha: 'c' },
          changes: [{ old_path: 'a.txt', new_path: 'a.txt', diff: '@@ -1 +1 @@\n-a\n+b\n' }]
        })
      }
      if (/\/pipelines$/.test(p)) return send(200, [])
      send(200, [])
    })
    const host = `127.0.0.1:${srv.port}`
    const repo = makePushedBranchRepo('gl-k10-3', `http://${host}/group/proj.git`)
    const cliLog = path.join(W, 'cli-k10-3-gl.log')
    setupCliEnv({ kind: 'gitlab', url: `http://${host}`, logFile: cliLog })
    delete process.env.GIT_CONTROL_GH_BIN
    const { mod, handlers } = await startWorker({ clock: () => t })
    try {
      // Prime cliSignedIn
      await handlers.git({ op: 'pipelines', repo, args: { all: true } })
      const glItem = { provider: 'gitlab', host, protocol: 'http', url: `http://${host}/group/proj/-/merge_requests/1`, projectId: 5, number: 1, repo: 'group/proj' }

      // Exercise GitLab reviewLineComment POST hitting 429 -> proves glab discussions call goes through forgeCli
      limitDiscuss = true
      let lcErr = null
      try {
        await handlers['reviews.lineComment']({ item: glItem, path: 'a.txt', line: 1, side: 'new', body: 'hi' })
      } catch (e) {
        lcErr = e
      }
      limitDiscuss = false
      assert(lcErr && /asked Git Control to wait/i.test(lcErr.message), `glab reviewLineComment limit error: ${lcErr?.message}`)

      // Hold is now active on host -> assert ZERO new lines in cliLog for EVERY GitLab CLI call site
      const linesBefore = readCliLines(cliLog).length
      const listed = await handlers['reviews.list']({ repo, fresh: true })
      assert(listed.errors.some((e) => e.includes(host) && /asked Git Control to wait/i.test(e)), `glab reviews.list error: ${JSON.stringify(listed.errors)}`)
      assert(readCliLines(cliLog).length === linesBefore, 'glab gitlabGet (reviews.list) started glab during hold')

      for (const [label, fn] of [
        ['glab mr.create', () => handlers['mr.create']({ repo, target: 'main', source: 'feat', title: 'T', body: 'B' })],
        ['glab pipelines (forgeCall)', () => handlers.git({ op: 'pipelines', repo, args: { all: true } })],
        ['glab jobLog', () => handlers.git({ op: 'jobLog', repo, args: { id: 10 } })],
        ['glab reviewAct', () => handlers['reviews.act']({ ...glItem, action: 'approve' })],
        ['glab reviewDetail (gitlabGet)', () => handlers['reviews.detail'](glItem)],
        ['glab reviewLineComment', () => handlers['reviews.lineComment']({ item: glItem, path: 'a.txt', line: 1, side: 'new', body: 'hi' })]
      ]) {
        let err = null
        try {
          await fn()
        } catch (e) {
          err = e
        }
        assert(err && /asked Git Control to wait/i.test(err.message), `${label} expected HoldError, got ${err?.message}`)
        assert(readCliLines(cliLog).length === linesBefore, `${label} started glab during hold`)
      }
    } finally {
      clearCliEnv()
      await mod._test.stop()
      await srv.close()
    }
  }
})

// K10.4: forgeApi calls budget.noteOk on 2xx so hold doubling resets
await check('K10.4 forgeApi calls budget.noteOk so unnamed hold doubling resets', async () => {
  let t = T0
  let mode = '429'
  const srv = await startServer((rq, rs, u, send) => {
    if (mode === '429') return send(429, 'Retry later') // no retry-after / reset header -> unnamed hold (60s, doubling)
    send(200, [])
  })
  const host = `127.0.0.1:${srv.port}`
  const repo = makeRepo('gl-k10-4', `http://${host}/group/proj.git`)
  setCredHost(`http://${host}`)
  process.env.GITX_API_KIND = 'gitlab'
  process.env.GITX_API_BASE = `http://${host}/api/v4`
  const { mod, handlers } = await startWorker({ clock: () => t })
  try {
    // Hold 1 (step 0 -> 60s)
    await handlers.git({ op: 'pipelines', repo, args: { all: true, light: true } }).catch(() => {})
    t += 65_000
    // Successful 200 -> must call budget.noteOk and reset step to 0
    mode = '200'
    const okRes = await handlers.git({ op: 'pipelines', repo, args: { all: true, light: true } })
    assert(Array.isArray(okRes.items), '200 after first hold should succeed')

    // Hold 2: must be 60s again (NOT 120s)
    mode = '429'
    await handlers.git({ op: 'pipelines', repo, args: { all: true, light: true } }).catch(() => {})
    t += 65_000
    mode = '200'
    const afterSecond = await handlers.git({ op: 'pipelines', repo, args: { all: true, light: true } })
    assert(Array.isArray(afterSecond.items), 'at +65s after second hold, request must succeed because noteOk reset doubling to 60s')
  } finally {
    await mod._test.stop()
    await srv.close()
  }
})

// K10.5: handler wrapper awaits ready before running a handler
await check('K10.5 handler wrapper awaits ready before calling handler', async () => {
  let t = T0
  const srv = await startServer((rq, rs, u, send) => {
    send(200, [])
  })
  const host = `127.0.0.1:${srv.port}`
  const repo = makeRepo('gl-k10-5', `http://${host}/group/proj.git`)
  setCredHost(`http://${host}`)
  process.env.GITX_API_KIND = 'gitlab'
  process.env.GITX_API_BASE = `http://${host}/api/v4`

  const handlers = {}
  const orca = {
    panels: { handle: (n, f) => (handlers[n] = f), post() {} },
    host: {
      has: (n) => n === 'storage.get' || n === 'storage.set',
      call: async (n, a) => {
        if (n === 'storage.get' && a.key === 'holds') {
          await new Promise((r) => setTimeout(r, 60))
          return { value: { [host]: { until: t + 60_000, step: 0, searchUntil: 0, searchStep: 0 } } }
        }
        return {}
      }
    },
    commands: { register() {} },
    events: { on() {} },
    log() {}
  }
  const url = pathToFileURL(path.resolve(ROOT, '../worker/main.mjs')).href + `?run=${++importSeq}`
  const mod = await import(url)
  mod._test.setNow(() => t)
  mod.default(orca)
  // Deliberately DO NOT await mod._test.ready before calling the handler
  try {
    let err = null
    try {
      await handlers.git({ op: 'pipelines', repo, args: { all: true, light: true } })
    } catch (e) {
      err = e
    }
    assert(srv.requests === 0, `handler ran before ready finished: sent ${srv.requests} requests`)
    assert(err && /asked Git Control to wait/i.test(err.message), `expected HoldError from stored hold loaded by ready, got ${err?.message}`)
  } finally {
    await mod._test.stop()
    await srv.close()
  }
})

// H1: worker callers (forgeApi, ghSearch, listRead) pass the refusing hold's scope and message for search, host, and both holds
await check('H1 worker callers report refusing hold scope and message for search and host holds', async () => {
  let t = T0
  const fmt = (ms) => new Date(ms).toLocaleTimeString()
  const srv = await startServer((rq, rs, u, send) => {
    if (u.pathname === '/user') return send(200, { login: 'me' })
    if (u.pathname === '/search/issues') return send(200, { items: [] })
    send(200, [])
  })
  const repo = makeRepo('gh-h1', 'https://github.com/o/r.git')
  setCredHost('https://github.com')
  process.env.GITX_API_KIND = 'github'
  process.env.GITX_API_BASE = `http://127.0.0.1:${srv.port}`
  const { mod, handlers } = await startWorker({ clock: () => t })
  const w = { kind: 'github', host: 'github.com', hostname: 'github.com', protocol: 'https', path: 'o/r' }
  try {
    // 1. Search-only hold: forgeApi(/search/issues) and reviews.list report search hold wording
    const searchOnly = t + 60_000
    mod._test.budget.noteLimit('github.com', { until: searchOnly, scope: 'search' })
    let errSearchApi = null
    try {
      await mod._test.forgeApi(w, 'GET', '/search/issues?q=is:pr')
    } catch (e) {
      errSearchApi = e
    }
    assert(
      errSearchApi &&
        errSearchApi.scope === 'search' &&
        errSearchApi.until === searchOnly &&
        errSearchApi.message === `github.com asked Git Control to pause search requests. Search resumes at ${fmt(searchOnly)}.`,
      `forgeApi search-only mismatch: scope=${errSearchApi?.scope} until=${errSearchApi?.until} msg=${errSearchApi?.message}`
    )
    const revSearchOnly = await handlers['reviews.list']({ repo, fresh: true })
    assert(
      revSearchOnly.errors.some((e) => e.includes(`github.com asked Git Control to pause search requests. Search resumes at ${fmt(searchOnly)}.`)),
      `reviews.list search-only mismatch: ${JSON.stringify(revSearchOnly.errors)}`
    )

    // 2. Host hold longer than search hold (both active at once): search paths report host-wide wording with host hold's time
    const hostLong = t + 180_000
    mod._test.budget.noteLimit('github.com', { until: hostLong, scope: 'host' })
    let errHostApi = null
    try {
      await mod._test.forgeApi(w, 'GET', '/search/issues?q=is:pr')
    } catch (e) {
      errHostApi = e
    }
    assert(
      errHostApi &&
        errHostApi.scope === 'host' &&
        errHostApi.until === hostLong &&
        errHostApi.message === `github.com asked Git Control to wait. Requests resume at ${fmt(hostLong)}.`,
      `forgeApi host-over-search mismatch: scope=${errHostApi?.scope} until=${errHostApi?.until} msg=${errHostApi?.message}`
    )
    const revHostLong = await handlers['reviews.list']({ repo, fresh: true })
    assert(
      revHostLong.errors.some((e) => e.includes(`github.com asked Git Control to wait. Requests resume at ${fmt(hostLong)}.`)) &&
        !revHostLong.errors.some((e) => e.includes('pause search requests')),
      `reviews.list host-over-search mismatch: ${JSON.stringify(revHostLong.errors)}`
    )

    // 3. Search hold longer than host hold (both active at once): non-search gets host hold/time, search gets search hold/time
    const searchLong = t + 300_000
    mod._test.budget.noteLimit('github.com', { until: searchLong, scope: 'search' })
    let errNonSearch = null
    try {
      await mod._test.forgeApi(w, 'GET', '/user')
    } catch (e) {
      errNonSearch = e
    }
    assert(
      errNonSearch &&
        errNonSearch.scope === 'host' &&
        errNonSearch.until === hostLong &&
        errNonSearch.message === `github.com asked Git Control to wait. Requests resume at ${fmt(hostLong)}.`,
      `forgeApi non-search with longer search hold mismatch: scope=${errNonSearch?.scope} until=${errNonSearch?.until} msg=${errNonSearch?.message}`
    )
    let errSearchLong = null
    try {
      await mod._test.forgeApi(w, 'GET', '/search/issues?q=is:pr')
    } catch (e) {
      errSearchLong = e
    }
    assert(
      errSearchLong &&
        errSearchLong.scope === 'search' &&
        errSearchLong.until === searchLong &&
        errSearchLong.message === `github.com asked Git Control to pause search requests. Search resumes at ${fmt(searchLong)}.`,
      `forgeApi search with longer search hold mismatch: scope=${errSearchLong?.scope} until=${errSearchLong?.until} msg=${errSearchLong?.message}`
    )
  } finally {
    await mod._test.stop()
  }

  // 4. Cached cold path (listRead) also uses the refusing hold's scope and wording
  delete process.env.GITX_CACHE
  process.env.GITX_CACHE_DIR = path.join(W, 'cache-h1')
  const wCached = await startWorker({ storage: new Map(), clock: () => t })
  try {
    const searchOnly = t + 60_000
    wCached.mod._test.budget.noteLimit('github.com', { until: searchOnly, scope: 'search' })
    const revSearch = await wCached.handlers['reviews.list']({ repo, fresh: true })
    assert(
      revSearch.errors.some((e) => e.includes(`github.com asked Git Control to pause search requests. Search resumes at ${fmt(searchOnly)}.`)),
      `listRead search-only mismatch: ${JSON.stringify(revSearch.errors)}`
    )
    const hostLong = t + 180_000
    wCached.mod._test.budget.noteLimit('github.com', { until: hostLong, scope: 'host' })
    const revHost = await wCached.handlers['reviews.list']({ repo, fresh: true })
    assert(
      revHost.errors.some((e) => e.includes(`github.com asked Git Control to wait. Requests resume at ${fmt(hostLong)}.`)) &&
        !revHost.errors.some((e) => e.includes('pause search requests')),
      `listRead host-over-search mismatch: ${JSON.stringify(revHost.errors)}`
    )
  } finally {
    delete process.env.GITX_CACHE_DIR
    process.env.GITX_CACHE = 'off'
    await wCached.mod._test.stop()
    await srv.close()
  }
})

// T1: automatic reviews.moreMerged passes through background budget gate; person's request stays exempt
await check('T1 automatic reviews.moreMerged uses background budget gate while user request stays exempt', async () => {
  let t = T0
  const srv = await startServer((rq, rs, u, send) => {
    const p = u.pathname.replace(/^\/2\.0/, '')
    if (p === '/user') return send(200, { uuid: '{u1}', username: 'me', nickname: 'me' })
    if (/\/pullrequests$/.test(p)) {
      return send(200, {
        values: [
          {
            id: 91,
            title: 'BB Merged 91',
            state: 'MERGED',
            links: { html: { href: 'https://bitbucket.org/ws/app/pull-requests/91' } },
            author: { uuid: '{u1}', username: 'me', nickname: 'me' },
            source: { branch: { name: 'feat-91' }, commit: { hash: 'abc91' } },
            destination: { branch: { name: 'main' } },
            updated_on: new Date(t).toISOString(),
            created_on: new Date(t).toISOString(),
            reviewers: [],
            participants: []
          }
        ]
      })
    }
    send(200, { values: [] })
  })
  const repo = makeRepo('bb-t1', 'https://bitbucket.org/ws/app.git')
  setCredHost('https://bitbucket.org')
  process.env.GITX_API_KIND = 'bitbucket'
  process.env.GITX_API_BASE = `http://127.0.0.1:${srv.port}/2.0`
  const curMin = Math.floor(t / 60_000)
  // 691 + 9 (unflushed pad on load) = 700 -> Bitbucket background allowance is exhausted
  const storage = new Map([['bb.count', { 'local|bitbucket.org': { [curMin]: 691 } }]])
  const { mod, handlers } = await startWorker({ storage, clock: () => t })
  try {
    assert(mod._test.budget.count('local|bitbucket.org') === 700, `expected 700 bg count, got ${mod._test.budget.count('local|bitbucket.org')}`)
    // Automatic merged request: sends 0 Bitbucket requests and answers without an error state
    const bgRes = await handlers['reviews.moreMerged']({ repo, page: 1, background: true })
    assert(srv.requests === 0, `expected 0 Bitbucket requests for automatic moreMerged at 700/hr, got ${srv.requests}`)
    assert(Array.isArray(bgRes.items) && bgRes.items.length === 0, `expected empty items when refused, got ${JSON.stringify(bgRes.items)}`)
    assert(Array.isArray(bgRes.errors) && bgRes.errors.length === 0, `expected no errors when refused by background gate, got ${JSON.stringify(bgRes.errors)}`)
    assert(bgRes.cache?.failed === false, `expected cache.failed === false, got ${JSON.stringify(bgRes.cache)}`)
    assert(Array.isArray(bgRes.refusedHosts) && bgRes.refusedHosts.includes('bitbucket.org'), `expected refusedHosts to include bitbucket.org, got ${JSON.stringify(bgRes.refusedHosts)}`)
    assert(mod._test.budget.count('local|bitbucket.org') === 700, `bg count must stay 700, got ${mod._test.budget.count('local|bitbucket.org')}`)

    // Person's own merged request: exempt from background allowance, sends Bitbucket request and returns merged PR
    const userRes = await handlers['reviews.moreMerged']({ repo, page: 1 })
    assert(srv.log.some((x) => /\/pullrequests$/.test(x.path)), `expected Bitbucket pullrequests call for user moreMerged, log=${JSON.stringify(srv.log)}`)
    assert(userRes.items.some((it) => it.number === 91 && it.state === 'merged'), `expected merged PR 91, got ${JSON.stringify(userRes.items)}`)
    assert(mod._test.budget.count('local|bitbucket.org') === 700, `user moreMerged must not increment bg count, got ${mod._test.budget.count('local|bitbucket.org')}`)

    // Active hold on automatic merged request: sends 0 requests, answers in held form with no error state
    const reqsBeforeHold = srv.requests
    mod._test.budget.noteLimit('bitbucket.org', { until: t + 60_000, scope: 'host' })
    const heldRes = await handlers['reviews.moreMerged']({ repo, page: 1, background: true })
    assert(srv.requests === reqsBeforeHold, `expected 0 requests during hold, got ${srv.requests - reqsBeforeHold}`)
    assert(Array.isArray(heldRes.errors) && heldRes.errors.length === 0, `expected no errors during held automatic moreMerged, got ${JSON.stringify(heldRes.errors)}`)
    assert(Array.isArray(heldRes.holds) && heldRes.holds.some((h) => h.host === 'bitbucket.org'), `expected bitbucket.org in holds, got ${JSON.stringify(heldRes.holds)}`)
    assert(Array.isArray(heldRes.refusedHosts) && heldRes.refusedHosts.includes('bitbucket.org'), `expected bitbucket.org in refusedHosts, got ${JSON.stringify(heldRes.refusedHosts)}`)
  } finally {
    await mod._test.stop()
    await srv.close()
  }
})

console.log(`budget-wiring: ${fails ? `${fails} failed` : 'all passed'}`)
try {
  fs.rmSync(W, { recursive: true, force: true })
} catch {}
process.exit(fails ? 1 : 0)
